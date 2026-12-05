import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createMfaWorkspace } from "../src/mfa-workspace.mjs";
import { createProxyPool } from "../src/proxy-pool.mjs";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-mfa-workspace-"));
const oldSecret = "JBSWY3DPEHPK3PXP";
const newSecret = "NB2W45DFOIZAQWER";
const childScript = path.join(root, "mock-protocol.mjs");
const workspaces = [];
await fs.writeFile(childScript, `
import fs from "node:fs/promises";
import path from "node:path";
const email = process.argv[process.argv.indexOf("--email") + 1];
if (process.argv.includes("--logout-all")) {
  const target = process.argv[process.argv.indexOf("--logout-result") + 1];
  const attempt = process.argv[process.argv.indexOf("--logout-attempt") + 1];
  const log = path.join(path.dirname(target), "mock-runs.jsonl");
  await fs.appendFile(log, JSON.stringify({email, event:"logout-start", at:Date.now(), proxy:process.env.CHATGPT_PROXY_URL || ""}) + "\\n");
  if (email.startsWith("logout-stale")) process.exit(1);
  await new Promise(resolve => setTimeout(resolve, 200));
  if (!process.argv.includes("--mfa-session") || process.env.CHATGPT_TOTP_SECRET || process.env.CHATGPT_LOGIN_PASSWORD) process.exit(9);
  const session = JSON.parse(await fs.readFile(process.argv[process.argv.indexOf("--mfa-session") + 1], "utf8"));
  if (session.email !== email || !session.accessToken) process.exit(10);
  const marker = path.join(path.dirname(target), "logout-failed-once");
  const failed = email.startsWith("logout-failed") && !(await fs.stat(marker).catch(() => null));
  if (failed) await fs.writeFile(marker, "1");
  await fs.writeFile(target, JSON.stringify({version:1, mode:"logout_all", email, attempt_id:attempt,
    logout_succeeded:!failed, logout_at:failed ? "" : new Date().toISOString(), error_code:failed ? "MFA_LOGOUT_HTTP_ERROR" : ""}));
  process.exit(failed ? 1 : 0);
}
const target = process.argv[process.argv.indexOf("--totp-result") + 1];
const log = path.join(path.dirname(target), "mock-runs.jsonl");
const sourceSession = process.argv.includes('--mfa-session') ? JSON.parse(await fs.readFile(process.argv[process.argv.indexOf('--mfa-session') + 1], 'utf8')) : null;
await fs.appendFile(log, JSON.stringify({email, event:"start", at:Date.now(), proxy:process.env.CHATGPT_PROXY_URL || "", reused:!!sourceSession, freshSource:sourceSession?.accessToken === 'newer-auth-session', automaticLogin:process.argv.includes('--mfa-auto-relogin')}) + "\\n");
if (!process.argv.includes("--rotate-totp") || (!process.argv.includes("--mfa-session") && !process.env.CHATGPT_LOGIN_PASSWORD)) process.exit(8);
if (process.argv.includes("--mfa-session") && !process.argv.includes('--mfa-auto-relogin') && (process.env.CHATGPT_LOGIN_PASSWORD || process.env.CHATGPT_TOTP_SECRET)) process.exit(11);
const sessionTarget = process.argv[process.argv.indexOf("--mfa-session-output") + 1];
await fs.writeFile(sessionTarget, JSON.stringify({type:"chatgpt-session",version:1,email,accessToken:"synthetic-private-session",accountId:"fixture-account",expiresAt:"2099-01-01T00:00:00Z"}));
console.log('[mfa-stage] authenticated');
console.error('< GET /api/auth/session 200');
await new Promise(resolve => setTimeout(resolve, 200));
if (email.startsWith("failed")) {
  await fs.writeFile(target, JSON.stringify({version:1, email, stage:"activating", secret:"${newSecret}", activation_accepted:true, error_code:"MFA_CONFIRMATION_PENDING"}));
  console.error("Cookie: raw-cookie ${oldSecret}");
  console.error(process.env.CHATGPT_LOGIN_PASSWORD);
  console.error('[error] MFA_CONFIRMATION_PENDING: HTTP 503');
  console.log('x'.repeat(20000));
  process.exit(1);
}
await fs.writeFile(target, JSON.stringify({version:1, email, stage:"confirmed", secret:"${newSecret}", activation_succeeded:true, activated_at:new Date().toISOString(), old_factor_disabled:true, cookies:"private-cookie"}));
await fs.appendFile(log, JSON.stringify({email, event:"end", at:Date.now()}) + "\\n");
`);

function mockStore() {
  const values = new Map();
  return {
    values, failNewSecret: false, beforeSave: null,
    async load(email) { return { ...(values.get(email) || { password: "", totpSecret: "", proxyUrl: "" }) }; },
    async save(email, value) {
      if (this.beforeSave) await this.beforeSave(email, value);
      if (this.failNewSecret && value.totpSecret === newSecret) throw new Error("private-credential-error");
      values.set(email, { ...value });
    },
  };
}

async function workspace(name, options = {}) {
  const directory = path.join(root, name);
  const store = options.credentialStore || mockStore();
  const instance = await createMfaWorkspace({ root: directory, protocolScript: childScript, credentialStore: store, ...options });
  workspaces.push(instance);
  return { instance, directory, store };
}

async function settled(instance) {
  const limit = Date.now() + 10000;
  while (instance.list().running) {
    assert.ok(Date.now() < limit, "MFA mock batch timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // Completion changes public status before the bookkeeping finally callback.
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function logRows(directory) {
  try { return (await fs.readFile(path.join(directory, "mfa", "mock-runs.jsonl"), "utf8")).trim().split("\n").map(JSON.parse); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

try {
  const sessionSource = path.join(root, "authorization-session.json");
  const sessionEmail = "from-authorization@example.com";
  const session = { type: "chatgpt-session", version: 1, email: sessionEmail, accessToken: "synthetic-authorization-session", accountId: "fixture-account", expiresAt: "2099-01-01T00:00:00Z" };
  await fs.writeFile(sessionSource, JSON.stringify(session));
  const sessionSynchronized = [];
  const fromAuthorization = await workspace("from-authorization", {
    resolveAuthorization: async (email) => ({ sessionPath: sessionSource, credentials: { password: "", totpSecret: "", proxyUrl: "" } }),
    onSuccess: async (email, credentials) => sessionSynchronized.push({ email, credentials }),
  });
  const directlyStarted = await fromAuthorization.instance.startFromAuthorization(sessionEmail);
  assert.equal(directlyStarted.started, 1);
  await assert.rejects(fromAuthorization.instance.startFromAuthorization(sessionEmail), { status: 409 });
  await settled(fromAuthorization.instance);
  let directlyChanged = fromAuthorization.instance.list().accounts[0];
  assert.equal(directlyChanged.status, "success");
  assert.equal(directlyChanged.sessionOnly, true);
  assert.equal(directlyChanged.hasPassword, false, "valid sessions do not require a saved login password");
  assert.equal(sessionSynchronized[0].credentials.totpSecret, newSecret);
  assert.equal(sessionSynchronized[0].email, sessionEmail);
  assert.equal((await fromAuthorization.instance.exportAccounts({ ids: [directlyChanged.id], format: "txt" })).body.trim(), `${sessionEmail}--------${newSecret}`);
  await fs.writeFile(sessionSource, JSON.stringify({ ...session, expiresAt: "2000-01-01T00:00:00Z" }));
  const beforeExpiredStart = await logRows(fromAuthorization.directory);
  await assert.rejects(fromAuthorization.instance.startFromAuthorization(sessionEmail), { mfaCode: "MFA_SESSION_EXPIRED" });
  assert.equal((await logRows(fromAuthorization.directory)).length, beforeExpiredStart.length, "expired authorization must not spawn a login");
  assert.equal(fromAuthorization.instance.list().accounts[0].status, "success", "preflight failure must preserve earlier confirmed success");
  await fromAuthorization.instance.shutdown();
  const reusedAfterRestart = await workspace("from-authorization", { credentialStore: fromAuthorization.store });
  assert.equal(reusedAfterRestart.instance.list().accounts[0].sessionOnly, true);
  await reusedAfterRestart.instance.logoutAll({ ids: [directlyChanged.id] });
  await settled(reusedAfterRestart.instance);
  directlyChanged = reusedAfterRestart.instance.list().accounts[0];
  assert.equal(directlyChanged.logoutStatus, "success", "logout must reuse the persisted MFA session even after restart");
  await reusedAfterRestart.instance.logoutAll({ ids: [directlyChanged.id] });
  await settled(reusedAfterRestart.instance);
  assert.match(reusedAfterRestart.instance.list().accounts[0].logoutError, /授权已过期/);
  assert.equal((await logRows(reusedAfterRestart.directory)).filter((row) => row.event === "logout-start").length, 1);

  await fs.writeFile(sessionSource, JSON.stringify({ ...session, accessToken: "newer-auth-session", expiresAt: "2099-01-01T00:00:00Z" }));
  const refreshed = await workspace("fresh-authorization", {
    resolveAuthorization: async () => ({ sessionPath: sessionSource, credentials: { password: "saved-password", totpSecret: oldSecret } }),
  });
  await refreshed.instance.importAccounts(`${sessionEmail}----saved-password----${oldSecret}`);
  const refreshedAccount = refreshed.instance.list().accounts[0];
  await fs.writeFile(path.join(refreshed.directory, "mfa", `${refreshedAccount.id}.session.json`), JSON.stringify({ ...session, expiresAt: "2000-01-01T00:00:00Z" }));
  await refreshed.instance.start({ ids: [refreshedAccount.id] });
  await settled(refreshed.instance);
  assert.equal(refreshed.instance.list().accounts[0].status, "success");
  assert.equal((await logRows(refreshed.directory)).find(row => row.event === "start").freshSource, true, "a stale MFA copy must not hide a fresh authorization-page session");

  await fs.writeFile(sessionSource, JSON.stringify({ ...session, expiresAt: "2000-01-01T00:00:00Z" }));
  const automatic = await workspace("automatic-expired-authorization", {
    resolveAuthorization: async () => ({ sessionPath: sessionSource, credentials: { password: "saved-password", totpSecret: oldSecret } }),
  });
  const automaticStart = await automatic.instance.startFromAuthorization(sessionEmail);
  await settled(automatic.instance);
  assert.equal(automatic.instance.list().accounts[0].status, "success");
  assert.equal(automaticStart.started, 1);
  const automaticRun = (await logRows(automatic.directory)).find(row => row.event === "start");
  assert.equal(automaticRun.reused, false);
  assert.equal(automaticRun.automaticLogin, true);

  const formats = await workspace("four-field-import");
  const boundaryPasswords = ["fixture-password-", "-fixture-password", "-fixture-password-", "--fixture-password--", "---fixture-password---", "-----fixture-password-----", "-"];
  const formatRows = [
    `Format@EXAMPLE.COM----password----${oldSecret}----mailbox@example.com`,
    `mail-api@example.com----password----${oldSecret.toLowerCase()}----https://mail.example.com/inbox`,
    `separator@example.com----pass----word----${oldSecret}----mailbox@example.com`,
    `legacy-separator@example.com----pass----word----${oldSecret}`,
    "legacy-no-key@example.com----pass----word----",
    "no-key@example.com----password--------mailbox@example.com",
    `empty-mail@example.com----password----${oldSecret}----`,
    ...boundaryPasswords.flatMap((password, index) => [
      `boundary-${index}@example.com----${password}----${oldSecret}----mailbox@example.com`,
      `boundary-key-${index}@example.com----${password}----${oldSecret}`,
    ]),
  ];
  assert.equal(formats.instance.preview(formatRows.join("\r\n")).count, formatRows.length);
  await formats.instance.importAccounts(formatRows.join("\r\n"));
  assert.deepEqual(await formats.store.load("format@example.com"), { password: "password", totpSecret: oldSecret, proxyUrl: "" });
  assert.equal((await formats.store.load("mail-api@example.com")).totpSecret, oldSecret);
  for (const address of ["separator@example.com", "legacy-separator@example.com"]) {
    assert.equal((await formats.store.load(address)).password, "pass----word");
    assert.equal((await formats.store.load(address)).totpSecret, oldSecret);
  }
  assert.equal((await formats.store.load("no-key@example.com")).totpSecret, "");
  assert.deepEqual(await formats.store.load("legacy-no-key@example.com"), { password: "pass----word", totpSecret: "", proxyUrl: "" });
  assert.equal((await formats.store.load("empty-mail@example.com")).totpSecret, oldSecret);
  for (const [index, password] of boundaryPasswords.entries()) {
    for (const address of [`boundary-${index}@example.com`, `boundary-key-${index}@example.com`]) {
      assert.deepEqual(await formats.store.load(address), { password, totpSecret: oldSecret, proxyUrl: "" });
    }
  }
  assert.throws(() => formats.instance.preview("invalid-key@example.com----password----bad-key----mailbox@example.com"), /2FA/);
  assert.throws(() => formats.instance.preview(`empty-password@example.com--------${oldSecret}----mailbox@example.com`), /密码/);
  assert.equal((await logRows(formats.directory)).length, 0, "four-field imports only save credentials");

  const batchEmails = ["batch-one@example.com", "batch-two@example.com"];
  const batchSessions = new Map();
  for (const address of batchEmails) {
    const target = path.join(root, `${address}.json`);
    await fs.writeFile(target, JSON.stringify({ ...session, email: address }));
    batchSessions.set(address, target);
  }
  const batchSync = [];
  const batchAuthorization = await workspace("batch-authorization", {
    resolveAuthorization: async (address) => ({ sessionPath: batchSessions.get(address), credentials: { password: "batch-password", totpSecret: oldSecret } }),
    onSuccess: async (address, credentials) => batchSync.push({ address, credentials }),
  });
  await batchAuthorization.instance.importAccounts(batchEmails.map((address) => `${address}----original-password----${oldSecret}`).join("\n"));
  const beforeBatch = batchAuthorization.instance.list();
  const beforeBatchCredentials = structuredClone(batchAuthorization.store.values);
  await fs.writeFile(batchSessions.get(batchEmails[1]), JSON.stringify({ ...session, email: "different@example.com" }));
  await assert.rejects(batchAuthorization.instance.startBatchFromAuthorization(batchEmails), { mfaCode: "MFA_SESSION_INVALID" });
  assert.deepEqual(batchAuthorization.instance.list(), beforeBatch, "preflight must preserve every account");
  assert.deepEqual(batchAuthorization.store.values, beforeBatchCredentials, "preflight must not replace any credentials");
  assert.equal((await logRows(batchAuthorization.directory)).length, 0, "identity conflicts must not start any account");
  await fs.writeFile(batchSessions.get(batchEmails[1]), JSON.stringify({ ...session, email: batchEmails[1] }));
  let failedBatchWrite = false;
  batchAuthorization.store.beforeSave = async (address, credentials) => {
    if (address === batchEmails[1] && credentials.password === "batch-password" && !failedBatchWrite) {
      failedBatchWrite = true;
      throw new Error("fixture storage failure");
    }
  };
  await assert.rejects(batchAuthorization.instance.startBatchFromAuthorization(batchEmails, { concurrency: 2 }), { mfaCode: "storage" });
  assert.deepEqual(batchAuthorization.instance.list(), beforeBatch, "a failed batch save restores account states and concurrency");
  assert.deepEqual(batchAuthorization.store.values, beforeBatchCredentials, "a failed batch save restores credentials for earlier accounts");
  for (const account of beforeBatch.accounts) await assert.rejects(fs.access(path.join(batchAuthorization.directory, "mfa", `${account.id}.session.json`)), { code: "ENOENT" });
  batchAuthorization.store.beforeSave = null;
  const startedBatch = await batchAuthorization.instance.startBatchFromAuthorization([...batchEmails, batchEmails[0]], { concurrency: 2 });
  assert.equal(startedBatch.started, 2);
  assert.equal(startedBatch.accountIds.length, 2);
  assert.equal(startedBatch.accountId, startedBatch.accountIds[0]);
  await assert.rejects(batchAuthorization.instance.startBatchFromAuthorization(batchEmails), { status: 409 });
  await settled(batchAuthorization.instance);
  assert.ok(batchAuthorization.instance.list().accounts.every((account) => account.status === "success" && account.sessionOnly));
  assert.equal(batchSync.length, 2);
  assert.ok(batchSync.every((row) => row.credentials.totpSecret === newSecret));
  await assert.rejects(batchAuthorization.instance.startBatchFromAuthorization([]), { status: 400 });
  await assert.rejects(batchAuthorization.instance.startBatchFromAuthorization(batchEmails, { concurrency: 31 }), { status: 400 });

  const dated = await workspace("creation-dates");
  await dated.instance.importAccounts("dated@example.com----synthetic-password");
  const createdAt = dated.instance.list().accounts[0].createdAt;
  assert.ok(Number.isFinite(Date.parse(createdAt)), "new imports must have a creation time");
  await dated.instance.importAccounts("dated@example.com----updated-synthetic-password");
  assert.equal(dated.instance.list().accounts[0].createdAt, createdAt, "reimport must retain the original creation time");
  await dated.instance.shutdown();
  const datedRestart = await workspace("creation-dates", { credentialStore: dated.store });
  assert.equal(datedRestart.instance.list().accounts[0].createdAt, createdAt, "restart must retain the creation time");
  await datedRestart.instance.shutdown();
  const datedMetadataPath = path.join(dated.directory, "mfa", "accounts.json");
  const datedMetadata = JSON.parse(await fs.readFile(datedMetadataPath, "utf8"));
  delete datedMetadata.accounts[0].createdAt;
  await fs.writeFile(datedMetadataPath, JSON.stringify(datedMetadata));
  const legacy = await workspace("creation-dates", { credentialStore: dated.store });
  assert.equal(legacy.instance.list().accounts[0].createdAt, "", "legacy dates must stay unknown");
  await legacy.instance.importAccounts("dated@example.com----synthetic-password");
  assert.equal(legacy.instance.list().accounts[0].createdAt, "", "reimport must not invent a legacy creation time");
  const ordered = await workspace("import-order");
  await ordered.instance.importAccounts("old@example.com----fixture-password");
  const oldCreation = ordered.instance.list().accounts[0].createdAt;
  await ordered.instance.importAccounts("new-first@example.com----fixture-password\nnew-second@example.com----fixture-password");
  assert.deepEqual(ordered.instance.list().accounts.map((account) => account.email), ["new-first@example.com", "new-second@example.com", "old@example.com"]);
  await ordered.instance.importAccounts("old@example.com----updated-fixture-password");
  assert.equal(ordered.instance.list().accounts[0].email, "old@example.com", "reimport moves the account to the front");
  assert.equal(ordered.instance.list().accounts[0].createdAt, oldCreation);
  await ordered.instance.shutdown();
  const orderedRestart = await workspace("import-order", { credentialStore: ordered.store });
  assert.deepEqual(orderedRestart.instance.list().accounts.map((account) => account.email), ["old@example.com", "new-first@example.com", "new-second@example.com"]);
  const busy = new Set();
  const synchronized = [];
  const { instance, directory, store } = await workspace("batch", {
    isAccountBusy: (email) => busy.has(email),
    onSuccess: async (email, credentials) => { synchronized.push({ email, ...credentials }); },
  });
  assert.throws(() => instance.preview(`valid@example.com----first\ninvalid----private-password`), { status: 400 });
  await assert.rejects(instance.importAccounts(`valid@example.com----first\ninvalid----private-password`), { status: 400 });
  assert.equal(store.values.size, 0, "invalid trailing input must not write earlier rows");
  assert.deepEqual(instance.preview(`One@EXAMPLE.COM----private-password----${oldSecret}\none@example.com----replacement----${oldSecret}`), { accounts: [{ email: "one@example.com" }], count: 1 });
  const imported = await instance.importAccounts(`One@EXAMPLE.COM----private-password----${oldSecret}\none@example.com----replacement----${oldSecret}\ntwo@example.com----password-two\nthree@example.com----password-three\nfailed@example.com----private-password----${oldSecret}`);
  assert.equal(imported.imported, 4);
  assert.equal(imported.added, 4);
  assert.equal((await store.load("one@example.com")).password, "replacement");
  assert.equal((await logRows(directory)).length, 0, "import must not spawn protocol work");
  const ids = instance.list().accounts.map((account) => account.id);
  await assert.rejects(instance.start({ ids, concurrency: 31 }), { status: 400 });
  await assert.rejects(instance.start({ ids: [] }), { status: 400 });
  await assert.rejects(instance.exportAccounts({ ids: [] }), { status: 400 });
  busy.add("one@example.com");
  await assert.rejects(instance.start({ ids, concurrency: 2 }), { status: 409 });
  busy.clear();
  const started = await instance.start({ ids, concurrency: 2, proxyUrl: "http://synthetic:proxy-password@localhost:12345" });
  assert.equal(started.started, 4);
  assert.equal(started.concurrency, 2);
  assert.equal(instance.isBusy("ONE@example.com"), true);
  await assert.rejects(instance.start({ ids: [ids[2]], concurrency: 30 }), { status: 409 });
  await assert.rejects(instance.importAccounts("one@example.com----overwrite"), { status: 409 });
  await settled(instance);
  assert.equal(instance.list().accounts.filter((account) => account.status === "success").length, 3);
  assert.equal(instance.list().accounts.find((account) => account.email === "failed@example.com").status, "failed");
  assert.equal(instance.list().accounts.find((account) => account.email === "failed@example.com").stage, "activating");
  assert.match(instance.list().accounts.find((account) => account.email === "failed@example.com").error, /生效状态尚未确认/);
  assert.equal(synchronized.length, 3);
  const failedId = instance.list().accounts.find((account) => account.email === 'failed@example.com').id;
  const failedLogs = (await instance.logs(failedId)).logs;
  assert.match(failedLogs, /MFA_CONFIRMATION_PENDING/);
  assert.match(failedLogs, /HTTP 503/);
  assert.match(failedLogs, /进程结束，退出码：1/);
  assert.match(failedLogs, /单行输出过长/);
  assert.ok(failedLogs.length <= 80000);
  assert.match(failedLogs, /已分配代理/);
  for (const secret of ['private-password', 'raw-cookie', 'proxy-password', oldSecret, newSecret]) assert.equal(failedLogs.includes(secret), false);
  await assert.rejects(instance.logs('../accounts'), { status: 404 });
  const runs = await logRows(directory);
  let active = 0;
  let maximum = 0;
  for (const event of runs) {
    active += event.event === "start" ? 1 : -1;
    maximum = Math.max(maximum, active);
  }
  assert.equal(maximum, 2, "all starts share the configured worker limit");
  const exported = await instance.exportAccounts({ format: "json" });
  assert.equal(exported.count, 3);
  assert.deepEqual(JSON.parse(exported.body).map((row) => row.totpSecret), Array(3).fill(newSecret));
  const text = await instance.exportAccounts({ ids: [ids[0]], format: "txt" });
  assert.equal(text.body, `\uFEFFone@example.com----replacement----${newSecret}\r\n`);
  const metadata = await fs.readFile(path.join(directory, "mfa", "accounts.json"), "utf8");
  const publicData = metadata + JSON.stringify(instance.list()) + JSON.stringify(instance.history());
  for (const secret of [oldSecret, newSecret, "private-password", "replacement", "proxy-password", "private-cookie"]) assert.equal(publicData.includes(secret), false);
  assert.equal(instance.history().items.length, 4);
  await assert.rejects(instance.importAccounts("failed@example.com----replacement"), { status: 409 });

  const deviceLogout = await workspace("device-logout");
  await deviceLogout.instance.importAccounts(`logout-a@example.com----password-a----${oldSecret}\nlogout-failed@example.com----password-b----${oldSecret}\nlogout-c@example.com----password-c----${oldSecret}\nlogout-stale@example.com----password-d----${oldSecret}\nnot-rotated@example.com----password-e----${oldSecret}`);
  const logoutIds = deviceLogout.instance.list().accounts.slice(0, 4).map((account) => account.id);
  const unrotatedId = deviceLogout.instance.list().accounts[4].id;
  await deviceLogout.instance.logoutAll({ ids: [unrotatedId] });
  await settled(deviceLogout.instance);
  assert.equal(deviceLogout.instance.list().accounts.find((account) => account.id === unrotatedId).logoutStatus, "failed");
  assert.match(deviceLogout.instance.list().accounts.find((account) => account.id === unrotatedId).logoutError, /没有可复用/);
  assert.equal(deviceLogout.instance.list().accounts.find((account) => account.id === unrotatedId).status, "ready", "logout cannot require or perform a 2FA change");
  await deviceLogout.instance.start({ ids: logoutIds, concurrency: 2 });
  await settled(deviceLogout.instance);
  const staleAccount = deviceLogout.instance.list().accounts[3];
  await fs.writeFile(path.join(deviceLogout.directory, "mfa", `${staleAccount.id}.logout.json`), JSON.stringify({version:1, mode:"logout_all", email:staleAccount.email, attempt_id:"stale-attempt", logout_succeeded:true, logout_at:new Date().toISOString()}));
  const beforeLogout = await deviceLogout.instance.exportAccounts({ ids: logoutIds, format: "txt" });
  await assert.rejects(deviceLogout.instance.logoutAll({ ids: logoutIds, concurrency: 31 }), { status: 400 });
  await assert.rejects(deviceLogout.instance.logoutAll({ ids: logoutIds, proxyUrl: "invalid-proxy" }), { status: 400 });
  await deviceLogout.instance.logoutAll({ ids: logoutIds, concurrency: 1 });
  assert.equal(deviceLogout.instance.isBusy("logout-a@example.com"), true);
  await assert.rejects(deviceLogout.instance.start({ ids: [logoutIds[0]] }), { status: 409 });
  await assert.rejects(deviceLogout.instance.importAccounts("logout-a@example.com----overwrite"), { status: 409 });
  const logoutCanceled = await deviceLogout.instance.cancel([logoutIds[2]]);
  assert.equal(logoutCanceled.canceled, 1);
  await settled(deviceLogout.instance);
  const logoutAccounts = deviceLogout.instance.list().accounts;
  assert.equal(logoutAccounts[0].logoutStatus, "success");
  assert.ok(logoutAccounts[0].logoutAt);
  assert.equal(logoutAccounts[1].logoutStatus, "failed");
  assert.match(logoutAccounts[1].logoutError, /服务拒绝登出/);
  assert.equal(logoutAccounts[2].logoutStatus, "interrupted");
  assert.equal(logoutAccounts[3].logoutStatus, "failed", "a result from an earlier logout attempt cannot confirm a new request");
  assert.ok(logoutAccounts.slice(0, 4).every((account) => account.status === "success"), "logout outcomes must preserve MFA success");
  assert.equal((await deviceLogout.instance.exportAccounts({ ids: logoutIds, format: "txt" })).body, beforeLogout.body);
  await deviceLogout.instance.logoutAll({ ids: [logoutIds[1], logoutIds[2]], concurrency: 2 });
  await settled(deviceLogout.instance);
  assert.ok(deviceLogout.instance.list().accounts.slice(0, 3).every((account) => account.logoutStatus === "success"));
  assert.equal((await logRows(deviceLogout.directory)).filter((row) => row.event === "start").length, 4, "logout and its retries must never rotate MFA again");
  assert.ok(deviceLogout.instance.history().items.some((item) => item.operation === "logout_all" && item.status === "success"));
  await deviceLogout.instance.shutdown();
  const logoutMetadataPath = path.join(deviceLogout.directory, "mfa", "accounts.json");
  const logoutMetadata = JSON.parse(await fs.readFile(logoutMetadataPath, "utf8"));
  logoutMetadata.accounts[2].logoutStatus = "running";
  await fs.writeFile(logoutMetadataPath, JSON.stringify(logoutMetadata));
  const restoredLogout = await workspace("device-logout", { credentialStore: deviceLogout.store });
  assert.equal(restoredLogout.instance.list().accounts[0].logoutStatus, "success");
  assert.equal(restoredLogout.instance.list().accounts[2].logoutStatus, "interrupted");
  assert.equal(restoredLogout.instance.list().accounts[2].status, "success");
  assert.equal((await restoredLogout.instance.exportAccounts({ ids: logoutIds, format: "txt" })).body, beforeLogout.body);

  const corrected = await workspace("corrected-login");
  await corrected.instance.importAccounts(`correct@example.com----wrong-password----${oldSecret}`);
  const correctedAccount = corrected.instance.list().accounts[0];
  const correctedCheckpoint = path.join(corrected.directory, "mfa", `${correctedAccount.id}.checkpoint.json`);
  await fs.writeFile(correctedCheckpoint, JSON.stringify({
    version: 1, email: correctedAccount.email, mode: "rotate", stage: "pending",
    activation_succeeded: false, old_factor_disabled: false, error_code: "MFA_PASSWORD_REJECTED",
  }));
  await corrected.instance.importAccounts(`correct@example.com----correct-password----${oldSecret}`);
  assert.equal((await corrected.store.load(correctedAccount.email)).password, "correct-password");
  await assert.rejects(fs.access(correctedCheckpoint), { code: "ENOENT" });
  await corrected.instance.start({ ids: [correctedAccount.id] });
  await settled(corrected.instance);
  assert.equal(corrected.instance.list().accounts[0].status, "success", "failed login credentials must be correctable without deleting the account");

  const canceled = await workspace("cancel");
  await canceled.instance.importAccounts("a@example.com----a\nb@example.com----b\nc@example.com----c");
  const cancelIds = canceled.instance.list().accounts.map((account) => account.id);
  await canceled.instance.start({ ids: cancelIds, concurrency: 1 });
  const cancelResult = await canceled.instance.cancel(cancelIds);
  assert.equal(cancelResult.canceled, 2);
  assert.equal(cancelResult.finishing, 1);
  await settled(canceled.instance);
  assert.equal((await logRows(canceled.directory)).filter((event) => event.event === "start").length, 1);
  assert.equal(canceled.instance.list().accounts[0].status, "success", "cancel permits the active mutation to finish");

  const recovery = await workspace("recovery");
  await recovery.instance.importAccounts(`retry@example.com----private-password----${oldSecret}`);
  const recoveryId = recovery.instance.list().accounts[0].id;
  recovery.store.failNewSecret = true;
  await recovery.instance.start({ ids: [recoveryId] });
  await settled(recovery.instance);
  assert.equal(recovery.instance.list().accounts[0].status, "failed");
  assert.equal(recovery.instance.list().accounts[0].stage, "saving");
  assert.equal((await recovery.store.load("retry@example.com")).totpSecret, oldSecret);
  await fs.access(path.join(recovery.directory, "mfa", `${recoveryId}.checkpoint.json`));
  recovery.store.failNewSecret = false;
  await recovery.instance.start({ ids: [recoveryId] });
  await settled(recovery.instance);
  assert.equal(recovery.instance.list().accounts[0].status, "success");
  assert.equal((await logRows(recovery.directory)).filter((event) => event.event === "start").length, 1, "local save retry must not rotate remote MFA again");
  await assert.rejects(fs.access(path.join(recovery.directory, "mfa", `${recoveryId}.checkpoint.json`)), { code: "ENOENT" });

  const restart = await workspace("restart");
  await restart.instance.importAccounts(`restart@example.com----private-password----${oldSecret}\npending@example.com----pending`);
  await restart.instance.shutdown();
  const restartPath = path.join(restart.directory, "mfa", "accounts.json");
  const restartMetadata = JSON.parse(await fs.readFile(restartPath, "utf8"));
  for (const account of restartMetadata.accounts) account.status = "running";
  await fs.writeFile(restartPath, JSON.stringify(restartMetadata));
  const restartAccount = restartMetadata.accounts[0];
  await fs.writeFile(path.join(restart.directory, "mfa", `${restartAccount.id}.checkpoint.json`), JSON.stringify({ version: 1, email: restartAccount.email, secret: newSecret, activation_succeeded: true, activated_at: new Date().toISOString() }));
  const restarted = await workspace("restart", { credentialStore: restart.store });
  assert.equal(restarted.instance.list().accounts[0].status, "success");
  assert.equal(restarted.instance.list().accounts[1].status, "interrupted");
  assert.equal((await logRows(restart.directory)).length, 0, "confirmed startup checkpoint recovery must stay local");

  const locked = await workspace("reservations");
  let releaseSave;
  let saveStarted;
  const saveGate = new Promise((resolve) => { releaseSave = resolve; });
  const enteredSave = new Promise((resolve) => { saveStarted = resolve; });
  locked.store.beforeSave = async () => { saveStarted(); await saveGate; };
  const importPending = locked.instance.importAccounts("locked@example.com----password");
  assert.equal(locked.instance.isBusy("LOCKED@example.com"), true, "import reserves synchronously before encrypted save");
  await enteredSave;
  await assert.rejects(locked.instance.importAccounts("locked@example.com----other"), { status: 409 });
  releaseSave();
  await importPending;
  assert.equal(locked.instance.isBusy("locked@example.com"), false);

  const poolUrls = ["http://fixture:pool-secret-a@a.example.invalid:8080", "socks5h://fixture:pool-secret-b@b.example.invalid:1080", "http://c.example.invalid:8080"];
  let poolState = {};
  const proxyPool = createProxyPool({ readPool: () => poolUrls, readState: () => poolState, writeState: (value) => { poolState = value; } });
  const pooled = await workspace("proxy-pool", { proxyPool });
  await pooled.instance.importAccounts("pool-one@example.com----fixture-pass\npool-two@example.com----fixture-pass\npool-three@example.com----fixture-pass\nfailed-pool@example.com----fixture-pass");
  const poolAccounts = pooled.instance.list().accounts;
  assert.deepEqual(poolState, {}, "importing or listing MFA accounts does not allocate a proxy");
  await pooled.instance.start({ ids: poolAccounts.map((account) => account.id), concurrency: 3, useProxyPool: true });
  await settled(pooled.instance);
  const poolRuns = (await logRows(pooled.directory)).filter((row) => row.event === "start");
  for (let index = 0; index < poolAccounts.length; index++) {
    const expected = new URL(poolUrls[index % poolUrls.length]).toString();
    assert.equal(poolRuns.find((row) => row.email === poolAccounts[index].email).proxy, expected);
    assert.equal((await pooled.store.load(poolAccounts[index].email)).proxyUrl, expected, "the concrete proxy is saved before protocol execution");
  }
  const failedPool = poolAccounts.find((row) => row.email.startsWith("failed"));
  const stateBeforeResume = structuredClone(poolState);
  await pooled.instance.shutdown();
  const pooledRestart = await workspace("proxy-pool", { proxyPool, credentialStore: pooled.store });
  await pooledRestart.instance.start({ ids: [failedPool.id], useProxyPool: true });
  await settled(pooledRestart.instance);
  assert.deepEqual(poolState, stateBeforeResume, "recovering a partially completed MFA checkpoint must not consume another exit");
  assert.equal((await logRows(pooled.directory)).filter((row) => row.email === failedPool.email && row.event === "start").at(-1).proxy,
    new URL(poolUrls[0]).toString(), "restart recovery continues with the actual saved proxy");
  assert.doesNotMatch((await pooledRestart.instance.logs(failedPool.id)).logs, /pool-secret/);
  const successfulPool = poolAccounts.find((row) => row.email === "pool-one@example.com");
  await pooledRestart.instance.logoutAll({ ids: [successfulPool.id], useProxyPool: true });
  await settled(pooledRestart.instance);
  assert.equal((await logRows(pooled.directory)).filter((row) => row.event === "logout-start").at(-1).proxy, new URL(poolUrls[1]).toString(), "a new logout operation receives the next exit");

  const independent = await workspace("independent-logout");
  await independent.instance.importAccounts(`no-rotation@example.com----unchanged-password----${oldSecret}`);
  const independentAccount = independent.instance.list().accounts[0];
  const independentCredentials = { ...independent.store.values.get(independentAccount.email), totpSecret: "unused-invalid-secret" };
  independent.store.values.set(independentAccount.email, independentCredentials);
  const independentCheckpoint = path.join(independent.directory, "mfa", `${independentAccount.id}.checkpoint.json`);
  await fs.writeFile(independentCheckpoint, "unreadable MFA recovery checkpoint");
  await fs.writeFile(path.join(independent.directory, "mfa", `${independentAccount.id}.session.json`), JSON.stringify({ ...session, email: independentAccount.email }));
  await independent.instance.shutdown();
  const independentMetadataPath = path.join(independent.directory, "mfa", "accounts.json");
  const independentMetadata = JSON.parse(await fs.readFile(independentMetadataPath, "utf8"));
  Object.assign(independentMetadata.accounts[0], { status: "failed", stage: "activating" });
  await fs.writeFile(independentMetadataPath, JSON.stringify(independentMetadata));
  const independentRestart = await workspace("independent-logout", { credentialStore: independent.store });
  await independentRestart.instance.logoutAll({ ids: [independentAccount.id] });
  await settled(independentRestart.instance);
  const loggedOut = independentRestart.instance.list().accounts[0];
  assert.equal(loggedOut.logoutStatus, "success");
  assert.equal(loggedOut.status, "failed", "logout is available even when the independent MFA operation failed");
  assert.equal(loggedOut.changedAt, "");
  assert.deepEqual(independent.store.values.get(independentAccount.email), independentCredentials, "logout does not normalize or replace 2FA credentials");
  assert.equal(await fs.readFile(independentCheckpoint, "utf8"), "unreadable MFA recovery checkpoint");
  assert.deepEqual((await logRows(independent.directory)).map((row) => row.event), ["logout-start"]);

  const corruptDirectory = path.join(root, "corrupt", "mfa");
  await fs.mkdir(corruptDirectory, { recursive: true });
  await fs.writeFile(path.join(corruptDirectory, "accounts.json"), "invalid-json");
  const corrupt = await workspace("corrupt");
  assert.match(corrupt.instance.list().error, /工作区/);
  await assert.rejects(corrupt.instance.importAccounts("new@example.com----password"), { status: 409 });
  assert.equal(await fs.readFile(path.join(corruptDirectory, "accounts.json"), "utf8"), "invalid-json", "startup must preserve unreadable metadata");
  console.log("MFA workspace tests passed");
} finally {
  await Promise.allSettled(workspaces.map((instance) => instance.shutdown()));
  await fs.rm(root, { recursive: true, force: true });
}
