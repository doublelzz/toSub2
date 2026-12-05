#!/usr/bin/env node
import crypto from "node:crypto";
import fs, { attachWorkspaceStorage, workspaceChildOptions } from "./workspace-storage.mjs";
import path from "node:path";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { startCdkServer } from "./cdk-server.mjs";
import { protocolEnvironment } from "./cdk-security.mjs";
import { createCredentialStore } from "./credential-store.mjs";
import { createMfaWorkspace } from "./mfa-workspace.mjs";
import { invalidateMfaSession, writeMfaSession, reusableMfaSession, readMfaSession } from "./mfa-session.mjs";
import { createEmailRebindWorkspace, createRebindRunner } from "./email-rebind-workspace.mjs";
import { createOfferWorkspace } from "./offer-workspace.mjs";
import { createOfferRunner } from "./offer-runner.mjs";
import { createTeamWorkspace } from "./team-workspace.mjs";
import { matchesTaskQuery, normalizeTaskQuery, summarizeTasks } from "./task-query.mjs";
import { ACCOUNT_SESSION_FILENAME, loadAccountInsights, publicAccountInsights } from "./account-insights.mjs";
import { exportAccountAccessTokens } from "./account-token-export.mjs";
import { withSub2ApiExpiry, validateSub2ApiData, summarizeSub2ApiTokens, mergeSub2ApiCredentials } from "./sub2api-export.mjs";
import { CODEX_EMAIL_VERIFICATION_REQUIRED, CODEX_EMAIL_VERIFICATION_PROMPT, sub2ApiAuthorizationError, sub2ApiExportError } from "./sub2api-authorization.mjs";
import { createSub2ApiLinker, publicSub2ApiAccount } from "./sub2api-linking.mjs";
import { phoneVerificationStatus, recordSmsOrder, publicSmsSummary } from "./sms-orders.mjs";
import { readPhoneEvidence, writePhoneEvidence } from "./phone-verification-evidence.mjs";
import {
  fetchMailboxOtpCandidates,
  filterMailboxOtpCandidatesByRequestTime,
  validateMailApiUrl,
} from "./mail-otp.mjs";
import { createSmsProvider, publicSmsProviderDefinitions } from "./sms-providers.mjs";
import { DEFAULT_TLS_PROFILE, DirectTlsProfileProbe, proxySupportsSessionRotation } from "./tls-transport.mjs";
import { createProxyPool } from "./proxy-pool.mjs";
import { ordinaryAuthorizationResponse, publicAuthorizationProgress, recordAuthorizationOutput, resetAuthorizationProgress, restoreAuthorizationProgress } from "./authorization-progress.mjs";
import { LOGIN_EXPIRED_MESSAGE, loginSessionExpired } from "./account-login-errors.mjs";

const MAX_ACTIVE_JOBS = 20;
const MAX_BATCH_JOBS = 500;
const MAX_TASK_QUERY_IDS = 10_000;
const MAX_SUB2API_ANOMALY_ITEMS = 10_000;
const MAX_PROXY_RISK_RETRIES = 10;
const MAX_PROXY_CONNECTION_FAILURES = 20;
const PROXY_CONNECTION_RETRY_BASE_MS = Math.max(1, Number(process.env.PROXY_CONNECTION_RETRY_BASE_MS || 1_000));
const PROXY_CONNECTION_RETRY_MAX_MS = 15_000;
const PAGE_SIZE = 20;
const MAX_LOG_CHARS = 80_000;
const JOB_META_FILENAME = "job-meta.json";
const LOGIN_CHECKPOINT_FILENAME = "login-checkpoint.json";
const TOTP_SETUP_RESULT_FILENAME = "totp-setup-result.json";
const PASSWORD_ADD_RESULT_FILENAME = "password-add-result.json";
const MAIL_POLL_INTERVAL_MS = 2_500;
const MAIL_POLL_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_SMS_NUMBER_MAX_ATTEMPTS = 3;
const MAX_SMS_NUMBER_MAX_ATTEMPTS = 20;
const DEFAULT_SMS_NUMBER_RETRY_INTERVAL_MS = 5_000;
const MAX_SMS_NUMBER_RETRY_INTERVAL_MS = 10 * 60_000;
const MAX_MAIL_REQUEST_BODY_BYTES = 64 * 1024;
const MAX_MAIL_REQUEST_HEADERS = 64;
const FORBIDDEN_MAIL_REQUEST_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const SMS_POLL_INTERVAL_MS = Number(process.env.SMS_POLL_INTERVAL_MS || process.env.LUBAN_SMS_POLL_INTERVAL_MS || 3_000);
const SMS_POLL_TIMEOUT_MS = Number(process.env.SMS_POLL_TIMEOUT_MS || process.env.LUBAN_SMS_POLL_TIMEOUT_MS || 10 * 60_000);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(__dirname, "..");
const WORKSPACE_ROOT = TOOL_ROOT;
export async function createConsoleWorkspace(options) {
const proxyPool = options.proxyPool || createProxyPool();
const assignedProxy = Symbol("assignedProxy");
function proxySelection(body) {
  const selection = proxyPool.normalizeSelection(body);
  if (selection?.mode === "pool") throw httpError(400, "请在工作区配置中设置账号代理池");
  return selection;
}
function hasProxyUpdate(body) { return proxySelection(body) !== null; }
function selectJobProxy(body) {
  if (body[assignedProxy]) return body[assignedProxy];
  const selection = proxySelection(body);
  return selection ? { proxyUrl: proxyPool.resolve(selection) || null, proxySource: selection.mode === "workspace" ? "workspace" : "fixed" } : null;
}
async function batchProxyOptions(body, selected, eligible = () => true, preserveCheckpoint = () => false) {
  proxySelection(body); // Validate the whole request before advancing any cursor.
  const keep = await Promise.all(selected.map((job) => body.useProxyPool === true && preserveCheckpoint(job) ? fileExists(job.checkpointPath) : false));
  return selected.map((job, index) => eligible(job) && !keep[index] ? { ...body, [assignedProxy]: selectJobProxy(body) } : body);
}
async function updateExecutionProxy(job, body, { preserveCheckpoint = false } = {}) {
  if (!hasProxyUpdate(body)) return;
  // Continuing an existing session must keep its exit IP.
  if (preserveCheckpoint && proxySelection(body)?.mode === "workspace" && await fileExists(job.checkpointPath)) return;
  await reloadMissingJobCredentials(job);
  const selection = selectJobProxy(body);
  job.proxyUrl = selection.proxyUrl;
  job.proxySource = selection.proxySource;
  job.hasProxyCredential = Boolean(job.proxyUrl);
  await saveStoredLoginCredentials(job.email, job);
}
const smsPool = options.smsPool || null;
const smsProviderAllowed = (providerId) => typeof options.smsProviderAllowed !== "function" || options.smsProviderAllowed(providerId) === true;
function assertSmsProviderAllowed(providerId) {
  if (!smsProviderAllowed(providerId)) throw Object.assign(httpError(403, "当前 CDK 未开通此接码方式，请联系管理员配置"), { code: "SMS_PROVIDER_FORBIDDEN" });
}
const visibleSmsProviderDefinitions = () => [...publicSmsProviderDefinitions(), ...(smsPool ? [{ id: "pool", name: "接码池", description: "自动获取可用号码，验证成功后扣次", fields: [] }] : [])].filter((provider) => smsProviderAllowed(provider.id));
const smsFeatures = () => { const smsProviders = visibleSmsProviderDefinitions(); return { smsProviders, allowedSmsProviders: smsProviders.map((provider) => provider.id) }; };
const PROTOCOL_SCRIPT = path.resolve(options.protocolScript || process.env.ONBOARDING_PROTOCOL_SCRIPT || path.join(__dirname, "protocol-login.mjs"));
const SUB2API_MONITOR_INTERVAL_MS = readDurationEnv("SUB2API_MONITOR_INTERVAL_MS", 5 * 60_000, 1_000);
const SUB2API_AUTO_REPAIR_COOLDOWN_MS = readDurationEnv("SUB2API_AUTO_REPAIR_COOLDOWN_MS", 5 * 60_000, 0);
const OUTPUT_ROOT = path.resolve(
  options.root,
);
const baseCredentialStore = createCredentialStore({ windowsRoot: path.join(OUTPUT_ROOT, ".credentials"), macRoot: path.join(OUTPUT_ROOT, ".credentials"), vault: options.credentialVault });
const legacyCredentialStore = createCredentialStore();
const credentialPrefix = `cdk:${options.namespace}:${options.cdkId}:`;
const credentialStore = {
  save: (email, credentials) => baseCredentialStore.save(`${credentialPrefix}${email}`, credentials),
  async delete(email) {
    await baseCredentialStore.delete(`${credentialPrefix}${email}`);
    if (options.legacyEmails?.has(email.toLowerCase())) options.markLegacyUsed?.(email);
  },
  async load(email) {
    const saved = await baseCredentialStore.load(`${credentialPrefix}${email}`);
    if (saved.password || saved.totpSecret || saved.proxyUrl || !options.legacyEmails?.has(email.toLowerCase()) || options.legacyUsed?.(email)) return saved;
    const legacy = await legacyCredentialStore.load(email);
    if (legacy.password || legacy.totpSecret || legacy.proxyUrl) { await baseCredentialStore.save(`${credentialPrefix}${email}`, legacy); options.markLegacyUsed?.(email); }
    return legacy;
  },
};
const consoleToken = crypto.randomBytes(24).toString("base64url");
const jobs = new Map();
const credentialLoads = new Map();
const customSmsPoolPositions = new Map();
const emailJobLocks = new Map();
let mfaWorkspace = null;
let rebindWorkspace = null;
let offerWorkspace = null;
let teamWorkspace = null;
let outputSyncPromise = null;
let lastOutputSyncAt = 0;
let shuttingDown = false;
let queueSchedulingPaused = true;
let shutdownPromise = null;
let sub2ApiMonitorConfig = null;
let sub2ApiMonitorTimer = null;
let sub2ApiMonitorPromise = null;
let mailRequestConfig = { method: "GET", url: null, headers: {} };
const sub2ApiRequestControllers = new Set();
const sub2ApiRequestPromises = new Set();
const sub2ApiAutoRepairPromises = new Set();
const sub2ApiLocalBindings = new Map();
const sub2ApiLocalSnapshots = new Map();
const sub2ApiUploadPreviews = new Map();
const sub2ApiPushPromises = new Set();
const sub2ApiUploadPreviewTtlMs = Number.isFinite(options.sub2ApiUploadPreviewTtlMs)
  ? Math.max(0, options.sub2ApiUploadPreviewTtlMs) : 5 * 60_000;
const sub2ApiLinker = createSub2ApiLinker({
  request(config, endpoint, requestOptions = {}) {
    if (!["GET", "HEAD"].includes(String(requestOptions.method || "GET").toUpperCase()) && (shuttingDown || !options.isEnabled())) {
      throw Object.assign(httpError(409, "工作区已暂停，已停止后续推送"), { code: "SUB2API_REQUEST_FAILED" });
    }
    return requestSub2Api(config, endpoint, requestOptions);
  },
  ownerId: options.cdkId,
  getBindings: getSub2ApiRemoteBindings,
  bindRemote: bindSub2ApiRemote,
});
const directTlsProfileProbe = new DirectTlsProfileProbe({
  explicitProfile: process.env.TOSUB2_TLS_PROFILE,
  validationUrl: `${String(process.env.CHATGPT_BASE || "https://chatgpt.com").replace(/\/$/, "")}/`,
});
const sub2ApiMonitorState = {
  running: false,
  lastCheckAt: null,
  nextCheckAt: null,
  lastError: null,
  lastResult: null,
  anomalies: null,
};

await fs.mkdir(OUTPUT_ROOT, { recursive: true, mode: 0o700 });
await loadSub2ApiMonitorConfiguration();
await syncCompletedOutputs(true);
await recoverSmsPoolJobs();
const mfaCredentialStore = createCredentialStore({
  windowsRoot: path.join(OUTPUT_ROOT, "mfa", "credentials"),
  macRoot: path.join(OUTPUT_ROOT, "mfa", "credentials"),
  vault: options.credentialVault,
});
const mfaCredentialPrefix = `mfa:${crypto.createHash("sha256").update(OUTPUT_ROOT).digest("hex")}:`;
mfaWorkspace = await createMfaWorkspace({
  proxyPool,
  mailRequest: () => mailRequestConfig,
  root: OUTPUT_ROOT,
  deferCredentialRecovery: true,
  protocolScript: PROTOCOL_SCRIPT,
  credentialStore: {
    save: (email, credentials) => mfaCredentialStore.save(`${mfaCredentialPrefix}${email}`, credentials),
    load: (email) => mfaCredentialStore.load(`${mfaCredentialPrefix}${email}`),
  },
  isAccountBusy: (email) => Boolean(rebindWorkspace?.isBusy(email) || offerWorkspace?.isBusy(email) || teamWorkspace?.isBusy(email)) || emailJobLocks.has(email.toLowerCase())
    || [...jobs.values()].some((job) => job.email.toLowerCase() === email.toLowerCase() && isActive(job.status)),
  onSuccess: syncMfaCredentials,
  onSyncAuthorization: syncMfaAuthorization,
  resolveAuthorization: async (email) => {
    const job = findJobByEmail(email);
    if (!job) return null;
    if (isActive(job.status) || job.child || emailJobLocks.has(email.toLowerCase())) throw httpError(409, "账号正在执行其他任务，请稍后重试");
    const stored = await loadStoredLoginCredentials(email);
    return { sessionPath: path.join(path.dirname(job.outputPath), ACCOUNT_SESSION_FILENAME), credentials: {
      password: job.password || stored.password || "", totpSecret: job.totpSecret || stored.totpSecret || "", proxyUrl: job.proxyUrl || stored.proxyUrl || "",
      ...(job.mailApiUrl ? { mailApiUrl: job.mailApiUrl } : {}), ...(job.mailRequestBody ? { mailRequestBody: job.mailRequestBody } : {}),
    } };
  },
  onLogout: async (email) => {
    if (teamWorkspace?.hasAccount(email)) await teamWorkspace.invalidate(email);
    await withEmailJobLock(email, async () => {
      for (const job of [...jobs.values()].filter((item) => item.email.toLowerCase() === email.toLowerCase())) {
        await invalidateMfaSession(path.join(path.dirname(job.outputPath), ACCOUNT_SESSION_FILENAME), email);
        await removePrivateFile(job.checkpointPath);
        job.accountSessionAvailable = false;
        job.loginCheckpointAvailable = false;
        if (!job.resultSaved) {
          job.status = "reauth_required";
          job.prompt = "所有设备已登出，请重新登录后再管理账号";
          job.lastError = null;
        }
        recordJobOperation(job, "logout_all");
        appendJobLog(job, "[mfa] 所有设备已登出，已有登录会话已标记失效。\n");
        touch(job);
        await saveJobMetadata(job);
      }
    });
  },
});
rebindWorkspace = await createEmailRebindWorkspace({
  proxyPool,
  root: OUTPUT_ROOT, vault: options.rebindVault,
  listSources: rebindSources, resolveSource: resolveRebindSource,
  isAccountBusy: (email) => Boolean(offerWorkspace?.isBusy(email) || teamWorkspace?.isBusy(email)) || emailJobLocks.has(email.toLowerCase()) || mfaWorkspace.isBusy(email)
    || [...jobs.values()].some((job) => job.email.toLowerCase() === email.toLowerCase() && (isActive(job.status) || job.child)),
  lookupSync: (item) => findJobByEmail(item.newEmail),
  runStep: createRebindRunner(PROTOCOL_SCRIPT, path.join(OUTPUT_ROOT, "email-rebind", "ipc")),
});
offerWorkspace = await createOfferWorkspace({
  proxyPool,
  root: OUTPUT_ROOT, vault: options.offerVault || options.rebindVault, canUse: options.offerCanUse,
  parseText: (value) => parseBatchEntries(value, mailRequestConfig), normalizeProxy: normalizeProxyUrl,
  resolveSource: async (email) => {
    const source = rebindSources().find((row) => row.email === email);
    if (!source) return null;
    let snapshot;
    try { snapshot = await resolveRebindSource(source.id, email); } catch {}
    const job = findJobByEmail(email);
    const stored = await loadStoredLoginCredentials(email);
    const mfa = mfaWorkspace.list().accounts.find((row) => row.email === email);
    const mfaCredentials = mfa ? await mfaCredentialStore.load(`${mfaCredentialPrefix}${email}`) : {};
    let authorization;
    if (!snapshot?.session && job?.outputPath) { try { const value = JSON.parse(await fs.readFile(job.outputPath, "utf8")); if (value.type === "sub2api-data") authorization = value; } catch {} }
    return { session: snapshot?.session || authorization || null, credentials: { ...stored, ...mfaCredentials, ...snapshot?.credentials,
      mailApiUrl: job?.mailApiUrl || "", mailRequestBody: job?.mailRequestBody || "" } };
  },
  isAccountBusy: (email) => emailJobLocks.has(email.toLowerCase()) || mfaWorkspace.isBusy(email) || rebindWorkspace.isBusy(email) || Boolean(teamWorkspace?.isBusy(email))
    || [...jobs.values()].some((job) => job.email.toLowerCase() === email.toLowerCase() && (isActive(job.status) || job.child)),
  mailRequest: () => mailRequestConfig, runAccount: createOfferRunner(PROTOCOL_SCRIPT), requestSchedule: options.requestSchedule,
});
if (options.teamVault || options.rebindVault) teamWorkspace = await createTeamWorkspace({
  root: OUTPUT_ROOT, vault: options.teamVault || options.rebindVault, proxyPool,
  parseText: (value) => parseBatchEntries(value, mailRequestConfig), listSources: rebindSources,
  resolveSource: resolveTeamSource, runLogin: createOfferRunner(PROTOCOL_SCRIPT, { loginOnly: true }),
  clientFactory: options.teamClientFactory,
  isAccountBusy: (email) => emailJobLocks.has(email.toLowerCase()) || mfaWorkspace.isBusy(email) || rebindWorkspace.isBusy(email) || offerWorkspace.isBusy(email)
    || [...jobs.values()].some((job) => job.email.toLowerCase() === email.toLowerCase() && (isActive(job.status) || job.child)),
  canUse: () => options.isEnabled() && (options.teamCanUse?.() ?? true), requestSchedule: options.requestSchedule, mailRequest: () => mailRequestConfig,
  canImport: () => options.teamCanUse?.() ?? options.isEnabled(),
});
scheduleQueuedJobs();
scheduleSub2ApiMonitor();

async function handleApi(req, res, requestUrl) {
  if (req.method === "GET" && requestUrl.pathname === "/api/bootstrap") {
    sendJson(res, 200, {
      token: consoleToken,
      features: {
        retry: true,
        regenerate: true,
        phoneContext: true,
        batchDownload: true,
        bulkActions: true,
        batchPhoneBinding: true,
        pagination: true,
        uniqueEmail: true,
        ...smsFeatures(),
        ...(smsPool && smsProviderAllowed("pool") ? { smsPool: await smsPool.summary() } : {}),
        queue: true,
        sourceExport: true,
        atExport: true,
        cancelAll: true,
        sub2apiUpload: true,
        sub2apiMonitor: true,
        tlsFingerprint: true,
        totpSetup: true,
        mfaChange: true,
        emailRebind: true,
        offerCheck: true,
        teamManagement: Boolean(teamWorkspace) && (options.teamCanUse?.() ?? true),
        passwordAdd: true,
        forceRelogin: true,
      },
    });
    return;
  }

  if (req.headers["x-console-token"] !== consoleToken) {
    sendJson(res, 403, { error: "Invalid console token" });
    return;
  }

  if (requestUrl.pathname.startsWith("/api/mfa/")) {
    await handleMfaApi(req, res, requestUrl);
    return;
  }
  if (requestUrl.pathname.startsWith("/api/rebind/")) { await handleRebindApi(req, res, requestUrl); return; }
  if (requestUrl.pathname.startsWith("/api/offers/")) { await handleOfferApi(req, res, requestUrl); return; }
  if (requestUrl.pathname.startsWith("/api/teams/")) { await handleTeamApi(req, res, requestUrl); return; }

  if (req.method === "GET" && requestUrl.pathname === "/api/jobs") {
    const requestedPage = Math.max(1, Number.parseInt(requestUrl.searchParams.get("page") || "1", 10) || 1);
    await sendJobsPage(res, requestedPage, null, Object.fromEntries(requestUrl.searchParams));
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/query") {
    const body = await readJson(req);
    const requestedPage = Math.max(1, Number.parseInt(body.page || "1", 10) || 1);
    await sendJobsPage(res, requestedPage, Object.hasOwn(body, "emails") ? normalizeEmailFilter(body.emails) : null, body,
      Object.hasOwn(body, "ids") ? normalizeTaskIds(body.ids) : null);
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/mail-request-config") {
    const body = await readJson(req);
    mailRequestConfig = normalizeMailRequestConfig(body.config);
    sendJson(res, 200, {
      config: {
        method: mailRequestConfig.method,
        urlConfigured: Boolean(mailRequestConfig.url),
        headerCount: Object.keys(mailRequestConfig.headers).length,
      },
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs") {
    const body = await readJson(req);
    const email = String(body.email || "").trim();
    if (!isEmail(email)) {
      sendJson(res, 400, { error: "Please enter a valid email address" });
      return;
    }
    const hasCredentialUpdate = ["password", "mailApiUrl", "mailRequestBody", "totpSecret"].some((key) => Object.hasOwn(body, key));
    const credentials = normalizeLoginCredentials(body);
    const hasProxyChange = hasProxyUpdate(body);
    const hasPhoneBindingUpdate = Object.hasOwn(body, "phoneBindingEnabled") || Object.hasOwn(body, "phoneBindingMode");
    const phoneOptions = normalizePhoneOptions(body, req.actorId);
    const { phoneBindingEnabled } = phoneOptions;
    const result = await withEmailJobLock(email, async () => {
      const existing = findJobByEmail(email);
      const selectedProxy = selectJobProxy(body);
      const proxyUrl = selectedProxy?.proxyUrl ?? null;
      const proxySource = selectedProxy?.proxySource || "fixed";
      if (existing) {
        if (hasCredentialUpdate || hasPhoneBindingUpdate) await updateJobCredentials(existing, hasCredentialUpdate ? credentials : { preserveExistingCredentials: true }, { proxyUrl, proxySource, hasProxyUpdate: hasProxyChange, ...(hasPhoneBindingUpdate ? phoneOptions : {}) });
        if (hasPhoneBindingUpdate) await savePhoneOptions(existing, phoneOptions);
        else if (hasProxyChange) await updateJobProxy(existing, proxyUrl, proxySource);
        return { job: existing, created: false, updated: hasCredentialUpdate || hasProxyChange || hasPhoneBindingUpdate };
      }
      return { job: await startJob(email, credentials, proxyUrl, phoneBindingEnabled, phoneOptions, { proxySource }), created: true, updated: false };
    });
    sendJson(res, result.created ? 201 : 200, { ...result, job: publicJob(result.job) });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/batch") {
    const body = await readJson(req);
    const entries = parseBatchEntries(body.text, mailRequestConfig);
    const phoneOptions = normalizePhoneOptions(body, req.actorId);
    const { phoneBindingEnabled } = phoneOptions;
    const proxyOptions = await batchProxyOptions(body, entries);
    const settled = await Promise.allSettled(entries.map((entry, index) => withEmailJobLock(entry.email, async () => {
      const selectedProxy = selectJobProxy(proxyOptions[index]);
      const proxyUrl = selectedProxy?.proxyUrl ?? null;
      const proxySource = selectedProxy?.proxySource || "fixed";
      const existing = findJobByEmail(entry.email);
      if (existing) {
        const hasPolicy = Object.hasOwn(body, "phoneBindingEnabled") || Object.hasOwn(body, "phoneBindingMode");
        await updateJobCredentials(existing, entry, { proxyUrl, proxySource, hasProxyUpdate: true, ...(hasPolicy ? phoneOptions : {}) });
        if (hasPolicy) await savePhoneOptions(existing, phoneOptions);
        return { job: existing, updated: true };
      }
      return { job: await startJob(entry.email, entry, proxyUrl, phoneBindingEnabled, phoneOptions, { proxySource }), updated: false };
    })));
    const rejection = settled.find((item) => item.status === "rejected");
    if (rejection) throw rejection.reason;
    const results = settled.map((item) => item.value);
    sendJson(res, 201, {
      jobs: results.map((item) => publicJob(item.job)),
      created: results.filter((item) => !item.updated).length,
      updated: results.filter((item) => item.updated).length,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/download-batch") {
    const body = await readJson(req);
    await downloadBatchResult(res, body.ids);
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/export-source") {
    const body = await readJson(req);
    await exportSourceAccounts(res, body.ids);
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/export-at") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    sendJson(res, 200, await exportAccountAccessTokens(selected));
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/delete-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const emails = [...new Set(selected.map((job) => job.email.toLowerCase()))];
    await Promise.all(emails.map((email) => withEmailJobLock(email, () => deleteJobsByEmail(email))));
    sendJson(res, 200, { deleted: emails.length });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/reauthorize-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const unsupported = selected.find(
      (job) => !["completed", "failed", "canceled", "reauth_required", "resume_available", "phone_skipped", "login_ready"].includes(job.status),
    );
    if (unsupported) throw httpError(409, `${unsupported.email} 当前仍在进行中，不能重新授权`);
    const proxyOptions = await batchProxyOptions(body, selected, () => true, (job) => job.status !== "completed");
    await Promise.all(selected.map((job, index) => withEmailJobLock(job.email, async () => {
      captureSmsPoolActor(job, req.actorId);
      if (job.status === "completed") await regenerateJob(job, proxyOptions[index]);
      else await retryJob(job, proxyOptions[index]);
    })));
    sendJson(res, 200, { jobs: selected.map(publicJob), started: selected.length });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/start-phone-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const setup = validatedSmsSetup(body.smsProvider);
    const outcomes = await Promise.all(selected.map((job) => withEmailJobLock(job.email, async () => {
      if (!canStartPhoneBinding(job)) return { skipped: true };
      try {
        await startPhoneBinding(job, setup, req.actorId);
        return { job };
      } catch (error) {
        return { failure: { id: job.id, email: job.email, error: safeSmsProviderError(error, setup.config?.apiKey) } };
      }
    })));
    const started = outcomes.filter((item) => item.job).map((item) => item.job);
    const failures = outcomes.filter((item) => item.failure).map((item) => item.failure);
    if (!started.length && !failures.length) throw httpError(409, "选中的任务当前都不能开始接码");
    sendJson(res, 200, {
      jobs: started.map(publicJob), started: started.length,
      skipped: outcomes.filter((item) => item.skipped).length,
      failed: failures.length, failures,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/relogin-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const proxyOptions = await batchProxyOptions(body, selected, canForceRelogin);
    const started = await Promise.all(selected.map((job, index) => withEmailJobLock(job.email, async () => {
      if (!canForceRelogin(job)) return null;
      captureSmsPoolActor(job, req.actorId);
      await forceReloginJob(job, proxyOptions[index]);
      return job;
    })));
    const eligible = started.filter(Boolean);
    if (!eligible.length) throw httpError(409, "选中的账号当前都不能重新登录");
    sendJson(res, 200, {
      jobs: eligible.map(publicJob),
      started: eligible.length,
      skipped: selected.length - eligible.length,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/change-mfa-batch") {
    if (shuttingDown) throw httpError(503, "服务正在关闭，请稍后重试");
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    if (selected.some((job) => !canChangeMfa(job))) throw httpError(409, "部分账号正在执行其他操作或未保存登录会话，请重新选择");
    const result = await mfaWorkspace.startBatchFromAuthorization(selected.map((job) => job.email), { concurrency: body.concurrency });
    sendJson(res, 200, result);
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/logout-devices-batch") {
    if (shuttingDown) throw httpError(503, "服务正在关闭，请稍后重试");
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    if (selected.some((job) => !canLogoutDevices(job))) throw httpError(409, "部分账号正在执行其他操作或未保存登录会话，请重新选择");
    const result = await mfaWorkspace.logoutFromAuthorization(selected.map((job) => job.email), { concurrency: body.concurrency });
    sendJson(res, 200, result);
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/setup-2fa-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const proxyOptions = await batchProxyOptions(body, selected, canSetupTotp, (job) => !job.resultSaved);
    const started = await Promise.all(selected.map((job, index) => withEmailJobLock(job.email, async () => {
      if (!canSetupTotp(job)) return null;
      await startTotpSetup(job, proxyOptions[index]);
      return job;
    })));
    const eligible = started.filter(Boolean);
    if (!eligible.length) throw httpError(409, "选中的账号都不能设置 2FA");
    sendJson(res, 200, {
      jobs: eligible.map(publicJob),
      started: eligible.length,
      skipped: selected.length - eligible.length,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/add-password-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const proxyOptions = await batchProxyOptions(body, selected, canAddPassword, (job) => !job.resultSaved);
    const started = await Promise.all(selected.map((job, index) => withEmailJobLock(job.email, async () => {
      if (!canAddPassword(job)) return null;
      await startPasswordAdd(job, proxyOptions[index]);
      return job;
    })));
    const eligible = started.filter(Boolean);
    if (!eligible.length) throw httpError(409, "选中的账号当前都不能添加密码");
    sendJson(res, 200, {
      jobs: eligible.map(publicJob),
      started: eligible.length,
      skipped: selected.length - eligible.length,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/cancel-all") {
    const canceled = await cancelAllJobs();
    sendJson(res, 200, { canceled });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/groups") {
    const body = await readJson(req);
    const config = normalizeSub2ApiConfig(body.config);
    const payload = await requestSub2Api(config, "/api/v1/admin/groups/all?platform=openai");
    const groups = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
    sendJson(res, 200, {
      groups: groups
        .filter((group) => group && Number.isInteger(Number(group.id)))
        .map((group) => ({
          id: Number(group.id),
          name: String(group.name || `号池 ${group.id}`),
          status: String(group.status || "active"),
        })),
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/options") {
    const body = await readJson(req);
    const config = normalizeSub2ApiConfig(body.config);
    const [groupPayload, proxyPayload] = await Promise.all([
      requestSub2Api(config, "/api/v1/admin/groups/all?platform=openai"),
      requestSub2Api(config, "/api/v1/admin/proxies/all"),
    ]);
    const groups = Array.isArray(groupPayload) ? groupPayload : Array.isArray(groupPayload?.data) ? groupPayload.data : [];
    const proxies = Array.isArray(proxyPayload) ? proxyPayload : Array.isArray(proxyPayload?.data) ? proxyPayload.data : [];
    sendJson(res, 200, {
      groups: groups
        .filter((group) => group && Number.isInteger(Number(group.id)))
        .map((group) => ({ id: Number(group.id), name: String(group.name || `号池 ${group.id}`), status: String(group.status || "active") })),
      proxies: proxies
        .filter((proxy) => proxy && Number.isInteger(Number(proxy.id)))
        .map((proxy) => ({
          id: Number(proxy.id),
          name: String(proxy.name || `代理 ${proxy.id}`),
          protocol: String(proxy.protocol || ""),
          host: String(proxy.host || ""),
          port: Number(proxy.port || 0),
          ipAddress: String(proxy.ip_address || ""),
          status: String(proxy.status || "active"),
        })),
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/export-preview") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const payload = await buildSub2ApiUploadPayload(selected);
    sendJson(res, 200, publicExportReport(payload));
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/links-cache") {
    const body = await readJson(req);
    const config = normalizeSub2ApiConfig(body.config);
    const selected = resolveSelectedJobs(body.ids);
    sendJson(res, 200, { configured: true, items: await cachedSub2ApiLinks(config, selected) });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/links") {
    const body = await readJson(req);
    const config = normalizeSub2ApiConfig(body.config);
    const selected = resolveSelectedJobs(body.ids);
    const records = await Promise.all(selected.map(async (job) => {
      let account = null;
      if (job.resultSaved) {
        try { account = (await readSub2ApiResult(job)).accounts.find((row) => sub2ApiAccountEmail(row) === job.email.toLowerCase()) || null; } catch {}
      }
      return { id: job.id, email: job.email, account };
    }));
    const previous = new Map((await cachedSub2ApiLinks(config, selected)).map((item) => [item.id, item]));
    const response = await sub2ApiLinker.inspect(config, records);
    const checkedAt = response.checkedAt;
    response.items = await Promise.all(response.items.map(async (item) => {
      const saved = previous.get(item.id);
      const snapshot = item.status === "error" && saved?.status === "linked"
        ? { ...saved, refreshError: item.message, refreshErrorAt: checkedAt }
        : { ...item, checkedAt, metadataComplete: true };
      await saveSub2ApiLinkSnapshot(config, item.email, snapshot);
      return { ...snapshot, cached: true };
    }));
    sendJson(res, 200, response);
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/upload-preview") {
    const body = await readJson(req);
    const config = normalizeSub2ApiConfig(body.config);
    const selected = resolveSelectedJobs(body.ids);
    const { payload, records, digest } = await prepareSub2ApiPush(selected, config);
    const preview = await sub2ApiLinker.preview(config, records);
    const previewRows = new Map();
    for (const [index, item] of preview.items.entries()) {
      const targetIds = config.groupIds.length ? config.groupIds : item.action === "create"
        ? records[index].account.group_ids || [] : (item.groups || []).map((group) => group.id);
      const names = new Map((item.groups || []).map((group) => [group.id, group.name]));
      item.targetGroups = targetIds.map((id) => ({ id: Number(id), name: names.get(Number(id)) || `分组 ${id}` }));
      if (!previewRows.has(item.id)) previewRows.set(item.id, []);
      previewRows.get(item.id).push(item);
    }
    const rows = payload.rows.flatMap((row) => row.status === "ready"
      ? previewRows.get(row.id) || []
      : [{ id: row.id, email: row.email, action: row.status === "skipped" ? "skipped" : "blocked", groups: [], message: row.message }]);
    const counts = {
      created: rows.filter((row) => row.action === "create").length,
      updated: rows.filter((row) => row.action === "update").length,
      blocked: rows.filter((row) => row.action === "blocked").length,
      skipped: rows.filter((row) => row.action === "skipped").length,
    };
    const previewToken = crypto.randomBytes(32).toString("hex");
    const expiresAt = Date.now() + sub2ApiUploadPreviewTtlMs;
    for (const [key, stored] of sub2ApiUploadPreviews) if (stored.expiresAt <= Date.now()) sub2ApiUploadPreviews.delete(key);
    while (sub2ApiUploadPreviews.size >= 32) sub2ApiUploadPreviews.delete(sub2ApiUploadPreviews.keys().next().value);
    const canPush = counts.created + counts.updated > 0;
    sub2ApiUploadPreviews.set(previewToken, { digest, ids: selected.map((job) => job.id),
      actorId: req.actorId || null, expiresAt, targets: preview.targets, canPush });
    sendJson(res, 200, { previewToken, expiresAt: new Date(expiresAt).toISOString(), selected: selected.length,
      ...counts, rows, canPush });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/upload") {
    const body = await readJson(req);
    const config = normalizeSub2ApiConfig(body.config);
    const selected = resolveSelectedJobs(body.ids);
    const previewToken = typeof body.previewToken === "string" ? body.previewToken : "";
    const preview = sub2ApiUploadPreviews.get(previewToken);
    if (!preview || preview.expiresAt <= Date.now() || preview.actorId !== (req.actorId || null)) {
      if (preview) sub2ApiUploadPreviews.delete(previewToken);
      throw Object.assign(httpError(409, "推送预检已失效，请重新检查并确认后推送"), { code: "SUB2API_PREVIEW_REQUIRED" });
    }
    const operation = withSub2ApiPushLocks(selected, async () => {
      if (shuttingDown || !options.isEnabled()) throw httpError(409, "工作区当前不可推送，请稍后重新预检");
      const currentSelected = resolveSelectedJobs(body.ids);
      const { payload, records, digest } = await prepareSub2ApiPush(currentSelected, config);
      if (preview.digest !== digest || JSON.stringify(preview.ids) !== JSON.stringify(currentSelected.map((job) => job.id))) {
        sub2ApiUploadPreviews.delete(previewToken);
        throw Object.assign(httpError(409, "所选账号、授权内容或 Sub2API 配置已变化，请重新预检后确认"), { code: "SUB2API_PREVIEW_CHANGED" });
      }
      if (preview.expiresAt <= Date.now()) {
        sub2ApiUploadPreviews.delete(previewToken);
        throw httpError(409, "推送预检已过期，请重新检查并确认");
      }
      if (!preview.canPush) throw httpError(409, "预检没有可推送账号，请处理冲突或失败项后重新检查");
      // Consume before starting asynchronous writes so repeated confirmation cannot submit twice.
      if (!sub2ApiUploadPreviews.delete(previewToken)) throw httpError(409, "该次推送确认已使用，请重新预检");
      const pushed = await sub2ApiLinker.push(config, records, { targets: preview.targets });
      const result = { success: pushed.created + pushed.updated, failed: pushed.failed, unknown: pushed.unknown,
        results: pushed.results.map((row, index) => ({ ...row, ...payload.sources[index] })) };
      await Promise.all(result.results.filter((row) => row.success === true && row.accounts?.length).map(async (row) => {
        row.checkedAt = new Date().toISOString();
        try {
          await saveSub2ApiLinkSnapshot(config, row.email, { status: "linked", message: "已关联", accounts: row.accounts,
            checkedAt: row.checkedAt, metadataComplete: true });
        } catch {
          row.snapshotSaved = false;
          row.message += "；关联详情未能保存，请手动更新关联结果";
        }
      }));

      sendJson(res, 200, {
        ...publicExportReport(payload),
        uploaded: result.success,
        created: pushed.created,
        updated: pushed.updated,
        linked: result.success,
        failed: payload.errors.length + result.failed,
        unknown: result.unknown,
        groupIds: config.groupIds,
        result,
      });
    });
    sub2ApiPushPromises.add(operation);
    try { await operation; } finally { sub2ApiPushPromises.delete(operation); }
    return;
  }

  if (req.method === "GET" && requestUrl.pathname === "/api/sub2api/monitor") {
    sendJson(res, 200, publicSub2ApiMonitorState());
    return;
  }

  if (req.method === "GET" && requestUrl.pathname === "/api/sub2api/monitor/anomalies") {
    sendJson(res, 200, await currentSub2ApiAnomalyReport());
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/monitor") {
    const body = await readJson(req);
    const previousIdentity = sub2ApiMonitorConfig ? monitorBackendIdentity(sub2ApiMonitorConfig) : null;
    if (body.config || body.enabled) {
      const config = normalizeSub2ApiConfig(body.config);
      const same = sub2ApiMonitorConfig && options.fingerprint(JSON.stringify(normalizeSub2ApiConfig(sub2ApiMonitorConfig))) === options.fingerprint(JSON.stringify(config));
      sub2ApiMonitorConfig = { ...config, enabled: body.enabled === true, configurationId: same ? sub2ApiMonitorConfig.configurationId : crypto.randomUUID() };
    } else if (sub2ApiMonitorConfig) sub2ApiMonitorConfig = { ...sub2ApiMonitorConfig, enabled: false };
    if (!sub2ApiMonitorConfig?.enabled || previousIdentity !== monitorBackendIdentity(sub2ApiMonitorConfig)) for (const controller of sub2ApiRequestControllers) controller.abort();
    sub2ApiMonitorState.lastError = null;
    await persistSub2ApiMonitorConfiguration();
    scheduleSub2ApiMonitor();
    sendJson(res, 200, publicSub2ApiMonitorState());
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/monitor/check") {
    if (!sub2ApiMonitorConfig?.enabled) throw httpError(409, "请先启用 Sub2API 号池监控");
    const result = await runSub2ApiMonitor("manual");
    sendJson(res, 200, { ...publicSub2ApiMonitorState(), result });
    return;
  }

  const providerOptionsMatch = /^\/api\/sms-providers\/([a-z0-9_-]+)\/options$/.exec(requestUrl.pathname);
  if (req.method === "POST" && providerOptionsMatch) {
    const body = await readJson(req);
    assertSmsProviderAllowed(providerOptionsMatch[1]);
    let smsClient;
    try {
      smsClient = createSmsProvider(providerOptionsMatch[1], body.config, {
        lubanApiBase: process.env.LUBAN_SMS_API_BASE,
        smsBowerApiBase: process.env.SMSBOWER_API_BASE,
        heroSmsApiBase: process.env.HERO_SMS_API_BASE,
        daxiguaSmsApiBase: process.env.DAXIGUA_SMS_API_BASE,
      });
      if (!smsClient.listNumberOptions) throw httpError(400, "该接码平台不支持价格查询");
      const options = await smsClient.listNumberOptions();
      sendJson(res, 200, { providerId: smsClient.id, options });
    } catch (error) {
      if (error?.status) throw error;
      throw httpError(502, safeSmsProviderError(error, body.config?.apiKey));
    }
    return;
  }

  const match = /^\/api\/jobs\/([a-f0-9-]+)(?:\/(input|cancel|retry|regenerate|relogin|setup-2fa|change-mfa|logout-devices|add-password|account-insights|logs|download|start-phone|sms-number|luban-number))?$/.exec(requestUrl.pathname);
  if (!match) {
    sendJson(res, 404, { error: "Not found" });
    return;
  }

  const job = jobs.get(match[1]);
  if (!job) {
    sendJson(res, 404, { error: "Login flow not found" });
    return;
  }

  const action = match[2];
  if (req.method === "POST" && action === "logout-devices") {
    if (shuttingDown) throw httpError(503, "服务正在关闭，请稍后重试");
    if (!canLogoutDevices(job)) throw httpError(409, "请等待当前操作结束，并确认账号已保存登录会话后再登出设备");
    const result = await mfaWorkspace.logoutFromAuthorization([job.email]);
    sendJson(res, 200, result);
    return;
  }
  if (req.method === "POST" && action === "change-mfa") {
    if (shuttingDown) throw httpError(503, "服务正在关闭，请稍后重试");
    if (!canChangeMfa(job)) throw httpError(409, "请等待账号当前操作结束后再修改 MFA");
    const result = await mfaWorkspace.startFromAuthorization(job.email);
    sendJson(res, 200, result);
    return;
  }
  if (req.method === "POST" && action === "start-phone") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, async () => {
      const setup = validatedSmsSetup(body.smsProvider);
      await startPhoneBinding(job, setup, req.actorId);
    });
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "account-insights") {
    await withEmailJobLock(job.email, async () => {
      assertMfaIdle(job.email);
      if (!canCheckAccountInsights(job)) throw httpError(409, "请等待授权或登录会话检测完成后再检测额度");
      job.accountInsightsReturnStatus = job.status;
      job.accountInsightsReturnPrompt = job.prompt;
      job.accountInsightsError = null;
      job.accountInsightsStartedAt = new Date().toISOString();
      job.parserTail = "";
      recordJobOperation(job, "check_account_insights");
      appendJobLog(job, "[account-insights] 使用现有授权或已验证会话和账号代理检测，无需接码或重新登录。\n");
      enqueueJob(job, "account_insights", "正在检测额度和订阅信息");
    });
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "GET" && action === "logs") {
    sendJson(res, 200, { id: job.id, logs: job.logs });
    return;
  }
  if (req.method === "GET" && action === "download") {
    await downloadResult(res, job);
    return;
  }
  if (req.method === "POST" && ["sms-number", "luban-number"].includes(action)) {
    const body = await readJson(req);
    const providerId = action === "luban-number" ? "luban" : body.providerId;
    const config = action === "luban-number"
      ? { apiKey: body.apiKey, serviceId: body.serviceId }
      : body.config;
    await withEmailJobLock(job.email, () => { captureSmsPoolActor(job, req.actorId); return acquireSmsNumber(job, providerId, config); });
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "cancel") {
    await withEmailJobLock(job.email, () => cancelJob(job));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "retry") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => { captureSmsPoolActor(job, req.actorId); return retryJob(job, body); });
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "regenerate") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => { captureSmsPoolActor(job, req.actorId); return regenerateJob(job, body); });
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "relogin") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => { captureSmsPoolActor(job, req.actorId); return forceReloginJob(job, body); });
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "setup-2fa") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => startTotpSetup(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "add-password") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => startPasswordAdd(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "input") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => submitJobInput(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }

  sendJson(res, 405, { error: "Method not allowed" });
}

async function sendJobsPage(res, requestedPage, emailFilter = null, filters = {}, taskIds = null) {
  const query = normalizeTaskQuery(filters);
  await syncCompletedOutputs();
  await refreshSmsPoolStates();
  const allJobs = listUniqueJobs();
  const emailSet = emailFilter?.length ? new Set(emailFilter) : null;
  const idSet = taskIds === null ? null : new Set(taskIds);
  const visibleJobs = allJobs.filter((job) => (idSet === null || idSet.has(job.id)) && (!emailSet || emailSet.has(job.email.toLowerCase())) && matchesTaskQuery(job, query));
  const total = visibleJobs.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(requestedPage, totalPages);
  const start = (page - 1) * PAGE_SIZE;
  sendJson(res, 200, {
    features: smsFeatures(),
    jobs: visibleJobs.slice(start, start + PAGE_SIZE).map(publicJob),
    selection: visibleJobs.map(publicSelectionJob),
    pagination: { page, pageSize: PAGE_SIZE, total, totalPages, totalAll: allJobs.length },
    filter: { active: Boolean(idSet !== null || emailSet || query.search || query.status !== "all" || query.phoneBinding !== "all" || query.start !== null), requested: taskIds?.length ?? emailFilter?.length ?? 0, matched: total },
    stats: {
      ...summarizeTasks(allJobs, query),
      active: allJobs.filter(occupiesActiveSlot).length,
      queued: allJobs.filter((job) => job.status === "queued").length,
      completed: allJobs.filter((job) => job.status === "completed").length,
    },
  });
}

function normalizeTaskIds(value) {
  if (!Array.isArray(value)) throw httpError(400, "任务筛选必须是任务 ID 数组");
  if (value.length > MAX_TASK_QUERY_IDS) throw httpError(422, `一次最多筛选 ${MAX_TASK_QUERY_IDS} 个任务`);
  if (value.some((id) => typeof id !== "string" || !id.trim() || id.length > 200)) throw httpError(400, "任务筛选 ID 格式不正确");
  return [...new Set(value.map((id) => id.trim()))];
}

function normalizeEmailFilter(value) {
  if (!Array.isArray(value) || value.length === 0) throw httpError(400, "请至少输入一个筛选邮箱");
  if (value.length > MAX_BATCH_JOBS) throw httpError(400, `一次最多筛选 ${MAX_BATCH_JOBS} 个邮箱`);
  const unique = new Set();
  value.forEach((item, index) => {
    const email = String(item || "").trim().toLowerCase();
    if (!isEmail(email)) throw httpError(400, `第 ${index + 1} 个筛选邮箱格式错误`);
    unique.add(email);
  });
  return [...unique];
}

async function handleMfaApi(req, res, requestUrl) {
  res.setHeader("cache-control", "no-store");
  const action = requestUrl.pathname.slice("/api/mfa/".length);
  if (req.method === "GET" && action === "accounts") {
    sendJson(res, 200, mfaWorkspace.list());
    return;
  }
  if (req.method === "GET" && action === "history") {
    sendJson(res, 200, mfaWorkspace.history());
    return;
  }
  const logsMatch = /^accounts\/([a-zA-Z0-9_-]{1,100})\/logs$/.exec(action);
  if (req.method === "GET" && logsMatch) {
    sendJson(res, 200, await mfaWorkspace.logs(logsMatch[1]));
    return;
  }
  if (req.method !== "POST") throw httpError(404, "MFA 接口不存在");
  if (shuttingDown) throw httpError(503, "服务正在关闭，请稍后重试");
  const body = await readJson(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "请求内容必须是 JSON 对象");
  if (action === "preview") sendJson(res, 200, mfaWorkspace.preview(body.text));
  else if (action === "import") sendJson(res, 200, await mfaWorkspace.importAccounts(body.text));
  else if (action === "sync-authorization") {
    const result = await mfaWorkspace.syncToAuthorization({ ids: body.ids });
    scheduleQueuedJobs();
    sendJson(res, 200, result);
  }
  else if (action === "start" || action === "logout-all") {
    sendJson(res, 200, await mfaWorkspace[action === "start" ? "start" : "logoutAll"]({
      ...body,
      ...(Object.hasOwn(body, "proxyUrl") ? { proxyUrl: normalizeProxyUrl(body.proxyUrl) || "" } : {}),
    }));
  } else if (action === "cancel") sendJson(res, 200, await mfaWorkspace.cancel(body.ids));
  else if (action === "export") {
    const result = await mfaWorkspace.exportAccounts(body);
    const payload = Buffer.isBuffer(result.body) ? result.body : Buffer.from(result.body, "utf8");
    res.writeHead(200, {
      "content-type": result.contentType,
      "content-disposition": `attachment; filename="${result.filename}"`,
      "content-length": payload.length,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(payload);
  } else throw httpError(404, "MFA 接口不存在");
}

function assertMfaIdle(email) {
  if (teamWorkspace?.isBusy(email)) throw httpError(409, "该账号正在执行团队管理任务，请稍后重试");
  if (offerWorkspace?.isBusy(email)) throw httpError(409, "该账号正在进行优惠检测，请先结束当前检测");
  if (rebindWorkspace?.isBusy(email)) throw httpError(409, "该账号正在进行邮箱换绑，请先完成或停止当前任务");
  if (mfaWorkspace?.isBusy(email)) throw httpError(409, "该账号正在进行 MFA 修改，请等待当前操作结束");
}

async function handleOfferApi(req, res, url) {
  res.setHeader("cache-control", "no-store");
  const route = url.pathname.slice("/api/offers/".length);
  if (route === "access" && req.method === "GET") { sendJson(res, 200, offerWorkspace.access()); return; }
  if (route === "batches" && req.method === "GET") { sendJson(res, 200, offerWorkspace.list()); return; }
  if (req.method !== "POST") throw httpError(404, "优惠检测接口不存在");
  const body = await readJson(req);
  if (route === "preview") { sendJson(res, 200, offerWorkspace.preview(body)); return; }
  if (route === "start") { sendJson(res, 200, await offerWorkspace.start(body)); return; }
  const match = /^([a-f0-9-]{36})\/(query|export|retry|stop|recheck|input)$/.exec(route);
  if (!match) throw httpError(404, "优惠检测接口不存在");
  const [, id, operation] = match;
  const result = operation === "query" ? offerWorkspace.query(id, body)
    : operation === "export" ? offerWorkspace.exportContent(id, body)
    : operation === "retry" ? await offerWorkspace.retry(id, body)
    : operation === "stop" ? await offerWorkspace.stop(id)
    : operation === "recheck" ? await offerWorkspace.recheck(id, body)
    : offerWorkspace.input(id, body.id, body);
  sendJson(res, 200, result);
}

function rebindSources() {
  const byEmail = new Map();
  for (const job of listUniqueJobs()) byEmail.set(job.email.toLowerCase(), {
    id: `authorization:${job.id}`, email: job.email.toLowerCase(), sources: ["authorization"],
    hasPassword: Boolean(job.password || job.hasPasswordCredential), hasTotpKey: Boolean(job.totpSecret || job.hasTotpCredential),
    busy: Boolean(job.child || isActive(job.status) || emailJobLocks.has(job.email.toLowerCase())),
  });
  for (const account of mfaWorkspace.list().accounts) {
    const existing = byEmail.get(account.email);
    if (existing) { existing.sources.push("mfa"); existing.busy ||= mfaWorkspace.isBusy(account.email); existing.hasPassword ||= account.hasPassword; existing.hasTotpKey ||= account.hasTotpKey; }
    else byEmail.set(account.email, { id: `mfa:${account.id}`, email: account.email, sources: ["mfa"],
      hasPassword: account.hasPassword, hasTotpKey: account.hasTotpKey, busy: mfaWorkspace.isBusy(account.email) });
  }
  return [...byEmail.values()];
}

async function resolveRebindSource(sourceRef, email) {
  const source = rebindSources().find((row) => row.id === sourceRef && row.email === email);
  if (!source || source.busy) throw httpError(409, "原账号不存在或正在执行其他任务");
  const job = findJobByEmail(email);
  const mfa = mfaWorkspace.list().accounts.find((row) => row.email === email);
  const paths = [];
  if (job) paths.push(path.join(path.dirname(job.outputPath), ACCOUNT_SESSION_FILENAME));
  if (mfa) paths.push(path.join(OUTPUT_ROOT, "mfa", `${mfa.id}.session.json`));
  let session; let lastError; let cookies = [];
  for (const target of paths) {
    try { session = await readMfaSession(target, email); const raw = JSON.parse(await fs.readFile(target, "utf8")); if (Array.isArray(raw.cookies)) cookies = raw.cookies; break; }
    catch (failure) { lastError = failure; }
  }
  if (!session) throw lastError || Object.assign(new Error("没有可用登录信息"), { mfaCode: "MFA_SESSION_MISSING" });
  const stored = await loadStoredLoginCredentials(email);
  let mfaCredentials = {};
  if (mfa) mfaCredentials = await mfaCredentialStore.load(`${mfaCredentialPrefix}${email}`);
  if (!cookies.length && job?.checkpointPath) {
    try { const checkpoint = JSON.parse(await fs.readFile(job.checkpointPath, "utf8")); if (checkpoint.email?.toLowerCase() === email && Array.isArray(checkpoint.cookies)) cookies = checkpoint.cookies; } catch {}
  }
  return { session, cookies, credentials: { password: job?.password || stored.password || mfaCredentials.password || "",
    totpSecret: mfaCredentials.totpSecret || job?.totpSecret || stored.totpSecret || "",
    proxyUrl: job?.proxyUrl || stored.proxyUrl || mfaCredentials.proxyUrl || "" } };
}

async function resolveTeamSource(sourceRef, email) {
  const source = rebindSources().find((row) => row.id === sourceRef && row.email === email);
  if (!source) return null;
  if (source.busy) throw httpError(409, "账号正在执行其他任务");
  let snapshot; try { snapshot = await resolveRebindSource(sourceRef, email); } catch {}
  const job = findJobByEmail(email), stored = await loadStoredLoginCredentials(email);
  const mfa = mfaWorkspace.list().accounts.find((row) => row.email === email);
  const mfaCredentials = mfa ? await mfaCredentialStore.load(`${mfaCredentialPrefix}${email}`) : {};
  let session = snapshot?.session || null;
  if (!session && job?.outputPath) {
    try { const data = JSON.parse(await fs.readFile(job.outputPath, "utf8")); if (data.type === "sub2api-data") session = data; } catch {}
  }
  return { session, credentials: { ...stored, ...mfaCredentials, ...snapshot?.credentials,
    mailApiUrl: job?.mailApiUrl || "", mailRequestBody: job?.mailRequestBody || "" } };
}

async function handleTeamApi(req, res, url) {
  if (!teamWorkspace) throw httpError(503, "团队管理存储尚未初始化");
  const route = url.pathname.slice("/api/teams/".length);
  if (req.method === "GET" && route === "sources") { sendJson(res, 200, teamWorkspace.sources()); return; }
  if (req.method === "GET" && route === "state") { sendJson(res, 200, teamWorkspace.query()); return; }
  const transferAccountsMatch = /^([a-zA-Z0-9-]+)\/transfer-accounts$/.exec(route);
  if (req.method === "GET" && transferAccountsMatch) { sendJson(res, 200, teamWorkspace.transferAccounts(transferAccountsMatch[1])); return; }
  if (req.method !== "POST") throw httpError(405, "请求方法不支持");
  const body = await readJson(req), actor = req.actorId || options.cdkId;
  if (route === "query") { sendJson(res, 200, teamWorkspace.query(body)); return; }
  if (route === "import/preview") { sendJson(res, 200, teamWorkspace.preview(body)); return; }
  if (route === "import") { sendJson(res, 200, await teamWorkspace.importAccounts(body, actor)); return; }
  if (route === "sync") { sendJson(res, 200, await teamWorkspace.queue(body, actor)); return; }
  if (route === "delete") { sendJson(res, 200, await teamWorkspace.deleteRecord(body)); return; }
  const accountMatch = /^accounts\/([a-zA-Z0-9-]+)\/(login|input|cancel)$/.exec(route);
  if (accountMatch) {
    const [, id, action] = accountMatch;
    const result = action === "login" ? await teamWorkspace.queue({ ids: [id] }, actor, "login")
      : action === "input" ? teamWorkspace.input(id, body) : await teamWorkspace.cancel(id);
    sendJson(res, 200, result); return;
  }
  const teamMatch = /^([a-zA-Z0-9-]+)\/(query|select-account|transfer-preview|transfer|invite-preview|invite|remove|role|cancel-invite)$/.exec(route);
  if (!teamMatch) throw httpError(404, "团队接口不存在");
  const [, id, action] = teamMatch;
  const result = action === "query" ? teamWorkspace.detail(id, body)
    : action === "select-account" ? await teamWorkspace.selectAccount(id, body.accountId, actor)
    : action === "transfer-preview" ? await teamWorkspace.transferPreview(id, body)
    : action === "transfer" ? await teamWorkspace.transfer(id, body, actor)
    : action === "invite-preview" ? teamWorkspace.invitePreview(id, body)
    : await teamWorkspace.mutate(id, body, actor, action);
  sendJson(res, 200, result);
}

async function handleRebindApi(req, res, url) {
  res.setHeader("cache-control", "no-store");
  const action = url.pathname.slice("/api/rebind/".length);
  if (req.method === "GET" && action === "state") { sendJson(res, 200, rebindWorkspace.list()); return; }
  const logMatch = /^([a-f0-9-]{36})\/logs$/.exec(action);
  if (req.method === "GET" && logMatch) {
    const result = await rebindWorkspace.logs(logMatch[1], { offset: url.searchParams.get("offset") || 0, limit: url.searchParams.get("limit") || 128_000 });
    sendJson(res, 200, result); return;
  }
  if (req.method !== "POST") throw httpError(404, "换绑接口不存在");
  if (shuttingDown) throw httpError(503, "服务正在关闭");
  const body = await readJson(req);
  if (action === "preview") { sendJson(res, 200, rebindWorkspace.preview(body)); return; }
  if (action === "start") { sendJson(res, 200, await rebindWorkspace.start(body)); return; }
  if (action === "stop") { sendJson(res, 200, await rebindWorkspace.cancel(body.ids)); return; }
  if (action === "delete") { sendJson(res, 200, await rebindWorkspace.remove(body.ids)); return; }
  if (action === "sync") { sendJson(res, 200, await importReboundAccounts(body)); return; }
  const match = /^([a-f0-9-]{36})\/(code|manual|resend|retry)$/.exec(action);
  if (!match) throw httpError(404, "换绑接口不存在");
  const [ , id, operation] = match;
  const result = operation === "code" ? await rebindWorkspace.submit(id, body)
    : operation === "manual" ? await rebindWorkspace.manual(id)
    : await rebindWorkspace.retry(id, operation === "resend");
  sendJson(res, 200, { item: result });
}

async function importReboundAccounts(body) {
  const records = rebindWorkspace.importRecords(body.ids);
  const results = [];
  for (const record of records) {
    const existing = findJobByEmail(record.newEmail);
    if (existing) { results.push({ id: record.id, jobId: existing.id, email: record.newEmail, created: false }); continue; }
    const job = await createJobRecord(record.newEmail, { ...record.credentials, mailApiUrl: record.mailboxUrl }, record.credentials.proxyUrl || null, false, { phoneBindingMode: "manual" }, {
      status: "reauth_required", prompt: "邮箱已换绑，请使用新邮箱登录恢复授权", queuedMode: null, queuedAt: null,
      lastOperationType: "email_rebind_import", rebindOriginItemId: record.id, restartRequired: true,
    });
    results.push({ id: record.id, jobId: job.id, email: record.newEmail, created: true });
  }
  return { imported: results.length, created: results.filter((row) => row.created).length, results };
}

async function syncMfaCredentials(email, credentials, session = null) {
  await withEmailJobLock(email, async () => {
    const matching = [...jobs.values()].filter((job) => job.email.toLowerCase() === email.toLowerCase());
    if (!matching.length) return;
    const stored = await loadStoredLoginCredentials(email);
    const next = { ...stored, password: credentials.password || stored.password || "", totpSecret: credentials.totpSecret };
    if (!(await saveStoredLoginCredentials(email, next))) throw httpError(500, "MFA 已修改，账号凭据同步未完成，请重试保存");
    for (const job of matching) {
      if (session) {
        await writeMfaSession(path.join(path.dirname(job.outputPath), ACCOUNT_SESSION_FILENAME), session, email);
        job.accountSessionAvailable = true;
      }
      job.password = next.password;
      job.totpSecret = next.totpSecret;
      job.hasPasswordCredential = Boolean(next.password);
      job.hasTotpCredential = true;
      job.totpKnownEnabled = true;
      job.loginMode = next.password ? "password" : job.loginMode;
      job.totpSetupError = null;
      recordJobOperation(job, "change_mfa");
      appendJobLog(job, "[mfa] MFA 修改成功，登录凭据已同步，可以导出最新账号信息。\n");
      touch(job);
      await saveJobMetadata(job);
    }
  });
}

async function syncMfaAuthorization(email, credentials, sourceSession) {
  return withEmailJobLock(email, async () => {
    if (shuttingDown) throw httpError(409, "服务正在关闭，请稍后重试");
    const session = reusableMfaSession(sourceSession, email);
    const existing = findJobByEmail(email);
    if (existing && (isActive(existing.status) || existing.child)) throw httpError(409, "授权页账号正在执行任务，请结束后重试同步");
    const stored = await loadStoredLoginCredentials(email);
    const next = { password: credentials.password || existing?.password || stored.password || "",
      totpSecret: credentials.totpSecret || "", proxyUrl: credentials.proxyUrl || existing?.proxyUrl || stored.proxyUrl || "" };
    const before = existing ? { ...existing } : null;
    const files = new Map();
    if (existing) {
      await existing.metadataWritePromise;
      for (const filename of [JOB_META_FILENAME, ACCOUNT_SESSION_FILENAME, "sms-provider.json"]) {
        const target = path.join(path.dirname(existing.outputPath), filename);
        files.set(target, await fs.readFile(target).catch((error) => { if (error.code === "ENOENT") return null; throw error; }));
      }
    }
    let job = existing;
    try {
      if (!job) job = await createJobRecord(email, next, next.proxyUrl || null, false, { phoneBindingMode: "manual" }, {
        status: "phone_skipped", prompt: "已从 MFA 同步，待手动接码", queuedMode: null, queuedAt: null,
        lastOperationType: "sync_mfa_authorization",
      });
      await writeMfaSession(path.join(path.dirname(job.outputPath), ACCOUNT_SESSION_FILENAME), session, email);
      if (!(await saveStoredLoginCredentials(email, next))) throw httpError(409, "账号资料保存失败，请重试同步");
      job.password = next.password;
      job.totpSecret = next.totpSecret;
      job.proxyUrl = next.proxyUrl || null;
      job.loginMode = next.password ? "password" : job.loginMode;
      job.hasPasswordCredential = Boolean(next.password);
      job.hasTotpCredential = Boolean(next.totpSecret);
      job.totpKnownEnabled = Boolean(next.totpSecret);
      job.phoneBindingEnabled = false;
      job.phoneBindingMode = "manual";
      job.phoneBindingRequested = false;
      job.accountSessionAvailable = true;
      job.accountInsightsSource = "session";
      job.accountInsightsReturnStatus = job.resultSaved ? job.status : "phone_skipped";
      job.accountInsightsReturnPrompt = job.resultSaved ? job.prompt : "已从 MFA 同步，待手动接码";
      job.accountInsightsError = null;
      job.accountInsightsStartedAt = new Date().toISOString();
      job.lastError = null;
      job.parserTail = "";
      job.status = "queued";
      job.queuedMode = "account_insights";
      job.queuedAt = new Date().toISOString();
      job.queuedStartPrompt = "正在使用已有 MFA 会话检测额度";
      job.prompt = "等待检测额度，不自动登录或接码";
      recordJobOperation(job, "sync_mfa_authorization");
      await writeSmsSetup(job, null);
      await saveJobMetadata(job);
    } catch (error) {
      await job?.metadataWritePromise?.catch(() => {});
      if (existing) {
        for (const key of Object.keys(existing)) if (!Object.hasOwn(before, key)) delete existing[key];
        Object.assign(existing, before);
        for (const [target, content] of files) {
          if (content !== null) await fs.writeFile(target, content, { mode: 0o600 });
          else await fs.rm(target, { force: true });
        }
      } else if (job) {
        jobs.delete(job.id);
        await fs.rm(path.dirname(job.outputPath), { recursive: true, force: true });
      }
      await saveStoredLoginCredentials(email, stored);
      throw error;
    }
    appendJobLog(job, "[mfa] 已同步账号资料和已有会话到未接码列表，仅自动检测额度。\n");
    return { jobId: job.id, created: !existing, message: "已同步到未接码列表，已安排额度检测" };
  });
}

function normalizePhoneBinding(value) {
  if (value !== undefined && typeof value !== "boolean") throw httpError(400, "是否接码必须为开关值");
  return value === true;
}

function validatedSmsSetup(value) {
  if (!value || typeof value !== "object") throw httpError(400, "请先完成接码平台配置");
  assertSmsProviderAllowed(value.id);
  if (value.id === "pool") {
    if (!smsPool) throw httpError(409, "当前接码池不可用");
    const config = value.config || {};
    if (typeof config !== "object" || Array.isArray(config) || Object.keys(config).some(key => !["categoryId", "quotedFee", "feeVersion"].includes(key))) throw httpError(400, "接码池配置由管理员管理");
    if (typeof config.categoryId !== "string" || !/^[a-zA-Z0-9_-]{1,120}$/.test(config.categoryId)) throw httpError(400, "请选择接码池分类");
    if (Object.hasOwn(config, "quotedFee") && (!Number.isSafeInteger(config.quotedFee) || config.quotedFee < 1)) throw httpError(400, "请重新确认接码池扣次");
    if (Object.hasOwn(config, "feeVersion") && (!Number.isSafeInteger(config.feeVersion) || config.feeVersion < 1)) throw httpError(400, "请重新确认接码池分类费率");
    if (!smsPool.summary(config.categoryId).enabled) throw httpError(409, "所选接码分类已停用");
    return { id: "pool", config: { categoryId: config.categoryId, ...(Object.hasOwn(config, "quotedFee") ? { quotedFee: config.quotedFee } : {}), ...(Object.hasOwn(config, "feeVersion") ? { feeVersion: config.feeVersion } : {}) } };
  }
  try {
    const client = createSmsProvider(value.id, value.config, { acquireCustomSmsEntry });
    if (!client) throw new Error("接码平台配置无效");
    normalizeSmsNumberRetryConfig(value.config);
    return { id: client.id, config: value.config };
  } catch (error) { throw httpError(400, safeSmsProviderError(error, value.config?.apiKey)); }
}

async function assertSavedSmsSetupAllowed(job) {
  if (!job.phoneBindingRequested && job.phoneBindingMode !== "automatic") return;
  let setup;
  try { setup = JSON.parse(await fs.readFile(path.join(path.dirname(job.outputPath), "sms-provider.json"), "utf8")); }
  catch { return; }
  if (setup?.id) assertSmsProviderAllowed(setup.id);
}

function captureSmsPoolActor(job, actorId) {
  if (typeof actorId === "string" && /^[a-zA-Z0-9_-]{1,120}$/.test(actorId)) job.smsPoolActorId = actorId;
  else job.smsPoolActorId ||= options.cdkId;
}

function normalizePhoneOptions(body, actorId = options.cdkId) {
  const hasMode = Object.hasOwn(body, "phoneBindingMode");
  const hasLegacyFlag = Object.hasOwn(body, "phoneBindingEnabled");
  const legacyEnabled = hasLegacyFlag ? normalizePhoneBinding(body.phoneBindingEnabled) : true;
  // API callers that predate the strategy field retain the old automatic flow.
  const phoneBindingMode = body.phoneBindingMode ?? (hasLegacyFlag ? (legacyEnabled ? "automatic" : "manual") : "automatic");
  if (!["manual", "automatic"].includes(phoneBindingMode)) throw httpError(400, "接码策略无效");
  return { phoneBindingMode,
    smsPoolActorId: actorId,
    phoneBindingEnabled: hasMode ? phoneBindingMode === "automatic" : legacyEnabled,
    smsSetup: phoneBindingMode === "automatic" && body.smsProvider ? validatedSmsSetup(body.smsProvider) : null };
}

async function writeSmsSetup(job, setup) {
  const target = path.join(path.dirname(job.outputPath), "sms-provider.json");
  await fs.writeFile(target, JSON.stringify(setup), { mode: 0o600 });
}

async function readSmsSetup(job) {
  const target = path.join(path.dirname(job.outputPath), "sms-provider.json");
  const setup = JSON.parse(await fs.readFile(target, "utf8"));
  if (setup?.id === "pool" && !setup.config?.categoryId) {
    setup.config = { ...setup.config, categoryId: "other" };
    await writeSmsSetup(job, setup);
  }
  return setup;
}

async function savePhoneOptions(job, options) {
  captureSmsPoolActor(job, options.smsPoolActorId);
  job.phoneBindingMode = options.phoneBindingMode;
  job.phoneBindingRequested = false;
  await writeSmsSetup(job, options.smsSetup);
  await saveJobMetadata(job);
}

function canStartPhoneBinding(job) {
  if (job.status === "reauth_required" || job.restartRequired) return false;
  return !job.child && ["failed", "canceled", "reauth_required", "resume_available", "phone_skipped", "login_ready"].includes(job.status)
    && phoneVerificationStatus(job) !== "verified"
    && (job.loginCheckpointAvailable || job.accountSessionAvailable || job.status === "phone_skipped");
}

async function startPhoneBinding(job, setup, actorId) {
  assertMfaIdle(job.email);
  if (!canStartPhoneBinding(job)) throw httpError(409, "请等待登录完成；正在接码或手机已验证的任务无需重复取号");
  captureSmsPoolActor(job, actorId);
  await writeSmsSetup(job, setup);
  job.phoneBindingEnabled = true;
  job.phoneBindingRequested = true;
  job.phoneBindingStartedAt ||= new Date().toISOString();
  await retryJob(job);
  recordJobOperation(job, "start_phone");
  await saveJobMetadata(job);
}

function accountInsightsPath(job) {
  return job.accountInsightsSource !== "session" && (job.resultSaved || job.status === "completed") ? job.outputPath : path.join(path.dirname(job.outputPath), ACCOUNT_SESSION_FILENAME);
}

async function loadJobInsights(job) {
  return await loadAccountInsights(accountInsightsPath(job), job.email, { allowHistorical: true })
    || await loadAccountInsights(path.join(path.dirname(job.outputPath), ACCOUNT_SESSION_FILENAME), job.email, { allowHistorical: true })
    || job.accountInsights || null;
}

function canCheckAccountInsights(job) {
  return !isActive(job.status) && !job.child && (Boolean(job.resultSaved) || job.accountSessionAvailable || job.status === "phone_skipped");
}

async function startJob(email, credentials = {}, proxyUrl = null, phoneBindingEnabled = false, phoneOptions = {}, initialState = {}) {
  assertMfaIdle(email);
  const job = await createJobRecord(email, credentials, proxyUrl, phoneBindingEnabled, phoneOptions, initialState);
  scheduleQueuedJobs();
  return job;
}

async function createJobRecord(email, credentials = {}, proxyUrl = null, phoneBindingEnabled = false, phoneOptions = {}, initialState = {}) {
  const { loginMode, mailApiUrl, mailRequestBody, password, totpSecret } = normalizeLoginCredentials(credentials);
  await saveStoredLoginCredentials(email, { password, totpSecret, proxyUrl });
  const id = crypto.randomUUID();
  const outputDir = path.join(OUTPUT_ROOT, id);
  const outputPath = path.join(outputDir, "sub2api-import-oauth.json");
  const checkpointPath = path.join(outputDir, LOGIN_CHECKPOINT_FILENAME);
  const totpResultPath = path.join(outputDir, TOTP_SETUP_RESULT_FILENAME);
  const passwordAddResultPath = path.join(outputDir, PASSWORD_ADD_RESULT_FILENAME);
  await fs.mkdir(outputDir, { recursive: true });

  const createdAt = new Date().toISOString();
  const job = {
    id,
    email,
    status: "queued",
    prompt: "已加入任务队列",
    createdAt,
    updatedAt: createdAt,
    lastOperationAt: createdAt,
    lastOperationType: "initial_authorization",
    completedAt: null,
    outputPath,
    checkpointPath,
    totpResultPath,
    passwordAddResultPath,
    logs: "",
    authorizationProgress: { version: 1, phase: "login", done: [], insightsFailed: false, attempt: 1 },
    lastError: null,
    child: null,
    parserTail: "",
    resultSaved: false,
    sub2ApiAuthorizationError: null,
    loginMode,
    phoneBindingEnabled,
    phoneBindingMode: phoneOptions.phoneBindingMode || "manual",
    smsPoolActorId: phoneOptions.smsPoolActorId || options.cdkId,
    phoneBindingRequested: false,
    phoneBindingStartedAt: null,
    phoneVerifiedAt: null,
    smsOrders: [],
    accountSessionAvailable: false,
    password,
    totpSecret,
    hasPasswordCredential: Boolean(password),
    hasTotpCredential: Boolean(totpSecret),
    proxyUrl,
    proxySource: initialState.proxySource || "fixed",
    credentialsLoaded: true,
    hasProxyCredential: Boolean(proxyUrl),
    mailApiUrl,
    mailRequestBody,
    mailSeenCandidateKeys: new Set(),
    mailCandidateCounts: new Map(),
    mailStatus: mailApiUrl ? "baseline" : "manual",
    mailApiError: null,
    mailPollRunning: false,
    mailPollToken: null,
    mailOtpRequestedAt: null,
    currentPhone: null,
    phoneError: null,
    restartRequired: false,
    attempt: 1,
    runId: null,
    runMode: null,
    queuedMode: "full",
    queuedAt: new Date().toISOString(),
    queuedStartPrompt: "正在建立登录会话",
    directTlsFallbackAttempted: false,
    fallbackInProgress: false,
    totpSetupSecret: null,
    totpSetupUri: null,
    totpSetupError: null,
    totpSetupResumesAuthorization: false,
    passwordAddError: null,
    passwordAddedAt: null,
    pendingNewPassword: null,
    passwordAddResumesAuthorization: false,
    loginCheckpointAvailable: false,
    totpKnownEnabled: false,
    totpSetupAttempt: 0,
    totpResultLoading: false,
    proxyRiskRetryCount: 0,
    proxyConnectionFailureCount: 0,
    proxyRiskRestarting: false,
    proxySessionAttemptIds: new Set(),
    proxyAttemptParserTail: "",
    queueRunId: null,
    lastAuthAutomated: false,
    lastAuthAutomationReason: "尚未完成可验证的全自动登录",
    lastAuthAutomatedAt: null,
    lastAuthRequirements: null,
    authAutomationAttempt: null,
    autoRepairBlocked: false,
    autoRepairBlockedReason: null,
    autoRepairBlockedAt: null,
    autoRepairLastAttemptAt: null,
    autoRepairLastSuccessAt: null,
    autoRepairLastError: null,
    autoRepairPendingAccountIds: [],
    autoRepairPendingBackend: null,
    autoRepairOperation: null,
    ...newSmsState(),
    ...initialState,
  };
  if (job.queuedMode === "full") beginAuthorizationAutomationAttempt(job, "initial");
  if (job.status !== "queued") job.authorizationProgress = null;
  try {
    await writeSmsSetup(job, phoneOptions.smsSetup || null);
    await saveJobMetadata(job);
  } catch (error) {
    await fs.rm(outputDir, { recursive: true, force: true });
    throw error;
  }
  jobs.set(id, job);
  return job;
}

function scheduleQueuedJobs(coordinator = false) {
  if (shuttingDown || queueSchedulingPaused || !options.isEnabled()) return;
  if (!coordinator) { options.requestSchedule(); return; }
  let availableSlots = Math.min(1, MAX_ACTIVE_JOBS - [...jobs.values()].filter(occupiesActiveSlot).length, options.availableSlots());
  if (availableSlots <= 0) return;
  const queuedJobs = [...jobs.values()]
    .filter((job) => job.status === "queued" && !emailJobLocks.has(job.email.toLowerCase()) && !mfaWorkspace?.isBusy(job.email) && !rebindWorkspace?.isBusy(job.email) && !offerWorkspace?.isBusy(job.email) && !teamWorkspace?.isBusy(job.email))
    .sort((a, b) => String(a.queuedAt || a.createdAt).localeCompare(String(b.queuedAt || b.createdAt)));
  let started = 0;
  for (const job of queuedJobs.slice(0, availableSlots)) {
    const mode = job.queuedMode || "full";
    const queueRunId = crypto.randomUUID();
    job.queueRunId = queueRunId;
    job.status = mode === "account_insights"
      ? "checking_account"
      : mode === "refresh" ? "refreshing"
      : mode === "totp_setup"
        ? "totp_starting"
        : mode === "password_add"
          ? "password_add_starting"
          : "starting";
    job.prompt = job.queuedStartPrompt || (mode === "refresh"
      ? "正在使用已有刷新令牌直接生成新授权"
      : mode === "totp_setup"
        ? "正在重新验证账号并准备设置 2FA"
        : mode === "password_add"
          ? "正在重新验证账号并准备添加密码"
          : "正在建立登录会话");
    job.queuedAt = null;
    touch(job);
    void saveJobMetadata(job).catch(() => {});
    void prepareAndLaunchJob(job, mode, queueRunId);
    started += 1;
    availableSlots -= 1;
    if (availableSlots <= 0) break;
  }
  return started;
}

async function prepareAndLaunchJob(job, mode, queueRunId) {
  try {
    await job.smsPoolTask;
    await reloadMissingJobCredentials(job);
    if (job.pendingPasswordRecovery || job.pendingTotpRecovery) throw httpError(409, "上次凭据恢复尚未完成，请先核对账号资料");
    if (mode === "totp_setup" && (job.totpSecret || job.hasTotpCredential)) throw httpError(409, "该账号已经保存 2FA 密钥，无需重复设置");
    if (mode === "password_add" && job.password) throw httpError(409, "该账号已经保存密码，无需重复添加");
    const missing = restoredMissingCredentials({ has_password: ["full", "totp_setup", "password_add"].includes(mode) && job.hasPasswordCredential,
      has_totp_key: ["full", "totp_setup", "password_add"].includes(mode) && job.hasTotpCredential, proxy_configured: job.hasProxyCredential }, job);
    if (missing.length) throw httpError(409, `已保存的${missing.join("、")}无法读取，请重新填写后再执行`);
    if (mode === "full" && (job.phoneBindingRequested || job.phoneBindingMode === "automatic")) {
      try { job.pendingSmsSetup = await readSmsSetup(job); } catch { job.pendingSmsSetup = null; }
      if (job.pendingSmsSetup?.id) assertSmsProviderAllowed(job.pendingSmsSetup.id);
    }
    if (["full", "totp_setup", "password_add"].includes(mode) && job.mailApiUrl) await loadMailboxBaseline(job);
    if (job.deleted || shuttingDown || !options.isEnabled() || !isActive(job.status) || job.status === "queued" || job.queueRunId !== queueRunId) return;
    launchJob(job, { mode });
  } catch (error) {
    if (mode === "totp_setup") {
      restoreTotpSetupFailure(job, `准备 2FA 设置失败：${error.message}`);
    } else if (mode === "password_add") {
      restorePasswordAddFailure(job, `准备添加密码失败：${error.message}`);
    } else if (mode === "account_insights") {
      await finishAccountInsights(job, "无法启动检测，请稍后重试");
    } else {
      failJob(job, `准备登录任务失败：${error.message}`);
    }
    scheduleQueuedJobs();
  }
}

function enqueueJob(job, mode, startPrompt) {
  resetAuthorizationProgress(job, mode);
  job.authorizationLineTail = "";
  job.queueRunId = null;
  job.status = "queued";
  job.prompt = "已加入任务队列";
  job.queuedMode = mode;
  job.queuedAt = new Date().toISOString();
  job.queuedStartPrompt = startPrompt;
  touch(job);
  void saveJobMetadata(job).catch(() => {});
  scheduleQueuedJobs();
}

function launchJob(job, options = {}) {
  const mode = options.mode || "full";
  if (mode === "full" && !job.authAutomationAttempt) {
    beginAuthorizationAutomationAttempt(job, "login");
  }
  const runId = crypto.randomUUID();
  job.runId = runId;
  job.runMode = mode;
  job.mailOtpRequestedAt = null;
  if (["full", "refresh"].includes(mode)) {
    job.sub2ApiAuthorizationError = null;
    job.phoneBindingSkipped = false;
    job.accountInsightsError = null;
    job.accountInsightsSource = null;
  }
  const args = mode === "account_insights"
    ? [PROTOCOL_SCRIPT, "--check-account-insights", accountInsightsPath(job), "--email", job.email]
    : mode === "refresh"
    ? [
        PROTOCOL_SCRIPT,
        "--refresh-sub2api",
        job.outputPath,
        "--sub2api-out",
        job.outputPath,
        "--verbose",
      ]
    : mode === "totp_setup"
      ? [
          PROTOCOL_SCRIPT,
          "--email",
          job.email,
          "--setup-totp",
          "--totp-result",
          job.totpResultPath,
          ...(job.totpSetupResumesAuthorization ? ["--resume-checkpoint", job.checkpointPath] : []),
          "--verbose",
        ]
    : mode === "password_add"
      ? [
          PROTOCOL_SCRIPT,
          "--email",
          job.email,
          "--add-password",
          "--password-add-result",
          job.passwordAddResultPath,
          ...(job.passwordAddResumesAuthorization ? ["--resume-checkpoint", job.checkpointPath] : []),
          "--verbose",
        ]
    : [
        PROTOCOL_SCRIPT,
        "--email",
        job.email,
        "--output-mode",
        "sub2api",
        "--sub2api-out",
        job.outputPath,
        "--checkpoint",
        job.checkpointPath,
        "--resume-checkpoint",
        job.checkpointPath,
        "--verbose",
      ];
  if (mode === "full" && job.phoneBindingEnabled === false) {
    args.push("--skip-phone-binding");
    if (!job.mailApiUrl) args.push("--defer-codex-email-verification");
  }
  const child = spawn(process.execPath, args, {
    cwd: WORKSPACE_ROOT,
    env: {
      ...protocolEnvironment(),
      ...workspaceChildOptions(OUTPUT_ROOT),
      CHATGPT_LOGIN_PASSWORD: job.password || "",
      CHATGPT_TOTP_SECRET: job.totpSecret || "",
      CHATGPT_NEW_PASSWORD: mode === "password_add" ? job.pendingNewPassword || "" : "",
      TOSUB2_PHONE_CONTEXT_PATH: phonePoolPaths(job, runId).context,
      TOSUB2_PHONE_RESULT_PATH: phonePoolPaths(job, runId).result,
      TOSUB2_PHONE_JOB_ID: job.id,
      TOSUB2_PHONE_RUN_ID: runId,
      CHATGPT_PROXY_URL: job.proxyUrl || "",
      CHATGPT_PROXY_POOL_ENABLED: job.proxySource === "workspace" && proxyPool.canRotate({ mode: "workspace" }) ? "1" : "",
      CHATGPT_PROXY_MAX_ATTEMPTS: String(Math.max(0, MAX_PROXY_RISK_RETRIES - (job.proxyRiskRetryCount || 0))),
      TOSUB2_TLS_PROFILE:
        String(process.env.TOSUB2_TLS_PROFILE || "").trim()
        || (!job.proxyUrl ? String(options.tlsProfile || DEFAULT_TLS_PROFILE) : ""),
    },
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  attachWorkspaceStorage(child, OUTPUT_ROOT);
  job.child = child;

  child.stdout.on("data", (chunk) => {
    if (job.runId === runId) consumeOutput(job, chunk.toString("utf8"));
  });
  child.stderr.on("data", (chunk) => {
    if (job.runId === runId) consumeOutput(job, chunk.toString("utf8"));
  });
  child.on("error", (error) => {
    void withEmailJobLock(job.email, async () => {
      if (job.runId !== runId) return;
      if (mode === "totp_setup") restoreTotpSetupFailure(job, `无法启动 2FA 设置进程：${error.message}`);
      else if (mode === "password_add") restorePasswordAddFailure(job, `无法启动添加密码进程：${error.message}`);
      else if (mode === "account_insights") await finishAccountInsights(job, "无法启动检测，请稍后重试");
      else failJob(job, `无法启动登录进程：${error.message}`);
    });
  });
  child.on("close", (code, signal) => {
    void withEmailJobLock(job.email, () => handleChildClose(job, { code, signal, mode, runId }))
      .catch((error) => {
        handleChildCloseFailure(job, mode, runId, error);
      });
  });
}

async function handleChildClose(job, { code, signal, mode, runId }) {
  if (job.runId !== runId) return;
  await queueSmsPoolTask(job, () => reconcileSmsPool(job, { finish: true, reason: "流程结束" }));
  job.accountInsightsDetecting = false;
  stopMailPolling(job);
  job.child = null;
  if (mode === "account_insights") {
    await finishAccountInsights(job, code !== 0 || signal ? "检测进程中断，请稍后重试" : null);
    scheduleQueuedJobs();
    return;
  }
  if (mode === "totp_setup") {
    await finishTotpSetup(job, code, signal);
    scheduleQueuedJobs();
    return;
  }
  if (mode === "password_add") {
    await finishPasswordAdd(job, code, signal);
    scheduleQueuedJobs();
    return;
  }
  if (["canceled", "reauth_required"].includes(job.status)) {
    await finishSub2ApiAutoRepairFailure(job);
    scheduleQueuedJobs();
    return;
  }
  if (code === 0 && job.sub2ApiAuthorizationError) {
    job.status = job.resultSaved ? "completed" : "resume_available";
    job.prompt = CODEX_EMAIL_VERIFICATION_PROMPT;
    job.accountInsights = await loadJobInsights(job);
    job.loginCheckpointAvailable = await fileExists(job.checkpointPath);
    job.lastError = null;
    job.runMode = null;
    job.runId = null;
    touch(job);
    await saveJobMetadata(job);
    await finishSub2ApiAutoRepairFailure(job);
    scheduleQueuedJobs();
    return;
  }
  if (code === 0 && job.phoneBindingEnabled === false && job.phoneBindingSkipped) {
    job.status = "phone_skipped";
    job.prompt = "待接码；账号信息已保留，点击开始接码继续授权";
    job.accountInsights = await loadJobInsights(job);
    job.accountInsightsError = job.accountInsights ? null : "账号信息未检测成功，可点击检测额度重试";
    job.loginCheckpointAvailable = await fileExists(job.checkpointPath);
    job.lastError = null;
    job.runMode = null;
    job.runId = null;
    touch(job);
    await saveJobMetadata(job);
    await finishSub2ApiAutoRepairFailure(job);
    scheduleQueuedJobs();
    return;
  }
  if (code === 0 && job.resultSaved && (await fileExists(job.outputPath))) {
    job.sub2ApiAuthorizationError = null;
    job.accountInsights = await loadJobInsights(job);
    job.accountInsightsError = job.accountInsights ? null : "账号信息未检测成功，可点击检测额度重试";
    if (mode === "full") completeAuthorizationAutomationAttempt(job);
    job.loginCheckpointAvailable = false;
    job.status = "completed";
    job.prompt = "授权完成，可以下载导入文件";
    job.completedAt = new Date().toISOString();
    touch(job);
    await saveJobMetadata(job);
    await finishSub2ApiAutoRepairSuccess(job);
    scheduleQueuedJobs();
    return;
  }
  if (job.status !== "failed") {
    if (await fileExists(job.checkpointPath)) {
      markResumeAvailable(job, signal ? `登录进程被 ${signal} 终止` : "登录流程中断");
    } else {
      failJob(job, signal ? `登录进程被 ${signal} 终止` : `登录进程退出，代码 ${code ?? "未知"}`);
    }
  }
  await finishSub2ApiAutoRepairFailure(job);
  scheduleQueuedJobs();
}

function handleChildCloseFailure(job, mode, runId, error) {
  if (job.runId !== runId && !(["totp_setup", "password_add", "account_insights"].includes(mode) && job.runId === null)) return;
  const message = `收尾处理失败：${error.message}`;
  if (mode === "account_insights") {
    restoreAccountInsightsStatus(job);
    job.accountInsightsError = "检测结果读取失败，请稍后重试";
    job.runMode = null;
    job.queuedMode = null;
    job.runId = null;
  } else if (mode === "totp_setup") {
    job.status = "completed";
    job.prompt = "原授权文件仍然可用，2FA 密钥尚未完成安全保存";
    job.totpSetupError = `${message}；已保留 2FA 结果文件，请重试保存`;
    job.runMode = null;
    job.runId = null;
  } else if (mode === "password_add") {
    restorePasswordAddFailure(job, message);
  } else {
    failJob(job, message);
  }
  touch(job);
  void saveJobMetadata(job).catch(() => {});
  scheduleQueuedJobs();
}

async function finishAccountInsights(job, error = null) {
  job.accountInsights = await loadJobInsights(job);
  const fresh = job.accountInsights && Date.parse(job.accountInsights.checkedAt) >= Date.parse(job.accountInsightsStartedAt || 0);
  job.accountInsightsError = error || job.accountInsightsError || (!fresh ? "账号信息未检测成功，请稍后重试" : null);
  restoreAccountInsightsStatus(job);
  job.runMode = null;
  job.queuedMode = null;
  job.queueRunId = null;
  job.runId = null;
  touch(job);
  await saveJobMetadata(job);
  scheduleQueuedJobs();
}

function restoreAccountInsightsStatus(job) {
  job.status = job.accountInsightsReturnStatus || (job.resultSaved ? "completed" : "phone_skipped");
  job.prompt = job.accountInsightsReturnPrompt || (job.status === "phone_skipped" ? "待接码；账号信息已保留，点击开始接码继续授权" : job.resultSaved ? "授权完成，可以下载导入文件" : "流程已停止，账号信息已保留");
  job.accountInsightsReturnPrompt = null;
  job.accountInsightsReturnStatus = null;
}

async function retryJob(job, options = {}) {
  assertMfaIdle(job.email);
  if (!["failed", "canceled", "reauth_required", "resume_available", "phone_skipped", "login_ready"].includes(job.status)) {
    throw httpError(409, "当前任务不需要重新授权");
  }
  await assertSavedSmsSetupAllowed(job);
  const retryingSecurityCheck = Boolean(job.securityCheckRequired);
  if (job.status === "reauth_required" || job.restartRequired) {
    await removePrivateFile(job.checkpointPath);
    job.loginCheckpointAvailable = false;
  }
  await updateExecutionProxy(job, options, { preserveCheckpoint: true });
  const resumingCheckpoint = await fileExists(job.checkpointPath);
  stopMailPolling(job);
  if (resumingCheckpoint) stopSmsPolling(job);
  else releaseSmsNumber(job, "idle");
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  const startPrompt = retryingSecurityCheck && resumingCheckpoint
    ? "正在使用已有登录状态重试手机号绑定"
    : "正在重新建立登录会话";
  job.lastError = null;
  job.parserTail = "";
  job.completedAt = null;
  job.currentPhone = resumingCheckpoint ? (job.currentPhone || job.smsNumber) : null;
  job.phoneError = null;
  job.securityCheckRequired = false;
  job.restartRequired = false;
  job.attempt += 1;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.mailCandidateCounts.clear();
  clearAutoRepairBlock(job);
  job.autoRepairOperation = null;
  job.autoRepairPendingAccountIds = [];
  job.autoRepairPendingBackend = null;
  beginAuthorizationAutomationAttempt(job, "manual_retry");
  recordJobOperation(job, resumingCheckpoint ? "resume" : "reauthorize");
  appendJobLog(
    job,
    retryingSecurityCheck
      ? `\n[retry] 开始第 ${job.attempt} 次手动重试；优先复用已有登录检查点。\n`
      : `\n[retry] 开始第 ${job.attempt} 次授权登录。\n`,
  );
  enqueueJob(job, "full", startPrompt);
}

async function regenerateJob(job, options = {}) {
  assertMfaIdle(job.email);
  if (job.status !== "completed" || !job.resultSaved) {
    throw httpError(409, "只能为已经完成的任务重新生成授权");
  }
  await updateExecutionProxy(job, options);
  job.lastError = null;
  job.parserTail = "";
  job.currentPhone = null;
  job.phoneError = null;
  releaseSmsNumber(job, "idle");
  job.restartRequired = false;
  job.completedAt = null;
  job.attempt += 1;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  recordJobOperation(job, "reauthorize");
  appendJobLog(job, `\n[refresh] 第 ${job.attempt} 次生成：优先使用已有刷新令牌。\n`);
  enqueueJob(job, "refresh", "正在使用已有刷新令牌直接生成新授权");
}

async function forceReloginJob(job, options = {}, context = {}) {
  assertMfaIdle(job.email);
  if (!canForceRelogin(job)) {
    throw httpError(409, "当前任务正在进行中，不能重新登录");
  }
  await assertSavedSmsSetupAllowed(job);
  if (job.pendingPasswordRecovery || job.pendingTotpRecovery || hasProxyUpdate(options)) await reloadMissingJobCredentials(job);
  if (!canForceRelogin(job)) {
    throw httpError(409, "当前任务正在进行中，不能重新登录");
  }
  await updateExecutionProxy(job, context.autoRepair && job.proxySource === "workspace" && !hasProxyUpdate(options) ? { useProxyPool: true } : options);
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  await Promise.all([
    removePrivateFile(job.checkpointPath),
    removePrivateFile(job.totpResultPath),
  ]);
  job.loginCheckpointAvailable = false;
  job.lastError = null;
  job.parserTail = "";
  job.completedAt = null;
  job.currentPhone = null;
  job.phoneError = null;
  job.securityCheckRequired = false;
  job.restartRequired = false;
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupError = null;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.mailCandidateCounts.clear();
  job.attempt += 1;
  if (!context.autoRepair) {
    clearAutoRepairBlock(job);
    job.autoRepairPendingAccountIds = [];
    job.autoRepairPendingBackend = null;
  }
  job.autoRepairOperation = context.autoRepair || null;
  if (context.autoRepair) {
    job.autoRepairLastAttemptAt = new Date().toISOString();
    job.autoRepairLastError = null;
    job.autoRepairPendingAccountIds = [...new Set(context.autoRepair.accountIds || [])];
    job.autoRepairPendingBackend = context.autoRepair.backend || null;
  }
  beginAuthorizationAutomationAttempt(job, context.autoRepair ? "sub2api_monitor" : "manual_relogin");
  recordJobOperation(job, context.autoRepair ? "automatic_relogin" : "relogin");
  appendJobLog(job, `\n[relogin] 第 ${job.attempt} 次授权：跳过刷新令牌并强制重新登录。\n`);
  if (job.credentialsLoaded !== false && job.hasTotpCredential && !job.totpSecret) {
    appendJobLog(job, "[mfa] 本地未能读取已记录的 2FA 密钥，遇到 2FA 时需要手动输入验证码。\n");
  }
  enqueueJob(job, "full", "正在强制重新登录并完成授权");
}

async function reloadMissingJobCredentials(job) {
  if (job.credentialsLoaded !== false && !job.pendingPasswordRecovery && !job.pendingTotpRecovery) return;
  await loadStoredLoginCredentials(job.email);
}

async function startTotpSetup(job, options = {}) {
  assertMfaIdle(job.email);
  if (!canSetupTotp(job)) {
    throw httpError(409, "只能为已完成授权，或已保存邮箱登录检查点且尚未设置 2FA 的账号设置 2FA");
  }
  if (job.totpSecret || job.hasTotpCredential) {
    throw httpError(409, "该账号已经保存了 2FA 密钥，无需重复设置");
  }
  if (job.totpKnownEnabled) {
    throw httpError(409, "该账号已经启用 2FA，但本地没有它的原始密钥，无法重复创建");
  }
  const resumeAuthorization = !job.resultSaved;
  if (resumeAuthorization && !(await fileExists(job.checkpointPath))) {
    job.loginCheckpointAvailable = false;
    throw httpError(409, "邮箱登录检查点已丢失，请先重新登录");
  }
  await updateExecutionProxy(job, options, { preserveCheckpoint: resumeAuthorization });
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.currentPhone = null;
  job.phoneError = null;
  await removePrivateFile(job.totpResultPath);
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupError = null;
  job.totpSetupAttempt = (job.totpSetupAttempt || 0) + 1;
  job.totpSetupResumesAuthorization = resumeAuthorization;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.lastError = null;
  job.parserTail = "";
  recordJobOperation(job, "setup_2fa");
  appendJobLog(job, `\n[2fa] 开始第 ${job.totpSetupAttempt} 次 2FA 设置，原授权文件保持不变。\n`);
  enqueueJob(job, "totp_setup", "正在重新验证账号并准备设置 2FA");
}

async function startPasswordAdd(job, options = {}) {
  assertMfaIdle(job.email);
  if (!canAddPassword(job)) {
    throw httpError(409, "只能为已完成授权，或已保存邮箱登录检查点且尚未保存密码的账号添加密码");
  }
  const resumeAuthorization = !job.resultSaved;
  if (resumeAuthorization && !(await fileExists(job.checkpointPath))) {
    job.loginCheckpointAvailable = false;
    throw httpError(409, "邮箱登录检查点已丢失，请先重新登录");
  }
  await updateExecutionProxy(job, options, { preserveCheckpoint: resumeAuthorization });
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.currentPhone = null;
  job.phoneError = null;
  await removePrivateFile(job.passwordAddResultPath);
  job.pendingNewPassword = generateStrongPassword();
  job.passwordAddResumesAuthorization = resumeAuthorization;
  job.passwordAddError = null;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.lastError = null;
  job.parserTail = "";
  recordJobOperation(job, "add_password");
  appendJobLog(job, "\n[password-add] 开始为无密码账号添加密码，新密码不会写入协议日志。\n");
  enqueueJob(job, "password_add", "正在重新验证账号并准备添加密码");
}

function generateStrongPassword() {
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const digits = "23456789";
  const symbols = "!@#%_";
  const all = `${lower}${upper}${digits}${symbols}`;
  const chars = [
    lower[crypto.randomInt(lower.length)],
    upper[crypto.randomInt(upper.length)],
    digits[crypto.randomInt(digits.length)],
    symbols[crypto.randomInt(symbols.length)],
  ];
  while (chars.length < 18) chars.push(all[crypto.randomInt(all.length)]);
  for (let index = chars.length - 1; index > 0; index -= 1) {
    const target = crypto.randomInt(index + 1);
    [chars[index], chars[target]] = [chars[target], chars[index]];
  }
  return chars.join("");
}

async function finishPasswordAdd(job, code, signal) {
  let result = null;
  try {
    result = JSON.parse(await fs.readFile(job.passwordAddResultPath, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") job.passwordAddError = `添加密码结果无法读取：${error.message}`;
  }

  if (
    result?.version === 1
    && String(result.email || "").toLowerCase() === job.email.toLowerCase()
    && typeof result.password === "string"
    && result.password === job.pendingNewPassword
  ) {
    job.password = result.password;
    job.hasPasswordCredential = true;
    job.loginMode = "password";
    job.passwordAddedAt = result.added_at || new Date().toISOString();
    const persisted = await saveStoredLoginCredentials(job.email, job);
    job.passwordAddError = persisted
      ? null
      : "当前系统不支持持久凭据存储，新密码仅在本次服务运行期间可用";
    job.prompt = persisted
      ? job.passwordAddResumesAuthorization
        ? "密码添加成功，可以继续未完成的 Codex 授权"
        : "密码添加成功，账号原始信息已经更新"
      : "密码添加成功，但新密码未能持久保存";
    appendJobLog(job, persisted
      ? "[password-add] 密码添加成功，新密码已安全保存，未写入协议日志。\n"
      : "[password-add] 密码添加成功，但当前系统不支持持久保存新密码。\n");
    if (persisted) await removePrivateFile(job.passwordAddResultPath);
  } else {
    job.prompt = job.passwordAddResumesAuthorization
      ? "本次添加密码未完成，原登录检查点仍可继续"
      : "原授权文件仍可使用，本次添加密码未完成";
    job.passwordAddError ||= signal
      ? `添加密码进程被 ${signal} 终止`
      : `添加密码进程退出，代码 ${code ?? "未知"}`;
    await removePrivateFile(job.passwordAddResultPath);
  }

  job.status = job.passwordAddResumesAuthorization ? "resume_available" : "completed";
  job.lastError = job.passwordAddResumesAuthorization && !job.sub2ApiAuthorizationError
    ? "ChatGPT 登录状态已保留，点击继续流程即可重新开始 Codex 授权"
    : null;
  job.runMode = null;
  job.runId = null;
  job.pendingNewPassword = null;
  job.passwordAddResumesAuthorization = false;
  touch(job);
  await saveJobMetadata(job);
}

function restorePasswordAddFailure(job, message) {
  const resumeAuthorization = Boolean(job.passwordAddResumesAuthorization);
  job.status = resumeAuthorization ? "resume_available" : "completed";
  job.prompt = resumeAuthorization
    ? "本次添加密码未完成，原登录检查点仍可继续"
    : "原授权文件仍可使用，本次添加密码未完成";
  job.passwordAddError = message;
  job.lastError = resumeAuthorization && !job.sub2ApiAuthorizationError ? "点击继续流程可恢复 Codex 授权" : null;
  job.runMode = null;
  job.runId = null;
  job.pendingNewPassword = null;
  job.passwordAddResumesAuthorization = false;
  job.child?.kill("SIGTERM");
  job.child = null;
  touch(job);
  void removePrivateFile(job.passwordAddResultPath).catch(() => {});
  void saveJobMetadata(job).catch(() => {});
}

async function loadTotpSetupResult(job) {
  const data = JSON.parse(await fs.readFile(job.totpResultPath, "utf8"));
  if (data?.version !== 1) throw new Error("2FA 设置结果文件格式不正确");
  if (data.already_enabled) {
    job.totpKnownEnabled = true;
    job.totpSetupSecret = null;
    job.totpSetupUri = null;
    return data;
  }
  const secret = normalizeTotpSecret(data.secret);
  const uri = String(data.otpauth_uri || "");
  if (!uri.startsWith("otpauth://totp/")) throw new Error("2FA 设置地址格式不正确");
  job.totpSetupSecret = secret;
  job.totpSetupUri = uri;
  if (data.activation_mode === "automatic") {
    if (job.status !== "totp_setup_otp") setStage(job, "working", "2FA 密钥已生成，正在自动激活");
  } else {
    setStage(job, "totp_setup_otp", "密钥已生成，请添加到验证器后输入当前 6 位验证码");
  }
  return data;
}

async function finishTotpSetup(job, code, signal) {
  const resumeAuthorization = Boolean(job.totpSetupResumesAuthorization);
  let result = null;
  try {
    result = await loadTotpSetupResult(job);
  } catch (error) {
    if (error?.code !== "ENOENT" && !job.totpSetupError) job.totpSetupError = error.message;
  }

  const activationSucceeded = result?.activation_succeeded === true;
  let removeResult = false;
  if (code === 0 && result?.already_enabled) {
    job.totpKnownEnabled = true;
    job.prompt = "账号已经启用 2FA，但服务端不会返回原始密钥";
    job.totpSetupError = "如需自动登录，请重新导入这个账号原有的 2FA 密钥";
    removeResult = true;
  } else if ((code === 0 || activationSucceeded) && result?.secret) {
    const secret = normalizeTotpSecret(result.secret);
    job.totpSecret = secret;
    job.hasTotpCredential = true;
    job.totpKnownEnabled = true;
    const persisted = await saveStoredLoginCredentials(job.email, job);
    job.prompt = activationSucceeded && code !== 0
      ? "2FA 已激活并保存，但最终状态确认未完成"
      : resumeAuthorization
        ? "2FA 已设置并安全保存，可以继续未完成的 Codex 授权"
        : "2FA 已设置并安全保存，可以继续下载或重新授权";
    job.totpSetupError = !persisted
      ? "当前系统不支持持久凭据存储，2FA 密钥已保留在私有结果文件中，请不要删除该任务目录"
      : activationSucceeded && code !== 0
      ? "激活接口已返回成功，但后续确认请求失败；密钥已保留"
      : null;
    appendJobLog(job, persisted
      ? "[2fa] 2FA 设置成功，密钥已写入系统凭据存储，未写入协议日志。\n"
      : "[2fa] 2FA 设置成功，但当前系统不支持持久凭据存储；密钥已保留在私有结果文件中。\n");
    removeResult = persisted;
  } else {
    job.prompt = resumeAuthorization
      ? "本次 2FA 设置未完成，原登录检查点仍可继续"
      : "授权文件仍然可用，本次 2FA 设置未完成";
    job.totpSetupError ||= signal
      ? `2FA 设置进程被 ${signal} 终止`
      : `2FA 设置进程退出，代码 ${code ?? "未知"}`;
  }

  job.status = resumeAuthorization ? "resume_available" : "completed";
  job.lastError = resumeAuthorization && !job.sub2ApiAuthorizationError
    ? "ChatGPT 登录状态已保留，点击继续流程即可重新开始 Codex 授权"
    : null;
  job.runMode = null;
  job.runId = null;
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupResumesAuthorization = false;
  if (removeResult || !result?.secret || result?.activation_succeeded === false) {
    await removePrivateFile(job.totpResultPath);
  }
  touch(job);
  await saveJobMetadata(job);
}

async function removePrivateFile(filePath) {
  if (!filePath) return;
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function restoreTotpSetupFailure(job, message) {
  const resumeAuthorization = Boolean(job.totpSetupResumesAuthorization);
  job.status = resumeAuthorization ? "resume_available" : "completed";
  job.prompt = resumeAuthorization
    ? "本次 2FA 设置未完成，原登录检查点仍可继续"
    : "授权文件仍然可用，本次 2FA 设置未完成";
  job.totpSetupError = message;
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupResumesAuthorization = false;
  job.lastError = resumeAuthorization && !job.sub2ApiAuthorizationError ? "点击继续流程可恢复 Codex 授权" : null;
  job.runMode = null;
  job.child?.kill("SIGTERM");
  job.child = null;
  void removePrivateFile(job.totpResultPath).catch(() => {});
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

async function fallbackFromRefresh(job) {
  if (job.runMode !== "refresh" || job.fallbackInProgress) return;
  job.fallbackInProgress = true;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.status = "starting";
  job.prompt = "已有授权状态已过期，正在重新进行邮箱登录";
  job.lastError = null;
  job.parserTail = "";
  job.currentPhone = null;
  job.phoneError = null;
  beginAuthorizationAutomationAttempt(job, "refresh_fallback");
  appendJobLog(job, "[refresh] 刷新令牌已失效，自动回退到邮箱验证码登录。\n");
  job.fallbackInProgress = false;
  if (job.status !== "canceled") {
    enqueueJob(job, "full", "刷新令牌已失效，正在重新登录并授权");
  }
  touch(job);
}

function consumeOutput(job, rawText) {
  const proxyAttemptScan = `${job.proxyAttemptParserTail || ""}${rawText}`;
  job.proxyAttemptParserTail = proxyAttemptScan.slice(-160);
  let proxyAttemptNotices = "";
  for (const match of proxyAttemptScan.matchAll(/\[proxy-session-attempt\]\s+([a-f0-9-]{36})/gi)) {
    const attemptId = match[1].toLowerCase();
    if (job.proxySessionAttemptIds.has(attemptId)) continue;
    job.proxySessionAttemptIds.add(attemptId);
    job.proxyRiskRetryCount = Math.min(MAX_PROXY_RISK_RETRIES, (job.proxyRiskRetryCount || 0) + 1);
    job.proxyConnectionFailureCount = 0;
    proxyAttemptNotices += `[proxy] 正在检测第 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES} 个新代理会话。\n`;
    void saveJobMetadata(job).catch(() => {});
  }
  const text = `${proxyAttemptNotices}${sanitizeLog(rawText)}`
    .replace(/^\[proxy-session-attempt\][^\r\n]*(?:\r?\n)?/gim, "");
  const previousProgress = JSON.stringify(job.authorizationProgress);
  recordAuthorizationOutput(job, text);
  if (previousProgress !== JSON.stringify(job.authorizationProgress)) void saveJobMetadata(job).catch(() => {});
  job.logs = `${job.logs}${text}`.slice(-MAX_LOG_CHARS);
  const scan = `${job.parserTail}${text}`;
  job.parserTail = scan.slice(-2_000);
  const completeScan = scan.slice(0, scan.lastIndexOf("\n") + 1);
  // A stopped process can still flush buffered prompts before its close event.
  if (job.status === "reauth_required") return;
  if (scan.includes("[phone-skipped]")) job.phoneBindingSkipped = true;
  if (scan.includes(`[sub2api-authorization-pending] ${CODEX_EMAIL_VERIFICATION_REQUIRED}`)) {
    job.sub2ApiAuthorizationError = CODEX_EMAIL_VERIFICATION_REQUIRED;
  }
  if (scan.includes("[account-session-saved]")) {
    job.accountSessionAvailable = true;
    void saveJobMetadata(job).catch(() => {});
  }
  const insightsStartIndex = scan.lastIndexOf("[account-insights] 正在检测");
  const insightsEndIndex = Math.max(scan.lastIndexOf("[account-insights-saved]"), scan.lastIndexOf("[account-insights-failed]"));
  if (insightsStartIndex > insightsEndIndex) job.accountInsightsDetecting = true;
  if (insightsEndIndex > insightsStartIndex) {
    job.accountInsightsDetecting = false;
    const runId = job.runId;
    const sequence = job.insightsLoadSequence = (job.insightsLoadSequence || 0) + 1;
    void loadJobInsights(job).then(snapshot => {
      if (job.deleted || job.runId !== runId || job.insightsLoadSequence !== sequence) return;
      job.accountInsights = snapshot;
      touch(job);
    }).catch(() => {});
  }
  if (job.runMode === "account_insights") {
    if (scan.includes("[account-insights-failed]") || scan.includes("[error]")) job.accountInsightsError = "检测失败，请检查代理或稍后重试";
    touch(job);
    return;
  }

  if (scan.includes("[3/5] Password login page reached.")) {
    markAuthorizationRequirement(job, "password");
    if (job.password) markAuthorizationAutomatic(job, "password");
  }
  if (scan.includes("[3/5] Email OTP page reached.")) {
    markAuthorizationRequirement(job, "emailOtp");
  }
  const mailRequestMarkers = [...scan.matchAll(/\[email-otp-requested-at\]\s+(\S+)/g)];
  const latestMailRequestAt = Date.parse(mailRequestMarkers.at(-1)?.[1] || "");
  if (Number.isFinite(latestMailRequestAt)) job.mailOtpRequestedAt = latestMailRequestAt;
  if (scan.includes("[checkpoint] Saved verified email login state.")
    || scan.includes("[checkpoint] Updated verified login state after adding the password.")
    || scan.includes("[checkpoint] Updated verified login state after setting 2FA.")) {
    job.loginCheckpointAvailable = true;
  }

  if (scan.includes("[proxy-risk-retry]")) {
    void restartAfterProxyRisk(job, {
      connectionFailure: scan.includes("PROXY_CONNECTION_RETRY"),
    }).catch((error) => {
      finishProxyRiskRetries(job, `自动更换代理会话失败：${error.message}`);
    });
    return;
  }

  if (job.runMode === "refresh" && scan.includes("REFRESH_TOKEN_INVALID")) {
    void fallbackFromRefresh(job);
    return;
  }

  if (job.runMode === "totp_setup" && scan.includes("[2fa-setup-ready]") && !job.totpResultLoading && !job.totpSetupSecret) {
    job.totpResultLoading = true;
    setStage(job, "working", "2FA 密钥已经生成，正在安全读取");
    void loadTotpSetupResult(job)
      .catch((error) => {
        job.totpSetupError = `无法读取 2FA 密钥：${error.message}`;
        job.child?.kill("SIGTERM");
        touch(job);
      })
      .finally(() => {
        job.totpResultLoading = false;
      });
  }

  if (job.runMode === "totp_setup" && scan.includes("[2fa-already-enabled]")) {
    job.totpKnownEnabled = true;
    setStage(job, "working", "账号已经启用 2FA，正在收尾");
  }

  if (job.runMode === "totp_setup" && scan.includes("[ok] 2FA setup activated")) {
    setStage(job, "working", "2FA 已激活，正在安全保存密钥");
  }

  if (scan.includes("[security-check-required]")) {
    if (job.runMode === "totp_setup") {
      job.totpSetupError = "本次登录需要浏览器安全校验，2FA 尚未设置";
      touch(job);
      return;
    }
    if (job.runMode === "password_add") {
      job.passwordAddError = "添加密码需要浏览器安全校验，请稍后重试或更换代理 IP";
      touch(job);
      return;
    }
    requireBrowserSecurityCheck(job);
    return;
  }

  if (scan.includes("[profile-security-check-required]")) {
    if (job.runMode === "totp_setup") {
      job.totpSetupError = "账号资料校验未通过，2FA 尚未设置";
      touch(job);
      return;
    }
    if (job.runMode === "password_add") {
      job.passwordAddError = "账号资料校验未通过，密码尚未添加";
      touch(job);
      return;
    }
    requireProfileSecurityCheck(job);
    return;
  }

  if (scan.includes("ACCOUNT_PROFILE_REQUIRED")) {
    failAccountProfileRequired(job);
    return;
  }

  const sessionErrorLines = [...completeScan.matchAll(/\[(?:error|warn)\]\s*([^\r\n]+)/gi)];
  if (sessionErrorLines.some(([, message]) => loginSessionExpired(message))) {
    if (job.runMode === "totp_setup") {
      job.totpSetupError = "设置 2FA 时登录状态失效，请稍后重试";
      touch(job);
      return;
    }
    if (job.runMode === "password_add") {
      job.passwordAddError = "添加密码时登录状态失效，请稍后重试";
      touch(job);
      return;
    }
    requireReauthorization(job);
    return;
  }

  if (scan.includes("[auth-expired]")) {
    stopSmsPolling(job);
    releaseSmsNumber(job, "idle");
    job.currentPhone = null;
    job.phoneError = null;
    setStage(job, "starting", "新登录状态被服务端拒绝，正在自动重新获取邮箱验证码");
  }

  // Codex can ask for another email code after password/MFA login. Earlier
  // prompts in the parser tail must not override this new authentication phase.
  const codexEmailIndex = scan.lastIndexOf("[codex-email-verification] Codex authorization requires an additional email code.");
  const promptScan = codexEmailIndex >= 0 ? scan.slice(codexEmailIndex) : scan;
  if (promptScan.includes("Email OTP (r=resend, q=quit):")) {
    markAuthorizationRequirement(job, "emailOtp");
    const rejected = promptScan.includes("[email-otp-rejected]");
    setStage(
      job,
      "email_otp",
      rejected
        ? "邮箱验证码错误，请重新输入或重新发送"
        : job.mailApiUrl
          ? "正在等待收码接口返回新验证码，也可以手动输入"
          : "请输入邮箱验证码",
    );
    if (job.mailApiUrl) void beginMailPolling(job);
  }
  if (promptScan.includes("Password (q=quit):")) {
    markAuthorizationRequirement(job, "password");
    stopMailPolling(job);
    setStage(job, "password", "请输入账号密码");
  }
  if (promptScan.includes("2FA setup OTP (6 digits, q=quit):")) {
    setStage(job, "totp_setup_otp", "请将密钥添加到验证器后输入当前 6 位验证码");
  }
  const mfaReachedIndex = promptScan.lastIndexOf("[mfa] TOTP 2FA challenge reached.");
  const mfaPromptIndex = promptScan.lastIndexOf("2FA OTP (6 digits, q=quit):");
  if (mfaReachedIndex > mfaPromptIndex) {
    markAuthorizationRequirement(job, "mfa");
    setStage(job, "working", job.totpSecret ? "正在自动完成 2FA 验证" : "正在准备 2FA 验证");
  } else if (mfaPromptIndex > mfaReachedIndex) {
    markAuthorizationRequirement(job, "mfa");
    setStage(job, "mfa_otp", "请输入 6 位 2FA 验证码");
  }
  if (promptScan.includes("[mfa] Generated a 6-digit code from the configured 2FA key.")) {
    markAuthorizationAutomatic(job, "mfa");
  }
  const phoneNumberPromptIndex = promptScan.lastIndexOf("Phone number, E.164 format");
  const phoneOtpPromptIndex = promptScan.lastIndexOf("Phone OTP (r=resend, p=change phone, q=quit):");
  if (phoneNumberPromptIndex > phoneOtpPromptIndex) {
    stopMailPolling(job);
    setStage(job, "phone", "请输入需要绑定的手机号");
    if (job.smsRetryPending) scheduleSmsNumberRetry(job, job.smsError || "当前手机号不可用", { alreadyPending: true });
  } else if (phoneOtpPromptIndex > phoneNumberPromptIndex) {
    if (job.smsStatus !== "error") job.phoneError = null;
    setStage(
      job,
      "phone_otp",
      job.currentPhone ? `短信验证码已发送至 ${job.currentPhone}` : "请输入手机短信验证码",
    );
    if (job.smsOrderId && job.smsNumber === job.currentPhone) void beginSmsPolling(job);
  }

  const sendFailures = [...completeScan.matchAll(/\[warn\] Could not send SMS to (\+\d+):\s*([^\r\n]+)/g)];
  if (sendFailures.length) {
    const latest = sendFailures.at(-1);
    job.currentPhone = latest[1];
    job.phoneError = friendlyPhoneError(latest[2]);
    if (job.smsOrderId && job.smsNumber === job.currentPhone) {
      releaseSmsOrder(job, "error", "该平台手机号无法接收验证码，请重新取号或手动输入其他手机号");
    }
    setStage(job, "phone", `手机号 ${job.currentPhone} 无法接收验证码，请更换手机号`);
    scheduleSmsNumberRetry(job, job.phoneError || "当前手机号无法接收验证码");
  }

  const validationFailures = [...scan.matchAll(/\[warn\] Phone OTP validation failed:\s*([^\r\n]+)/g)];
  if (validationFailures.length) {
    const validationMessage = validationFailures.at(-1)[1];
    job.phoneError = friendlyPhoneOtpError(validationMessage);
    stopSmsPolling(job);
    if (job.smsStatus === "submitted") {
      job.smsStatus = "error";
      job.smsError = "平台返回的验证码未通过验证，请重新发送或更换手机号";
    }
    setStage(
      job,
      "phone_otp",
      job.currentPhone ? `请重新输入发送至 ${job.currentPhone} 的验证码` : "请重新输入手机验证码",
    );
    if (shouldChangePhoneAfterOtpFailure(validationMessage)) {
      job.smsError = job.phoneError;
      appendJobLog(job, "[sms] 当前手机号已被服务端拒绝，停止提交旧验证码并自动返回换号步骤。\n");
      const automaticRotation = Boolean(job.smsProviderConfig && job.smsOrderId);
      void submitJobInput(job, { action: "change_phone", value: "" }, {
        preservePhoneError: true,
        automaticRotation,
      }).catch((error) => {
        failJob(job, `无法自动返回换号步骤：${error.message}`);
      });
      touch(job);
      return;
    }
  }
  if (scan.includes("[ok] Phone OTP validated")) {
    if (job.smsPoolMode && job.smsPoolContext) void queueSmsPoolTask(job, () => reconcileSmsPool(job)).catch(() => {});
    else {
      job.phoneVerifiedAt ||= new Date().toISOString();
      completeSmsNumber(job);
    }
  }
  if (scan.includes("[phone-verification-evidence]")) void queueSmsPoolTask(job, () => reconcileSmsPool(job)).catch(() => {});
  if (scan.includes("[5/5] Select workspace") || scan.includes("[6/6] Convert OAuth callback")) {
    setStage(job, "finalizing", "正在完成授权并生成文件");
  }
  if (scan.includes("[4/5] Existing workspace/session selected")) {
    setStage(job, "finalizing", "账号已绑定手机号，正在继续授权");
  }
  if (scan.includes("[ok] Saved sub2api import:")) {
    job.resultSaved = true;
    setStage(job, "finalizing", "导入文件已生成，正在收尾");
  }
  if (job.status === "phone" && job.pendingSmsSetup && !job.smsNumberAcquisitionPromise) {
    const setup = job.pendingSmsSetup;
    const runId = job.runId;
    void withEmailJobLock(job.email, async () => {
      if (job.runId !== runId || job.status !== "phone" || job.pendingSmsSetup !== setup || job.smsNumberAcquisitionPromise) return;
      job.pendingSmsSetup = null;
      job.phoneBindingStartedAt ||= new Date().toISOString();
      job.phoneBindingRequested = true;
      await acquireSmsNumber(job, setup.id, setup.config);
    }).catch(error => {
      if (job.runId !== runId) return;
      job.smsError = safeSmsProviderError(error, setup.config?.apiKey);
      job.smsStatus = "error";
      touch(job);
    });
  }
  if (job.accountInsightsDetecting) setStage(job, "finalizing", "正在检测额度、订阅和重置次数");
  if (scan.includes("[ok] Account password added and saved securely")) {
    setStage(job, "finalizing", "密码已添加，正在安全保存新密码");
  }
  const errorMatches = [...completeScan.matchAll(/\[error\]\s*([^\r\n]+)/g)];
  if (errorMatches.length) {
    const errorMessage = extractResponseMessage(errorMatches.at(-1)[1]);
    if (job.runMode === "totp_setup") {
      job.totpSetupError = errorMessage;
    } else if (job.runMode === "password_add") {
      job.passwordAddError = errorMessage;
    } else {
      failJob(job, errorMessage);
    }
  }
  touch(job);
}

async function restartAfterProxyRisk(job, options = {}) {
  if (job.proxyRiskRestarting || isTerminalStatus(job.status)) return;
  job.proxyRiskRestarting = true;
  const mode = job.runMode || job.queuedMode || "full";
  try {
    if (!job.proxyUrl) {
      if (job.directTlsFallbackAttempted) {
        finishProxyRiskRetries(job, "Cloudflare 安全校验未能完成，直连 TLS 指纹筛选已经使用过，请稍后重试");
        return;
      }
      job.directTlsFallbackAttempted = true;
      const fallbackProfile = await directTlsProfileProbe.resolve();
      appendJobLog(job, `[tls] Cloudflare 求解未完成，正在启用直连 TLS 指纹筛选兜底（${fallbackProfile}）。\n`);
    } else if (!proxySupportsSessionRotation(job.proxyUrl) && !(job.proxySource === "workspace" && proxyPool.canRotate({ mode: "workspace" }))) {
      finishProxyRiskRetries(
        job,
        "当前代理没有可识别的会话编号，无法自动轮换；请更换代理配置后重试",
      );
      return;
    }
    if ((job.proxyRiskRetryCount || 0) >= MAX_PROXY_RISK_RETRIES) {
      finishProxyRiskRetries(job, `代理会话已自动更换 ${MAX_PROXY_RISK_RETRIES} 次，仍然触发安全校验`);
      return;
    }
    if (options.connectionFailure) {
      job.proxyConnectionFailureCount = (job.proxyConnectionFailureCount || 0) + 1;
      if (job.proxyConnectionFailureCount >= MAX_PROXY_CONNECTION_FAILURES) {
        finishProxyRiskRetries(
          job,
          `代理连接连续失败 ${MAX_PROXY_CONNECTION_FAILURES} 次，已停止自动重试`,
        );
        return;
      }
    }

    stopMailPolling(job);
    stopSmsPolling(job);
    releaseSmsNumber(job, "idle");
    job.queueRunId = null;
    job.runId = crypto.randomUUID();
    const restartRunId = job.runId;
    job.child?.kill("SIGTERM");
    job.child = null;
    if (job.proxySource === "workspace") {
      if (!proxyPool.current().length) {
        finishProxyRiskRetries(job, "代理池已清空，请重新配置后重试");
        return;
      }
      const nextProxy = proxyPool.resolve({ mode: "workspace" });
      job.proxyUrl = nextProxy || null;
      job.hasProxyCredential = Boolean(nextProxy);
      await saveStoredLoginCredentials(job.email, job);
    }
    if (mode === "full") await removePrivateFile(job.checkpointPath);
    job.parserTail = "";
    job.lastError = null;
    job.currentPhone = null;
    job.phoneError = null;
    job.securityCheckRequired = false;
    job.restartRequired = false;
    appendJobLog(
      job,
      options.connectionFailure
        ? `[proxy] 代理连接失败，HTTP 检测次数仍为 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES}；连接失败 ${job.proxyConnectionFailureCount}/${MAX_PROXY_CONNECTION_FAILURES}。\n`
        : `[proxy] 登录阶段触发安全校验，已使用 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES} 个代理会话，正在继续更换。\n`,
    );
    if (options.connectionFailure) {
      const retryDelay = Math.min(
        PROXY_CONNECTION_RETRY_MAX_MS,
        PROXY_CONNECTION_RETRY_BASE_MS * (2 ** Math.min(job.proxyConnectionFailureCount - 1, 4)),
      );
      job.status = "starting";
      job.prompt = `代理连接失败，${Math.ceil(retryDelay / 1_000)} 秒后更换会话`;
      touch(job);
      await saveJobMetadata(job);
      await delay(retryDelay);
      if (job.runId !== restartRunId || isTerminalStatus(job.status)) return;
    }
    job.proxyRiskRestarting = false;
    enqueueJob(
      job,
      mode,
      options.connectionFailure
        ? `代理连接失败，正在更换会话；HTTP 检测次数仍为 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES}`
        : `代理触发安全校验，已使用 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES} 个代理会话`,
    );
  } finally {
    job.proxyRiskRestarting = false;
  }
}

function finishProxyRiskRetries(job, message) {
  job.proxyRiskRestarting = false;
  if (job.runMode === "totp_setup" || job.queuedMode === "totp_setup") {
    restoreTotpSetupFailure(job, message);
    return;
  }
  if (job.runMode === "password_add" || job.queuedMode === "password_add") {
    restorePasswordAddFailure(job, message);
    scheduleQueuedJobs();
    return;
  }
  if (job.resultSaved) {
    job.status = "completed";
    job.prompt = "原授权文件仍然可用，自动更换代理未能完成本次操作";
    job.lastError = message;
    job.runMode = null;
    job.child?.kill("SIGTERM");
    job.child = null;
    touch(job);
    void saveJobMetadata(job).catch(() => {});
    scheduleQueuedJobs();
    return;
  }
  failJob(job, message);
  job.child?.kill("SIGTERM");
  job.child = null;
  scheduleQueuedJobs();
}

function requireReauthorization(job) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  stopSmsPolling(job);
  job.status = "reauth_required";
  releaseSmsNumber(job, "idle");
  job.pendingSmsSetup = null;
  job.prompt = LOGIN_EXPIRED_MESSAGE;
  job.lastError = LOGIN_EXPIRED_MESSAGE;
  job.currentPhone = null;
  job.phoneError = null;
  job.loginCheckpointAvailable = false;
  job.restartRequired = true;
  appendJobLog(job, `[auth] ${LOGIN_EXPIRED_MESSAGE}；已停止本次任务和自动取号。\n`);
  job.child?.kill("SIGTERM");
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

function requireBrowserSecurityCheck(job) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "failed";
  job.prompt = "手机号绑定需要浏览器安全校验";
  job.lastError = "邮箱登录已经成功，但服务端拒绝了本次纯协议短信请求；可以手动重试，若仍被拒绝则需要稍后再试";
  job.phoneError = null;
  job.securityCheckRequired = true;
  job.child?.kill("SIGTERM");
  touch(job);
}

function requireProfileSecurityCheck(job) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "failed";
  job.prompt = "账号资料创建需要安全校验";
  job.lastError = "邮箱验证码已经通过，但账号资料创建仍被 Sentinel 安全校验拒绝；可以点击重新授权再次生成动态校验令牌";
  job.phoneError = null;
  job.securityCheckRequired = true;
  job.child?.kill("SIGTERM");
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

function failAccountProfileRequired(job) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "failed";
  job.prompt = "账号注册资料未完成";
  job.lastError = "邮箱验证已经成功，但该邮箱还没有完成账号资料填写。请先在官方页面完成姓名和出生日期后再重新授权。";
  job.phoneError = null;
  job.child?.kill("SIGTERM");
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

function markResumeAvailable(job, reason = "登录流程中断") {
  stopMailPolling(job);
  stopSmsPolling(job);
  job.status = "resume_available";
  job.prompt = "邮箱登录检查点仍然有效，可以继续手机号绑定";
  job.lastError = `${reason}，继续时会优先恢复已保存状态；状态失效才重新获取邮箱验证码`;
  job.child = null;
  job.currentPhone = null;
  job.loginCheckpointAvailable = true;
  touch(job);
}

function friendlyPhoneError(message) {
  const text = String(message || "");
  if (/suspicious behavior/i.test(text)) return "该手机号触发了风控，请更换手机号或稍后重试";
  if (/too many|rate.?limit|HTTP 429/i.test(text)) return "短信发送过于频繁，请稍后重试或更换手机号";
  if (/already|used|unsupported|invalid phone/i.test(text)) return "该手机号不可用或已被使用，请更换手机号";
  return "短信验证码发送失败，请更换手机号后重试";
}

function extractResponseMessage(value) {
  const text = String(value || "").trim();
  const jsonAt = text.indexOf("{");
  if (jsonAt >= 0) {
    try {
      const payload = JSON.parse(text.slice(jsonAt));
      const message = payload?.error?.message || payload?.message;
      if (typeof message === "string" && message.trim()) return message.trim();
    } catch {}
  }
  const match = text.match(/"message"\s*:\s*"((?:\\.|[^"\\])*)"/i);
  if (match) {
    try {
      return JSON.parse(`"${match[1]}"`).trim();
    } catch {
      return match[1].replace(/\\"/g, '"').replace(/\\n/g, "\n").trim();
    }
  }
  return text;
}

function friendlyPhoneOtpError(message) {
  const text = String(message || "");
  if (/phone_recently_used|phone number was recently used/i.test(text)) {
    return "该手机号近期已被使用，已停止重复提交，请更换手机号";
  }
  if (/phone_number_in_use|phone number already in use/i.test(text)) {
    return "该手机号已绑定其他账号，请更换手机号";
  }
  if (/expired/i.test(text)) return "手机验证码已过期，请重新发送或更换手机号";
  if (/too many|rate.?limit|HTTP 429/i.test(text)) {
    return "验证次数过多，已停止自动提交，请稍后更换手机号";
  }
  return "手机验证码不正确，请重新输入；也可以重新发送或更换手机号";
}

function shouldChangePhoneAfterOtpFailure(message) {
  return /phone_recently_used|phone number was recently used|phone_number_in_use|phone number already in use|too many|rate.?limit|HTTP 429/i
    .test(String(message || ""));
}

function acquireCustomSmsEntry(entries) {
  const poolKey = crypto.createHash("sha256")
    .update(JSON.stringify(entries))
    .digest("base64url");
  const nextIndex = customSmsPoolPositions.get(poolKey) || 0;
  if (nextIndex >= entries.length) return null;
  customSmsPoolPositions.set(poolKey, nextIndex + 1);
  return entries[nextIndex];
}

function phonePoolPaths(job, runId = job.smsPoolContext?.runId || job.runId) {
  const suffix = /^[a-f0-9-]{36}$/i.test(String(runId || "")) ? runId : "unavailable";
  const directory = path.dirname(job.outputPath);
  return { context: path.join(directory, `phone-pool-context-${suffix}.json`), result: path.join(directory, `phone-pool-result-${suffix}.json`) };
}

function publicPoolBilling(job) {
  const value = job.smsPoolBilling;
  if (!value || !job.smsPoolOperationId) return null;
  return { state: String(value.state || "reserved"), fee: Number(value.fee) || 0, reserved: Number(value.reserved) || 0,
    operationId: job.smsPoolOperationId, categoryId: value.categoryId || job.smsPoolCategoryId || "other", categoryName: value.categoryName || "其他", categoryFeeVersion: value.categoryFeeVersion || job.smsPoolFeeVersion || 1, categoryFee: value.categoryFee ?? (value.fee > 0 ? value.fee : job.smsPoolExpectedFee) };
}

function updatePoolBilling(job, value) {
  if (value) job.smsPoolBilling = { state: value.state, fee: Number(value.fee) || 0, reserved: Number(value.reserved) || 0, maxAttempts: Number(value.maxAttempts) || MAX_SMS_NUMBER_MAX_ATTEMPTS,
    categoryId: value.categoryId || job.smsPoolCategoryId || "other", categoryName: value.categoryName || job.smsPoolBilling?.categoryName || "其他", categoryFeeVersion: value.categoryFeeVersion || job.smsPoolFeeVersion || 1, categoryFee: value.categoryFee ?? job.smsPoolBilling?.categoryFee ?? (value.fee > 0 ? value.fee : job.smsPoolExpectedFee) };
  touch(job);
}

function queueSmsPoolTask(job, callback) {
  const task = (job.smsPoolTask || Promise.resolve()).catch(() => {}).then(callback);
  job.smsPoolTask = task.catch(async () => {
    if (job.smsPoolOperationId && !["verified", "released"].includes(job.smsPoolBilling?.state)) {
      updatePoolBilling(job, { ...job.smsPoolBilling, state: "unknown" });
      job.smsError = "接码结算结果待核实，请稍后检查";
      await saveJobMetadata(job).catch(() => {});
    }
  });
  return task;
}

async function reconcileSmsPool(job, { finish = false, reason = "" } = {}) {
  if (!smsPool || !job.smsPoolOperationId) return;
  if (job.smsPoolBilling?.state === "queued") {
    if (finish) updatePoolBilling(job, { ...job.smsPoolBilling, state: "released", reserved: 0 });
    await saveJobMetadata(job);
    return;
  }
  if (job.smsPoolBilling?.state === "unknown") {
    const recovered = await smsPool.recover(job.smsPoolOperationId);
    updatePoolBilling(job, recovered);
    if (["verified", "released"].includes(recovered.state)) {
      job.smsPoolSubmissionPending = false;
      job.smsError = null;
      if (recovered.state === "verified") {
        job.phoneVerifiedAt ||= recovered.settledAt ? new Date(recovered.settledAt).toISOString() : new Date().toISOString();
        const context = job.smsPoolContext;
        const history = job.smsOrders?.find(row => row.orderId === context?.orderId && row.providerId === context?.providerId);
        if (history) history.verifiedAt = job.phoneVerifiedAt;
        if (context && job.smsOrderId === context.orderId && job.smsClient) completeSmsNumber(job);
        else job.smsStatus = "completed";
      } else job.smsStatus = "idle";
      await saveJobMetadata(job);
      return;
    }
  }
  if (job.smsPoolBilling?.state === "released") { job.smsPoolSubmissionPending = false; await saveJobMetadata(job); return; }
  let evidence = null;
  if (job.smsPoolContext) {
    try { evidence = await readPhoneEvidence(phonePoolPaths(job).result, job.smsPoolContext); }
    catch { job.smsPoolSubmissionPending = true; }
  }
  if (evidence?.state === "verified") {
    const context = job.smsPoolContext;
    if (job.smsPoolBilling?.state !== "verified") {
      const billing = await smsPool.verified({ operationId: job.smsPoolOperationId, allocationId: context.allocationId,
        providerId: context.providerId, orderId: context.orderId, jobId: context.jobId, runId: context.runId, evidence });
      updatePoolBilling(job, billing);
    }
    job.smsPoolSubmissionPending = false;
    job.phoneVerifiedAt ||= evidence.verifiedAt || evidence.at;
    const history = job.smsOrders?.find(row => row.orderId === context.orderId && row.providerId === context.providerId);
    if (history) history.verifiedAt = job.phoneVerifiedAt;
    if (job.smsOrderId === context.orderId && job.smsClient) completeSmsNumber(job);
  } else if (evidence?.state === "rejected") job.smsPoolSubmissionPending = false;
  else if (["pending", "unknown"].includes(evidence?.state)) job.smsPoolSubmissionPending = true;
  if (finish && !["verified", "released"].includes(job.smsPoolBilling?.state)) {
    if (evidence?.state === "rejected" && job.smsPoolContext) await smsPool.abandon({ operationId: job.smsPoolOperationId,
      allocationId: job.smsPoolContext.allocationId, reason: "手机验证码已被明确拒绝", confirmedFailure: true });
    const value = await smsPool.release({ operationId: job.smsPoolOperationId, reason,
      uncertain: Boolean(job.smsPoolSubmissionPending || job.smsPoolBilling?.state === "unknown") });
    updatePoolBilling(job, value);
  }
  await saveJobMetadata(job);
}

async function refreshSmsPoolStates() {
  if (!smsPool) return;
  await Promise.allSettled([...jobs.values()].filter(job => job.smsPoolOperationId && job.smsPoolBilling?.state === "unknown")
    .map(job => queueSmsPoolTask(job, () => reconcileSmsPool(job))));
}

async function abandonPoolAllocation(job, reason) {
  if (!smsPool || !job.smsPoolOperationId || !job.smsPoolContext) return;
  await reconcileSmsPool(job);
  if (job.smsPoolSubmissionPending || job.smsPoolBilling?.state === "unknown") throw httpError(409, "上次手机验证结果待核实，暂不能更换号码");
  if (job.smsPoolBilling?.state === "verified") return;
  const context = job.smsPoolContext;
  const evidence = await readPhoneEvidence(phonePoolPaths(job).result, context);
  await smsPool.abandon({ operationId: job.smsPoolOperationId, allocationId: context.allocationId, reason,
    confirmedFailure: evidence?.state === "rejected" });
  job.smsPoolContext = null;
  await fs.rm(phonePoolPaths(job, context.runId).context, { force: true });
  await fs.rm(phonePoolPaths(job, context.runId).result, { force: true });
  await saveJobMetadata(job);
}

async function recoverSmsPoolJobs() {
  if (!smsPool) return;
  for (const job of jobs.values()) {
    if (!job.smsPoolOperationId) continue;
    try {
      const recovered = await smsPool.recover(job.smsPoolOperationId);
      updatePoolBilling(job, recovered);
      if (recovered?.allocation) {
        const allocation = recovered.allocation;
        job.smsPoolContext ||= { operationId: job.smsPoolOperationId, allocationId: allocation.allocationId,
          jobId: job.id, runId: allocation.runId || recovered.runId, orderId: allocation.order?.requestId, providerId: allocation.providerId };
        if (allocation.config) {
          job.smsProviderConfig = allocation.config;
          job.smsProviderId = allocation.providerId;
          job.smsClient = allocation.client || poolProviderClient(allocation.providerId, allocation.config);
          job.smsOrderId = allocation.order?.requestId || job.smsOrderId;
        }
      }
      await reconcileSmsPool(job, { finish: true, reason: "重启恢复" });
    } catch (error) {
      if (error.status === 404) {
        job.smsPoolOperationId = null;
        job.smsPoolBilling = null;
        job.smsPoolContext = null;
        job.smsPoolSubmissionPending = false;
      } else {
        updatePoolBilling(job, { ...job.smsPoolBilling, state: "unknown" });
        job.smsPoolSubmissionPending = true;
      }
      await saveJobMetadata(job).catch(() => {});
    }
  }
}

function poolProviderClient(providerId, config) {
  return createSmsProvider(providerId, config, { lubanApiBase: process.env.LUBAN_SMS_API_BASE,
    smsBowerApiBase: process.env.SMSBOWER_API_BASE, heroSmsApiBase: process.env.HERO_SMS_API_BASE,
    daxiguaSmsApiBase: process.env.DAXIGUA_SMS_API_BASE });
}

async function acquirePoolSmsNumber(job, config) {
  validatedSmsSetup({ id: "pool", config });
  await job.smsPoolTask;
  if (job.smsPoolOperationId && !["verified", "released"].includes(job.smsPoolBilling?.state) && (job.smsPoolCategoryId || job.smsPoolBilling?.categoryId || "other") !== config.categoryId) throw httpError(409, "当前接码操作已固定分类，请先结束当前操作再切换分类");
  if (job.smsPoolBilling?.state === "unknown" || job.smsPoolSubmissionPending) {
    await queueSmsPoolTask(job, () => reconcileSmsPool(job));
    if (job.smsPoolBilling?.state === "unknown" || job.smsPoolSubmissionPending) throw httpError(409, "上次接码结果待核实，暂不能再次取号");
  }
  if (job.smsPoolContext && !["verified", "released"].includes(job.smsPoolBilling?.state)) {
    await queueSmsPoolTask(job, () => abandonPoolAllocation(job, "更换号码"));
  }
  if (!job.smsPoolOperationId || ["verified", "released"].includes(job.smsPoolBilling?.state)) {
    job.smsPoolOperationId = crypto.randomUUID();
    job.smsPoolContext = null;
    job.smsPoolSubmissionPending = false;
    job.smsNumberAttempt = 0;
    const category = await smsPool.summary(config.categoryId);
    job.smsPoolCategoryId = config.categoryId; job.smsPoolFeeVersion = config.feeVersion ?? category.feeVersion;
    job.smsPoolExpectedFee = config?.quotedFee ?? category.fee;
    updatePoolBilling(job, { state: "queued", fee: job.smsPoolExpectedFee, reserved: 0, categoryId: category.id, categoryName: category.name, categoryFeeVersion: job.smsPoolFeeVersion });
    await saveJobMetadata(job);
  }
  job.smsPoolMode = true;
  job.phoneBindingStartedAt ||= new Date().toISOString();
  job.phoneBindingRequested = true;
  job.smsNumberMaxAttempts = job.smsPoolBilling?.maxAttempts || MAX_SMS_NUMBER_MAX_ATTEMPTS;
  job.smsNumberRetryIntervalMs = DEFAULT_SMS_NUMBER_RETRY_INTERVAL_MS;
  startPoolSmsNumberAcquisition(job);
}

function startPoolSmsNumberAcquisition(job) {
  const token = crypto.randomUUID();
  const runId = job.runId;
  const operationId = job.smsPoolOperationId;
  job.smsNumberAcquisitionToken = token;
  job.smsStatus = "requesting";
  job.smsError = null;
  job.smsRetryPending = false;
  touch(job);
  const operation = (async () => {
    await job.smsPoolTask;
    const canContinue = () => !shuttingDown && options.isEnabled() && job.smsNumberAcquisitionToken === token
      && job.runId === runId && job.status === "phone" && Boolean(job.child);
    if (!canContinue() && ["queued", "released"].includes(job.smsPoolBilling?.state)) {
      updatePoolBilling(job, { ...job.smsPoolBilling, state: "released", reserved: 0 });
      job.smsStatus = "idle";
      return;
    }
    let reserved = job.smsPoolBilling?.state !== "queued";
    while (!reserved) {
      if (!canContinue()) {
        updatePoolBilling(job, { ...job.smsPoolBilling, state: "released", reserved: 0 });
        job.smsStatus = "idle";
        return;
      }
      assertSmsProviderAllowed("pool");
      try {
        const billing = await smsPool.begin({ operationId, jobId: job.id, email: job.email, runId,
          categoryId: job.smsPoolCategoryId || "other", feeVersion: job.smsPoolFeeVersion || undefined, expectedFee: job.smsPoolExpectedFee, actorId: job.smsPoolActorId || options.cdkId });
        updatePoolBilling(job, billing);
        job.smsNumberMaxAttempts = billing.maxAttempts || MAX_SMS_NUMBER_MAX_ATTEMPTS;
        reserved = true;
        await saveJobMetadata(job);
      } catch (error) {
        if (error.code !== "SMS_POOL_BUSY") throw error;
        updatePoolBilling(job, { state: "queued", fee: job.smsPoolExpectedFee, reserved: 0 });
        job.smsError = "等待接码池空闲名额，尚未预留或扣除次数";
        await saveJobMetadata(job);
        await delay(500);
      }
    }
    if (!canContinue()) {
      updatePoolBilling(job, await smsPool.release({ operationId, reason: "排队任务已停止" }));
      return;
    }
    assertSmsProviderAllowed("pool");
    job.smsError = null;
    const allocation = await smsPool.getNumber({ operationId, canContinue });
    const client = allocation.client || poolProviderClient(allocation.providerId, allocation.config);
    await withEmailJobLock(job.email, async () => {
      if (job.smsNumberAcquisitionToken !== token || job.runId !== runId || job.status !== "phone" || !job.child) {
        await smsPool.abandon({ operationId, allocationId: allocation.allocationId, reason: "取号后任务已停止" });
        updatePoolBilling(job, await smsPool.release({ operationId, reason: "取号后任务已停止" }));
        return;
      }
      job.smsNumberAttempt += 1;
      job.smsClient = client;
      job.smsProviderId = allocation.providerId;
      job.smsProviderName = "接码池";
      job.smsServiceLabel = "管理员接码池";
      job.smsProviderConfig = allocation.config;
      job.smsOrderId = String(allocation.order.requestId);
      job.smsNumber = allocation.order.number;
      job.smsStatus = "number_acquired";
      job.smsPoolContext = { operationId, allocationId: allocation.allocationId, jobId: job.id, runId,
        orderId: job.smsOrderId, providerId: allocation.providerId };
      job.smsPoolSubmissionPending = false;
      const history = recordSmsOrder(job, allocation.order);
      history.poolEntryId = allocation.poolEntryId || allocation.entryId;
      history.poolOperationId = operationId;
      await writePhoneEvidence(phonePoolPaths(job, runId).context, { version: 1, ...job.smsPoolContext, phone: allocation.order.number });
      await saveJobMetadata(job);
      await submitJobInput(job, { action: "phone", value: allocation.order.number }, { source: "sms-provider" });
    });
  })();
  job.smsNumberAcquisitionPromise = operation;
  void operation.catch(async error => {
    if (job.smsPoolOperationId !== operationId) return;
    job.smsStatus = "error";
    job.smsError = error.code === "SMS_PROVIDER_FORBIDDEN" ? error.message
      : error.code === "SMS_POOL_FEE_CHANGED" ? "接码池收费已变更，请重新确认后开始"
      : error.code === "INSUFFICIENT_QUOTA" ? "可用次数不足以使用接码池，请补充次数后重试"
      : "接码池暂未取得可用号码，请稍后重试";
    if (job.smsPoolBilling?.state === "queued") updatePoolBilling(job, { ...job.smsPoolBilling, state: "released", reserved: 0 });
    else {
      try { updatePoolBilling(job, await smsPool.release({ operationId, reason: error.code || "取号失败", uncertain: Boolean(error.uncertain) })); }
      catch { updatePoolBilling(job, { ...job.smsPoolBilling, state: "unknown" }); }
    }
    touch(job);
    await saveJobMetadata(job);
  }).finally(async () => {
    if (job.smsNumberAcquisitionPromise === operation) job.smsNumberAcquisitionPromise = null;
    touch(job);
    await saveJobMetadata(job).catch(() => {});
  });
}

async function acquireSmsNumber(job, providerId, config) {
  assertSmsProviderAllowed(providerId);
  if (job.phoneBindingEnabled === false) throw httpError(409, "该任务已关闭接码，不会申请手机号");
  requireStage(job, "phone");
  if (job.smsStatus === "requesting" || job.smsNumberAcquisitionPromise) {
    throw httpError(409, "正在获取手机号，请不要重复提交");
  }
  if (providerId === "pool") return acquirePoolSmsNumber(job, config);
  if (job.smsPoolOperationId && !["verified", "released"].includes(job.smsPoolBilling?.state)) {
    await queueSmsPoolTask(job, () => reconcileSmsPool(job, { finish: true, reason: "切换接码方式" }));
    if (job.smsPoolBilling?.state === "unknown") throw httpError(409, "上次接码结果待核实，请先核对结果");
  }
  job.smsPoolMode = false;

  let smsClient;
  try {
    smsClient = createSmsProvider(providerId, config, {
      lubanApiBase: process.env.LUBAN_SMS_API_BASE,
      smsBowerApiBase: process.env.SMSBOWER_API_BASE,
      heroSmsApiBase: process.env.HERO_SMS_API_BASE,
      daxiguaSmsApiBase: process.env.DAXIGUA_SMS_API_BASE,
      acquireCustomSmsEntry,
    });
  } catch (error) {
    throw httpError(400, safeSmsProviderError(error, config?.apiKey));
  }

  const retryConfig = normalizeSmsNumberRetryConfig(config);
  job.phoneBindingStartedAt ||= new Date().toISOString();
  job.phoneBindingRequested = true;
  releaseSmsNumber(job, "idle");
  job.smsProviderConfig = { ...config };
  job.smsClient = smsClient;
  job.smsProviderId = smsClient.id;
  job.smsProviderName = smsClient.name;
  job.smsServiceLabel = smsClient.serviceLabel;
  job.smsNumberMaxAttempts = retryConfig.maxAttempts;
  job.smsNumberRetryIntervalMs = retryConfig.retryIntervalMs;
  job.smsNumberAttempt = 0;
  job.smsRetryPending = false;
  startSmsNumberAcquisition(job, { resetAttempts: false });
}

function normalizeSmsNumberRetryConfig(config = {}) {
  const rawAttempts = config.maxRotationAttempts ?? config.maxAttempts;
  const rawIntervalSeconds = config.rotationIntervalSeconds;
  const rawIntervalMs = config.numberRetryIntervalMs ?? config.retryIntervalMs;
  const attempts = rawAttempts === undefined || String(rawAttempts).trim() === ""
    ? DEFAULT_SMS_NUMBER_MAX_ATTEMPTS
    : Number(rawAttempts);
  const intervalMs = rawIntervalSeconds !== undefined && String(rawIntervalSeconds).trim() !== ""
    ? Number(rawIntervalSeconds) * 1_000
    : rawIntervalMs === undefined || String(rawIntervalMs).trim() === ""
      ? DEFAULT_SMS_NUMBER_RETRY_INTERVAL_MS
      : Number(rawIntervalMs);
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > MAX_SMS_NUMBER_MAX_ATTEMPTS) {
    throw httpError(400, `自动取号最大次数必须是 1 到 ${MAX_SMS_NUMBER_MAX_ATTEMPTS} 之间的整数`);
  }
  if (!Number.isFinite(intervalMs) || intervalMs < 0 || intervalMs > MAX_SMS_NUMBER_RETRY_INTERVAL_MS) {
    throw httpError(400, `自动换号间隔必须是 0 到 ${MAX_SMS_NUMBER_RETRY_INTERVAL_MS / 1_000} 秒`);
  }
  return {
    maxAttempts: attempts,
    retryIntervalMs: Math.round(intervalMs),
  };
}

function startSmsNumberAcquisition(job, { resetAttempts = true } = {}) {
  if (job.smsPoolMode) { startPoolSmsNumberAcquisition(job); return; }
  if (!job.smsProviderConfig || !job.smsProviderId) return;
  if (resetAttempts) job.smsNumberAttempt = 0;
  const token = crypto.randomUUID();
  job.smsNumberAcquisitionToken = token;
  job.smsStatus = "requesting";
  job.smsError = null;
  job.smsRetryPending = false;
  touch(job);
  void saveJobMetadata(job).catch(() => {});

  const operation = runSmsNumberAcquisition(job, token);
  job.smsNumberAcquisitionPromise = operation;
  void operation.catch((error) => {
    if (job.smsNumberAcquisitionToken !== token || isTerminalStatus(job.status)) return;
    job.smsStatus = "error";
    job.smsError = safeSmsProviderError(error, job.smsClient?.apiKey);
    touch(job);
    void saveJobMetadata(job).catch(() => {});
  });
}

async function runSmsNumberAcquisition(job, token) {
  try {
    while (job.smsNumberAcquisitionToken === token && job.status === "phone" && job.child) {
      const outcome = await withEmailJobLock(job.email, () => acquireSmsNumberAttempt(job, token));
      if (outcome !== "retry") return;
      if (job.smsNumberAttempt >= job.smsNumberMaxAttempts) return;
      await delay(job.smsNumberRetryIntervalMs);
    }
  } finally {
    if (job.smsNumberAcquisitionToken === token) {
      job.smsNumberAcquisitionPromise = null;
      touch(job);
      void saveJobMetadata(job).catch(() => {});
    }
  }
}

async function acquireSmsNumberAttempt(job, token) {
  if (job.smsNumberAcquisitionToken !== token || job.status !== "phone" || !job.child) return "stopped";
  const smsClient = job.smsClient;
  const providerConfig = job.smsProviderConfig;
  if (!smsClient) return "stopped";
  assertSmsProviderAllowed(job.smsPoolMode ? "pool" : job.smsProviderId);
  job.smsNumberAttempt += 1;
  const attempt = job.smsNumberAttempt;
  job.smsStatus = "requesting";
  job.smsError = attempt > 1
    ? `正在自动获取第 ${attempt}/${job.smsNumberMaxAttempts} 个手机号`
    : null;
  touch(job);

  let order = null;
  try {
    order = await smsClient.getNumber();
    const history = recordSmsOrder({ ...job, smsOrders: job.smsOrders ||= [], smsProviderId: smsClient.id, smsProviderName: smsClient.name, smsProviderConfig: providerConfig }, order);
    await saveJobMetadata(job);
    if (job.smsNumberAcquisitionToken !== token || job.status !== "phone" || !job.child) {
      history.status = "cancel_pending";
      history.endedAt = new Date().toISOString();
      await smsClient.release(order.requestId).then(() => { history.status = "cancel_requested"; }, () => { history.status = "cancel_failed"; });
      await saveJobMetadata(job);
      return "stopped";
    }
    job.smsOrderId = order.requestId;
    job.smsNumber = order.number;
    job.smsStatus = "number_acquired";
    job.smsError = null;
    await saveJobMetadata(job);
    appendJobLog(job, `[sms] 已从 ${smsClient.name} 获取第 ${attempt}/${job.smsNumberMaxAttempts} 个手机号并提交，等待短信发送结果。\n`);
    await submitJobInput(job, { action: "phone", value: order.number }, { source: "sms-provider" });
    return "success";
  } catch (error) {
    if (order?.requestId && job.smsOrderId === order.requestId) {
      releaseSmsOrder(job, "requesting", safeSmsProviderError(error, smsClient.apiKey));
    }
    if (error?.status === 409 && (job.status !== "phone" || !job.child)) return "stopped";
    const message = safeSmsProviderError(error, smsClient.apiKey);
    if (error?.manualReview) {
      job.smsStatus = "error";
      job.smsError = `${message}，已停止自动取号，请先核查平台订单`;
      appendJobLog(job, `[sms] ${smsClient.name} 订单需要核查，停止自动取号：${message}\n`);
      touch(job);
      await saveJobMetadata(job);
      return "done";
    }
    if (job.smsNumberAttempt >= job.smsNumberMaxAttempts) {
      job.smsStatus = "error";
      job.smsError = `${message}（已达到自动取号上限 ${job.smsNumberMaxAttempts} 次）`;
      appendJobLog(job, `[sms] 自动取号失败，已达到 ${job.smsNumberMaxAttempts} 次上限：${message}\n`);
    } else {
      job.smsStatus = "requesting";
      job.smsError = `${message}，${formatSeconds(job.smsNumberRetryIntervalMs)} 秒后自动换号（${job.smsNumberAttempt + 1}/${job.smsNumberMaxAttempts}）`;
      appendJobLog(job, `[sms] 第 ${attempt}/${job.smsNumberMaxAttempts} 次取号失败：${message}，将自动重试。\n`);
    }
    touch(job);
    await saveJobMetadata(job);
    return job.smsNumberAttempt >= job.smsNumberMaxAttempts ? "done" : "retry";
  }
}

function formatSeconds(milliseconds) {
  const seconds = Number(milliseconds || 0) / 1_000;
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
}

function requestAutomaticSmsRotation(job, reason) {
  if (
    job.status !== "phone_otp"
    || !job.child
    || !job.smsProviderConfig
    || !job.smsProviderId
    || !job.smsOrderId
    || job.smsRetryPending
    || job.smsNumberAcquisitionPromise
  ) return;
  if (!smsProviderAllowed(job.smsPoolMode ? "pool" : job.smsProviderId)) {
    job.smsStatus = "error"; job.smsError = "当前 CDK 已停用此接码方式，自动换号已停止，请选择已开通的接码方式";
    job.smsRetryPending = false; touch(job); void saveJobMetadata(job).catch(() => {}); return;
  }
  const message = String(reason || "当前手机号不可用");
  if (job.smsNumberAttempt >= job.smsNumberMaxAttempts) {
    releaseSmsNumber(
      job,
      "error",
      `${message}，已达到自动取号上限 ${job.smsNumberMaxAttempts} 次`,
      { automaticRotation: true },
    );
    job.phoneError = message;
    touch(job);
    void saveJobMetadata(job).catch(() => {});
    return;
  }
  job.smsError = `${message}，正在返回换号步骤`;
  job.phoneError = message;
  appendJobLog(job, `[sms] ${message}，正在自动返回手机号步骤并换号。\n`);
  void submitJobInput(job, { action: "change_phone", value: "" }, {
    preservePhoneError: true,
    automaticRotation: true,
  }).catch((error) => {
    failJob(job, `无法自动返回换号步骤：${error.message}`);
  });
}

function scheduleSmsNumberRetry(job, reason = "手机号不可用", options = {}) {
  if (job.smsProviderId && !smsProviderAllowed(job.smsPoolMode ? "pool" : job.smsProviderId)) {
    job.smsRetryPending = false; job.smsStatus = "error"; job.smsError = "当前 CDK 已停用此接码方式，自动换号已停止，请选择已开通的接码方式";
    touch(job); void saveJobMetadata(job).catch(() => {}); return;
  }
  const alreadyPending = options.alreadyPending === true;
  if (alreadyPending && job.smsNumberAttempt >= job.smsNumberMaxAttempts) {
    job.smsRetryPending = false;
    touch(job);
    void saveJobMetadata(job).catch(() => {});
    return;
  }
  if (
    job.status !== "phone"
    || !job.child
    || !job.smsProviderConfig
    || !job.smsProviderId
    || job.smsNumberAcquisitionPromise
    || (!alreadyPending && job.smsRetryPending)
    || job.smsNumberAttempt >= job.smsNumberMaxAttempts
  ) return;
  job.smsRetryPending = true;
  job.smsStatus = "requesting";
  job.smsError = `${reason}，${formatSeconds(job.smsNumberRetryIntervalMs)} 秒后自动换号（${job.smsNumberAttempt + 1}/${job.smsNumberMaxAttempts}）`;
  touch(job);
  void saveJobMetadata(job).catch(() => {});
  void (async () => {
    await delay(job.smsNumberRetryIntervalMs);
    await withEmailJobLock(job.email, async () => {
      if (
        job.status !== "phone"
        || !job.child
        || !job.smsRetryPending
        || job.smsNumberAcquisitionPromise
        || job.smsNumberAttempt >= job.smsNumberMaxAttempts
      ) return;
      let smsClient;
      try {
        assertSmsProviderAllowed(job.smsPoolMode ? "pool" : job.smsProviderId);
        smsClient = createSmsProvider(job.smsProviderId, job.smsProviderConfig, {
          lubanApiBase: process.env.LUBAN_SMS_API_BASE,
          smsBowerApiBase: process.env.SMSBOWER_API_BASE,
          heroSmsApiBase: process.env.HERO_SMS_API_BASE,
          daxiguaSmsApiBase: process.env.DAXIGUA_SMS_API_BASE,
          acquireCustomSmsEntry,
        });
      } catch (error) {
        job.smsRetryPending = false;
        job.smsStatus = "error";
        job.smsError = safeSmsProviderError(error, job.smsProviderConfig?.apiKey);
        touch(job);
        void saveJobMetadata(job).catch(() => {});
        return;
      }
      job.smsClient = smsClient;
      job.smsProviderName = smsClient.name;
      job.smsServiceLabel = smsClient.serviceLabel;
      startSmsNumberAcquisition(job, { resetAttempts: false });
    });
  })().catch((error) => {
    job.smsRetryPending = false;
    job.smsStatus = "error";
    job.smsError = safeSmsProviderError(error, job.smsProviderConfig?.apiKey);
    touch(job);
    void saveJobMetadata(job).catch(() => {});
  });
}

async function beginSmsPolling(job) {
  if (
    !job.smsClient
    || !job.smsOrderId
    || job.smsPollToken
    || job.status !== "phone_otp"
    || !["number_acquired", "waiting_sms"].includes(job.smsStatus)
  ) return;
  const pollToken = crypto.randomUUID();
  const requestId = job.smsOrderId;
  const smsClient = job.smsClient;
  const startedAt = Date.now();
  job.smsPollToken = pollToken;
  job.smsStatus = "waiting_sms";
  job.smsError = null;
  touch(job);

  try {
    if (smsClient.markReady) {
      await smsClient.markReady(requestId).catch((error) => {
        appendJobLog(job, `[sms] ${smsClient.name} 更新号码就绪状态失败：${safeSmsProviderError(error)}\n`);
      });
    }
    while (
      job.smsPollToken === pollToken &&
      job.smsOrderId === requestId &&
      job.status === "phone_otp" &&
      job.child &&
      Date.now() - startedAt < SMS_POLL_TIMEOUT_MS
    ) {
      try {
        const result = await smsClient.getSms(requestId);
        if (job.smsPollToken !== pollToken || job.status !== "phone_otp" || !job.child) return;
        if (result.status === "received") {
          if (job.smsLastSubmittedCode === result.code) {
            job.smsStatus = "error";
            job.smsError = "接码平台仍返回已提交过的验证码，已停止重复提交";
            appendJobLog(job, `[sms] ${smsClient.name} 返回了已提交过的验证码，已停止本次自动轮询。\n`);
            touch(job);
            requestAutomaticSmsRotation(job, job.smsError);
            return;
          }
          job.smsLastSubmittedCode = result.code;
          job.smsStatus = "submitting";
          job.smsError = null;
          appendJobLog(job, `[sms] 已从 ${smsClient.name} 获取短信验证码并自动提交。\n`);
          await submitJobInput(job, { action: "phone_otp", value: result.code }, { source: "sms-provider" });
          return;
        }
        job.smsStatus = "waiting_sms";
        job.smsError = null;
      } catch (error) {
        if (job.smsPollToken !== pollToken) return;
        if (error?.terminal) {
          job.smsStatus = "error";
          const providerError = safeSmsProviderError(error, smsClient.apiKey);
          job.smsError = error.manualReview ? `${providerError}，已停止自动收码和换号，请先核查平台订单` : `${providerError}，可以手动输入验证码或更换手机号`;
          touch(job);
          if (!error.manualReview) requestAutomaticSmsRotation(job, providerError);
          return;
        }
        job.smsStatus = "waiting_sms";
        job.smsError = `${safeSmsProviderError(error, smsClient.apiKey)}，正在自动重试`;
        touch(job);
      }
      await delay(SMS_POLL_INTERVAL_MS);
    }

    if (job.smsPollToken === pollToken && job.status === "phone_otp") {
      job.smsStatus = "error";
      job.smsError = "等待平台短信超时，可以手动输入验证码或更换手机号";
      touch(job);
      requestAutomaticSmsRotation(job, "等待短信超时");
    }
  } finally {
    if (job.smsPollToken === pollToken) {
      job.smsPollToken = null;
      touch(job);
    }
  }
}

function stopSmsPolling(job) {
  job.smsPollToken = null;
}

function releaseSmsNumber(job, nextStatus = "idle", errorMessage = null, options = {}) {
  if (job.smsPoolOperationId && !options.poolHandled && !["verified", "released"].includes(job.smsPoolBilling?.state)) {
    job.smsNumberAcquisitionToken = null;
    job.smsRetryPending = false;
    void queueSmsPoolTask(job, async () => {
      await reconcileSmsPool(job, { finish: !options.automaticRotation, reason: errorMessage || "接码结束" });
      if (job.smsPoolSubmissionPending || job.smsPoolBilling?.state === "unknown") return;
      if (options.automaticRotation) await abandonPoolAllocation(job, errorMessage || "更换号码");
      releaseSmsNumber(job, nextStatus, errorMessage, { ...options, poolHandled: true });
    }).catch(() => {});
    return;
  }
  const preserveProvider = options.automaticRotation === true;
  job.smsNumberAcquisitionToken = null;
  job.smsRetryPending = false;
  releaseSmsOrder(job, nextStatus, errorMessage);
  job.smsClient = null;
  if (nextStatus === "idle" && !preserveProvider) {
    job.smsProviderId = null;
    job.smsProviderName = null;
    job.smsServiceLabel = null;
    job.smsProviderConfig = null;
  }
  if (job.outputPath) void saveJobMetadata(job).catch(() => {});
}

function releaseSmsOrder(job, nextStatus = "idle", errorMessage = null) {
  const requestId = job.smsOrderId;
  const smsClient = job.smsClient;
  const history = job.smsOrders?.find(order => order.orderId === requestId && order.providerId === job.smsProviderId);
  const poolOrder = Boolean(history?.poolOperationId || job.smsPoolContext && requestId === job.smsPoolContext.orderId);
  if (job.smsPoolContext && requestId === job.smsPoolContext.orderId && !job.smsPoolSubmissionPending && !["verified", "released"].includes(job.smsPoolBilling?.state)) {
    void queueSmsPoolTask(job, () => abandonPoolAllocation(job, errorMessage || "号码释放")).catch(() => {});
  }
  if (history && !history.verifiedAt) {
    history.status = "cancel_pending";
    history.endedAt = new Date().toISOString();
  }
  stopSmsPolling(job);
  job.smsOrderId = null;
  job.smsNumber = null;
  job.smsLastSubmittedCode = null;
  job.smsStatus = nextStatus;
  job.smsError = errorMessage;
  if (requestId && smsClient && !poolOrder) {
    void smsClient.release(requestId).then(() => {
      if (history) history.status = "cancel_requested";
      return saveJobMetadata(job);
    }).catch(() => {
      if (history) history.status = "cancel_failed";
      const providerName = job.smsProviderName || smsClient.name || "接码平台";
      appendJobLog(job, `[sms] ${providerName} 号码释放请求失败，请在平台控制台检查订单。\n`);
      void saveJobMetadata(job).catch(() => {});
    });
  }
}

function completeSmsNumber(job) {
  const requestId = job.smsOrderId;
  const smsClient = job.smsClient;
  if (!requestId || !smsClient) return;
  const history = job.smsOrders?.find(order => order.orderId === requestId && order.providerId === job.smsProviderId);
  if (history) {
    history.verifiedAt = job.phoneVerifiedAt || new Date().toISOString();
    history.endedAt = new Date().toISOString();
    history.status = smsClient.complete ? "complete_pending" : "verified";
  }
  stopSmsPolling(job);
  job.smsOrderId = null;
  job.smsClient = null;
  job.smsLastSubmittedCode = null;
  job.smsStatus = "completed";
  job.smsError = null;
  appendJobLog(job, `[sms] 手机验证码已通过，正在完成 ${smsClient.name} 订单。\n`);
  if (smsClient.complete) {
    void smsClient.complete(requestId).then(() => {
      if (history) history.status = "completed";
      return saveJobMetadata(job);
    }).catch((error) => {
      if (history) history.status = "complete_failed";
      appendJobLog(job, `[sms] ${smsClient.name} 完成订单失败：${safeSmsProviderError(error)}\n`);
      touch(job);
      void saveJobMetadata(job).catch(() => {});
    });
  }
  touch(job);
  if (job.outputPath) void saveJobMetadata(job).catch(() => {});
}

function newSmsState() {
  return {
    smsProviderId: null,
    smsProviderName: null,
    smsServiceLabel: null,
    smsOrderId: null,
    smsNumber: null,
    smsClient: null,
    smsStatus: "idle",
    smsError: null,
    smsPollToken: null,
    smsLastSubmittedCode: null,
    smsProviderConfig: null,
    smsNumberAttempt: 0,
    smsNumberMaxAttempts: DEFAULT_SMS_NUMBER_MAX_ATTEMPTS,
    smsNumberRetryIntervalMs: DEFAULT_SMS_NUMBER_RETRY_INTERVAL_MS,
    smsNumberAcquisitionToken: null,
    smsNumberAcquisitionPromise: null,
    smsRetryPending: false,
  };
}

function restoredSmsState(metadata = {}) {
  const orderId = metadata.sms_order_id || metadata.luban_request_id;
  const number = metadata.sms_number || metadata.luban_number;
  if (!orderId || !number) return newSmsState();
  const savedAttempt = Number(metadata.sms_number_attempt);
  const savedMaxAttempts = Number(metadata.sms_number_max_attempts);
  const savedRetryIntervalMs = Number(metadata.sms_number_retry_interval_ms);
  return {
    smsProviderId: metadata.sms_provider_id || "luban",
    smsProviderName: metadata.sms_provider_name || publicSmsProviderDefinitions().find((provider) => provider.id === (metadata.sms_provider_id || "luban"))?.name || "接码平台",
    smsServiceLabel: metadata.sms_service_label || metadata.luban_service_id || null,
    smsOrderId: String(orderId),
    smsNumber: String(number),
    smsClient: null,
    smsStatus: "error",
    smsError: "服务重启后已停止自动收短信，可手动输入验证码或换号",
    smsPollToken: null,
    smsLastSubmittedCode: null,
    smsProviderConfig: null,
    smsNumberAttempt: Number.isSafeInteger(savedAttempt) && savedAttempt >= 0 ? savedAttempt : 0,
    smsNumberMaxAttempts: Number.isSafeInteger(savedMaxAttempts)
      && savedMaxAttempts >= 1
      && savedMaxAttempts <= MAX_SMS_NUMBER_MAX_ATTEMPTS
      ? savedMaxAttempts
      : DEFAULT_SMS_NUMBER_MAX_ATTEMPTS,
    smsNumberRetryIntervalMs: Number.isFinite(savedRetryIntervalMs)
      && savedRetryIntervalMs >= 0
      && savedRetryIntervalMs <= MAX_SMS_NUMBER_RETRY_INTERVAL_MS
      ? savedRetryIntervalMs
      : DEFAULT_SMS_NUMBER_RETRY_INTERVAL_MS,
    smsNumberAcquisitionToken: null,
    smsNumberAcquisitionPromise: null,
    smsRetryPending: false,
  };
}

function safeSmsProviderError(error, apiKey = "") {
  let message = String(error?.message || "接码平台请求失败");
  if (apiKey) message = message.replaceAll(apiKey, "<已隐藏密钥>");
  return message
    .replace(/apikey=[^&\s]+/gi, "apikey=<已隐藏>")
    .replace(/api_key=[^&\s]+/gi, "api_key=<已隐藏>")
    .replace(/https?:\/\/\S+/gi, "<已隐藏接口地址>")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 220);
}

async function submitJobInput(job, body, options = {}) {
  if (!job.child || !isActive(job.status)) {
    throw httpError(409, "This login flow is not waiting for input");
  }
  const action = String(body.action || "");
  if (job.phoneBindingEnabled === false && ["phone", "phone_otp", "resend_phone", "change_phone"].includes(action)) throw httpError(409, "该任务已关闭接码，不接收手机号或短信验证码");
  const rawValue = String(body.value || "");
  const value = rawValue.trim();
  let inputValue = "";

  if (action === "password") {
    requireStage(job, "password");
    if (!rawValue) throw httpError(400, "密码不能为空");
    await saveStoredLoginCredentials(job.email, {
      password: rawValue,
      totpSecret: job.totpSecret,
      proxyUrl: job.proxyUrl,
    });
    job.loginMode = "password";
    job.password = rawValue;
    job.hasPasswordCredential = true;
    markAuthorizationManual(job, "password");
    await saveJobMetadata(job);
    inputValue = rawValue;
    setStage(job, "working", "正在验证账号密码");
  } else if (action === "mfa_otp") {
    requireStage(job, "mfa_otp");
    if (!/^\d{6}$/.test(value)) throw httpError(400, "2FA 验证码必须是 6 位数字");
    inputValue = value;
    markAuthorizationManual(job, "mfa");
    setStage(job, "working", "正在验证 2FA 验证码");
  } else if (action === "totp_setup_otp") {
    requireStage(job, "totp_setup_otp");
    if (!/^\d{6}$/.test(value)) throw httpError(400, "设置 2FA 的验证码必须是 6 位数字");
    inputValue = value;
    setStage(job, "working", "正在激活新的 2FA");
  } else if (action === "email_otp") {
    requireStage(job, "email_otp");
    if (!/^\d{6}$/.test(value)) throw httpError(400, "Email code must be 6 digits");
    stopMailPolling(job);
    job.parserTail = "";
    markAuthorizationManual(job, "emailOtp");
    inputValue = value;
    setStage(job, "working", "正在验证邮箱验证码");
  } else if (action === "resend_email") {
    requireStage(job, "email_otp");
    stopMailPolling(job);
    job.parserTail = "";
    inputValue = "r";
    setStage(job, "working", "正在重新发送邮箱验证码");
  } else if (action === "phone") {
    requireStage(job, "phone");
    if (!/^\+[1-9]\d{6,14}$/.test(value)) throw httpError(400, "Phone number must use E.164 format, for example +60123456789");
    if (options.source !== "sms-provider") {
      if (job.smsPoolOperationId) {
        await queueSmsPoolTask(job, () => reconcileSmsPool(job, { finish: true, reason: "手动输入其他手机号" }));
        if (job.smsPoolSubmissionPending || job.smsPoolBilling?.state === "unknown") throw httpError(409, "上次接码结果待核实，暂不能改用其他手机号");
        if (job.smsPoolContext) await fs.rm(phonePoolPaths(job).context, { force: true });
        job.smsPoolContext = null;
        job.smsPoolMode = false;
      }
      releaseSmsNumber(job, "idle");
    }
    job.currentPhone = value;
    job.phoneError = null;
    inputValue = value;
    setStage(job, "working", `正在向 ${value} 发送手机验证码`);
  } else if (action === "phone_otp") {
    requireStage(job, "phone_otp");
    if (!/^\d{4,8}$/.test(value)) throw httpError(400, "Phone code must be 4 to 8 digits");
    if (job.smsPoolContext && job.smsOrderId === job.smsPoolContext.orderId) {
      await queueSmsPoolTask(job, () => reconcileSmsPool(job));
      if (job.smsPoolBilling?.state === "unknown" || job.smsPoolContext.runId !== job.runId || ["verified", "released"].includes(job.smsPoolBilling?.state)) {
        throw httpError(409, "原接码会话已结束或结果待核实，请核对结果后重新取号");
      }
      await smsPool.noteSubmitted({ operationId: job.smsPoolOperationId, allocationId: job.smsPoolContext.allocationId, orderId: job.smsOrderId });
      job.smsPoolSubmissionPending = true;
      await saveJobMetadata(job);
    }
    stopSmsPolling(job);
    if (job.smsOrderId) job.smsStatus = options.source === "sms-provider" ? "submitted" : "manual_submitted";
    job.phoneError = null;
    inputValue = value;
    setStage(job, "working", "正在验证手机验证码");
  } else if (action === "resend_phone") {
    requireStage(job, "phone_otp");
    stopSmsPolling(job);
    if (job.smsOrderId) job.smsStatus = "number_acquired";
    job.phoneError = null;
    inputValue = "r";
    setStage(job, "working", job.currentPhone ? `正在向 ${job.currentPhone} 重新发送验证码` : "正在重新发送手机验证码");
  } else if (action === "change_phone") {
    requireStage(job, "phone_otp");
    if (job.smsPoolContext) await queueSmsPoolTask(job, () => abandonPoolAllocation(job, "返回换号步骤"));
    const preservedPhoneError = options.preservePhoneError ? job.phoneError : null;
    releaseSmsNumber(
      job,
      options.preservePhoneError ? "error" : "idle",
      options.preservePhoneError ? preservedPhoneError : null,
      { automaticRotation: options.automaticRotation },
    );
    job.currentPhone = null;
    job.phoneError = preservedPhoneError;
    if (options.automaticRotation) job.smsRetryPending = true;
    inputValue = "p";
    setStage(
      job,
      "working",
      options.preservePhoneError ? "当前手机号不可用，正在返回换号步骤" : "正在返回手机号输入",
    );
  } else {
    throw httpError(400, "Unsupported input action");
  }

  job.parserTail = "";
  job.child.stdin.write(`${inputValue}\n`);
  touch(job);
}

async function cancelJob(job) {
  if (!isActive(job.status) && job.status !== "phone_skipped") return;
  if (job.runMode === "account_insights" || job.queuedMode === "account_insights") {
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    await finishAccountInsights(job, "本次检测已取消");
    scheduleQueuedJobs();
    return;
  }
  if (job.runMode === "totp_setup" || job.queuedMode === "totp_setup") {
    stopMailPolling(job);
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    await finishTotpSetup(job, 1, "SIGTERM");
    if (!job.totpKnownEnabled) {
      job.prompt = job.resultSaved
        ? "授权文件仍然可用，2FA 设置已取消"
        : "2FA 设置已取消，原登录检查点仍可继续";
      job.totpSetupError = "用户取消了本次 2FA 设置";
      touch(job);
      await saveJobMetadata(job);
    }
    scheduleQueuedJobs();
    return;
  }
  if (job.runMode === "password_add" || job.queuedMode === "password_add") {
    stopMailPolling(job);
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    await finishPasswordAdd(job, 1, "SIGTERM");
    if (job.passwordAddError) {
      job.prompt = "原授权文件仍可使用，添加密码已取消";
      job.passwordAddError = "用户取消了本次添加密码";
      touch(job);
      await saveJobMetadata(job);
    }
    scheduleQueuedJobs();
    return;
  }
  stopMailPolling(job);
  if (job.smsPoolOperationId) {
    const child = job.child;
    if (child) { child.kill("SIGTERM"); await waitForChildExit(child, 3_000); }
    await queueSmsPoolTask(job, () => reconcileSmsPool(job, { finish: true, reason: "取消接码" }));
  }
  job.runId = crypto.randomUUID();
  job.queueRunId = null;
  job.pendingSmsSetup = null;
  job.accountInsightsDetecting = false;
  releaseSmsNumber(job, "idle");
  job.status = "canceled";
  job.prompt = "本次流程已取消，已检测的账号信息仍可查看";
  job.child?.kill("SIGTERM");
  job.child = null;
  job.accountInsights = await loadJobInsights(job);
  touch(job);
  void saveJobMetadata(job).catch(() => {});
  scheduleQueuedJobs();
}

async function cancelAllJobs() {
  const activeJobs = [...jobs.values()].filter((job) => isActive(job.status));
  if (!activeJobs.length) return 0;
  queueSchedulingPaused = true;
  try {
    await Promise.all(activeJobs.map((job) => withEmailJobLock(job.email, () => cancelJob(job))));
    await Promise.all(activeJobs.map((job) => saveJobMetadata(job)));
  } finally {
    queueSchedulingPaused = false;
  }
  scheduleQueuedJobs();
  return activeJobs.length;
}

async function downloadResult(res, job) {
  if (!job.resultSaved || !(await fileExists(job.outputPath))) {
    sendJson(res, 409, { error: sub2ApiExportError(job) || "The sub2api import file is not ready" });
    return;
  }
  const safeEmail = job.email.replace(/[^a-zA-Z0-9@._+-]/g, "_");
  const exported = await readSub2ApiResult(job);
  const data = Buffer.from(`${JSON.stringify(exported, null, 2)}\n`);
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-disposition": `attachment; filename="${safeEmail}-sub2api-import-oauth-${downloadTimestamp()}.json"`,
    "content-length": data.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-export-summary": JSON.stringify({ exported: exported.accounts.length, failed: 0, skipped: 0, ...summarizeSub2ApiTokens(exported.accounts) }),
  });
  res.end(data);
}

async function downloadBatchResult(res, ids) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw httpError(400, "请至少选择一个已完成任务");
  }
  const uniqueIds = [...new Set(ids.map((id) => String(id)))];
  if (uniqueIds.length > MAX_BATCH_JOBS) throw httpError(400, `一次最多下载 ${MAX_BATCH_JOBS} 个账号`);

  const selected = uniqueIds.map((id) => jobs.get(id));
  if (selected.some((job) => !job)) throw httpError(404, "部分任务不存在，请刷新页面后重试");
  const collected = await buildSub2ApiUploadPayload(selected);
  const { accounts, proxies } = collected;
  if (!accounts.length) throw httpError(409, collected.errors[0]?.message || "没有通过校验的导入文件，请查看导出检查结果");

  const payload = Buffer.from(`${JSON.stringify({
    type: "sub2api-data",
    version: 1,
    exported_at: new Date().toISOString(),
    proxies: uniqueByJson(proxies),
    accounts,
  }, null, 2)}\n`);
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-disposition": `attachment; filename="sub2api-import-oauth-${accounts.length}-accounts-${downloadTimestamp()}.json"`,
    "content-length": payload.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-export-summary": JSON.stringify({ exported: accounts.length, failed: collected.errors.length, skipped: collected.skipped, ...summarizeSub2ApiTokens(accounts) }),
  });
  res.end(payload);
}

async function buildSub2ApiUploadPayload(selected) {
  const accounts = [];
  const proxies = [];
  const errors = [];
  const rows = [];
  const sources = [];
  let skipped = 0;
  for (const job of selected) {
    if (!job.resultSaved) {
      const message = sub2ApiExportError(job);
      if (message) {
        const row = { id: job.id, email: job.email, status: "failed", message };
        errors.push(row);
        rows.push(row);
        continue;
      }
      skipped++;
      rows.push({ id: job.id, email: job.email, status: "skipped", message: "任务尚未生成导入文件" });
      continue;
    }
    try {
      const data = await readSub2ApiResult(job);
      accounts.push(...data.accounts);
      sources.push(...data.accounts.map(() => ({ jobId: job.id, email: job.email })));
      proxies.push(...data.proxies);
      rows.push({ id: job.id, email: job.email, status: "ready", tokens: summarizeSub2ApiTokens(data.accounts) });
    } catch (error) {
      const row = { id: job.id, email: job.email, status: "failed", message: error.status === 409 ? error.message : "导入文件读取失败" };
      errors.push(row);
      rows.push(row);
    }
  }
  return {
    type: "sub2api-data",
    version: 1,
    exported_at: new Date().toISOString(),
    proxies: uniqueByJson(proxies),
    accounts,
    errors, rows, sources, skipped, selected: selected.length,
  };
}

async function prepareSub2ApiPush(selected, config) {
  const payload = await buildSub2ApiUploadPayload(selected);
  const records = payload.accounts.map((account, index) => {
    const { proxy_key: _proxyKey, ...accountData } = account;
    const credentials = { ...(account.credentials || {}) };
    if (config.modelWhitelist.length) credentials.model_mapping = Object.fromEntries(config.modelWhitelist.map((model) => [model, model]));
    return { id: payload.sources[index].jobId, email: payload.sources[index].email, account: {
      ...accountData,
      credentials,
      extra: { ...(account.extra && typeof account.extra === "object" ? account.extra : {}),
        tosub2_cdk_id: options.cdkId, tosub2_config_id: monitorBackendIdentity(config),
        codex_fingerprint_mode: config.codexFingerprintMode },
      status: "active",
      schedulable: true,
      group_ids: config.groupIds.length ? config.groupIds : (account.group_ids || []),
      ...(config.proxyId ? { proxy_id: config.proxyId } : {}),
      ...(config.concurrency !== null ? { concurrency: config.concurrency } : {}),
      ...(config.loadFactor !== null ? { load_factor: config.loadFactor } : {}),
      ...(config.priority !== null ? { priority: config.priority } : {}),
    } };
  });
  const digest = crypto.createHash("sha256").update(JSON.stringify({ config, records,
    jobStates: selected.map((job) => ({ id: job.id, status: job.status, runId: job.runId, queuedMode: job.queuedMode, resultSaved: job.resultSaved })),
    localRows: payload.rows.map(({ id, email, status, message }) => ({ id, email, status, message })) })).digest("hex");
  return { payload, records, digest };
}

function publicExportReport(payload) {
  return { selected: payload.selected, exportable: payload.accounts.length, failed: payload.errors.length,
    skipped: payload.skipped, rows: payload.rows, tokens: summarizeSub2ApiTokens(payload.accounts) };
}

async function readSub2ApiResult(job) {
  let data;
  try { data = JSON.parse(await fs.readFile(job.outputPath, "utf8")); }
  catch { throw httpError(409, "导入文件不存在或不是有效 JSON"); }
  try { validateSub2ApiData(data, job.email); }
  catch (error) { throw httpError(409, error.message); }
  const snapshot = await loadAccountInsights(job.outputPath, job.email);
  return withSub2ApiExpiry(data, snapshot);
}

function normalizeSub2ApiConfig(value) {
  const config = value && typeof value === "object" ? value : {};
  const baseUrl = String(config.baseUrl || "").trim().replace(/\/+$/, "");
  const adminApiKey = String(config.adminApiKey || "").trim();
  if (!baseUrl) throw httpError(400, "请填写 Sub2API 后端地址");
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw httpError(400, "Sub2API 后端地址格式不正确");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw httpError(400, "Sub2API 后端地址必须使用 HTTP 或 HTTPS");
  }
  if (!adminApiKey || adminApiKey.length > 512 || /[\r\n]/.test(adminApiKey)) {
    throw httpError(400, "请填写有效的 Sub2API 管理员 API Key");
  }
  const rawGroupIds = Array.isArray(config.groupIds)
    ? config.groupIds
    : String(config.groupId || "").trim() ? [config.groupId] : [];
  const groupIds = [...new Set(rawGroupIds.map((value) => String(value).trim()).filter(Boolean))].map((value) => {
    if (!/^\d+$/.test(value) || Number(value) <= 0 || Number(value) > Number.MAX_SAFE_INTEGER) {
      throw httpError(400, "目标号池 ID 无效");
    }
    return Number(value);
  });
  const proxyText = String(config.proxyId || "").trim();
  if (proxyText && (!/^\d+$/.test(proxyText) || Number(proxyText) <= 0 || Number(proxyText) > Number.MAX_SAFE_INTEGER)) {
    throw httpError(400, "代理 ID 无效");
  }
  const proxyId = proxyText ? Number(proxyText) : 0;
  const concurrency = parseOptionalSub2ApiInteger(config.concurrency, "并发数", 0, 10000);
  const loadFactor = parseOptionalSub2ApiInteger(config.loadFactor, "负载因子", 0, 10000);
  const priority = parseOptionalSub2ApiInteger(config.priority, "优先级", 0, 10000);
  const modelWhitelist = parseSub2ApiModelWhitelist(config.modelWhitelist);
  const codexFingerprintMode = String(config.codexFingerprintMode || "off").trim().toLowerCase();
  if (!["off", "device", "session", "full"].includes(codexFingerprintMode)) {
    throw httpError(400, "Codex 指纹收敛模式无效");
  }
  return { baseUrl, adminApiKey, groupIds, proxyId, concurrency, loadFactor, priority, modelWhitelist, codexFingerprintMode };
}

function readDurationEnv(name, fallback, minimum) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= minimum ? value : fallback;
}

function parseOptionalSub2ApiInteger(value, label, min, max) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) throw httpError(400, `${label}必须是数字`);
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw httpError(400, `${label}范围必须是 ${min} 到 ${max}`);
  return parsed;
}

function parseSub2ApiModelWhitelist(value) {
  const models = String(value || "")
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (models.length > 200) throw httpError(400, "支持模型最多填写 200 个");
  if (models.some((model) => model.length > 200 || /[\r\n]/.test(model))) throw httpError(400, "支持模型名称格式不正确");
  return [...new Set(models)];
}

function requestSub2Api(config, endpoint, options = {}) {
  if (shuttingDown) throw httpError(503, "服务正在关闭，已停止 Sub2API 请求");
  const requestPromise = performSub2ApiRequest(config, endpoint, options);
  sub2ApiRequestPromises.add(requestPromise);
  void requestPromise.then(
    () => sub2ApiRequestPromises.delete(requestPromise),
    () => sub2ApiRequestPromises.delete(requestPromise),
  );
  return requestPromise;
}

async function performSub2ApiRequest(config, endpoint, options = {}) {
  const controller = new AbortController();
  sub2ApiRequestControllers.add(controller);
  const timeout = setTimeout(() => controller.abort(), 120_000);
  try {
    const response = await fetch(`${config.baseUrl}${endpoint}`, {
      ...options,
      redirect: "manual",
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-api-key": config.adminApiKey,
        ...(options.headers || {}),
      },
    });
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const message = sub2ApiResponseMessage(payload, text).slice(0, 500);
      const error = httpError(502, `Sub2API 返回 HTTP ${response.status}${message ? `：${message}` : ""}`);
      error.remoteStatus = response.status;
      throw error;
    }
    return payload;
  } catch (error) {
    if (error?.status) throw error;
    if (error?.name === "AbortError") {
      throw httpError(shuttingDown ? 503 : 504, shuttingDown ? "Sub2API 请求已因服务关闭而取消" : "Sub2API 请求超时");
    }
    throw httpError(502, `无法连接 Sub2API 后端：${error.message}`);
  } finally {
    clearTimeout(timeout);
    sub2ApiRequestControllers.delete(controller);
  }
}

function sub2ApiResponseMessage(payload, text) {
  const message = payload?.error?.message || payload?.message || payload?.error || "";
  return typeof message === "string" && message.trim()
    ? message.trim()
    : extractResponseMessage(text);
}

async function loadSub2ApiMonitorConfiguration() {
  try {
    const saved = await options.readMonitor();
    if (!saved) return;
    const config = normalizeSub2ApiConfig(saved.config);
    sub2ApiMonitorConfig = { ...config, enabled: saved.enabled === true, configurationId: saved.configurationId || crypto.randomUUID() };
    if (!saved.configurationId) await persistSub2ApiMonitorConfiguration();
    sub2ApiMonitorState.lastCheckAt = saved.state?.lastCheckAt || null;
    sub2ApiMonitorState.lastError = saved.state?.lastError || null;
    sub2ApiMonitorState.lastResult = saved.state?.lastResult && typeof saved.state.lastResult === "object"
      ? saved.state.lastResult
      : null;
    sub2ApiMonitorState.anomalies = sanitizeSub2ApiAnomalyReport(saved.state?.anomalies);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.warn(`[warn] Sub2API 号池监控配置无法读取：${String(error?.message || error).slice(0, 180)}`);
    }
    sub2ApiMonitorConfig = null;
  }
}

async function persistSub2ApiMonitorConfiguration() {
  if (!sub2ApiMonitorConfig) {
    await options.writeMonitor(null);
    return;
  }
  const payload = {
    version: 1,
    configurationId: sub2ApiMonitorConfig.configurationId,
    enabled: Boolean(sub2ApiMonitorConfig.enabled),
    config: {
      baseUrl: sub2ApiMonitorConfig.baseUrl,
      adminApiKey: sub2ApiMonitorConfig.adminApiKey,
      groupIds: sub2ApiMonitorConfig.groupIds,
      proxyId: sub2ApiMonitorConfig.proxyId,
      concurrency: sub2ApiMonitorConfig.concurrency,
      loadFactor: sub2ApiMonitorConfig.loadFactor,
      priority: sub2ApiMonitorConfig.priority,
      modelWhitelist: sub2ApiMonitorConfig.modelWhitelist,
      codexFingerprintMode: sub2ApiMonitorConfig.codexFingerprintMode,
    },
    state: {
      lastCheckAt: sub2ApiMonitorState.lastCheckAt,
      lastError: sub2ApiMonitorState.lastError,
      lastResult: sub2ApiMonitorState.lastResult,
      anomalies: sub2ApiMonitorState.anomalies,
    },
    updatedAt: new Date().toISOString(),
  };
  await options.writeMonitor(payload);
}

function sanitizeSub2ApiAnomalyReport(value) {
  if (!value || typeof value !== "object" || typeof value.bindingId !== "string" || !value.bindingId
    || !Number.isFinite(Date.parse(value.checkedAt))) return null;
  const count = (number) => Number.isSafeInteger(number) && number >= 0 ? number : 0;
  const items = (Array.isArray(value.items) ? value.items : []).slice(0, MAX_SUB2API_ANOMALY_ITEMS).map((item) => {
    const remoteId = Number(item?.remoteId);
    const email = typeof item?.email === "string" && isEmail(item.email.trim()) ? item.email.trim().toLowerCase() : null;
    const groups = (Array.isArray(item?.groups) ? item.groups : []).slice(0, 100).flatMap((group) => {
      const id = Number(group?.id);
      return Number.isSafeInteger(id) && id > 0 ? [{ id, name: String(group.name || `分组 ${id}`).replace(/[\r\n\t]/g, " ").slice(0, 160) }] : [];
    });
    return { remoteId: Number.isSafeInteger(remoteId) && remoteId > 0 ? remoteId : null, email, groups };
  });
  return {
    bindingId: value.bindingId.slice(0, 200), checkedAt: new Date(value.checkedAt).toISOString(),
    groupIds: [...new Set((Array.isArray(value.groupIds) ? value.groupIds : []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))],
    scanned: count(value.scanned), inScope: count(value.inScope), outsideScope: count(value.outsideScope),
    truncated: value.truncated === true || (value.items?.length || 0) > MAX_SUB2API_ANOMALY_ITEMS,
    omitted: count(value.omitted) + Math.max(0, (value.items?.length || 0) - MAX_SUB2API_ANOMALY_ITEMS), items,
  };
}

async function classifySub2ApiAnomalies(config, source) {
  const report = sanitizeSub2ApiAnomalyReport(source);
  if (!report) throw httpError(409, "异常记录结果不可读取，请重新执行巡检");
  const bindingsByEmail = new Map();
  const items = await Promise.all(report.items.map(async (item) => {
    if (!item.email) return { ...item, jobId: null, status: "missing_email", message: `远端${item.remoteId ? ` #${item.remoteId}` : "记录"} 缺少邮箱，无法筛选` };
    if (!bindingsByEmail.has(item.email)) bindingsByEmail.set(item.email, getSub2ApiRemoteBindings(config, item.email));
    const bindings = await bindingsByEmail.get(item.email);
    const bound = item.remoteId && (bindings.some((row) => Number(row.remoteId ?? row.remote_id ?? row.id) === item.remoteId)
      || !options.getRemoteBindings && options.remoteBound?.(monitorBackendIdentity(config), item.remoteId));
    if (!bound) return { ...item, jobId: null, status: "unlinked", message: `${item.email} 未关联` };
    const job = findJobByEmail(item.email);
    if (!job) return { ...item, jobId: null, status: "missing_task", message: `${item.email} 已关联，但本地无任务` };
    return { ...item, jobId: job.id, status: "linked", message: `${item.email} 已关联，可筛选操作` };
  }));
  return { ...report, available: true, items,
    filterable: items.filter((item) => item.status === "linked").length,
    unlinked: items.filter((item) => item.status === "unlinked").length,
    missingLocal: items.filter((item) => item.status === "missing_task").length,
    missingEmail: items.filter((item) => item.status === "missing_email").length };
}

async function currentSub2ApiAnomalyReport() {
  const config = sub2ApiMonitorConfig;
  const stored = sub2ApiMonitorState.anomalies;
  if (!config || !stored || stored.bindingId !== monitorBackendIdentity(config)) return {
    available: false, checkedAt: null, groupIds: config?.groupIds || [], scanned: 0, inScope: 0, filterable: 0,
    unlinked: 0, missingLocal: 0, missingEmail: 0, outsideScope: 0, truncated: false, omitted: 0, items: [],
    message: stored ? "Sub2API 配置已变化，请按当前配置重新巡检" : "尚无异常记录结果，请先执行巡检",
  };
  const report = await classifySub2ApiAnomalies(config, stored);
  if (!sub2ApiMonitorConfig || stored.bindingId !== monitorBackendIdentity(sub2ApiMonitorConfig)) return {
    available: false, checkedAt: null, groupIds: sub2ApiMonitorConfig?.groupIds || [], scanned: 0, inScope: 0, filterable: 0,
    unlinked: 0, missingLocal: 0, missingEmail: 0, outsideScope: 0, truncated: false, omitted: 0, items: [],
    message: "Sub2API 配置已变化，请按当前配置重新巡检",
  };
  return report;
}

function publicSub2ApiMonitorState() {
  return {
    configured: Boolean(sub2ApiMonitorConfig?.baseUrl && sub2ApiMonitorConfig?.adminApiKey),
    bindingId: sub2ApiMonitorConfig ? monitorBackendIdentity(sub2ApiMonitorConfig) : null,
    enabled: Boolean(sub2ApiMonitorConfig?.enabled),
    baseUrl: sub2ApiMonitorConfig?.baseUrl || null,
    groupIds: sub2ApiMonitorConfig?.groupIds || [],
    intervalMinutes: Math.max(1, Math.round(SUB2API_MONITOR_INTERVAL_MS / 60_000)),
    cooldownMinutes: Math.max(1, Math.round(SUB2API_AUTO_REPAIR_COOLDOWN_MS / 60_000)),
    running: sub2ApiMonitorState.running,
    lastCheckAt: sub2ApiMonitorState.lastCheckAt,
    nextCheckAt: sub2ApiMonitorState.nextCheckAt,
    lastError: sub2ApiMonitorState.lastError,
    lastResult: sub2ApiMonitorState.lastResult,
    anomaliesAvailable: Boolean(sub2ApiMonitorConfig && sub2ApiMonitorState.anomalies?.bindingId === monitorBackendIdentity(sub2ApiMonitorConfig)),
  };
}

function scheduleSub2ApiMonitor() {
  if (sub2ApiMonitorTimer) {
    clearInterval(sub2ApiMonitorTimer);
    sub2ApiMonitorTimer = null;
  }
  sub2ApiMonitorState.nextCheckAt = null;
  if (!sub2ApiMonitorConfig?.enabled || shuttingDown) return;
  const interval = Number.isFinite(SUB2API_MONITOR_INTERVAL_MS) && SUB2API_MONITOR_INTERVAL_MS >= 1_000
    ? SUB2API_MONITOR_INTERVAL_MS
    : 5 * 60_000;
  sub2ApiMonitorState.nextCheckAt = new Date(Date.now() + interval).toISOString();
  sub2ApiMonitorTimer = setInterval(() => {
    sub2ApiMonitorState.nextCheckAt = new Date(Date.now() + interval).toISOString();
    void runSub2ApiMonitor("scheduled").catch((error) => {
      console.warn(`[warn] Sub2API 号池巡检失败：${String(error?.message || error).slice(0, 180)}`);
    });
  }, interval);
  sub2ApiMonitorTimer.unref?.();
}

async function runSub2ApiMonitor(trigger = "scheduled") {
  if (!options.isEnabled()) throw httpError(403, "CDK 已被禁用，自动修复已暂停");
  if (queueSchedulingPaused) throw httpError(409, "工作区正在导入或恢复，自动修复暂缓");
  if (!sub2ApiMonitorConfig?.enabled) throw httpError(409, "Sub2API 号池监控未启用");
  if (sub2ApiMonitorPromise) return sub2ApiMonitorPromise;
  const config = { ...sub2ApiMonitorConfig, groupIds: [...sub2ApiMonitorConfig.groupIds] };
  sub2ApiMonitorPromise = (async () => {
    sub2ApiMonitorState.running = true;
    sub2ApiMonitorState.lastError = null;
    const summary = {
      trigger,
      checked: 0,
      matched: 0,
      started: 0,
      updated: 0,
      missingTask: 0,
      ineligible: 0,
      blocked: 0,
      busy: 0,
      cooldown: 0,
      outsideGroups: 0,
      missingEmail: 0,
      inScope: 0,
      filterable: 0,
      unlinked: 0,
      missingLocal: 0,
    };
    try {
      await syncCompletedOutputs(true);
      await retryPendingSub2ApiUploads(config, summary);
      if (shuttingDown) throw httpError(503, "服务正在关闭，已停止号池巡检");
      const remoteAccounts = await listSub2ApiErrorAccounts(config);
      assertMonitorContext(config, monitorBackendIdentity(config));
      summary.checked = remoteAccounts.length;
      const anomalySource = [];
      let anomalyInScope = 0, anomalyOutsideScope = 0, anomalyOmitted = 0;
      const grouped = new Map();
      for (const account of remoteAccounts) {
        const inGroups = isSub2ApiAccountInMonitoredGroups(account, config.groupIds);
        if (inGroups) {
          anomalyInScope += 1;
          if (account.extra?.tosub2_cdk_id && account.extra.tosub2_cdk_id !== options.cdkId) anomalyOutsideScope += 1;
          else if (anomalySource.length < MAX_SUB2API_ANOMALY_ITEMS) anomalySource.push({
            remoteId: Number(account.id), email: sub2ApiAccountEmail(account), groups: publicSub2ApiAccount(account).groups,
          });
          else anomalyOmitted += 1;
        }
        const remoteId = Number(account.id);
        if (!Number.isSafeInteger(remoteId) || remoteId <= 0) { summary.missingTask += 1; continue; }
        if (account.extra?.tosub2_cdk_id === options.cdkId && account.extra?.tosub2_config_id === monitorBackendIdentity(config) && findJobByEmail(sub2ApiAccountEmail(account))) options.bindRemote(monitorBackendIdentity(config), account.id, sub2ApiAccountEmail(account));
        if (!options.remoteBound(monitorBackendIdentity(config), account.id)) { summary.outsideGroups += 1; continue; }
        if (account.extra?.tosub2_cdk_id && account.extra.tosub2_cdk_id !== options.cdkId) { summary.outsideGroups += 1; continue; }
        if (!isSub2ApiAccountInMonitoredGroups(account, config.groupIds)) {
          summary.outsideGroups += 1;
          continue;
        }
        const email = sub2ApiAccountEmail(account);
        if (!email) {
          summary.missingEmail += 1;
          continue;
        }
        if (!grouped.has(email)) grouped.set(email, []);
        grouped.get(email).push(account);
      }

      for (const [email, accounts] of grouped) {
        const ownedAccounts = accounts.filter((account) => options.remoteBound(monitorBackendIdentity(config), account.id));
        if (!ownedAccounts.length) { summary.outsideGroups += accounts.length; continue; }
        await withEmailJobLock(email, async () => {
          const job = findJobByEmail(email);
          if (!job) {
            summary.missingTask += accounts.length;
            return;
          }
          summary.matched += accounts.length;
          if (job.autoRepairBlocked) {
            summary.blocked += accounts.length;
            return;
          }
          if (isActive(job.status) || job.autoRepairOperation) {
            summary.busy += accounts.length;
            return;
          }
          if (isAutoRepairCoolingDown(job)) {
            summary.cooldown += accounts.length;
            return;
          }
          await reloadMissingJobCredentials(job);
          const eligibility = getAutoRepairEligibility(job);
          if (!eligibility.eligible) {
            summary.ineligible += accounts.length;
            return;
          }

          const operation = createSub2ApiAutoRepairOperation(config, ownedAccounts);
          assertMonitorContext(config, operation.backend);
          await forceReloginJob(job, {}, { autoRepair: operation });
          appendJobLog(job, `[monitor] Sub2API 号池发现 ${accounts.length} 条异常记录，已自动加入重新登录并授权队列。\n`);
          await saveJobMetadata(job);
          summary.started += accounts.length;
        });
      }

      const checkedAt = new Date().toISOString();
      const anomalies = await classifySub2ApiAnomalies(config, {
        bindingId: monitorBackendIdentity(config), checkedAt, groupIds: config.groupIds,
        scanned: remoteAccounts.length, inScope: anomalyInScope, outsideScope: anomalyOutsideScope,
        truncated: anomalyOmitted > 0, omitted: anomalyOmitted, items: anomalySource,
      });
      assertMonitorContext(config, anomalies.bindingId);
      sub2ApiMonitorState.anomalies = sanitizeSub2ApiAnomalyReport(anomalies);
      summary.inScope = anomalies.inScope;
      summary.filterable = anomalies.filterable;
      summary.unlinked = anomalies.unlinked;
      summary.missingLocal = anomalies.missingLocal;
      sub2ApiMonitorState.lastCheckAt = checkedAt;
      sub2ApiMonitorState.lastResult = summary;
      await persistSub2ApiMonitorConfiguration();
      return summary;
    } catch (error) {
      sub2ApiMonitorState.lastCheckAt = new Date().toISOString();
      sub2ApiMonitorState.lastError = String(error?.message || error).slice(0, 500);
      await persistSub2ApiMonitorConfiguration().catch(() => {});
      throw error;
    } finally {
      sub2ApiMonitorState.running = false;
    }
  })().finally(() => {
    sub2ApiMonitorPromise = null;
  });
  return sub2ApiMonitorPromise;
}

function createSub2ApiAutoRepairOperation(config, accounts) {
  const validAccounts = accounts.filter((account) => {
    const id = Number(account?.id);
    return Number.isSafeInteger(id) && id > 0;
  });
  return {
    accountIds: validAccounts.map((account) => Number(account.id)),
    accounts: validAccounts,
    backend: monitorBackendIdentity(config),
    config,
    startedAt: new Date().toISOString(),
  };
}

async function retryPendingSub2ApiUploads(config, summary) {
  const backend = monitorBackendIdentity(config);
  for (const candidate of listUniqueJobs()) {
    await withEmailJobLock(candidate.email, async () => {
      const job = findJobByEmail(candidate.email);
      const pendingIds = [...new Set(job?.autoRepairPendingAccountIds || [])]
        .map(Number)
        .filter((id) => Number.isSafeInteger(id) && id > 0);
      if (
        !job
        || pendingIds.length === 0
        || job.autoRepairPendingBackend !== backend
        || !job.resultSaved
        || job.status !== "completed"
        || job.autoRepairOperation
        || isAutoRepairCoolingDown(job)
      ) return;

      const accounts = [];
      const missingIds = [];
      try {
        for (const accountId of pendingIds) {
          assertMonitorContext(config, backend);
          if (!options.remoteBound(backend, accountId)) throw httpError(409, "待回写账号尚未关联当前 CDK 与配置，已暂停重试");
          const account = await getSub2ApiAccount(config, accountId);
          if (account) { assertRepairTarget(config, backend, account, job.email); accounts.push(account); }
          else missingIds.push(accountId);
        }
      } catch (error) {
        job.autoRepairLastAttemptAt = new Date().toISOString();
        job.autoRepairLastError = String(error?.message || error).slice(0, 500);
        appendJobLog(job, `[monitor] 读取待重传的 Sub2API 账号失败：${job.autoRepairLastError}。\n`);
        touch(job);
        await saveJobMetadata(job);
        return;
      }

      if (missingIds.length) {
        const missing = new Set(missingIds);
        job.autoRepairPendingAccountIds = pendingIds.filter((id) => !missing.has(id));
        appendJobLog(job, `[monitor] ${missingIds.length} 条待重传账号已从 Sub2API 删除，已停止重试。\n`);
      }
      if (!accounts.length) {
        job.autoRepairPendingBackend = null;
        job.autoRepairLastError = null;
        touch(job);
        await saveJobMetadata(job);
        return;
      }

      job.autoRepairOperation = createSub2ApiAutoRepairOperation(config, accounts);
      job.autoRepairLastAttemptAt = new Date().toISOString();
      appendJobLog(job, `[monitor] 正在重传 ${accounts.length} 条上次未完成的 Sub2API 更新，不重复登录。\n`);
      if (await finishSub2ApiAutoRepairSuccess(job)) summary.updated += accounts.length;
    });
  }
}

async function getSub2ApiAccount(config, accountId) {
  try {
    const payload = await requestSub2Api(config, `/api/v1/admin/accounts/${accountId}`);
    const account = payload?.data && typeof payload.data === "object" ? payload.data : payload;
    if (!account || Number(account.id) !== Number(accountId)) {
      throw new Error(`Sub2API 账号 ${accountId} 返回数据不完整`);
    }
    return account;
  } catch (error) {
    if (error?.remoteStatus === 404) return null;
    throw error;
  }
}

async function listSub2ApiErrorAccounts(config) {
  const accounts = [];
  let page = 1;
  let pages = 1;
  do {
    const query = new URLSearchParams({
      page: String(page),
      page_size: "100",
      platform: "openai",
      status: "error",
    });
    const payload = await requestSub2Api(config, `/api/v1/admin/accounts?${query}`);
    const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
    const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
    accounts.push(...items.filter((account) => account && String(account.platform || "openai") === "openai" && String(account.status || "error") === "error"));
    const reportedPages = Number(data?.pages);
    pages = Number.isSafeInteger(reportedPages) && reportedPages > 0
      ? reportedPages
      : items.length >= 100 ? page + 1 : page;
    page += 1;
  } while (page <= pages && page <= 1_000);
  return accounts;
}

function sub2ApiAccountEmail(account) {
  const direct = [account?.credentials?.email, account?.extra?.email]
    .map((value) => String(value || "").trim().toLowerCase())
    .find(isEmail);
  if (direct) return direct;
  const match = String(account?.name || "").toLowerCase().match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  return match && isEmail(match[0]) ? match[0] : null;
}

function isSub2ApiAccountInMonitoredGroups(account, groupIds) {
  if (!groupIds.length) return true;
  const accountGroupIds = [
    ...(Array.isArray(account?.group_ids) ? account.group_ids : []),
    ...(Array.isArray(account?.account_groups) ? account.account_groups.map((item) => item?.group_id) : []),
  ].map(Number).filter(Number.isSafeInteger);
  return groupIds.some((id) => accountGroupIds.includes(Number(id)));
}

function sub2ApiConnectionIdentity(config) {
  const normalized = normalizeSub2ApiConfig(config);
  const value = JSON.stringify({ cdkId: options.cdkId, baseUrl: normalized.baseUrl, adminApiKey: normalized.adminApiKey });
  const fingerprint = typeof options.fingerprint === "function" ? options.fingerprint(value) : crypto.createHash("sha256").update(value).digest("hex");
  return `sub2api-connection-v1:${fingerprint}`;
}

async function getSub2ApiRemoteBindings(config, email) {
  for (const backend of new Set([sub2ApiConnectionIdentity(config), monitorBackendIdentity(config)])) {
    const rows = await (options.getRemoteBindings ? options.getRemoteBindings(backend, email) : sub2ApiLocalBindings.get(`${backend}:${email}`) || []);
    if (rows?.length) return [...new Map(rows.map((row) => [String(row.remoteId ?? row.remote_id ?? row.id), row])).values()];
  }
  return [];
}

function sub2ApiSnapshotBindingIds(rows) {
  return [...new Set(rows.map((row) => Number(row.remoteId ?? row.remote_id ?? row.id)).filter((id) => Number.isSafeInteger(id) && id > 0))].sort((left, right) => left - right);
}

async function saveSub2ApiLinkSnapshot(config, email, snapshot) {
  const normalizedEmail = email.trim().toLowerCase();
  const backend = sub2ApiConnectionIdentity(config);
  const safe = { status: snapshot.status, message: snapshot.message, accounts: snapshot.accounts || [],
    email: normalizedEmail, checkedAt: snapshot.checkedAt ?? null, metadataComplete: snapshot.metadataComplete !== false,
    bindingIds: sub2ApiSnapshotBindingIds(await getSub2ApiRemoteBindings(config, normalizedEmail)),
    ...(snapshot.refreshError ? { refreshError: snapshot.refreshError, refreshErrorAt: snapshot.refreshErrorAt || null } : {}) };
  if (options.saveSub2ApiLinkSnapshot) await options.saveSub2ApiLinkSnapshot(backend, normalizedEmail, safe);
  sub2ApiLocalSnapshots.set(`${backend}:${normalizedEmail}`, safe);
  return safe;
}

async function cachedSub2ApiLinks(config, selected) {
  const backend = sub2ApiConnectionIdentity(config);
  const emails = selected.map((job) => job.email.toLowerCase());
  const snapshots = options.getSub2ApiLinkSnapshots ? await options.getSub2ApiLinkSnapshots(backend, emails)
    : emails.map((email) => sub2ApiLocalSnapshots.get(`${backend}:${email}`)).filter(Boolean);
  const byEmail = new Map(snapshots.map((snapshot) => [snapshot.email, snapshot]));
  return Promise.all(selected.map(async (job) => {
    const email = job.email.toLowerCase();
    const ids = sub2ApiSnapshotBindingIds(await getSub2ApiRemoteBindings(config, email));
    const snapshot = byEmail.get(email);
    const snapshotIds = Array.isArray(snapshot?.bindingIds) ? [...snapshot.bindingIds].sort((left, right) => left - right)
      : snapshot?.status === "linked" ? (snapshot.accounts || []).map((account) => Number(account.id)).sort((left, right) => left - right) : null;
    if (snapshot && snapshotIds && JSON.stringify(ids) === JSON.stringify(snapshotIds)
      && (snapshot.status !== "linked" || ids.length === 1 && snapshot.accounts?.length === 1 && Number(snapshot.accounts[0].id) === ids[0])) {
      return { ...snapshot, id: job.id, email, cached: true };
    }
    if (ids.length > 1) return { id: job.id, email, status: "conflict", message: "本地已有多个远端关联，请明确目标后更新关联", accounts: [], checkedAt: null, cached: true };
    if (ids.length === 1) return { id: job.id, email, status: "linked", message: "已保存关联关系，分组与状态详情尚未保存，可手动更新一次",
      accounts: [{ id: ids[0], status: "unknown", groups: [], schedulable: null, proxyId: null, concurrency: null, loadFactor: null, priority: null }],
      checkedAt: null, cached: true, metadataComplete: false };
    return { id: job.id, email, status: "unlinked", message: "尚未关联，推送前预检将核对远端账号", accounts: [], checkedAt: null, cached: true };
  }));
}

async function bindSub2ApiRemote(config, remoteId, email) {
  if (shuttingDown || !options.isEnabled()) throw httpError(409, "工作区已暂停，远端关联结果待核实");
  const normalizedEmail = email.trim().toLowerCase();
  for (const backend of new Set([sub2ApiConnectionIdentity(config), monitorBackendIdentity(config)])) {
    if (options.replaceRemoteBinding) await options.replaceRemoteBinding(backend, remoteId, normalizedEmail);
    else if (options.bindRemote) await options.bindRemote(backend, remoteId, normalizedEmail);
    sub2ApiLocalBindings.set(`${backend}:${normalizedEmail}`, [{ remoteId: Number(remoteId), email: normalizedEmail }]);
  }
}

function monitorBackendIdentity(config) {
  if (!config) return null;
  const normalized = normalizeSub2ApiConfig(config);
  const same = sub2ApiMonitorConfig && options.fingerprint(JSON.stringify(normalizeSub2ApiConfig(sub2ApiMonitorConfig))) === options.fingerprint(JSON.stringify(normalized));
  const configurationId = config.configurationId || (same ? sub2ApiMonitorConfig.configurationId : "unsaved");
  return options.fingerprint(JSON.stringify({ cdkId: options.cdkId, configurationId, config: normalized }));
}

function assertMonitorContext(config, backend) {
  if (shuttingDown || !options.isEnabled() || !sub2ApiMonitorConfig?.enabled || monitorBackendIdentity(config) !== backend || monitorBackendIdentity(sub2ApiMonitorConfig) !== backend) throw httpError(409, "Sub2API 配置或启用状态已变化，旧操作已暂停");
}

function assertRepairTarget(config, backend, account, email) {
  assertMonitorContext(config, backend);
  if (!options.remoteBound(backend, account.id) || sub2ApiAccountEmail(account) !== email.toLowerCase() || account.extra?.tosub2_cdk_id && account.extra.tosub2_cdk_id !== options.cdkId) throw httpError(409, "远端账号与当前 CDK 关联或邮箱不一致，已暂停回写");
}

function isAutoRepairCoolingDown(job) {
  if (!job.autoRepairLastAttemptAt || !Number.isFinite(SUB2API_AUTO_REPAIR_COOLDOWN_MS) || SUB2API_AUTO_REPAIR_COOLDOWN_MS <= 0) return false;
  return Date.now() - new Date(job.autoRepairLastAttemptAt).getTime() < SUB2API_AUTO_REPAIR_COOLDOWN_MS;
}

function getAutoRepairEligibility(job) {
  if (job.status === "reauth_required") return { eligible: false, reason: LOGIN_EXPIRED_MESSAGE };
  if (job.autoRepairBlocked) return { eligible: false, reason: "账号已确认封禁、删除或永久停用" };
  if (!job.lastAuthAutomated) return { eligible: false, reason: job.lastAuthAutomationReason || "上次授权不是全自动完成" };
  const requirements = job.lastAuthRequirements || {};
  const passwordAvailable = job.password || job.credentialsLoaded === false && job.hasPasswordCredential;
  const totpAvailable = job.totpSecret || job.credentialsLoaded === false && job.hasTotpCredential;
  if (requirements.password && !passwordAvailable) return { eligible: false, reason: "已保存的密码无法读取" };
  if (requirements.emailOtp && !job.mailApiUrl) return { eligible: false, reason: "缺少可自动收取邮箱验证码的 API" };
  if (requirements.mfa && !totpAvailable) return { eligible: false, reason: "已保存的 2FA 密钥无法读取" };
  if (!passwordAvailable && !job.mailApiUrl) return { eligible: false, reason: "缺少可自动登录的密码或邮件收码 API" };
  if (job.hasTotpCredential && !totpAvailable) return { eligible: false, reason: "2FA 密钥在当前系统上无法恢复" };
  if (job.credentialsLoaded === false) return { eligible: true, reason: "所需资料已记录，执行前将加载并校验" };
  return { eligible: true, reason: "上次完整登录全自动完成，所需资料仍可用" };
}

function finishSub2ApiAutoRepairSuccess(job) {
  const operationPromise = performSub2ApiAutoRepairSuccess(job);
  sub2ApiAutoRepairPromises.add(operationPromise);
  void operationPromise.then(
    () => sub2ApiAutoRepairPromises.delete(operationPromise),
    () => sub2ApiAutoRepairPromises.delete(operationPromise),
  );
  return operationPromise;
}

async function performSub2ApiAutoRepairSuccess(job) {
  const operation = job.autoRepairOperation;
  if (!operation) return false;
  job.autoRepairPendingAccountIds = [...new Set(operation.accountIds)];
  job.autoRepairPendingBackend = operation.backend;
  try {
    assertMonitorContext(operation.config, operation.backend);
    const payload = await buildSub2ApiUploadPayload([job]);
    if (payload.errors.length) throw httpError(409, payload.errors[0].message);
    const localAccount = payload.accounts.find((account) => sub2ApiAccountEmail(account) === job.email.toLowerCase())
      || payload.accounts[0];
    if (!localAccount?.credentials) throw new Error("新授权文件中没有可更新的账号凭据");

    const pendingIds = new Set(job.autoRepairPendingAccountIds);
    for (const remoteAccount of operation.accounts) {
      const accountId = Number(remoteAccount.id);
      if (!Number.isSafeInteger(accountId) || accountId <= 0) continue;
      assertRepairTarget(operation.config, operation.backend, remoteAccount, job.email);
      const currentAccount = await getSub2ApiAccount(operation.config, accountId);
      if (!currentAccount) throw httpError(409, "远端账号已删除，已暂停回写");
      assertRepairTarget(operation.config, operation.backend, currentAccount, job.email);
      const credentials = mergeSub2ApiCredentials(currentAccount.credentials, localAccount.credentials);
      const extra = {
        ...(currentAccount.extra && typeof currentAccount.extra === "object" ? currentAccount.extra : {}),
        codex_fingerprint_mode: operation.config.codexFingerprintMode,
      };
      await requestSub2Api(operation.config, `/api/v1/admin/accounts/${accountId}`, {
        method: "PUT",
        body: JSON.stringify({ credentials, extra }),
      });
      assertMonitorContext(operation.config, operation.backend);
      await requestSub2Api(operation.config, `/api/v1/admin/accounts/${accountId}/clear-error`, {
        method: "POST",
        body: "{}",
      });
      assertMonitorContext(operation.config, operation.backend);
      await requestSub2Api(operation.config, `/api/v1/admin/accounts/${accountId}/schedulable`, {
        method: "POST",
        body: JSON.stringify({ schedulable: true }),
      });
      pendingIds.delete(accountId);
      job.autoRepairPendingAccountIds = [...pendingIds];
    }

    job.autoRepairLastSuccessAt = new Date().toISOString();
    job.autoRepairLastError = null;
    job.autoRepairPendingAccountIds = [];
    job.autoRepairPendingBackend = null;
    job.autoRepairOperation = null;
    clearAutoRepairBlock(job);
    appendJobLog(job, `[monitor] 已用新授权覆盖更新 Sub2API 中的 ${operation.accountIds.length} 条账号记录。\n`);
    touch(job);
    await saveJobMetadata(job);
    return true;
  } catch (error) {
    job.autoRepairLastAttemptAt = new Date().toISOString();
    job.autoRepairLastError = String(error?.message || error).slice(0, 500);
    job.autoRepairOperation = null;
    appendJobLog(job, `[monitor] 新授权已生成，但更新 Sub2API 失败：${job.autoRepairLastError}。下次巡检会优先重传，不会重复登录。\n`);
    touch(job);
    await saveJobMetadata(job);
    return false;
  }
}

async function finishSub2ApiAutoRepairFailure(job) {
  if (!job.autoRepairOperation) return;
  const operation = job.autoRepairOperation;
  job.autoRepairOperation = null;
  job.autoRepairLastAttemptAt = new Date().toISOString();
  job.autoRepairLastError = job.autoRepairBlockedReason || job.lastError || "自动重新登录并授权未完成";
  appendJobLog(job, job.autoRepairBlocked
    ? "[monitor] 自动授权确认账号已永久不可用，已停止后续巡检。\n"
    : `[monitor] 本次自动授权未完成，${Math.max(1, Math.round(SUB2API_AUTO_REPAIR_COOLDOWN_MS / 60_000))} 分钟内不会重复启动。\n`);
  if (!job.autoRepairBlocked) {
    job.autoRepairPendingAccountIds = [];
    job.autoRepairPendingBackend = operation.backend;
  }
  touch(job);
  await saveJobMetadata(job);
}

async function exportSourceAccounts(res, ids) {
  const selected = resolveSelectedJobs(ids);
  const lines = [];
  for (const job of selected) {
    await reloadMissingJobCredentials(job);
    if (job.pendingPasswordRecovery || job.pendingTotpRecovery) throw httpError(409, "账号凭据尚未恢复完成，请先核对后再导出");
    let password = job.password || "";
    let totpSecret = job.totpSecret || "";
    if ((!password && job.hasPasswordCredential) || (!totpSecret && job.hasTotpCredential)) {
      const storedCredentials = await loadStoredLoginCredentials(job.email);
      password ||= storedCredentials.password;
      totpSecret ||= storedCredentials.totpSecret;
    }
    if ((job.loginMode === "password" || job.hasPasswordCredential) && !password) {
      throw httpError(409, `${job.email} 的密码未能从系统安全凭据存储读取，请重新导入该账号资料`);
    }
    if (job.hasTotpCredential && !totpSecret) {
      throw httpError(409, `${job.email} 的 2FA 密钥未能从系统安全凭据存储读取，请重新导入该账号资料`);
    }
    if (password) {
      const parts = [job.email, password];
      if (totpSecret) parts.push(totpSecret);
      if (job.mailRequestBody) parts.push(job.mailRequestBody);
      else if (job.mailApiUrl) parts.push(job.mailApiUrl);
      lines.push(parts.join("----"));
      continue;
    }
    if (job.mailRequestBody) {
      lines.push(totpSecret
        ? `${job.email}----${job.mailRequestBody}----${totpSecret}`
        : `${job.email}----${job.mailRequestBody}`);
      continue;
    }
    if (job.mailApiUrl) {
      lines.push(totpSecret
        ? `${job.email}----${job.mailApiUrl}----${totpSecret}`
        : `${job.email}----${job.mailApiUrl}`);
      continue;
    }
    if (job.loginMode === "manual") {
      throw httpError(409, `${job.email} 是旧版本任务，原始登录资料未保存，请重新导入该账号资料后再导出`);
    }
    lines.push(totpSecret ? `${job.email}--------${totpSecret}` : job.email);
  }
  const payload = Buffer.from(`\uFEFF${lines.join("\n")}\n`, "utf8");
  res.writeHead(200, {
    "content-type": "text/plain; charset=utf-8",
    "content-disposition": `attachment; filename="chatgpt-account-source-${lines.length}-accounts-${downloadTimestamp()}.txt"`,
    "content-length": payload.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

function publicJobSmsSummary(job) {
  const summary = publicSmsSummary(job);
  if (!summary.orders.some(order => order.poolOperationId)) return summary;
  const redactCost = order => {
    if (!order?.poolOperationId) return order;
    const row = { ...order, costHidden: true };
    for (const field of ["amount", "currency", "amountSource", "quote", "maxPrice", "quoteCurrency", "country", "poolEntryId", "inventoryId"]) delete row[field];
    row.providerId = "pool";
    row.providerName = "接码池";
    return row;
  };
  summary.orders = summary.orders.map(redactCost);
  summary.latest = redactCost(summary.latest);
  summary.totals = publicSmsSummary({ ...job, smsOrders: (job.smsOrders || []).filter(order => !order.poolOperationId) }).totals;
  summary.poolCostHidden = true;
  return summary;
}

function publicJob(job) {
  const autoRepair = getAutoRepairEligibility(job);
  return {
    authorizationProgress: publicAuthorizationProgress({ ...job, queuePosition: job.status === "queued" ? getQueuePosition(job) : 0 }),
    id: job.id,
    email: job.email,
    status: job.status,
    phoneBindingEnabled: job.phoneBindingEnabled !== false,
    phoneBindingMode: job.phoneBindingMode || "manual",
    phoneVerificationStatus: phoneVerificationStatus(job),
    canStartPhoneBinding: canStartPhoneBinding(job),
    smsSummary: publicJobSmsSummary(job),
    smsPoolBilling: publicPoolBilling(job),
    prompt: job.status === "queued"
      ? `排队中，前方还有 ${Math.max(0, getQueuePosition(job) - 1)} 条任务`
      : job.prompt,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    lastOperationAt: job.lastOperationAt || job.createdAt,
    lastOperationType: job.lastOperationType || "initial_authorization",
    completedAt: job.completedAt,
    lastError: job.lastError,
    canDownload: Boolean(job.resultSaved),
    canExportSub2Api: canExportSub2Api(job),
    accountInsights: publicAccountInsights(job.accountInsights),
    accountInsightsError: job.accountInsightsError || null,
    accountInsightsChecking: Boolean(job.accountInsightsDetecting) || job.status === "checking_account" || (job.status === "queued" && job.queuedMode === "account_insights"),
    canCheckAccountInsights: canCheckAccountInsights(job),
    loginMode: job.loginMode || (job.mailApiUrl ? "email_otp" : "manual"),
    hasTotpKey: Boolean(job.totpSecret || job.hasTotpCredential),
    autoEmailOtp: Boolean(job.mailApiUrl),
    mailStatus: job.mailStatus,
    mailApiError: job.mailApiError,
    currentPhone: job.currentPhone,
    phoneError: job.phoneError,
    totpSetupSecret: job.status === "totp_setup_otp" ? job.totpSetupSecret : null,
    totpSetupUri: job.status === "totp_setup_otp" ? job.totpSetupUri : null,
    totpSetupError: job.totpSetupError || null,
    passwordAddError: job.passwordAddError || null,
    passwordAddedAt: job.passwordAddedAt || null,
    smsProviderId: job.smsPoolMode ? "pool" : job.smsProviderId,
    smsProviderName: job.smsPoolMode ? "接码池" : job.smsProviderName,
    smsServiceLabel: job.smsPoolMode ? "接码池" : job.smsServiceLabel,
    smsStatus: job.smsStatus,
    smsError: job.smsError,
    smsNumberAttempt: Number(job.smsNumberAttempt || 0),
    smsNumberMaxAttempts: Number(job.smsNumberMaxAttempts || DEFAULT_SMS_NUMBER_MAX_ATTEMPTS),
    smsNumberRetryIntervalMs: Number(job.smsNumberRetryIntervalMs ?? DEFAULT_SMS_NUMBER_RETRY_INTERVAL_MS),
    smsAutoRetrying: Boolean(job.smsRetryPending || job.smsNumberAcquisitionPromise),
    securityCheckRequired: Boolean(job.securityCheckRequired),
    canRetry: ["failed", "canceled", "reauth_required", "resume_available", "phone_skipped", "login_ready"].includes(job.status),
    canResume: job.status === "resume_available",
    canRegenerate: job.status === "completed" && job.resultSaved,
    canForceRelogin: canForceRelogin(job),
    canSetupTotp: canSetupTotp(job),
    canChangeMfa: canChangeMfa(job),
    canRebindEmail: canRebindEmail(job),
    canLogoutDevices: canLogoutDevices(job),
    mfaBusy: mfaWorkspace?.isBusy(job.email) || false,
    canAddPassword: canAddPassword(job),
    restartRequired: job.restartRequired,
    proxyConfigured: Boolean(job.proxyUrl || job.hasProxyCredential),
    autoRepairEligible: autoRepair.eligible,
    autoRepairEligibilityReason: autoRepair.reason,
    autoRepairBlocked: Boolean(job.autoRepairBlocked),
    autoRepairBlockedReason: job.autoRepairBlockedReason || null,
    autoRepairLastAttemptAt: job.autoRepairLastAttemptAt || null,
    autoRepairLastSuccessAt: job.autoRepairLastSuccessAt || null,
    autoRepairLastError: job.autoRepairLastError || null,
    attempt: job.attempt,
    queuePosition: job.status === "queued" ? getQueuePosition(job) : 0,
  };
}

function publicSelectionJob(job) {
  return {
    id: job.id,
    email: job.email,
    status: job.status,
    phoneBindingEnabled: job.phoneBindingEnabled !== false,
    canStartPhoneBinding: canStartPhoneBinding(job),
    canDownload: Boolean(job.resultSaved),
    canExportSub2Api: canExportSub2Api(job),
    canRetry: ["failed", "canceled", "reauth_required", "resume_available", "phone_skipped", "login_ready"].includes(job.status),
    canRegenerate: job.status === "completed" && job.resultSaved,
    canForceRelogin: canForceRelogin(job),
    canSetupTotp: canSetupTotp(job),
    canChangeMfa: canChangeMfa(job),
    canRebindEmail: canRebindEmail(job),
    canLogoutDevices: canLogoutDevices(job),
    canAddPassword: canAddPassword(job),
  };
}

function canExportSub2Api(job) {
  return Boolean(job.resultSaved) || Boolean(job.sub2ApiAuthorizationError && !isActive(job.status) && !job.child);
}

function canForceRelogin(job) {
  return ["completed", "failed", "canceled", "reauth_required", "resume_available", "phone_skipped", "login_ready"].includes(job.status);
}

function canChangeMfa(job) {
  return !isActive(job.status) && !job.child && !mfaWorkspace?.isBusy(job.email) && !rebindWorkspace?.isBusy(job.email) && !offerWorkspace?.isBusy(job.email) && !teamWorkspace?.isBusy(job.email)
    && Boolean(job.resultSaved || job.accountSessionAvailable || job.password || job.hasPasswordCredential || job.mailApiUrl || job.mailRequestBody);
}

function canRebindEmail(job) {
  return canChangeMfa(job) && Boolean(job.resultSaved || job.accountSessionAvailable);
}

function canLogoutDevices(job) {
  return canChangeMfa(job) && Boolean(job.accountSessionAvailable);
}

function canSetupTotp(job) {
  if (job.totpSecret || job.hasTotpCredential || job.totpKnownEnabled || job.pendingTotpRecovery) return false;
  if (job.status === "completed" && job.resultSaved) return true;
  return Boolean(job.loginCheckpointAvailable)
    && ["phone", "phone_otp", "phone_skipped", "resume_available", "failed", "canceled", "reauth_required", "login_ready"].includes(job.status);
}

function canAddPassword(job) {
  if (job.password || job.hasPasswordCredential || job.pendingPasswordRecovery) return false;
  if (job.status === "completed" && job.resultSaved) return true;
  return Boolean(job.loginCheckpointAvailable)
    && ["phone", "phone_otp", "phone_skipped", "resume_available", "failed", "canceled", "reauth_required", "login_ready"].includes(job.status);
}

function setStage(job, status, prompt) {
  if (isTerminalStatus(job.status)) return;
  job.status = status;
  job.prompt = prompt;
  job.lastError = null;
  touch(job);
}

function failJob(job, message) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "failed";
  job.prompt = "流程失败";
  job.lastError = message;
  if (isPermanentAccountFailure(message)) markAutoRepairBlocked(job, message);
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

function beginAuthorizationAutomationAttempt(job, source) {
  job.authAutomationAttempt = {
    source,
    startedAt: new Date().toISOString(),
    requirements: { password: false, emailOtp: false, mfa: false },
    automatic: { password: false, emailOtp: false, mfa: false },
    manual: { password: false, emailOtp: false, mfa: false },
  };
}

function markAuthorizationRequirement(job, field) {
  if (!job.authAutomationAttempt?.requirements || !Object.hasOwn(job.authAutomationAttempt.requirements, field)) return;
  job.authAutomationAttempt.requirements[field] = true;
}

function markAuthorizationAutomatic(job, field) {
  if (!job.authAutomationAttempt?.automatic || !Object.hasOwn(job.authAutomationAttempt.automatic, field)) return;
  job.authAutomationAttempt.automatic[field] = true;
}

function markAuthorizationManual(job, field) {
  if (!job.authAutomationAttempt?.manual || !Object.hasOwn(job.authAutomationAttempt.manual, field)) return;
  job.authAutomationAttempt.manual[field] = true;
}

function completeAuthorizationAutomationAttempt(job) {
  const attempt = job.authAutomationAttempt;
  if (!attempt) return;
  const reasons = [];
  for (const [field, label] of [["password", "密码"], ["emailOtp", "邮箱验证码"], ["mfa", "登录 2FA 验证码"]]) {
    if (attempt.manual[field]) reasons.push(`${label}由用户手动输入`);
    else if (attempt.requirements[field] && !attempt.automatic[field]) reasons.push(`${label}未记录为自动完成`);
  }
  const hasAutomaticLoginSource = attempt.requirements.password
    || attempt.requirements.emailOtp
    || Boolean(job.password || job.mailApiUrl);
  if (!hasAutomaticLoginSource) reasons.push("没有可用于下次自动登录的密码或邮件收码接口");

  job.lastAuthAutomated = reasons.length === 0;
  job.lastAuthAutomationReason = reasons.length ? reasons.join("；") : "上次完整登录未需要人工输入密码、邮箱码或登录 2FA";
  job.lastAuthAutomatedAt = new Date().toISOString();
  job.lastAuthRequirements = { ...attempt.requirements };
  job.authAutomationAttempt = null;
  appendJobLog(job, job.lastAuthAutomated
    ? "[automation] 本次完整登录已记录为可自动修复。\n"
    : `[automation] 本次完整登录不可自动修复：${job.lastAuthAutomationReason}。\n`);
}

function clearAutoRepairBlock(job) {
  job.autoRepairBlocked = false;
  job.autoRepairBlockedReason = null;
  job.autoRepairBlockedAt = null;
}

function markAutoRepairBlocked(job, reason) {
  job.autoRepairBlocked = true;
  job.autoRepairBlockedReason = String(reason || "账号已被永久停用").slice(0, 500);
  job.autoRepairBlockedAt = new Date().toISOString();
  job.autoRepairLastError = job.autoRepairBlockedReason;
  job.autoRepairPendingAccountIds = [];
  job.autoRepairPendingBackend = null;
  job.autoRepairOperation = null;
  appendJobLog(job, "[monitor] 已确认账号被封禁、删除或永久停用，后续号池巡检将直接跳过。\n");
}

function isPermanentAccountFailure(message) {
  const text = String(message || "");
  return /(?:account|user)_(?:deactivated|deleted|suspended|disabled)|(?:your|this) account (?:has been|is) (?:deleted|deactivated|suspended|disabled)|account has been (?:deleted|deactivated|suspended|disabled)|deleted or deactivated|do not have an account because it has been deleted/i.test(text);
}

function requireStage(job, expected) {
  if (job.status !== expected) {
    throw httpError(409, `The flow is currently at ${job.status}, not ${expected}`);
  }
}

function touch(job) {
  job.updatedAt = new Date().toISOString();
}

function recordJobOperation(job, type, at = new Date().toISOString()) {
  job.lastOperationAt = at;
  job.lastOperationType = type;
}

function sanitizeLog(text) {
  return String(text)
    .replace(/\b(https?|socks5h?):\/\/[^\s/]*@/gi, "$1://<redacted>@")
    .replace(/([?&](?:code|token|state|csrf|nonce|otp|login_hint|code_challenge)=)[^&\s]+/gi, "$1<redacted>")
    .replace(/(access_token|refresh_token|id_token|password|totp_secret|2fa_key)\s*[=:]\s*[^\s,}]+/gi, "$1=<redacted>");
}

function isActive(status) {
  return !isTerminalStatus(status);
}

function occupiesActiveSlot(job) {
  return isActive(job.status) && job.status !== "queued";
}

function getQueuePosition(job) {
  if (job.status !== "queued") return 0;
  return [...jobs.values()]
    .filter((item) => item.status === "queued")
    .sort((a, b) => String(a.queuedAt || a.createdAt).localeCompare(String(b.queuedAt || b.createdAt)))
    .findIndex((item) => item.id === job.id) + 1;
}

function isTerminalStatus(status) {
  return ["completed", "failed", "canceled", "reauth_required", "resume_available", "phone_skipped", "login_ready"].includes(status);
}

function uniqueByJson(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = JSON.stringify(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function listUniqueJobs() {
  const seen = new Set();
  return [...jobs.values()].sort(sortNewestFirst).filter((job) => {
    const key = job.email.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function findJobByEmail(email) {
  const key = String(email || "").toLowerCase();
  return listUniqueJobs().find((job) => job.email.toLowerCase() === key) || null;
}

async function withEmailJobLock(email, operation) {
  const key = String(email || "").trim().toLowerCase();
  const previous = emailJobLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  emailJobLocks.set(key, current);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (emailJobLocks.get(key) === current) emailJobLocks.delete(key);
  }
}

async function withSub2ApiPushLocks(selected, operation) {
  const emails = [...new Set(selected.map((job) => job.email.toLowerCase()))].sort();
  const acquire = (index) => index >= emails.length ? operation()
    : withEmailJobLock(emails[index], () => acquire(index + 1));
  return acquire(0);
}

function resolveSelectedJobs(ids) {
  if (!Array.isArray(ids) || ids.length === 0) throw httpError(400, "请至少选择一条任务");
  const uniqueIds = [...new Set(ids.map((id) => String(id)))];
  if (uniqueIds.length > MAX_BATCH_JOBS) throw httpError(400, `一次最多操作 ${MAX_BATCH_JOBS} 条任务`);
  const selected = uniqueIds.map((id) => jobs.get(id));
  if (selected.some((job) => !job)) throw httpError(404, "部分任务不存在，请刷新页面后重试");
  return selected;
}

async function deleteJobsByEmail(email) {
  assertMfaIdle(email);
  const matching = [...jobs.values()].filter((job) => job.email.toLowerCase() === email);
  const directories = new Set();
  const childWaits = [];
  matching.forEach((job) => {
    job.deleted = true;
    job.status = "canceled";
    job.queueRunId = null;
    stopMailPolling(job);
    releaseSmsNumber(job, "idle");
    job.runId = crypto.randomUUID();
    if (job.child) { childWaits.push(waitForChildExit(job.child, 3000)); job.child.kill("SIGTERM"); }
    job.child = null;
    directories.add(path.dirname(job.outputPath));
    jobs.delete(job.id);
  });
  await Promise.allSettled([...childWaits, ...matching.map((job) => job.metadataWritePromise).filter(Boolean)]);
  await Promise.all([
    ...[...directories].map((directory) => fs.rm(directory, { recursive: true, force: true })),
    deleteStoredLoginCredentials(email),
  ]);
  scheduleQueuedJobs();
}

function downloadTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function storedTaskMetadata() {
  if (options.storage) return options.storage.taskMetadata(new Set(jobs.keys()));
  // Standalone workspace fixtures use the same metadata-only restoration
  // contract. The application supplies its SQLite storage above.
  const rows = [];
  const entries = await fs.readdir(OUTPUT_ROOT, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || jobs.has(entry.name)) continue;
    const directory = path.join(OUTPUT_ROOT, entry.name);
    let metadata;
    try { metadata = JSON.parse(await fs.readFile(path.join(directory, JOB_META_FILENAME), "utf8")); } catch { continue; }
    const output = await fs.stat(path.join(directory, "sub2api-import-oauth.json")).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    rows.push({ id: entry.name, metadata: { ...metadata, result_saved: Boolean(output), result_file_mtime: output?.mtime.toISOString(),
      login_checkpoint_available: await fileExists(path.join(directory, LOGIN_CHECKPOINT_FILENAME)),
      pending_password_recovery: await fileExists(path.join(directory, PASSWORD_ADD_RESULT_FILENAME)),
      pending_totp_recovery: await fileExists(path.join(directory, TOTP_SETUP_RESULT_FILENAME)) } });
  }
  return rows;
}

async function syncCompletedOutputs(force = false) {
  if (!force && Date.now() - lastOutputSyncAt < 2_000) return;
  if (outputSyncPromise) return outputSyncPromise;
  outputSyncPromise = (async () => {
    lastOutputSyncAt = Date.now();
    for (const { id, metadata } of await storedTaskMetadata()) {
      if (!isEmail(metadata.email)) continue;
      const outputDir = path.join(OUTPUT_ROOT, id);
      const resultSaved = metadata.result_saved === true;
      const checkpoint = metadata.login_checkpoint_available === true;
      let authorizationError = sub2ApiAuthorizationError(metadata.sub2api_authorization_error);
      let recoveredWebSession = false;
      if (!authorizationError && !resultSaved && sub2ApiAuthorizationError(metadata.last_error)) {
        try {
          await readMfaSession(path.join(outputDir, ACCOUNT_SESSION_FILENAME), metadata.email);
          authorizationError = CODEX_EMAIL_VERIFICATION_REQUIRED;
          recoveredWebSession = true;
        } catch {}
      }
      const emailVerificationPending = !resultSaved && authorizationError && ["failed", "login_ready", "resume_available"].includes(metadata.status);
      const savedStatus = restoredTaskStatus(metadata);
      const restartable = !resultSaved && !checkpoint && ["queued", "starting"].includes(savedStatus);
      const interrupted = Boolean(savedStatus) && !isTerminalStatus(savedStatus) && !restartable;
      const completedAt = metadata.completed_at || metadata.result_file_mtime;
      const emptyRecovery = { recovered: false, error: null };
      const operation = resultSaved ? restoredOutputOperationState(metadata, completedAt, emptyRecovery, emptyRecovery) : null;
      const mailApiUrl = validateMailApiUrl(metadata.mail_api_url) ? metadata.mail_api_url : null;
      const flags = restoredCredentialFlags(metadata);
      const emailVerificationDeferred = emailVerificationPending && !mailApiUrl && !flags.phoneBindingEnabled;
      const status = emailVerificationDeferred ? "phone_skipped" : emailVerificationPending ? "resume_available" : operation?.status || (checkpoint ? isTerminalStatus(savedStatus) ? savedStatus : "resume_available"
        : restartable ? "queued" : interrupted || !savedStatus ? "failed" : savedStatus);
      const stamp = metadata.updated_at || metadata.created_at || new Date().toISOString();
      const pendingRecovery = metadata.pending_password_recovery || metadata.pending_totp_recovery;
      const prompt = emailVerificationDeferred ? "待接码；点击开始接码后，如需补充邮箱验证再填写验证码"
        : emailVerificationPending ? CODEX_EMAIL_VERIFICATION_PROMPT : operation?.prompt || (status === "phone_skipped" ? "已跳过接码，可查看账号信息；新的 OAuth 授权尚未完成"
        : pendingRecovery ? "上次账号操作结果已保留，将在执行操作时恢复凭据"
        : restartable ? "服务重启后已恢复，等待任务槽位"
        : checkpoint ? metadata.prompt || "检测到邮箱登录检查点，可以继续流程"
        : interrupted || !savedStatus ? "上次流程因服务重启中断，可以重新授权"
        : metadata.prompt || "已恢复上次任务状态");
      jobs.set(id, {
        id, email: metadata.email, status, prompt,
        createdAt: metadata.created_at || stamp, updatedAt: stamp,
        lastOperationAt: metadata.last_operation_at || metadata.created_at || stamp,
        lastOperationType: metadata.last_operation_type || "initial_authorization",
        authorizationProgress: restoreAuthorizationProgress(metadata.authorization_progress),
        completedAt: resultSaved ? completedAt : null,
        outputPath: path.join(outputDir, "sub2api-import-oauth.json"),
        checkpointPath: path.join(outputDir, LOGIN_CHECKPOINT_FILENAME),
        totpResultPath: path.join(outputDir, TOTP_SETUP_RESULT_FILENAME),
        passwordAddResultPath: path.join(outputDir, PASSWORD_ADD_RESULT_FILENAME),
        logs: operation?.log || (interrupted && !checkpoint ? "[restore] 上次任务在生成授权文件前中断，已恢复为可重试状态。\n" : "[restore] 已加载任务元数据，账号凭据将在操作时读取。\n"),
        lastError: emailVerificationPending ? null : operation ? operation.lastError : metadata.last_error || (interrupted && !checkpoint ? `上次 ${savedStatus} 阶段未完成` : null),
        sub2ApiAuthorizationError: authorizationError,
        child: null, parserTail: "", resultSaved,
        accountInsights: metadata.account_insights_snapshot || null,
        loginMode: metadata.login_mode === "password" || flags.hasPasswordCredential ? "password" : mailApiUrl ? "email_otp" : metadata.login_mode || "manual",
        password: "", totpSecret: "", proxyUrl: null, proxySource: metadata.proxy_source === "workspace" ? "workspace" : "fixed",
        credentialsLoaded: false, hasProxyCredential: metadata.proxy_configured === true,
        pendingPasswordRecovery: metadata.pending_password_recovery === true,
        pendingTotpRecovery: metadata.pending_totp_recovery === true,
        ...flags,
        mailApiUrl, mailRequestBody: typeof metadata.mail_request_body === "string" ? metadata.mail_request_body : "",
        mailSeenCandidateKeys: new Set(), mailCandidateCounts: new Map(),
        mailStatus: mailApiUrl ? "ready" : "manual", mailApiError: null, mailPollRunning: false, mailPollToken: null,
        currentPhone: metadata.sms_number || metadata.luban_number || null, phoneError: null,
        restartRequired: status === "reauth_required", attempt: Math.max(1, Number(metadata.attempt || 1)), runId: null, runMode: null,
        queuedMode: restartable ? metadata.queued_mode === "refresh" ? "refresh" : "full" : null,
        queuedAt: restartable ? metadata.queued_at || stamp : null,
        queuedStartPrompt: metadata.queued_mode === "refresh" ? "正在使用已有刷新令牌直接生成新授权" : "正在建立登录会话",
        fallbackInProgress: false,
        ...restoredTotpSetupState(metadata), ...restoredProxyRiskState(metadata), ...restoredAutoRepairState(metadata),
        totpSetupError: operation?.totpSetupError || null,
        passwordAddError: operation?.passwordAddError || metadata.password_add_error || null,
        passwordAddedAt: metadata.password_added_at || null, pendingNewPassword: null,
        totpSetupResumesAuthorization: false, passwordAddResumesAuthorization: false,
        loginCheckpointAvailable: status !== "reauth_required" && checkpoint, securityCheckRequired: Boolean(metadata.security_check_required),
        ...newSmsState(), ...restoredSmsState(metadata),
        ...(recoveredWebSession ? { accountSessionAvailable: true } : {}),
      });
    }
  })().finally(() => { outputSyncPromise = null; });
  return outputSyncPromise;
}

async function recoverActivatedTotpCredential({ email, resultPath, credentials }) {
  let result;
  try {
    result = JSON.parse(await fs.readFile(resultPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return { credentials, recovered: false, error: null };
    return { credentials, recovered: false, error: `2FA 结果文件无法读取：${error.message}` };
  }
  if (result?.activation_succeeded !== true || !result?.secret) {
    return { credentials, recovered: false, error: null };
  }
  try {
    const secret = normalizeTotpSecret(result.secret);
    const nextCredentials = { ...credentials, totpSecret: secret };
    const persisted = await saveStoredLoginCredentials(email, nextCredentials);
    if (!persisted) {
      return {
        credentials: nextCredentials,
        recovered: false,
        error: "2FA 已激活，但当前系统不支持持久凭据存储；结果文件已保留",
      };
    }
    await removePrivateFile(resultPath);
    return { credentials: nextCredentials, recovered: true, error: null };
  } catch (error) {
    return {
      credentials,
      recovered: false,
      error: `2FA 已激活，但密钥恢复失败：${error.message}；结果文件已保留`,
    };
  }
}

async function recoverAddedPasswordCredential({ email, resultPath, credentials }) {
  let result;
  try {
    result = JSON.parse(await fs.readFile(resultPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return { credentials, recovered: false, error: null, addedAt: null };
    return { credentials, recovered: false, error: `添加密码结果文件无法读取：${error.message}`, addedAt: null };
  }
  if (
    result?.version !== 1
    || String(result.email || "").toLowerCase() !== email.toLowerCase()
    || typeof result.password !== "string"
    || result.password.length < 12
  ) {
    return { credentials, recovered: false, error: "添加密码结果文件格式不正确", addedAt: null };
  }
  const nextCredentials = { ...credentials, password: result.password };
  try {
    const persisted = await saveStoredLoginCredentials(email, nextCredentials);
    if (!persisted) {
      return {
        credentials: nextCredentials,
        recovered: false,
        error: "密码已经添加，但当前系统不支持持久凭据存储；结果文件已保留",
        addedAt: result.added_at || null,
      };
    }
    await removePrivateFile(resultPath);
    return { credentials: nextCredentials, recovered: true, error: null, addedAt: result.added_at || null };
  } catch (error) {
    return {
      credentials,
      recovered: false,
      error: `密码已经添加，但新密码恢复失败：${error.message}；结果文件已保留`,
      addedAt: result.added_at || null,
    };
  }
}

function restoredTaskStatus(metadata) {
  if (metadata.account_insights_return_status === "phone_skipped" && (metadata.status === "checking_account" || metadata.queued_mode === "account_insights")) return "phone_skipped";
  return String(metadata.status || "");
}

function restoredOutputOperationState(metadata, completedAt, totpRecovery, passwordRecovery) {
  const savedStatus = restoredTaskStatus(metadata);
  const interrupted = savedStatus && !isTerminalStatus(savedStatus);
  const status = !savedStatus || savedStatus === "completed"
    ? "completed"
    : interrupted ? "failed" : savedStatus;
  if (savedStatus !== "phone_skipped" && (savedStatus === "checking_account" || metadata.queued_mode === "account_insights")) {
    return {
      status: "completed", prompt: "授权完成，可以下载导入文件", lastError: null,
      totpSetupError: null, passwordAddError: null,
      log: "[restore] 服务重启中断了额度检测，可点击检测额度重试，原授权文件仍可下载。\n",
    };
  }
  if (passwordRecovery.recovered) {
    return {
      status: "completed",
      prompt: "已恢复上次成功添加的新密码，原授权文件仍可下载",
      lastError: null,
      totpSetupError: null,
      passwordAddError: null,
      log: "[restore] 已从中断的添加密码流程恢复并安全保存新密码。\n",
    };
  }
  if (passwordRecovery.error) {
    return {
      status: "completed",
      prompt: "原授权文件仍可下载，新密码需要重试恢复",
      lastError: null,
      totpSetupError: null,
      passwordAddError: passwordRecovery.error,
      log: `[restore] ${passwordRecovery.error}\n`,
    };
  }
  if (savedStatus.startsWith("password_add") || metadata.queued_mode === "password_add") {
    return {
      status: "completed",
      prompt: "服务重启中断了添加密码，原授权文件仍可下载",
      lastError: null,
      totpSetupError: null,
      passwordAddError: "添加密码尚未完成，请重新点击添加密码",
      log: "[restore] 添加密码被服务重启中断，旧授权文件未受影响。\n",
    };
  }
  if (totpRecovery.recovered) {
    return {
      status: "completed",
      prompt: "已恢复上次成功激活的 2FA 密钥，原授权文件仍可下载",
      lastError: null,
      totpSetupError: null,
      passwordAddError: null,
      log: "[restore] 已从中断的 2FA 设置流程恢复并安全保存密钥。\n",
    };
  }
  if (totpRecovery.error) {
    return {
      status: "completed",
      prompt: "原授权文件仍可下载，2FA 密钥需要重试恢复",
      lastError: metadata.last_error || null,
      totpSetupError: totpRecovery.error,
      passwordAddError: null,
      log: `[restore] ${totpRecovery.error}\n`,
    };
  }
  if (interrupted) {
    return {
      status,
      prompt: "上次操作因服务重启中断，旧授权文件仍可下载",
      lastError: metadata.last_error || `上次 ${savedStatus} 阶段未完成`,
      totpSetupError: savedStatus.startsWith("totp_") ? "服务重启时 2FA 设置未完成" : null,
      passwordAddError: savedStatus.startsWith("password_add") ? "服务重启时添加密码未完成，请重新发起" : null,
      log: "[restore] 检测到旧授权文件，同时保留了上次中断的操作状态。\n",
    };
  }
  return {
    status,
    prompt: metadata.prompt || (status === "completed"
      ? "已从本地输出目录恢复，可以下载导入文件"
      : "旧授权文件仍可下载，已恢复最近一次操作状态"),
    lastError: metadata.last_error || null,
    totpSetupError: savedStatus.startsWith("totp_") ? "服务重启时 2FA 设置未完成" : null,
    passwordAddError: metadata.password_add_error || null,
    log: `[restore] 已恢复任务状态，旧授权文件时间 ${completedAt}。\n`,
  };
}

function isEmail(value) {
  const text = String(value || "");
  if (!text || text.length > 254 || /\s/.test(text)) return false;
  const at = text.lastIndexOf("@");
  if (at <= 0 || at !== text.indexOf("@")) return false;
  const local = text.slice(0, at);
  const domain = text.slice(at + 1);
  if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  if (!/^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local)) return false;
  const labels = domain.split(".");
  if (labels.length < 2 || labels.some((label) => (
    !label
    || label.length > 63
    || label.startsWith("-")
    || label.endsWith("-")
    || !/^[A-Z0-9-]+$/i.test(label)
  ))) return false;
  const topLevelDomain = labels.at(-1);
  if (!/^(?:[A-Z]{2,63}|XN--[A-Z0-9-]{2,59})$/i.test(topLevelDomain)) return false;
  return true;
}

function normalizeProxyUrl(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw httpError(400, "账号代理必须是完整的 http://、https://、socks5:// 或 socks5h:// 地址");
  }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol) || !parsed.hostname) {
    throw httpError(400, "账号代理只支持 http、https、socks5 和 socks5h 协议");
  }
  return parsed.toString();
}

function normalizeLoginCredentials(value = {}) {
  const password = typeof value.password === "string" ? value.password : "";
  const mailRequestBody = typeof value.mailRequestBody === "string" ? value.mailRequestBody : "";
  const configuredPostUrl = mailRequestConfig.method === "POST" && validateMailApiUrl(mailRequestConfig.url)
    ? mailRequestConfig.url
    : null;
  const mailApiUrl = validateMailApiUrl(value.mailApiUrl)
    ? String(value.mailApiUrl).trim()
    : mailRequestBody && configuredPostUrl
      ? configuredPostUrl
      : null;
  const totpSecret = value.totpSecret ? normalizeTotpSecret(value.totpSecret) : "";
  const loginMode = password ? "password" : "email_otp";
  return { loginMode, mailApiUrl, mailRequestBody, password, totpSecret };
}

function restoredCredentialFlags(metadata = {}, credentials = {}) {
  const hasExplicitPasswordFlag = Object.hasOwn(metadata, "has_password");
  const hasExplicitTotpFlag = Object.hasOwn(metadata, "has_totp_key");
  return {
    phoneBindingMode: Object.hasOwn(metadata, "phone_binding_mode")
      ? (metadata.phone_binding_mode === "automatic" ? "automatic" : "manual")
      : (metadata.phone_binding_enabled === false ? "manual" : "automatic"),
    phoneBindingEnabled: Object.hasOwn(metadata, "phone_binding_mode")
      ? (metadata.phone_binding_mode === "automatic" || metadata.phone_binding_requested === true)
      : metadata.phone_binding_enabled !== false,
    phoneBindingRequested: metadata.phone_binding_requested === true,
    phoneBindingStartedAt: metadata.phone_binding_started_at || null,
    phoneVerifiedAt: metadata.phone_verified_at || (metadata.sms_status === "completed" ? metadata.updated_at : null),
    smsPoolOperationId: metadata.sms_pool_operation_id || null,
    smsPoolBilling: metadata.sms_pool_billing || null,
    smsPoolContext: metadata.sms_pool_context || null,
    smsPoolSubmissionPending: metadata.sms_pool_submission_pending === true,
    smsPoolMode: metadata.sms_pool_mode === true,
    smsPoolExpectedFee: Number.isSafeInteger(metadata.sms_pool_expected_fee) ? metadata.sms_pool_expected_fee : null,
    smsPoolCategoryId: metadata.sms_pool_category_id || metadata.sms_pool_billing?.categoryId || "other",
    smsPoolFeeVersion: metadata.sms_pool_fee_version || metadata.sms_pool_billing?.categoryFeeVersion || null,
    smsPoolActorId: typeof metadata.sms_pool_actor_id === "string" ? metadata.sms_pool_actor_id : options.cdkId,
    smsOrders: Array.isArray(metadata.sms_orders) ? metadata.sms_orders : [],
    accountSessionAvailable: metadata.account_session_available === true || metadata.status === "phone_skipped",
    accountInsightsSource: metadata.account_insights_source === "session" ? "session" : null,
    rebindOriginItemId: typeof metadata.rebind_origin_item_id === "string" ? metadata.rebind_origin_item_id : null,
    hasPasswordCredential: Boolean(
      credentials.password
      || (hasExplicitPasswordFlag ? metadata.has_password : metadata.login_mode === "password" && metadata.has_stored_credentials),
    ),
    hasTotpCredential: Boolean(
      credentials.totpSecret
      || (hasExplicitTotpFlag ? metadata.has_totp_key : metadata.has_stored_credentials),
    ),
  };
}

function restoredTotpSetupState(metadata = {}, credentials = {}) {
  return {
    totpSetupSecret: null,
    totpSetupUri: null,
    totpSetupError: null,
    totpKnownEnabled: Boolean(metadata.totp_known_enabled || credentials.totpSecret),
    totpSetupAttempt: 0,
    totpResultLoading: false,
  };
}

function restoredProxyRiskState(metadata = {}) {
  const count = Number(metadata.proxy_risk_retry_count || 0);
  const connectionFailures = Number(metadata.proxy_connection_failure_count || 0);
  return {
    proxyRiskRetryCount: Number.isInteger(count) && count >= 0 ? Math.min(count, MAX_PROXY_RISK_RETRIES) : 0,
    proxyConnectionFailureCount: Number.isInteger(connectionFailures) && connectionFailures >= 0
      ? Math.min(connectionFailures, MAX_PROXY_CONNECTION_FAILURES)
      : 0,
    proxyRiskRestarting: false,
    proxySessionAttemptIds: new Set(),
    proxyAttemptParserTail: "",
  };
}

function restoredAutoRepairState(metadata = {}) {
  const requirements = metadata.last_auth_requirements;
  const pendingIds = Array.isArray(metadata.auto_repair_pending_account_ids)
    ? metadata.auto_repair_pending_account_ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
    : [];
  return {
    lastAuthAutomated: metadata.last_auth_automated === true,
    lastAuthAutomationReason: String(metadata.last_auth_automation_reason || "旧任务没有自动化参与记录"),
    lastAuthAutomatedAt: metadata.last_auth_automated_at || null,
    lastAuthRequirements: requirements && typeof requirements === "object"
      ? {
          password: Boolean(requirements.password),
          emailOtp: Boolean(requirements.emailOtp),
          mfa: Boolean(requirements.mfa),
        }
      : null,
    authAutomationAttempt: null,
    autoRepairBlocked: metadata.auto_repair_blocked === true,
    autoRepairBlockedReason: metadata.auto_repair_blocked_reason || null,
    autoRepairBlockedAt: metadata.auto_repair_blocked_at || null,
    autoRepairLastAttemptAt: metadata.auto_repair_last_attempt_at || null,
    autoRepairLastSuccessAt: metadata.auto_repair_last_success_at || null,
    autoRepairLastError: metadata.auto_repair_last_error || null,
    autoRepairPendingAccountIds: [...new Set(pendingIds)],
    autoRepairPendingBackend: metadata.auto_repair_pending_backend || null,
    autoRepairOperation: null,
  };
}

function restoredMissingCredentials(metadata = {}, credentials = {}) {
  const missing = [];
  const passwordRequired = Object.hasOwn(metadata, "has_password")
    ? metadata.has_password
    : metadata.login_mode === "password" && metadata.has_stored_credentials;
  const totpRequired = Object.hasOwn(metadata, "has_totp_key")
    ? metadata.has_totp_key
    : metadata.has_stored_credentials && !passwordRequired;
  if (passwordRequired && !credentials.password) missing.push("密码");
  if (totpRequired && !credentials.totpSecret) missing.push("2FA 密钥");
  if (metadata.proxy_configured && !credentials.proxyUrl) missing.push("代理 IP");
  return missing;
}

function normalizeTotpSecret(value, lineNumber = null) {
  const normalized = String(value || "").toUpperCase().replace(/[\s=]/g, "");
  if (!/^[A-Z2-7]{16,128}$/.test(normalized)) {
    const prefix = lineNumber ? `第 ${lineNumber} 行` : "";
    throw httpError(400, `${prefix}2FA 密钥格式错误，只能包含 Base32（基础三十二进制）的 A-Z 和 2-7`);
  }
  return normalized;
}

function parseBatchEntries(value, requestConfig = {}) {
  const lines = String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw httpError(400, "请至少输入一行账号信息");
  if (lines.length > MAX_BATCH_JOBS) throw httpError(400, `一次最多添加 ${MAX_BATCH_JOBS} 条任务`);

  const entries = lines.map((line, index) => (
    requestConfig.method === "POST" && !isEmail(line)
      ? parsePostMailAccountLine(line, index + 1, requestConfig)
      : parseSmartAccountLine(line, index + 1)
  ));

  const unique = new Map();
  entries.forEach((entry) => unique.set(entry.email.toLowerCase(), entry));
  return [...unique.values()];
}

function parsePostMailAccountLine(line, lineNumber, requestConfig) {
  if (!validateMailApiUrl(requestConfig.url)) {
    throw httpError(400, "POST 邮件接码模式需要先在控制台配置统一请求 URL");
  }
  const fields = line.split("----").map((value) => value.trim());
  if (fields.length < 2) {
    throw httpError(400, `第 ${lineNumber} 行格式错误，POST 邮件接码请使用 邮箱----编码请求体`);
  }
  const emailFields = fields.map((value, index) => ({ value, index })).filter((field) => isEmail(field.value));
  if (emailFields.length !== 1) throw httpError(400, `第 ${lineNumber} 行必须包含一个独立邮箱`);
  const emailField = emailFields[0];
  const remaining = fields
    .map((value, index) => ({ value, index }))
    .filter((field) => field.index !== emailField.index && field.value);
  if (!remaining.length) throw httpError(400, `第 ${lineNumber} 行缺少 POST 请求体`);

  let totpField = null;
  if (remaining.length >= 2) {
    const totpCandidates = remaining.filter((field) => isTotpSecretCandidate(field.value));
    if (totpCandidates.length === 1) totpField = totpCandidates[0];
  }
  const bodyAndPassword = remaining.filter((field) => field !== totpField);
  const recognizableBodies = bodyAndPassword.filter((field) => looksLikeEncodedMailRequestBody(field.value));
  const bodyField = recognizableBodies.length === 1 ? recognizableBodies[0] : bodyAndPassword.at(-1);
  const passwordFields = bodyAndPassword.filter((field) => field !== bodyField);
  if (passwordFields.length > 1) {
    throw httpError(400, `第 ${lineNumber} 行无法区分密码和 POST 请求体，请将编码请求体放在最后`);
  }
  const mailRequestBody = bodyField?.value || "";
  const password = passwordFields[0]?.value || "";
  if (Buffer.byteLength(mailRequestBody) > MAX_MAIL_REQUEST_BODY_BYTES) {
    throw httpError(400, `第 ${lineNumber} 行 POST 请求体不能超过 64 KB`);
  }
  return {
    email: emailField.value,
    loginMode: password ? "password" : "email_otp",
    mailApiUrl: requestConfig.url,
    mailRequestBody,
    password,
    totpSecret: totpField ? normalizeTotpSecret(totpField.value, lineNumber) : "",
  };
}

function looksLikeEncodedMailRequestBody(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  if (/^[{\[]/.test(text)) {
    try {
      JSON.parse(text);
      return true;
    } catch {}
  }
  if (/(?:^|&)[^=&\s]+=[^&]*(?:&|$)/.test(text) || /%[0-9A-F]{2}/i.test(text)) return true;
  const compact = text.replace(/\s+/g, "");
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact) && compact.length >= 12) {
    try {
      const decoded = Buffer.from(compact.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8").trim();
      return /^[{\[]/.test(decoded) || /(?:^|&)[^=&\s]+=[^&]*(?:&|$)/.test(decoded);
    } catch {}
  }
  return false;
}

function parseSmartAccountLine(line, lineNumber) {
  if (isEmail(line)) {
    return {
      email: line,
      loginMode: "email_otp",
      mailApiUrl: null,
      password: "",
      totpSecret: "",
      preserveExistingCredentials: true,
    };
  }

  const parsedCandidates = accountDelimiterCandidates(line)
    .map((delimiter) => parseAccountLineWithDelimiter(line, delimiter, lineNumber))
    .filter(Boolean);
  // A password touching a four-hyphen separator takes precedence over the
  // legacy mixed three/four-hyphen interpretation, which can eat its hyphens.
  const passwordBoundaryCandidate = parsedCandidates.find((candidate) => candidate.passwordBoundaryAdjusted);
  const parsed = passwordBoundaryCandidate ? [passwordBoundaryCandidate] : parsedCandidates;
  const ambiguity = parsed.find((candidate) => candidate.ambiguity);
  if (ambiguity) throw httpError(400, `第 ${lineNumber} 行${ambiguity.ambiguity}`);

  const candidates = parsed
    .sort(compareAccountParseCandidates);
  if (!candidates.length) {
    const unsupportedHyphenRun = [...line.matchAll(/-+/g)].find((match) => (
      match[0].length === 5 || match[0].length > 8
    ));
    if (unsupportedHyphenRun) {
      throw httpError(400, `第 ${lineNumber} 行存在 ${unsupportedHyphenRun[0].length} 个连续短横线，无法确定是分隔符还是字段内容，请改用 | 或 Tab 分隔`);
    }
    throw httpError(400, `第 ${lineNumber} 行无法识别出独立邮箱和账号字段`);
  }
  const best = candidates[0];
  const conflicting = candidates.find((candidate) => (
    candidate.recognizedCount === best.recognizedCount
    && accountParseSignature(candidate) !== accountParseSignature(best)
  ));
  if (conflicting) {
    throw httpError(400, `第 ${lineNumber} 行存在多种可能的字段分隔方式，请改用 ---- 明确分隔`);
  }
  if (passwordContainsStructuredField(best.entry.password)) {
    throw httpError(400, `第 ${lineNumber} 行似乎混用了多种分隔符，密码中又识别到 URL 或 2FA 密钥，请统一改用 ---- 分隔`);
  }
  return best.entry;
}

function accountDelimiterCandidates(line) {
  const candidates = [
    { id: "hyphen-4", split: (value) => splitHyphenDelimitedLine(value, 4), priority: 110 },
    { id: "hyphen-3", split: (value) => splitHyphenDelimitedLine(value, 3), priority: 105 },
    { id: "hyphen-mixed", split: (value) => splitMixedHyphenDelimitedLine(value), priority: 100 },
    { id: "tab", pattern: /\t+/g, priority: 80 },
    { id: "pipe", pattern: /\|+/g, priority: 70 },
    { id: "double-colon", pattern: /:{2,}/g, priority: 65 },
    { id: "semicolon", pattern: /[;；]+/g, priority: 60 },
    { id: "comma", pattern: /[,，]+/g, priority: 55 },
    { id: "spaces", pattern: / {2,}/g, priority: 40 },
  ];
  const repeated = line.match(/([#~^*])\1+/g) || [];
  for (const delimiter of new Set(repeated)) {
    candidates.push({
      id: `repeated-${delimiter[0].codePointAt(0)}`,
      pattern: new RegExp(escapeRegExp(delimiter), "g"),
      priority: 35 + delimiter.length,
    });
  }
  return candidates;
}

function parseAccountLineWithDelimiter(line, delimiter, lineNumber) {
  const split = delimiter.split ? delimiter.split(line) : splitPreservingDelimiters(line, delimiter.pattern);
  if (split.separators.length === 0) return null;
  if (split.segments.length > 64) return null;
  const fields = split.segments.map((raw, index) => ({ raw, value: raw.trim(), index, type: "plain" }));
  if (fields.filter((field) => isEmail(field.value)).length > 1) {
    return { ambiguity: "中识别到多个完整邮箱，无法确定哪个是账号" };
  }
  const emailRange = findLongestEmailRange(split);
  if (!emailRange) return null;
  for (let index = emailRange.start; index <= emailRange.end; index += 1) fields[index].type = "email";

  const urls = fields.filter((field) => field.type === "plain" && validateMailApiUrl(field.value));
  if (urls.length > 1) return null;
  if (["comma", "semicolon"].includes(delimiter.id) && urls.some((field) => (
    adjacentPlainFieldCanExtendUrl(fields, split, field)
  ))) {
    return { ambiguity: "中的 URL 可能包含逗号或分号，请改用 ---- 分隔字段" };
  }
  for (const field of urls) field.type = "mail_api";

  const remaining = fields.filter((field) => field.type === "plain" && field.value);
  const totpCandidates = remaining.filter((field) => isTotpSecretCandidate(field.value));
  const emptyFieldPresent = fields.some((field) => !field.value);
  let totp = null;
  let totpValue = "";
  if (totpCandidates.length === 1) {
    const candidate = totpCandidates[0];
    const otherPlain = remaining.filter((field) => field !== candidate);
    const followsMailApi = urls.some((field) => field.index < candidate.index);
    if (otherPlain.length > 0 || followsMailApi || emptyFieldPresent) {
      totp = candidate;
      totp.type = "totp";
      totpValue = totp.value;
    }
  } else if (totpCandidates.length > 1) {
    const conventionalPasswordTotp = delimiter.id.startsWith("hyphen-")
      && split.separators.length === 2
      && fields.length === 3
      && emailRange.start === 0
      && emailRange.end === 0
      && urls.length === 0
      && totpCandidates.length === 2
      && totpCandidates[0].index === 1
      && totpCandidates[1].index === 2;
    if (!conventionalPasswordTotp) return null;
    // A 16-character password can also look like Base32; in email----password----2FA, the final field is 2FA.
    totp = totpCandidates[1];
    totp.type = "totp";
    totpValue = totp.value;
  }
  if (!totp && delimiter.id === "spaces") {
    const groupedTotp = findGroupedTotpCandidate(fields, split);
    if (groupedTotp) {
      const outsidePlain = remaining.filter((field) => (
        field.index < groupedTotp.start || field.index > groupedTotp.end
      ));
      if (outsidePlain.length > 0 || urls.length > 0 || emptyFieldPresent) {
        for (let index = groupedTotp.start; index <= groupedTotp.end; index += 1) fields[index].type = "totp";
        totp = fields[groupedTotp.start];
        totpValue = groupedTotp.value;
      }
    }
  }

  const passwordFields = fields.filter((field) => field.type === "plain" && field.value);
  if (passwordFields.length && !indexesAreContiguous(passwordFields.map((field) => field.index))) return null;
  const password = passwordFields.length
    ? reconstructSegmentRange(split, passwordFields[0].index, passwordFields.at(-1).index).trim()
    : "";
  if (!password && !urls.length && !totp) return null;

  const recognizedCount = 1 + urls.length + Number(Boolean(totp));
  const score = recognizedCount * 1_000
    + Number(Boolean(password)) * 100
    + delimiter.priority
    - Math.max(0, split.separators.length - 3);
  return {
    score,
    recognizedCount,
    delimiter: delimiter.id,
    passwordBoundaryAdjusted: split.passwordBoundaryAdjusted === true,
    entry: {
      email: emailRange.value,
      loginMode: password ? "password" : "email_otp",
      mailApiUrl: urls[0]?.value || null,
      password,
      totpSecret: totp ? normalizeTotpSecret(totpValue, lineNumber) : "",
    },
  };
}

function splitHyphenDelimitedLine(line, width) {
  const runs = [...line.matchAll(/-+/g)];
  const emailBoundary = width === 4 ? runs.find((match) => match[0].length >= width && isEmail(line.slice(0, match.index).trim())) : null;
  let passwordBoundaryAdjusted = false;
  const matches = runs.flatMap((match, index) => {
    if (match[0].length === width) return [{ index: match.index, value: match[0] }];
    if (match[0].length === width * 2) {
      return [
        { index: match.index, value: "-".repeat(width) },
        { index: match.index + width, value: "-".repeat(width) },
      ];
    }
    if (width === 4 && match[0].length > width && emailBoundary) {
      const next = runs.slice(index + 1).find((candidate) => candidate[0].length >= width);
      const followingField = line.slice(match.index + match[0].length, next?.index ?? line.length).trim();
      const followsPassword = isTotpSecretCandidate(followingField) || validateMailApiUrl(followingField);
      if (match === emailBoundary) {
        passwordBoundaryAdjusted = true;
        const first = { index: match.index, value: "----" };
        // email--------2FA is an empty password; any extra hyphens between
        // these two separators belong to the password (including just "-").
        return match[0].length > width * 2 && followsPassword
          ? [first, { index: match.index + match[0].length - width, value: "----" }]
          : [first];
      }
      if (followsPassword) {
        passwordBoundaryAdjusted = true;
        return [{ index: match.index + match[0].length - width, value: "----" }];
      }
    }
    return [];
  });
  return { ...splitWithSelectedMatches(line, matches), passwordBoundaryAdjusted };
}

function splitMixedHyphenDelimitedLine(line) {
  return splitWithSelectedMatches(line, [...line.matchAll(/-+/g)].flatMap((match) => {
    const length = match[0].length;
    if (length === 3 || length === 4) return [{ index: match.index, value: match[0] }];
    if (length >= 6 && length <= 8) {
      const firstLength = length === 6 ? 3 : 4;
      return [
        { index: match.index, value: "-".repeat(firstLength) },
        { index: match.index + firstLength, value: "-".repeat(length - firstLength) },
      ];
    }
    return [];
  }));
}

function splitWithSelectedMatches(line, matches) {
  const segments = [];
  const separators = [];
  let cursor = 0;
  for (const match of matches) {
    segments.push(line.slice(cursor, match.index));
    separators.push(match.value);
    cursor = match.index + match.value.length;
  }
  segments.push(line.slice(cursor));
  return { segments, separators };
}

function splitPreservingDelimiters(line, pattern) {
  const segments = [];
  const separators = [];
  pattern.lastIndex = 0;
  let cursor = 0;
  for (const match of line.matchAll(pattern)) {
    segments.push(line.slice(cursor, match.index));
    separators.push(match[0]);
    cursor = match.index + match[0].length;
  }
  segments.push(line.slice(cursor));
  return { segments, separators };
}

function reconstructSegmentRange(split, start, end) {
  let result = split.segments[start];
  for (let index = start; index < end; index += 1) {
    result += split.separators[index] + split.segments[index + 1];
  }
  return result;
}

function findLongestEmailRange(split) {
  const candidates = [];
  for (let start = 0; start < split.segments.length; start += 1) {
    for (let end = start; end < split.segments.length; end += 1) {
      const value = reconstructSegmentRange(split, start, end).trim();
      const atCount = (value.match(/@/g) || []).length;
      if (atCount > 1) break;
      if (atCount === 1 && isEmail(value)) candidates.push({ start, end, value });
    }
  }
  if (!candidates.length) return null;
  const leadingCandidates = candidates.filter((candidate) => candidate.start === 0);
  const standaloneCandidates = candidates.filter((candidate) => candidate.start === candidate.end);
  // A complete segment is a stronger signal than a longer range. Otherwise a
  // dotted password can be appended to a valid email and still look like a
  // valid domain (for example, email----r7.UjRUWVVS).
  const preferred = standaloneCandidates.length ? standaloneCandidates : leadingCandidates;
  if (!preferred.length) return null;
  preferred.sort((left, right) => (
    right.value.length - left.value.length
    || (right.end - right.start) - (left.end - left.start)
    || left.start - right.start
  ));
  const best = preferred[0];
  const conflicting = preferred.find((candidate) => (
    candidate.value.length === best.value.length && candidate.value.toLowerCase() !== best.value.toLowerCase()
  ));
  return conflicting ? null : best;
}

function adjacentPlainFieldCanExtendUrl(fields, split, urlField) {
  for (const adjacentIndex of [urlField.index - 1, urlField.index + 1]) {
    const adjacent = fields[adjacentIndex];
    if (!adjacent || adjacent.type !== "plain" || !adjacent.value) continue;
    const start = Math.min(urlField.index, adjacentIndex);
    const end = Math.max(urlField.index, adjacentIndex);
    if (validateMailApiUrl(reconstructSegmentRange(split, start, end).trim())) return true;
  }
  return false;
}

function findGroupedTotpCandidate(fields, split) {
  const candidates = [];
  for (let start = 0; start < fields.length; start += 1) {
    if (fields[start].type !== "plain" || !/^[A-Z2-7=]{4,8}$/i.test(fields[start].value)) continue;
    for (let end = start + 1; end < fields.length; end += 1) {
      if (fields[end].type !== "plain" || !/^[A-Z2-7=]{4,8}$/i.test(fields[end].value)) break;
      const value = reconstructSegmentRange(split, start, end);
      if (isTotpSecretCandidate(value)) candidates.push({ start, end, value });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((left, right) => (right.end - right.start) - (left.end - left.start));
  const best = candidates[0];
  return candidates.some((candidate) => (
    candidate !== best
    && candidate.end - candidate.start === best.end - best.start
    && (candidate.start !== best.start || candidate.end !== best.end)
  )) ? null : best;
}

function isTotpSecretCandidate(value) {
  const normalized = String(value || "").toUpperCase().replace(/[\s=]/g, "");
  return /^[A-Z2-7]{16,128}$/.test(normalized);
}

function passwordContainsStructuredField(password) {
  const text = String(password || "");
  if (!text) return false;
  const patterns = [/-{3,4}/g, /\|+/g, /:{2,}/g, /[;；]+/g, /[,，]+/g, / {2,}/g];
  return patterns.some((pattern) => {
    const split = splitPreservingDelimiters(text, pattern);
    return split.separators.length > 0 && split.segments.some((segment) => (
      validateMailApiUrl(segment.trim()) || isTotpSecretCandidate(segment.trim())
    ));
  });
}

function indexesAreContiguous(indexes) {
  return indexes.every((value, index) => index === 0 || value === indexes[index - 1] + 1);
}

function compareAccountParseCandidates(left, right) {
  return right.score - left.score || left.delimiter.localeCompare(right.delimiter);
}

function accountParseSignature(candidate) {
  const { email, mailApiUrl, mailRequestBody, password, totpSecret } = candidate.entry;
  return JSON.stringify({ email: email.toLowerCase(), mailApiUrl, mailRequestBody, password, totpSecret });
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function updateJobCredentials(job, credentials, options = {}) {
  assertMfaIdle(job.email);
  await reloadMissingJobCredentials(job);
  const normalized = credentials.preserveExistingCredentials
    ? normalizeLoginCredentials({
        password: job.password,
        mailApiUrl: job.mailApiUrl,
        mailRequestBody: job.mailRequestBody,
        totpSecret: job.totpSecret,
      })
    : normalizeLoginCredentials(credentials);
  const nextProxyUrl = options.hasProxyUpdate ? normalizeProxyUrl(options.proxyUrl) : job.proxyUrl;
  const nextProxySource = options.hasProxyUpdate ? options.proxySource || "fixed" : job.proxySource || "fixed";
  const nextPhoneBinding = Object.hasOwn(options, "phoneBindingEnabled") ? options.phoneBindingEnabled : job.phoneBindingEnabled !== false;
  const changed = job.loginMode !== normalized.loginMode
    || job.mailApiUrl !== normalized.mailApiUrl
    || job.mailRequestBody !== normalized.mailRequestBody
    || job.password !== normalized.password
    || job.totpSecret !== normalized.totpSecret
    || job.proxyUrl !== nextProxyUrl
    || (job.proxySource || "fixed") !== nextProxySource
    || (job.phoneBindingEnabled !== false) !== nextPhoneBinding;
  await saveStoredLoginCredentials(job.email, { ...normalized, proxyUrl: nextProxyUrl });
  if (!changed) return;
  stopMailPolling(job);
  job.loginMode = normalized.loginMode;
  job.mailApiUrl = normalized.mailApiUrl;
  job.mailRequestBody = normalized.mailRequestBody;
  job.password = normalized.password;
  job.totpSecret = normalized.totpSecret;
  job.hasPasswordCredential = Boolean(normalized.password);
  job.hasTotpCredential = Boolean(normalized.totpSecret);
  job.proxyUrl = nextProxyUrl;
  job.proxySource = nextProxySource;
  job.hasProxyCredential = Boolean(nextProxyUrl);
  job.credentialsLoaded = true;
  job.phoneBindingEnabled = nextPhoneBinding;
  job.mailSeenCandidateKeys.clear();
  job.mailCandidateCounts.clear();
  job.mailStatus = job.mailApiUrl ? "baseline" : "manual";
  job.mailApiError = null;
  recordJobOperation(job, "account_update");
  appendJobLog(job, "[account] 登录方式与验证资料已按邮箱唯一键更新，敏感字段未写入日志。\n");
  if (isActive(job.status) && job.status !== "queued") {
    restartJobAfterConfigurationUpdate(job);
  } else {
    touch(job);
    await saveJobMetadata(job);
  }
}

async function updateJobProxy(job, proxyUrl, proxySource = "fixed") {
  assertMfaIdle(job.email);
  await reloadMissingJobCredentials(job);
  if (job.proxyUrl === proxyUrl && (job.proxySource || "fixed") === proxySource) return;
  job.proxyUrl = proxyUrl;
  job.proxySource = proxySource;
  job.hasProxyCredential = Boolean(proxyUrl);
  await saveStoredLoginCredentials(job.email, job);
  recordJobOperation(job, "proxy_update");
  appendJobLog(job, "[proxy] 账号代理配置已更新。\n");
  if (isActive(job.status) && job.status !== "queued") {
    restartJobAfterConfigurationUpdate(job);
  } else {
    touch(job);
    await saveJobMetadata(job);
  }
}

function restartJobAfterConfigurationUpdate(job) {
  const checkingInsights = job.runMode === "account_insights";
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.lastError = null;
  job.parserTail = "";
  job.currentPhone = null;
  job.phoneError = null;
  job.securityCheckRequired = false;
  job.restartRequired = false;
  if (checkingInsights) {
    job.accountInsightsError = null;
    job.accountInsightsStartedAt = new Date().toISOString();
    enqueueJob(job, "account_insights", "代理配置已更新，正在重新检测额度");
    return;
  }
  job.attempt += 1;
  beginAuthorizationAutomationAttempt(job, "configuration_update");
  appendJobLog(job, "[account] 已停止使用旧配置的登录进程，并使用新配置重新排队。\n");
  enqueueJob(job, "full", "账号资料已更新，正在重新建立登录会话");
}

async function saveJobMetadata(job) {
  if (job.deleted) return;
  job.metadataWritePromise = (job.metadataWritePromise || Promise.resolve())
    .catch(() => {})
    .then(async () => {
      if (job.deleted) return;
      const metadataPath = path.join(path.dirname(job.outputPath), JOB_META_FILENAME);
      const data = {
        version: 1,
        email: job.email,
        status: job.status,
        prompt: job.prompt || null,
        last_error: job.lastError || null,
        authorization_progress: restoreAuthorizationProgress(job.authorizationProgress),
        result_saved: Boolean(job.resultSaved),
        sub2api_authorization_error: job.sub2ApiAuthorizationError || null,
        completed_at: job.completedAt || null,
        attempt: Number(job.attempt || 1),
        security_check_required: Boolean(job.securityCheckRequired),
        queued_mode: job.queuedMode || null,
        queued_at: job.queuedAt || null,
        created_at: job.createdAt,
        last_operation_at: job.lastOperationAt || job.createdAt,
        last_operation_type: job.lastOperationType || "initial_authorization",
        login_mode: job.loginMode || null,
        phone_binding_enabled: job.phoneBindingEnabled !== false,
        phone_binding_mode: job.phoneBindingMode || "manual",
        phone_binding_requested: Boolean(job.phoneBindingRequested),
        phone_binding_started_at: job.phoneBindingStartedAt || null,
        phone_verified_at: job.phoneVerifiedAt || null,
        sms_orders: job.smsOrders || [],
        sms_pool_operation_id: job.smsPoolOperationId || null,
        sms_pool_billing: publicPoolBilling(job),
        sms_pool_context: job.smsPoolContext || null,
        sms_pool_submission_pending: Boolean(job.smsPoolSubmissionPending),
        sms_pool_mode: Boolean(job.smsPoolMode),
        sms_pool_expected_fee: job.smsPoolExpectedFee ?? null,
        sms_pool_category_id: job.smsPoolCategoryId || job.smsPoolBilling?.categoryId || null,
        sms_pool_fee_version: job.smsPoolFeeVersion || job.smsPoolBilling?.categoryFeeVersion || null,
        sms_pool_actor_id: job.smsPoolActorId || options.cdkId,
        account_session_available: Boolean(job.accountSessionAvailable),
        account_insights_return_status: job.accountInsightsReturnStatus || null,
        account_insights_source: job.accountInsightsSource || null,
        account_insights_snapshot: job.accountInsights || null,
        task_metadata_version: 2,
        rebind_origin_item_id: job.rebindOriginItemId || null,
        mail_api_url: job.mailApiUrl || null,
        mail_request_body: job.mailRequestBody || null,
        has_stored_credentials: Boolean(job.password || job.totpSecret || job.hasPasswordCredential || job.hasTotpCredential),
        has_password: Boolean(job.password || job.hasPasswordCredential),
        has_totp_key: Boolean(job.totpSecret || job.hasTotpCredential),
        totp_known_enabled: Boolean(job.totpKnownEnabled || job.totpSecret || job.hasTotpCredential),
        password_add_error: job.passwordAddError || null,
        password_added_at: job.passwordAddedAt || null,
        login_checkpoint_available: Boolean(job.loginCheckpointAvailable),
        proxy_risk_retry_count: Number(job.proxyRiskRetryCount || 0),
        proxy_connection_failure_count: Number(job.proxyConnectionFailureCount || 0),
        proxy_configured: Boolean(job.proxyUrl || job.hasProxyCredential),
        proxy_source: job.proxySource || "fixed",
        sms_provider_id: job.smsProviderId || null,
        sms_provider_name: job.smsProviderName || null,
        sms_service_label: job.smsServiceLabel || null,
        sms_order_id: job.smsOrderId || null,
        sms_number: job.smsNumber || null,
        sms_status: job.smsStatus || null,
        sms_number_attempt: Number(job.smsNumberAttempt || 0),
        sms_number_max_attempts: Number(job.smsNumberMaxAttempts || DEFAULT_SMS_NUMBER_MAX_ATTEMPTS),
        sms_number_retry_interval_ms: Number(job.smsNumberRetryIntervalMs ?? DEFAULT_SMS_NUMBER_RETRY_INTERVAL_MS),
        last_auth_automated: Boolean(job.lastAuthAutomated),
        last_auth_automation_reason: job.lastAuthAutomationReason || null,
        last_auth_automated_at: job.lastAuthAutomatedAt || null,
        last_auth_requirements: job.lastAuthRequirements || null,
        auto_repair_blocked: Boolean(job.autoRepairBlocked),
        auto_repair_blocked_reason: job.autoRepairBlockedReason || null,
        auto_repair_blocked_at: job.autoRepairBlockedAt || null,
        auto_repair_last_attempt_at: job.autoRepairLastAttemptAt || null,
        auto_repair_last_success_at: job.autoRepairLastSuccessAt || null,
        auto_repair_last_error: job.autoRepairLastError || null,
        auto_repair_pending_account_ids: job.autoRepairPendingAccountIds || [],
        auto_repair_pending_backend: job.autoRepairPendingBackend || null,
        updated_at: new Date().toISOString(),
      };
      const tempPath = `${metadataPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(tempPath, metadataPath);
    });
  return job.metadataWritePromise;
}

async function saveStoredLoginCredentials(email, credentials = {}) {
  const password = typeof credentials.password === "string" ? credentials.password : "";
  const totpSecret = credentials.totpSecret ? normalizeTotpSecret(credentials.totpSecret) : "";
  const proxyUrl = credentials.proxyUrl ? normalizeProxyUrl(credentials.proxyUrl) : "";
  if (!password && !totpSecret && !proxyUrl) {
    await deleteStoredLoginCredentials(email);
    return true;
  }
  try {
    await credentialStore.save(email, { password, totpSecret, proxyUrl });
  } catch (error) {
    if (error?.status === 501) return false;
    throw error;
  }
  return true;
}

async function loadStoredLoginCredentials(email) {
  const key = email.toLowerCase();
  if (credentialLoads.has(key)) return credentialLoads.get(key);
  const loading = (async () => {
    let data;
    try { data = await credentialStore.load(email); } catch { data = {}; }
    let credentials = {
      password: typeof data.password === "string" ? data.password : "",
      totpSecret: data.totpSecret ? normalizeTotpSecret(data.totpSecret) : "",
      proxyUrl: data.proxyUrl ? normalizeProxyUrl(data.proxyUrl) : null,
    };
    const matching = [...jobs.values()].filter((job) => job.email.toLowerCase() === key && !job.deleted);
    for (const job of matching) {
      let recoveredPassword = null; let recoveredTotp = null;
      if (job.pendingPasswordRecovery) {
        recoveredPassword = await recoverAddedPasswordCredential({ email, resultPath: job.passwordAddResultPath, credentials });
        credentials = recoveredPassword.credentials;
        job.pendingPasswordRecovery = Boolean(recoveredPassword.error);
        job.passwordAddError = recoveredPassword.error || null;
        if (recoveredPassword.recovered) job.passwordAddedAt = recoveredPassword.addedAt;
      }
      if (job.pendingTotpRecovery) {
        recoveredTotp = await recoverActivatedTotpCredential({ email, resultPath: job.totpResultPath, credentials });
        credentials = recoveredTotp.credentials;
        job.pendingTotpRecovery = Boolean(recoveredTotp.error);
        job.totpSetupError = recoveredTotp.error || null;
      }
      job.password = credentials.password; job.totpSecret = credentials.totpSecret; job.proxyUrl = credentials.proxyUrl;
      job.hasPasswordCredential ||= Boolean(credentials.password); job.hasTotpCredential ||= Boolean(credentials.totpSecret);
      job.totpKnownEnabled ||= Boolean(credentials.totpSecret); job.hasProxyCredential ||= Boolean(credentials.proxyUrl);
      job.credentialsLoaded = true;
      if (credentials.password) job.loginMode = "password";
      if (recoveredPassword?.recovered || recoveredTotp?.recovered) {
        if (!isActive(job.status)) {
          job.status = job.resultSaved ? "completed" : "resume_available";
          job.prompt = recoveredTotp?.recovered ? "已恢复成功激活的 2FA 密钥，可以继续原流程" : "已恢复成功添加的新密码，可以继续原流程";
          job.lastError = null;
        }
        await saveJobMetadata(job);
      }
    }
    return credentials;
  })();
  credentialLoads.set(key, loading);
  try { return await loading; } finally { if (credentialLoads.get(key) === loading) credentialLoads.delete(key); }
}

async function deleteStoredLoginCredentials(email) {
  await credentialStore.delete(email);
}

async function loadMailboxBaseline(job) {
  try {
    const candidates = await fetchMailboxOtpCandidates(mailApiUrlForJob(job), {
      request: mailRequestForJob(job),
    });
    candidates.forEach((candidate) => job.mailSeenCandidateKeys.add(candidate.key));
    job.mailStatus = "ready";
    job.mailApiError = null;
    appendJobLog(job, `[mail] 已记录收码接口中的 ${candidates.length} 个旧邮件验证码标识，等待新邮件。\n`);
  } catch (error) {
    job.mailStatus = "error";
    job.mailApiError = safeMailError(error);
    appendJobLog(job, `[mail] 首次读取收码接口失败：${job.mailApiError}\n`);
  }
  touch(job);
}

async function beginMailPolling(job) {
  if (!mailApiUrlForJob(job) || job.mailPollRunning || job.status !== "email_otp") return;
  job.mailPollRunning = true;
  job.mailStatus = "polling";
  job.mailApiError = null;
  const pollToken = crypto.randomUUID();
  const startedAt = Date.now();
  job.mailPollToken = pollToken;
  touch(job);

  try {
    while (
      job.mailPollToken === pollToken &&
      job.status === "email_otp" &&
      job.child &&
      Date.now() - startedAt < MAIL_POLL_TIMEOUT_MS
    ) {
      try {
        const candidates = filterMailboxOtpCandidatesByRequestTime(
          await fetchMailboxOtpCandidates(mailApiUrlForJob(job), {
            request: mailRequestForJob(job),
          }),
          job.mailOtpRequestedAt,
        );
        if (job.mailPollToken !== pollToken || job.status !== "email_otp" || !job.child) return;
        const unseen = candidates.filter((candidate) => !job.mailSeenCandidateKeys.has(candidate.key));
        let fresh = unseen.find((candidate) => candidate.score >= 12);
        if (!fresh) {
          unseen.forEach((candidate) => {
            job.mailCandidateCounts.set(candidate.key, (job.mailCandidateCounts.get(candidate.key) || 0) + 1);
          });
          fresh = unseen.find((candidate) => (job.mailCandidateCounts.get(candidate.key) || 0) >= 2);
        }
        job.mailApiError = null;
        if (fresh) {
          job.mailSeenCandidateKeys.add(fresh.key);
          job.mailCandidateCounts.delete(fresh.key);
          job.mailStatus = "found";
          markAuthorizationRequirement(job, "emailOtp");
          markAuthorizationAutomatic(job, "emailOtp");
          job.parserTail = "";
          appendJobLog(job, "[mail] 已从收码接口自动取得新验证码并提交。\n");
          setStage(job, "working", "已自动获取邮箱验证码，正在验证");
          job.child.stdin.write(`${fresh.code}\n`);
          return;
        }
      } catch (error) {
        if (job.mailPollToken !== pollToken) return;
        job.mailStatus = "error";
        job.mailApiError = safeMailError(error);
        touch(job);
      }
      await delay(MAIL_POLL_INTERVAL_MS);
    }

    if (job.mailPollToken === pollToken && job.status === "email_otp") {
      job.mailStatus = "timeout";
      job.mailApiError = "自动收码等待超时，请手动输入或重新发送";
      job.prompt = "自动收码等待超时，请手动输入邮箱验证码";
      touch(job);
    }
  } finally {
    if (job.mailPollToken === pollToken) {
      job.mailPollRunning = false;
      job.mailPollToken = null;
      touch(job);
    }
  }
}

function stopMailPolling(job) {
  if (!job.mailApiUrl) return;
  job.mailPollToken = null;
  job.mailPollRunning = false;
  if (job.mailStatus === "polling") job.mailStatus = "stopped";
}

function appendJobLog(job, text) {
  job.logs = `${job.logs}${sanitizeLog(text)}`.slice(-MAX_LOG_CHARS);
}

function safeMailError(error) {
  const message = String(error?.message || "读取收码接口失败");
  return message.replace(/https?:\/\/\S+/gi, "<已隐藏接口地址>").slice(0, 180);
}

function normalizeMailRequestConfig(value) {
  const config = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const method = String(config.method || "GET").trim().toUpperCase();
  if (!["GET", "POST"].includes(method)) throw httpError(400, "邮件接码请求方式只支持 GET 或 POST");

  const sourceHeaders = config.headers == null ? {} : config.headers;
  if (!sourceHeaders || typeof sourceHeaders !== "object" || Array.isArray(sourceHeaders)) {
    throw httpError(400, "邮件接码请求头必须是 JSON 对象");
  }
  const entries = Object.entries(sourceHeaders);
  if (entries.length > MAX_MAIL_REQUEST_HEADERS) {
    throw httpError(400, `邮件接码请求头最多配置 ${MAX_MAIL_REQUEST_HEADERS} 项`);
  }
  const headers = {};
  for (const [rawName, rawValue] of entries) {
    const name = String(rawName || "").trim().toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) throw httpError(400, `无效的请求头名称：${rawName}`);
    if (FORBIDDEN_MAIL_REQUEST_HEADERS.has(name)) throw httpError(400, `请求头 ${rawName} 由请求库自动管理，不能手动配置`);
    if (typeof rawValue !== "string" && typeof rawValue !== "number" && typeof rawValue !== "boolean") {
      throw httpError(400, `请求头 ${rawName} 的值必须是文本或数字`);
    }
    const headerValue = String(rawValue);
    if (/\r|\n/.test(headerValue)) throw httpError(400, `请求头 ${rawName} 不能包含换行符`);
    if (Buffer.byteLength(headerValue) > 8 * 1024) throw httpError(400, `请求头 ${rawName} 的值过长`);
    headers[name] = headerValue;
  }

  const url = String(config.url || "").trim();
  if (method === "POST" && !validateMailApiUrl(url)) {
    throw httpError(400, "POST 邮件接码模式必须配置有效的 HTTP 或 HTTPS 请求 URL");
  }
  return { method, url: validateMailApiUrl(url) ? url : null, headers };
}

function mailRequestForJob(job) {
  return {
    method: mailRequestConfig.method,
    headers: mailRequestConfig.headers,
    body: mailRequestConfig.method === "POST" ? job.mailRequestBody || "" : "",
  };
}

function mailApiUrlForJob(job) {
  return mailRequestConfig.method === "POST" && validateMailApiUrl(mailRequestConfig.url)
    ? mailRequestConfig.url
    : job.mailApiUrl;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sortNewestFirst(a, b) {
  return b.createdAt.localeCompare(a.createdAt);
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJson(req) {
  if (Object.hasOwn(req, "jsonBody")) return req.jsonBody;
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw httpError(413, "Request body is too large");
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw httpError(400, "Invalid JSON body");
  }
}

function sendJson(res, status, data) {
  if (res.headersSent) return;
  if (res.authorizationDetails === false) {
    data = ordinaryAuthorizationResponse(data, res.authorizationRoute);
  }
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}


async function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    shuttingDown = true;
    queueSchedulingPaused = true;
    sub2ApiUploadPreviews.clear();
    if (sub2ApiMonitorTimer) {
      clearInterval(sub2ApiMonitorTimer);
      sub2ApiMonitorTimer = null;
    }
    for (const controller of sub2ApiRequestControllers) controller.abort();
    await Promise.allSettled([
      mfaWorkspace?.shutdown(),
      rebindWorkspace?.shutdown(),
      offerWorkspace?.shutdown(),
      teamWorkspace?.shutdown(),
      sub2ApiMonitorPromise,
      ...sub2ApiRequestPromises,
      ...sub2ApiAutoRepairPromises,
      ...sub2ApiPushPromises,
    ].filter(Boolean));
    const activeJobs = [...jobs.values()].filter((job) => isActive(job.status));
    const childWaits = activeJobs
      .map((job) => job.child)
      .filter(Boolean)
      .map((child) => waitForChildExit(child, 3_000));
    await Promise.allSettled(activeJobs.map((job) => cancelJob(job)));
    await Promise.allSettled([
      ...childWaits,
      ...[...jobs.values()].flatMap((job) => [job.smsPoolTask, job.smsNumberAcquisitionPromise]).filter(Boolean),
      ...[...jobs.values()].map((job) => job.metadataWritePromise).filter(Boolean),
    ]);
    await Promise.allSettled([...jobs.values()].map(job => job.metadataWritePromise).filter(Boolean));
  })();
  return shutdownPromise;
}

function waitForChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once("close", finish);
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish();
    }, timeoutMs);
  });
}

async function dispatch(method, pathname, body = {}, actorId = options.cdkId) {
  let response;
  const req = Readable.from([]); req.method = method; req.headers = { "x-console-token": consoleToken }; req.jsonBody = body; req.actorId = actorId;
  const res = { headersSent: false, headers: {}, setHeader(name, value) { this.headers[name] = value; }, writeHead(status, headers) { this.headersSent = true; response = { status, headers: { ...this.headers, ...headers } }; }, end(value) { response = { ...response, body: Buffer.from(value || "") }; } };
  await handleApi(req, res, new URL(pathname, "http://workspace.internal"));
  return response || { status: 204, headers: {}, body: Buffer.alloc(0) };
}

function planImport(mode, body) {
  if (mode === "team") {
    if (!teamWorkspace) throw httpError(503, "团队管理存储尚未初始化");
    return teamWorkspace.planImport(body);
  }
  let emails;
  if (mode === "mfa") emails = mfaWorkspace.preview(body.text).accounts.map((account) => account.email);
  else if (mode === "rebind") emails = rebindWorkspace.importRecords(body.ids).map((item) => item.newEmail);
  else {
    if (mode === "single") {
      const email = String(body.email || "").trim(); if (!isEmail(email)) throw httpError(422, "邮箱格式不正确");
      normalizeLoginCredentials(body); emails = [email.toLowerCase()];
    } else emails = parseBatchEntries(body.text, mailRequestConfig).map((entry) => entry.email.toLowerCase());
    proxySelection(body); normalizePhoneOptions(body);
  }
  for (const email of emails) {
    const existing = findJobByEmail(email);
    if ((mode === "mfa" && existing && isActive(existing.status) && existing.status !== "queued") || mfaWorkspace.isBusy(email) || rebindWorkspace.isBusy(email) || offerWorkspace.isBusy(email) || teamWorkspace?.isBusy(email)) throw httpError(409, "部分账号正在执行任务，请结束后再更新导入资料");
  }
  return [...new Set(emails)];
}

async function applyImport(mode, body, actorId = options.cdkId) {
  if (mode === "team") {
    try { return { status: 200, data: await teamWorkspace.importAccounts(body, actorId) }; }
    catch (error) { error.importRolledBack = true; throw error; }
  }
  const emails = planImport(mode, body);
  const route = mode === "rebind" ? "/api/rebind/sync" : mode === "mfa" ? "/api/mfa/import" : mode === "single" ? "/api/jobs" : "/api/jobs/batch";
  const activeUpdate = mode !== "mfa" && emails.some((email) => { const job = findJobByEmail(email); return job && isActive(job.status) && job.status !== "queued"; });
  if (activeUpdate) {
    if (emails.some((email) => !findJobByEmail(email))) { const error = httpError(409, "请将新增账号与进行中的账号更新分别导入"); error.importRolledBack = true; throw error; }
    try {
      const response = await dispatch("POST", route, body, actorId);
      if (response.status >= 400) throw httpError(response.status, JSON.parse(response.body.toString()).error || "账号更新失败");
      return { status: response.status, data: JSON.parse(response.body.toString()) };
    } catch (error) { error.importUpdateOnly = true; throw error; }
  }
  const existingIds = new Set(jobs.keys());
  const before = new Map([...jobs.values()].filter((job) => emails.includes(job.email.toLowerCase())).map((job) => [job.id, Object.fromEntries(Object.entries(job).map(([key, value]) => {
    try { return [key, structuredClone(value)]; } catch { return [key, value]; }
  }))]));
  const credentials = new Map(); const files = new Map();
  for (const email of emails) {
    credentials.set(email, await loadStoredLoginCredentials(email));
    const existing = findJobByEmail(email);
    if (existing) for (const filename of [JOB_META_FILENAME, "sms-provider.json"]) {
      const target = path.join(path.dirname(existing.outputPath), filename);
      files.set(target, await fs.readFile(target).catch((error) => { if (error.code === "ENOENT") return null; throw error; }));
    }
  }
  const pausedBefore = queueSchedulingPaused; queueSchedulingPaused = true;
  try {
    const response = await dispatch("POST", route, body, actorId);
    if (response.status >= 400) throw httpError(response.status, JSON.parse(response.body.toString()).error || "导入失败");
    return { status: response.status, data: JSON.parse(response.body.toString()) };
  } catch (error) {
    for (const job of [...jobs.values()]) if (!existingIds.has(job.id)) await deleteJobsByEmail(job.email.toLowerCase());
    for (const [id, snapshot] of before) {
      if (!emails.includes(snapshot.email.toLowerCase())) continue;
      const current = jobs.get(id); await current?.metadataWritePromise;
      jobs.set(id, snapshot);
    }
    for (const [email, previous] of credentials) await saveStoredLoginCredentials(email, previous);
    for (const [target, content] of files) { if (content) await fs.writeFile(target, content, { mode: 0o600 }); else await fs.rm(target, { force: true }); }
    error.importRolledBack = true;
    throw error;
  } finally { queueSchedulingPaused = pausedBefore; }
}

return {
  async handle(req, res, url) { req.headers["x-console-token"] = consoleToken; await handleApi(req, res, url); },
  dispatch, planImport, applyImport,
  async bindRemote(remoteId, email, configValue) {
    const config = normalizeSub2ApiConfig(configValue);
    const id = Number(remoteId); if (!Number.isSafeInteger(id) || id <= 0) throw httpError(422, "远端账号 ID 不正确");
    const local = findJobByEmail(email); if (!local) throw httpError(404, "当前 CDK 下没有此账号");
    const account = await getSub2ApiAccount(config, id);
    if (!account || account.platform !== "openai" || account.type !== "oauth" || sub2ApiAccountEmail(account) !== local.email.toLowerCase()) throw httpError(409, "远端账号与当前邮箱或授权类型不匹配");
    if (account.extra?.tosub2_cdk_id && account.extra.tosub2_cdk_id !== options.cdkId) throw httpError(409, "远端账号已属于其他 CDK，无法关联");
    await bindSub2ApiRemote(config, id, local.email);
    await saveSub2ApiLinkSnapshot(config, local.email, { status: "linked", message: "已关联", accounts: [publicSub2ApiAccount(account)], checkedAt: new Date().toISOString(), metadataComplete: true });
  },
  inventory() { return [...new Set([...listUniqueJobs().map((job) => job.email.toLowerCase()), ...mfaWorkspace.list().accounts.map((account) => account.email.toLowerCase()), ...(teamWorkspace?.inventory() || [])])]; },
  publicJobs: () => listUniqueJobs().map(publicJob),
  deletionBlockers: () => {
    const reasons = [];
    if (listUniqueJobs().some((job) => isActive(job.status) || job.child || job.smsNumberAcquisitionPromise) || emailJobLocks.size) reasons.push("存在运行或排队的账号任务");
    if (mfaWorkspace?.hasPendingWork()) reasons.push("存在未完成的 MFA 任务");
    if (rebindWorkspace?.hasPendingWork()) reasons.push("存在未完成的邮箱换绑任务");
    if (offerWorkspace?.hasPendingWork()) reasons.push("存在运行或排队的优惠检测任务");
    if (teamWorkspace?.hasPendingWork()) reasons.push("存在未完成的 Team 任务");
    if (sub2ApiMonitorPromise || sub2ApiRequestPromises.size || sub2ApiAutoRepairPromises.size || sub2ApiPushPromises.size) reasons.push("存在未完成的 Sub2API 操作");
    if (outputSyncPromise) reasons.push("正在同步工作区记录");
    return reasons;
  },
  refreshPoolStatus: refreshSmsPoolStates,
  activeCount: () => [...jobs.values()].filter(occupiesActiveSlot).length + (offerWorkspace?.activeCount() || 0) + (teamWorkspace?.activeCount() || 0),
  pendingCount: () => [...jobs.values()].filter((job) => job.status === "queued").length,
  checkOfferAccess: () => { offerWorkspace?.tick(0); teamWorkspace?.tick(0); },
  resume() { queueSchedulingPaused = false; scheduleQueuedJobs(); },
  pause() { queueSchedulingPaused = true; },
  tick: () => { const started = scheduleQueuedJobs(true) || 0; const offers = offerWorkspace?.tick(Math.max(0, options.availableSlots() - started)) || 0; return started + offers + (teamWorkspace?.tick(queueSchedulingPaused ? 0 : Math.max(0, options.availableSlots() - started - offers)) || 0); },
  async stop() {
    queueSchedulingPaused = true;
    await cancelAllJobs();
    const mfaIds = mfaWorkspace.list().accounts.map((account) => account.id);
    if (mfaIds.length) await mfaWorkspace.cancel(mfaIds);
    const rebindIds = rebindWorkspace.list().items.map((item) => item.id);
    if (rebindIds.length) await rebindWorkspace.cancel(rebindIds);
    await offerWorkspace?.stopAll();
    await teamWorkspace?.stopAll();
    queueSchedulingPaused = true;
  },
  shutdown,
};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await startCdkServer({ createWorkspace: createConsoleWorkspace });
}
