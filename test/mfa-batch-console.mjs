import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "../src/workspace-storage.mjs";
import os from "node:os";
import path from "node:path";
import { createConsoleWorkspace } from "../src/console-server.mjs";
import { startCdkServer } from "../src/cdk-server.mjs";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-mfa-batch-"));
const script = path.join(root, "session-only-rotation.mjs");
const oldSecret = "JBSWY3DPEHPK3PXP";
const newSecret = "NB2W45DFOIZAQWER";
const processCalls = path.join(root, "process-calls.jsonl");
await fs.writeFile(script, `
import fs from ${JSON.stringify(new URL("../src/workspace-storage.mjs", import.meta.url).href)};
const arg = name => process.argv[process.argv.indexOf(name) + 1];
if (!process.argv.includes('--rotate-totp') || !process.argv.includes('--mfa-session') || process.env.CHATGPT_LOGIN_PASSWORD || process.env.CHATGPT_TOTP_SECRET) process.exit(90);
const email = arg('--email');
const session = JSON.parse(await fs.readFile(arg('--mfa-session'), 'utf8'));
if (session.email !== email || !session.accessToken) process.exit(91);
await fs.appendFile(${JSON.stringify(processCalls)}, JSON.stringify({email})+'\\n');
await new Promise(resolve => setTimeout(resolve, 200));
await fs.writeFile(arg('--mfa-session-output'), JSON.stringify(session));
await fs.writeFile(arg('--totp-result'), JSON.stringify({version:1,email,secret:'${newSecret}',activation_succeeded:true,activated_at:new Date().toISOString(),stage:'confirmed'}));
`);
process.env.TOSUB2_ADMIN_CDK = "isolated-batch-mfa-admin";
process.env.TOSUB2_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
process.env.LOCALAPPDATA = path.join(root, "isolated-os-credentials");
process.env.ONBOARDING_PROTOCOL_SCRIPT = script;
let app; let base; let cookie = ""; let token = "";
const email = name => `${name}@fixture.invalid`;
const ids = new Map();
async function start() {
  app = await startCdkServer({ emailVerification: false, createWorkspace: createConsoleWorkspace, root, listen: false });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
}
async function login(secret) {
  const response = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cdk: secret }) });
  assert.equal(response.status, 200);
  cookie = response.headers.get("set-cookie").split(";")[0]; token = (await response.json()).token;
}
async function call(route, method = "GET", body) {
  const response = await fetch(`${base}${route}`, { method, headers: { cookie, "x-console-token": token, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, data: await response.json() };
}
async function seed(ownerId, name, expired = false) {
  const id = crypto.randomUUID(); ids.set(`${ownerId}:${name}`, id);
  const folder = path.join(root, "cdk", ownerId, id); await fs.mkdir(folder, { recursive: true });
  const timestamp = new Date().toISOString();
  await fs.writeFile(path.join(folder, "job-meta.json"), JSON.stringify({ version: 1, task_metadata_version: 2, email: email(name), status: "phone_skipped",
    login_mode: "email_otp", result_saved: false, account_session_available: true, phone_binding_enabled: false, phone_binding_mode: "manual", created_at: timestamp, updated_at: timestamp }));
  await fs.writeFile(path.join(folder, "account-session.json"), JSON.stringify({ type: "chatgpt-session", version: 1, email: email(name), accountId: "fixture-account",
    accessToken: "fixture-synthetic-session", expiresAt: expired ? "2000-01-01T00:00:00Z" : "2099-01-01T00:00:00Z" }));
}
try {
  await start();
  const [owner, other] = app.store.generate({ count: 2, quota: 2, note: "batch MFA fixture" }, app.store.adminId);
  const input = ["one", "two"].map(name => `${email(name)}----fixture-password----${oldSecret}----mailbox@example.com`).join("\n");
  assert.equal((await app.importFor(owner.id, "mfa", { text: input }, crypto.randomUUID(), owner.id)).status, 200);
  assert.equal((await app.importFor(other.id, "mfa", { text: input }, crypto.randomUUID(), other.id)).status, 200);
  for (const name of ["one", "two"]) await seed(owner.id, name);
  await seed(owner.id, "expired", true);
  await seed(other.id, "one");
  const before = app.store.get(owner.id); const beforeLedger = app.store.ledger(owner.id);
  await app.close(); await start(); await login(owner.secret);
  const jobId = name => ids.get(`${owner.id}:${name}`);
  const batchIds = [jobId("one"), jobId("two")];
  const ownWorkspace = await app.workspaceFor(owner.id);
  assert.equal((await call("/api/jobs?phoneBinding=disabled")).data.selection.filter(job => batchIds.includes(job.id) && job.canChangeMfa).length, 2);
  const beforeAccounts = (await call("/api/mfa/accounts")).data.accounts;
  assert.equal((await fetch(`${base}/api/jobs/change-mfa-batch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: batchIds }) })).status, 401);
  await login(other.secret);
  assert.equal((await call("/api/jobs/change-mfa-batch", "POST", { ids: batchIds })).status, 404);
  await login(owner.secret);
  const expired = await call("/api/jobs/change-mfa-batch", "POST", { ids: [jobId("one"), jobId("expired")] });
  assert.equal(expired.status, 409); assert.match(expired.data.error, /过期|失效/);
  assert.deepEqual((await call("/api/mfa/accounts")).data.accounts, beforeAccounts);
  await assert.rejects(fs.access(processCalls), { code: "ENOENT" });
  assert.equal((await call("/api/jobs/change-mfa-batch", "POST", { ids: batchIds, concurrency: 31 })).status, 400);
  const started = await call("/api/jobs/change-mfa-batch", "POST", { ids: batchIds, concurrency: 2 });
  assert.equal(started.status, 200, JSON.stringify(started.data)); assert.equal(started.data.started, 2);
  assert.equal(started.data.accountIds.length, 2);
  assert.equal((await call("/api/jobs/change-mfa-batch", "POST", { ids: batchIds })).status, 409);
  const deadline = Date.now() + 15000;
  while (true) {
    const state = (await call("/api/mfa/accounts")).data;
    if (!state.running && state.accounts.every(row => row.status === "success")) break;
    assert.ok(Date.now() < deadline, JSON.stringify(state));
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const exported = await ownWorkspace.dispatch("POST", "/api/jobs/export-source", { ids: batchIds });
  assert.equal(exported.status, 200); assert.equal(exported.body.toString().split(newSecret).length - 1, 2);
  const jobs = (await call("/api/jobs")).data.jobs.filter(job => batchIds.includes(job.id));
  assert.ok(jobs.every(job => job.hasTotpKey && job.lastOperationType === "change_mfa" && !job.phoneBindingEnabled && !job.canDownload));
  const calls = (await fs.readFile(processCalls, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(new Set(calls.map(row => row.email)), new Set([email("one"), email("two")]));
  assert.equal(calls.length, 2);
  assert.equal(app.store.get(owner.id).balance, before.balance);
  assert.deepEqual(app.store.ledger(owner.id), beforeLedger, "rotating existing accounts does not charge import quota");
  const otherState = JSON.parse((await (await app.workspaceFor(other.id)).dispatch("GET", "/api/mfa/accounts")).body.toString());
  assert.ok(otherState.accounts.every(row => row.status === "ready" && !row.changedAt), "same-email accounts in another CDK remain unchanged");
  console.log("Batch MFA API passed (unverified accounts, session reuse, preflight, duplicate guard, credential sync, zero balance and CDK isolation).");
} finally {
  await app?.close();
  await fs.rm(root, { recursive: true, force: true });
}
