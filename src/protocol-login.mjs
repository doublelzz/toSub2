#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "./workspace-storage.mjs";
import path from "node:path";
import { phoneEvidenceContext, persistPhoneOutcome } from "./phone-verification-evidence.mjs";
import readline from "node:readline/promises";
import { createInterface as createLineReader } from "node:readline";
import { stdin as input, stdout as output } from "node:process";
import { ACCOUNT_SESSION_FILENAME, checkAccountInsights, sessionIdentity } from "./account-insights.mjs";
import { normalizeOAuthCredentials, withSub2ApiExpiry, validateSub2ApiData } from "./sub2api-export.mjs";
import { isCodexEmailVerificationRequired } from "./sub2api-authorization.mjs";
import { readMfaSession, writeMfaSession } from "./mfa-session.mjs";
import { createMfaMailboxReader } from "./mfa-login.mjs";
import { emailRebindStep } from "./email-rebind-protocol.mjs";
import { describeRebindError, formatRebindDiagnostic, traceRebindTransport } from "./email-rebind-logs.mjs";
import { checkOffer, offerError, offerIdentity, offerProtocolFailure } from "./offer-checker.mjs";
import { LOGIN_EXPIRED_MESSAGE, loginSessionExpired, loginErrorMessage } from "./account-login-errors.mjs";
import {
  browserIdentityForTlsProfile,
  DEFAULT_TLS_PROFILE,
  shouldUseTlsTransport,
  TlsFingerprintTransport,
} from "./tls-transport.mjs";

const DEFAULT_CHATGPT_BASE = "https://chatgpt.com";
const DEFAULT_AUTH_BASE = "https://auth.openai.com";
const DEFAULT_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const DEFAULT_CODEX_REDIRECT_URI = "http://localhost:1455/auth/callback";
const DEFAULT_OUT = "tmp/chatgpt-protocol-session.json";
const DEFAULT_SUB2API_OUT = "tmp/sub2api-import-oauth.json";
const DEFAULT_TOTP_RESULT = "tmp/chatgpt-totp-setup.json";
const DEFAULT_TOTP_ROTATION_RESULT = "tmp/chatgpt-totp-rotation.json";
const DEFAULT_PASSWORD_ADD_RESULT = "tmp/chatgpt-password-add-result.json";
const DEFAULT_TIMEOUT_MS = 30_000;
const PROFILE_MIN_AGE = 20;
const PROFILE_MAX_AGE = 50;
const PROFILE_FIRST_NAMES = [
  "Alex", "Avery", "Blake", "Cameron", "Casey", "Drew", "Emerson", "Hayden",
  "Jamie", "Jordan", "Logan", "Morgan", "Parker", "Quinn", "Reese", "Taylor",
];
const PROFILE_LAST_NAMES = [
  "Adams", "Baker", "Brooks", "Carter", "Clark", "Collins", "Cooper", "Evans",
  "Foster", "Gray", "Hall", "Hayes", "Morgan", "Perry", "Reed", "Walker",
];
const HAR_ADD_PHONE_COOKIE_NAMES = new Set([
  "oai-login-csrf_dev_3772291445",
  "oai-did",
  "rg_context",
  "iss_context",
  "oaicom-stable-id",
  "_cfuvid",
  "cf_clearance",
  "__cf_bm",
  "auth_provider",
  "login_session",
  "hydra_redirect",
  "oai-client-auth-session",
  "oai-client-auth-info",
  "usc_o1a21GmV3HrblEv81QfM5Rd2",
  "unified_session_manifest",
  "auth-session-minimized",
  "auth-session-minimized-client-checksum",
  "__cflb",
  "oai-sc",
  "_dd_s",
]);
function userAgentForTransport(transport) {
  return browserIdentityForTransport(transport).userAgent;
}

function browserIdentityForTransport(transport) {
  return browserIdentityForTlsProfile(transport?.identityProfile || transport?.profile || DEFAULT_TLS_PROFILE);
}

function browserHeadersForTransport(transport) {
  const identity = browserIdentityForTransport(transport);
  const headers = {
    "user-agent": identity.userAgent,
    "accept-language": identity.acceptLanguage,
  };
  if (!transport?.enabled) {
    headers["sec-ch-ua"] = identity.secChUa;
    headers["sec-ch-ua-mobile"] = identity.secChUaMobile;
    headers["sec-ch-ua-platform"] = identity.secChUaPlatform;
  }
  return headers;
}

class CookieJar {
  constructor(cookies = []) {
    this.cookies = Array.isArray(cookies)
      ? cookies.filter(isStoredCookie).map((cookie) => ({ ...cookie }))
      : [];
  }

  setFromResponse(url, headers) {
    for (const line of getSetCookie(headers)) {
      const cookie = parseSetCookie(line, url);
      if (!cookie) continue;
      const idx = this.cookies.findIndex(
        (item) =>
          item.name === cookie.name &&
          item.domain === cookie.domain &&
          item.path === cookie.path,
      );
      if (cookie.expires && cookie.expires <= Date.now()) {
        if (idx >= 0) this.cookies.splice(idx, 1);
        continue;
      }
      if (idx >= 0) this.cookies[idx] = cookie;
      else this.cookies.push(cookie);
    }
  }

  headerFor(url) {
    const target = new URL(url);
    const now = Date.now();
    this.cookies = this.cookies.filter((item) => !item.expires || item.expires > now);
    return this.cookies
      .filter((item) => cookieMatches(item, target))
      .map((item) => `${item.name}=${item.value}`)
      .join("; ");
  }

  namesFor(url) {
    const target = new URL(url);
    const now = Date.now();
    this.cookies = this.cookies.filter((item) => !item.expires || item.expires > now);
    return this.cookies
      .filter((item) => cookieMatches(item, target))
      .map((item) => item.name);
  }

  has(name) {
    return this.cookies.some((item) => item.name === name);
  }

  value(name, url = null) {
    const target = url ? new URL(url) : null;
    const found = this.cookies.find((item) => item.name === name && (!target || cookieMatches(item, target)));
    return found?.value || null;
  }

  merge(cookies) {
    for (const rawCookie of Array.isArray(cookies) ? cookies : []) {
      if (!isStoredCookie(rawCookie)) continue;
      const cookie = { ...rawCookie, domain: rawCookie.domain.replace(/^\./, "").toLowerCase() };
      const idx = this.cookies.findIndex(
        (item) => item.name === cookie.name && item.domain === cookie.domain && item.path === cookie.path,
      );
      if (cookie.expires && cookie.expires <= Date.now()) {
        if (idx >= 0) this.cookies.splice(idx, 1);
      } else if (idx >= 0) this.cookies[idx] = cookie;
      else this.cookies.push(cookie);
    }
  }

  toJSON() {
    return this.cookies;
  }

  static fromJSON(cookies) {
    return new CookieJar(cookies);
  }
}

class ProtocolClient {
  constructor(options = {}) {
    this.jar = options.jar || new CookieJar();
    this.verbose = Boolean(options.verbose);
    this.hideUrlQuery = Boolean(options.hideUrlQuery);
    this.debugAuth = Boolean(options.debugAuth);
    this.transport = options.transport || null;
    this.onDiagnostic = options.onDiagnostic || null;
  }

  async rawFetch(url, options = {}) {
    if (this.transport) return this.transport.fetch(url, { ...options, retryRiskControl: true });
    return fetch(url, options);
  }

  async request(method, url, options = {}) {
    const targetUrl = new URL(url);
    const headers = new Headers(options.headers || {});
    for (const [name, value] of Object.entries(browserHeadersForTransport(this.transport))) {
      headers.set(name, value);
    }
    if (options.userAgent) headers.set("user-agent", options.userAgent);

    if (!headers.has("accept")) {
      headers.set("accept", options.accept || "application/json, text/plain, */*");
    }
    if (options.referer) headers.set("referer", options.referer);
    if (options.origin) headers.set("origin", options.origin);

    const cookie = this.jar.headerFor(url);
    if (cookie) headers.set("cookie", cookie);

    if (
      method !== "GET" &&
      (targetUrl.hostname === "auth.openai.com" || targetUrl.pathname.startsWith("/api/accounts/"))
    ) {
      headers.set("x-access-flow-invocation-id", crypto.randomUUID());
      headers.set("sec-fetch-site", "same-origin");
      headers.set("sec-fetch-mode", "cors");
      headers.set("sec-fetch-dest", "empty");
      headers.set("priority", "u=1, i");
      if (options.json) headers.set("accept", "application/json");
    }

    let body = options.body;
    if (options.json) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(options.json);
    } else if (options.form) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(options.form).toString();
    }

    if (this.verbose) {
      console.error(`> ${method} ${safeUrl(url, this.hideUrlQuery)}`);
    }

    const controller = new AbortController();
    this.onDiagnostic?.({ phase: "request", method, url, body });
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs || DEFAULT_TIMEOUT_MS);
    let res;
    let text;
    try {
      res = await this.rawFetch(url, {
        method,
        headers,
        body,
        redirect: "manual",
        signal: controller.signal,
        timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
      });
      this.jar.setFromResponse(url, res.headers);
      this.jar.merge(res.headers.transportCookies);
      text = await res.text();
    } catch (error) {
      this.onDiagnostic?.({ phase: "error", method, url, error: describeRebindError(error) });
      if (error?.name === "AbortError") {
        throw new Error(`${method} ${safeUrl(url)} timed out after ${options.timeoutMs || DEFAULT_TIMEOUT_MS}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }

    const location = res.headers.get("location");
    this.onDiagnostic?.({ phase: "response", method, url, status: res.status, headers: Object.fromEntries(res.headers.entries()), body: text });
    if (this.verbose) {
      const suffix = location ? ` -> ${safeUrl(new URL(location, url).toString(), this.hideUrlQuery)}` : "";
      console.error(`< ${method} ${safeUrl(url, this.hideUrlQuery)} ${res.status}${suffix}`);
    }

    if (isRiskControlResponse(res, text)) {
      throw new Error(
        `PROXY_RISK_CONTROL: ${method} ${safeUrl(url)} returned HTTP ${res.status} with a security-check page`,
      );
    }

    return { res, text, location: location ? new URL(location, url).toString() : null, url };
  }

  async follow(url, options = {}) {
    let current = url;
    let last = null;
    for (let i = 0; i < (options.maxRedirects || 12); i += 1) {
      if (isLocalCallback(current)) return { finalUrl: current, last };
      last = await this.request("GET", current, {
        accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        referer: options.referer,
      });
      if (last.res.status >= 400) assertOk(last, `GET ${current}`);
      if (![301, 302, 303, 307, 308].includes(last.res.status) || !last.location) {
        return { finalUrl: current, last };
      }
      current = last.location;
    }
    throw new Error(`Too many redirects from ${url}`);
  }

  async getJson(method, url, options = {}) {
    const result = await this.request(method, url, options);
    assertOk(result, `${method} ${url}`);
    try {
      return { data: JSON.parse(result.text), result };
    } catch {
      throw new Error(`Expected JSON from ${url}, got: ${result.text.slice(0, 160)}`);
    }
  }
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  if (args.checkAccountInsights && (args.rotateTotp || args.logoutAll || args.setupTotp || args.addPassword || args.refreshSub2api)) {
    throw new Error("Account detection cannot be combined with another account operation");
  }
  if (args.rotateTotp && (args.setupTotp || args.addPassword || args.refreshSub2api)) {
    throw new Error("MFA_OPTIONS_INVALID: MFA rotation cannot be combined with another account operation");
  }
  if (args.logoutAll && (args.rotateTotp || args.setupTotp || args.addPassword || args.refreshSub2api)) {
    throw new Error("MFA_OPTIONS_INVALID: Logout cannot be combined with another account operation");
  }

  const chatgptBase = trimSlash(args.chatgptBase || process.env.CHATGPT_BASE || DEFAULT_CHATGPT_BASE);
  const authBase = trimSlash(args.authBase || process.env.AUTH_BASE || DEFAULT_AUTH_BASE);
  const outputMode = args.outputMode || "both";
  if (!["both", "session", "sub2api"].includes(outputMode)) {
    throw new Error("--output-mode must be one of: both, session, sub2api");
  }
  const outPath = path.resolve(args.out || DEFAULT_OUT);
  const sub2apiOutPath = path.resolve(args.sub2apiOut || DEFAULT_SUB2API_OUT);
  const proxyTemplate = normalizeProxyUrl(args.proxy || process.env.CHATGPT_PROXY_URL);
  const transport = new TlsFingerprintTransport({
    enabled: shouldUseTlsTransport({ chatgptBase, authBase, nativeHttp: args.nativeHttp }),
    profile:
      args.tlsProfile
      || process.env.TOSUB2_TLS_PROFILE
      || DEFAULT_TLS_PROFILE,
    verbose: Boolean(args.verbose && !args.rotateTotp && !args.logoutAll && !args.rebindOperation && !args.offerCheck && !args.teamLogin),
    maxProxySessionAttempts: process.env.CHATGPT_PROXY_MAX_ATTEMPTS || 10,
    proxyPoolEnabled: process.env.CHATGPT_PROXY_POOL_ENABLED === "1",
    sameProxyRiskRetryDelayMs: process.env.CHATGPT_SAME_PROXY_RISK_RETRY_DELAY_MS,
  });
  try {
    if (args.offerCheck) { await runOfferProtocol({ chatgptBase, authBase, transport, proxyTemplate }); return; }
    if (args.teamLogin) { await runOfferProtocol({ chatgptBase, authBase, transport, proxyTemplate, loginOnly: true }); return; }
    if (args.rebindOperation) {
      if (!args.rebindResult) throw new Error("Email rebind result path is required");
      let result;
      console.log(`[rebind:${args.rebindOperation}] 开始执行，读取已有会话`);
      traceRebindTransport(transport, (message) => console.log(message));
      try {
        const chunks = [];
        for await (const chunk of input) chunks.push(chunk);
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (payload.session?.chatgptBase && payload.session.chatgptBase !== chatgptBase) throw new Error("SESSION_INVALID");
        console.log(`[transport] 初始化请求传输，代理${proxyTemplate ? "已配置" : "未配置"}`);
        await transport.configure(proxyTemplate, { force: true });
        const client = new ProtocolClient({ transport, verbose: false, hideUrlQuery: true, jar: CookieJar.fromJSON(payload.cookies),
          onDiagnostic: (record) => { if (record.phase !== "response" || !transport.enabled) console.log(formatRebindDiagnostic(record)); } });
        const deviceId = payload.session?.deviceId || crypto.randomUUID();
        const data = await emailRebindStep({ ...payload, operation: args.rebindOperation }, async (target, options) => {
          const response = await client.request(options.method, `${chatgptBase}${target}`, {
            headers: { ...chatgptMfaHeaders({ chatgptBase, accessToken: options.session.accessToken, deviceId }, target),
              "ChatGPT-Account-Id": options.session.accountId, accept: "application/json" },
            referer: `${chatgptBase}/`, ...(options.payload ? { json: options.payload } : {}),
          });
          return { status: response.res.status, body: response.text };
        });
        console.log(`[rebind:${args.rebindOperation}] 完成\n${JSON.stringify(data, null, 2)}`);
        result = { ok: true, data, cookies: client.jar.toJSON() };
      } catch (error) {
        console.error(`[rebind:${args.rebindOperation}] 失败\n${describeRebindError(error)}`);
        result = { ok: false, code: error.rebindCode || "REQUEST_FAILED", diagnostic: error.diagnostic || { operation: args.rebindOperation } };
      }
      await writePrivateJson(path.resolve(args.rebindResult), result);
      return;
    }
    if (args.checkAccountInsights) {
      await transport.configure(proxyTemplate, { force: true });
      await detectAccountInsights(path.resolve(args.checkAccountInsights), { chatgptBase, transport, expectedEmail: args.email });
      return;
    }
    if (args.refreshSub2api) {
      if (proxyTemplate) await transport.prepareProxy(proxyTemplate, `${authBase}/`);
      else await transport.configure(null, { force: true });
      const sourcePath = path.resolve(args.refreshSub2api);
      const targetPath = path.resolve(args.sub2apiOut || sourcePath);
      const refreshed = await refreshSub2apiOauthExport({
        authBase,
        sourcePath,
        targetPath,
        fallbackClientId: args.codexClientId || DEFAULT_CODEX_CLIENT_ID,
        transport,
      });
      console.log(`[ok] Saved sub2api import: ${targetPath}`);
      console.log(`[ok] Refreshed OAuth account: ${refreshed.email || "<unknown>"}`);
      await detectAccountInsights(targetPath, { chatgptBase, transport, expectedEmail: refreshed.email, updateExport: true });
      return;
    }
    await transport.prepareProxy(proxyTemplate, `${chatgptBase}/`);
    if (args.logoutAll) {
      if (!args.logoutResult || !args.logoutAttempt) throw new Error("MFA_OPTIONS_INVALID: Logout requires a result path and attempt ID");
      await logoutAllChatgptDevices({
        email: String(args.email || "").trim().toLowerCase(), chatgptBase, transport,
        resultPath: path.resolve(args.logoutResult), attemptId: args.logoutAttempt,
        sessionPath: args.mfaSession ? path.resolve(args.mfaSession) : null,
        verbose: Boolean(args.verbose),
      });
      return;
    }
    if (args.rotateTotp) {
      await rotateChatgptTotp({
        email: String(args.email || "").trim().toLowerCase(),
        chatgptBase,
        authBase,
        transport,
        resultPath: path.resolve(args.totpResult || DEFAULT_TOTP_ROTATION_RESULT),
        sessionPath: args.mfaSession ? path.resolve(args.mfaSession) : null,
        sessionOutputPath: args.mfaSessionOutput ? path.resolve(args.mfaSessionOutput) : null,
        autoRelogin: Boolean(args.mfaAutoRelogin),
        mailbox: process.env.TOSUB2_MFA_MAILBOX ? JSON.parse(process.env.TOSUB2_MFA_MAILBOX) : null,
        verbose: Boolean(args.verbose),
        password: process.env.CHATGPT_LOGIN_PASSWORD || "",
        totpSecret: process.env.CHATGPT_TOTP_SECRET || "",
      });
      return;
    }
    if (args.addPassword) {
      const resultPath = path.resolve(args.passwordAddResult || DEFAULT_PASSWORD_ADD_RESULT);
      const newPassword = validateNewAccountPassword(process.env.CHATGPT_NEW_PASSWORD || "");
      const rl = readline.createInterface({ input, output });
      try {
        let client = null;
        let web = null;
        let checkpoint = null;
        let email = args.email || "";
        const checkpointPath = args.resumeCheckpoint ? path.resolve(args.resumeCheckpoint) : null;
        if (checkpointPath) {
          try {
            checkpoint = await readProtocolCheckpoint(checkpointPath);
            if (email && checkpoint.email.toLowerCase() !== email.toLowerCase()) {
              throw new Error("CHECKPOINT_INVALID: checkpoint email does not match the requested account");
            }
            email = checkpoint.email;
            client = new ProtocolClient({
              verbose: args.verbose,
              jar: CookieJar.fromJSON(checkpoint.cookies),
              transport,
            });
            web = checkpoint.web || null;
            console.log(`[password-add] Reusing verified login checkpoint from ${checkpoint.stage}.`);
          } catch (error) {
            if (error?.code !== "ENOENT") {
              console.log(`[password-add] Saved login checkpoint cannot be reused: ${error.message}`);
            }
            checkpoint = null;
            client = null;
          }
        }
        email = email || (await ask(rl, "Email: "));
        if (!email) throw new Error("Email is required");
        if (client) {
          try {
            console.log("[2/4] Start post-login add-password flow with saved login state");
            await addChatgptPassword(client, {
              chatgptBase,
              authBase,
              email,
              rl,
              deviceId: web?.deviceId || client.jar.value("oai-did", `${chatgptBase}/`) || crypto.randomUUID(),
              password: newPassword,
              resultPath,
            });
          } catch (error) {
            if (!isExpiredCheckpointError(error)) throw error;
            console.log("[password-add] Saved login state expired; falling back to a fresh account login.");
            checkpoint = null;
            client = null;
          }
        }
        if (!client) {
          client = new ProtocolClient({ verbose: args.verbose, transport });
          console.log("[1/4] Sign in to the existing account before adding a password");
          web = await loginChatgptWeb(client, {
            chatgptBase,
            authBase,
            email,
            rl,
            password: process.env.CHATGPT_LOGIN_PASSWORD || "",
            totpSecret: process.env.CHATGPT_TOTP_SECRET || "",
          });
          console.log("[2/4] Start post-login add-password flow");
          await addChatgptPassword(client, {
            chatgptBase,
            authBase,
            email,
            rl,
            deviceId: web.deviceId,
            password: newPassword,
            resultPath,
          });
        }
        if (checkpointPath) {
          const saveCheckpoint = createCheckpointWriter(checkpointPath, {
            client,
            email,
            chatgptBase,
            authBase,
            web,
          });
          await saveCheckpoint("email_verified", {});
          console.log("[checkpoint] Updated verified login state after adding the password.");
        }
      } finally {
        rl.close();
      }
      return;
    }
    if (args.setupTotp) {
      const resultPath = path.resolve(args.totpResult || DEFAULT_TOTP_RESULT);
      const rl = readline.createInterface({ input, output });
      try {
        let client = null;
        let web = null;
        let email = args.email || "";
        const checkpointPath = args.resumeCheckpoint ? path.resolve(args.resumeCheckpoint) : null;
        if (checkpointPath) {
          try {
            const checkpoint = await readProtocolCheckpoint(checkpointPath);
            if (email && checkpoint.email.toLowerCase() !== email.toLowerCase()) {
              throw new Error("CHECKPOINT_INVALID: checkpoint email does not match the requested account");
            }
            email = checkpoint.email;
            client = new ProtocolClient({
              verbose: args.verbose,
              jar: CookieJar.fromJSON(checkpoint.cookies),
              transport,
            });
            web = checkpoint.web || null;
            console.log(`[2fa] Reusing verified login checkpoint from ${checkpoint.stage}.`);
          } catch (error) {
            if (error?.code !== "ENOENT") {
              console.log(`[2fa] Saved login checkpoint cannot be reused: ${error.message}`);
            }
            client = null;
          }
        }
        email = email || (await ask(rl, "Email: "));
        if (!email) throw new Error("Email is required");
        if (client) {
          try {
            await setupChatgptTotp(client, {
              chatgptBase,
              email,
              rl,
              deviceId: web?.deviceId || client.jar.value("oai-did", `${chatgptBase}/`) || crypto.randomUUID(),
              resultPath,
            });
          } catch (error) {
            if (!isExpiredCheckpointError(error)) throw error;
            console.log("[2fa] Saved login state expired; falling back to a fresh account login.");
            client = null;
          }
        }
        if (!client) {
          client = new ProtocolClient({ verbose: args.verbose, transport });
          console.log("[1/3] Sign in to verify the account before setting 2FA");
          web = await loginChatgptWeb(client, {
            chatgptBase,
            authBase,
            email,
            rl,
            password: process.env.CHATGPT_LOGIN_PASSWORD || "",
            totpSecret: process.env.CHATGPT_TOTP_SECRET || "",
          });
          await setupChatgptTotp(client, {
            chatgptBase,
            email,
            rl,
            deviceId: web.deviceId,
            resultPath,
          });
        }
        console.log(
          client.jar.has("__Secure-next-auth.session-token")
            ? "[ok] ChatGPT web session cookie received"
            : "[warn] ChatGPT session cookie not found; continue with auth cookies",
        );
        if (checkpointPath) {
          const saveCheckpoint = createCheckpointWriter(checkpointPath, {
            client,
            email,
            chatgptBase,
            authBase,
            web,
          });
          await saveCheckpoint("email_verified", {});
          console.log("[checkpoint] Updated verified login state after setting 2FA.");
        }
      } finally {
        rl.close();
      }
      return;
    }
    const rl = readline.createInterface({ input, output });
    const checkpointPath = path.resolve(args.checkpoint || args.resumeCheckpoint || `${sub2apiOutPath}.checkpoint.json`);
    let client = null;
    let email = args.email || "";
    try {
    let web = null;
    let codex = null;
    const codexOptions = {
      authBase,
      rl,
      phone: args.phone,
      skipPhoneBinding: Boolean(args.skipPhoneBinding),
      deferCodexEmailVerification: Boolean(args.deferCodexEmailVerification),
      totpSecret: process.env.CHATGPT_TOTP_SECRET || "",
      codexClientId: args.codexClientId || DEFAULT_CODEX_CLIENT_ID,
      codexRedirectUri: args.codexRedirectUri || DEFAULT_CODEX_REDIRECT_URI,
      debugAuth: Boolean(args.debugAuth),
    };
    let checkpoint = null;

    if (args.resumeCheckpoint) {
      try {
        checkpoint = await readProtocolCheckpoint(path.resolve(args.resumeCheckpoint));
      } catch (error) {
        if (error?.code !== "ENOENT") {
          console.log("[resume] Saved login checkpoint is unreadable; restarting email login.");
          await removeProtocolCheckpoint(checkpointPath);
        }
      }
    }
    if (checkpoint && args.webOnly) checkpoint = null;

    if (checkpoint && !args.webOnly) {
      email = checkpoint.email || email;
      client = new ProtocolClient({ verbose: args.verbose, jar: CookieJar.fromJSON(checkpoint.cookies), transport });
      const saveCheckpoint = createCheckpointWriter(checkpointPath, {
        client,
        email,
        chatgptBase,
        authBase,
      });
      console.log(`[resume] Continue saved login flow from ${checkpoint.stage}.`);
      try {
        codex = await resumeCodexOauth(client, { ...codexOptions, deviceId: checkpoint.web?.deviceId, saveCheckpoint }, checkpoint);
        web = checkpoint.web || null;
      } catch (error) {
        if (isSecurityCheckRequiredError(error)) throw error;
        if (!isExpiredCheckpointError(error)) throw error;
        console.log("[auth-expired] Saved login state expired; restarting email login.");
        await removeProtocolCheckpoint(checkpointPath);
        checkpoint = null;
          client = null;
          codex = null;
          await transport.prepareProxy(proxyTemplate, `${chatgptBase}/`);
          }
    }

    let freshLoginRestartCount = 0;
    while (!checkpoint && !codex) {
      client = new ProtocolClient({ verbose: args.verbose, transport });
      email = email || (await ask(rl, "Email: "));
      if (!email) throw new Error("Email is required");

      console.log("[1/5] Start ChatGPT web login");
      web = await loginChatgptWeb(client, {
        chatgptBase,
        authBase,
        email,
        rl,
        password: process.env.CHATGPT_LOGIN_PASSWORD || "",
        totpSecret: process.env.CHATGPT_TOTP_SECRET || "",
      });
      console.log(
        client.jar.has("__Secure-next-auth.session-token")
          ? "[ok] ChatGPT web session cookie received"
          : "[warn] ChatGPT session cookie not found; continue with auth cookies",
      );

      const saveCheckpoint = createCheckpointWriter(checkpointPath, {
        client,
        email,
        chatgptBase,
        authBase,
        web,
      });
      await saveCheckpoint("email_verified", {});
      console.log("[checkpoint] Saved verified email login state.");
      await detectLoginSession(client, { chatgptBase, transport, expectedEmail: email, sub2apiOutPath, deviceId: web.deviceId });

      if (!args.webOnly) {
        console.log("[2/5] Start Codex OAuth flow");
        try {
          codex = await runCodexOauth(client, { ...codexOptions, deviceId: web.deviceId, saveCheckpoint });
        } catch (error) {
          if (isSecurityCheckRequiredError(error)) throw error;
          if (!isExpiredCheckpointError(error)) throw error;
          await removeProtocolCheckpoint(checkpointPath);
          if (freshLoginRestartCount >= 1) throw error;
          freshLoginRestartCount += 1;
          console.log("[auth-expired] Newly verified login state was rejected; restarting email login once.");
          client = null;
          web = null;
          codex = null;
          await transport.prepareProxy(proxyTemplate, `${chatgptBase}/`);
          continue;
        }
      }
      break;
    }

    if (outputMode !== "sub2api") {
      await writeJsonAtomic(outPath, {
        generated_at: new Date().toISOString(),
        chatgpt_base: chatgptBase,
        auth_base: authBase,
        warning: "This file contains login cookies and OAuth data. Do not share it.",
        cookies: client.jar.toJSON(),
        web,
        codex,
      });
      console.log(`[ok] Saved session data: ${outPath}`);
    }

    if (codex?.callbackUrl) {
      console.log("[ok] Codex callback URL:");
      console.log(codex.callbackUrl);
    }
    if (codex?.callbackUrl && codex?.codeVerifier && !args.noSub2apiExport && outputMode !== "session") {
      console.log("[6/6] Convert OAuth callback to sub2api import");
      const sub2apiExport = await buildSub2apiOauthExport({
        authBase,
        callbackUrl: codex.callbackUrl,
        codeVerifier: codex.codeVerifier,
        clientId: args.codexClientId || DEFAULT_CODEX_CLIENT_ID,
        redirectUri: args.codexRedirectUri || DEFAULT_CODEX_REDIRECT_URI,
        accountName: args.sub2apiName,
        expectedEmail: email,
        concurrency: args.concurrency,
        priority: args.priority,
        rateMultiplier: args.rateMultiplier,
        transport,
        cookie: client.jar.headerFor(authBase),
      });
      await writeJsonAtomic(sub2apiOutPath, sub2apiExport.data);
      await removeProtocolCheckpoint(checkpointPath);
      console.log(`[ok] Saved sub2api import: ${sub2apiOutPath}`);
      await detectAccountInsights(sub2apiOutPath, { chatgptBase, transport, expectedEmail: sub2apiExport.account.credentials.email, updateExport: true });
      console.log(`[ok] Account: ${sub2apiExport.account.name}`);
      console.log(`[ok] Email: ${sub2apiExport.account.credentials.email || "<unknown>"}`);
      console.log(`[ok] chatgpt_account_id: ${mask(sub2apiExport.account.credentials.chatgpt_account_id)}`);
      console.log(`[ok] chatgpt_user_id: ${mask(sub2apiExport.account.credentials.chatgpt_user_id)}`);
      console.log("[note] sub2api import JSON contains access_token, refresh_token and id_token. Do not share it.");
    } else if (outputMode === "sub2api") {
      throw new Error("Cannot output only sub2api import without Codex OAuth. Remove --web-only and --no-sub2api-export.");
    } else if (args.webOnly) {
      await removeProtocolCheckpoint(checkpointPath);
    }
    } catch (error) {
      if (error.message !== "PHONE_BINDING_DISABLED") throw error;
      console.log("[phone-skipped] 等待手动开始接码；登录检查点与额度检测结果已保留，OAuth 授权尚未完成。");
    } finally {
      rl.close();
    }
  } finally {
    await transport.close();
  }
}

async function runOfferProtocol({ chatgptBase, authBase, transport, proxyTemplate, loginOnly = false }) {
  const channel = createLineReader({ input, crlfDelay: Infinity });
  const pending = new Map(); const attempts = {};
  const send = (message) => output.write(`${JSON.stringify(message)}\n`);
  let firstResolve;
  const first = new Promise((resolve) => { firstResolve = resolve; });
  channel.on("line", (line) => {
    try {
      if (line.length > 1_000_000) return;
      const message = JSON.parse(line);
      if (message.type === "start" && firstResolve) { firstResolve(message); firstResolve = null; }
      else if (message.type === "input" && pending.has(message.id) && typeof message.value === "string") {
        pending.get(message.id)(message.value); pending.delete(message.id);
      }
    } catch {}
  });
  const log = console.log;
  console.log = (...values) => {
    const match = /^\[email-otp-requested-at\] (.+)$/.exec(String(values[0]));
    if (match && Number.isFinite(Date.parse(match[1]))) send({ type: "mail_sent", at: Date.parse(match[1]) });
  };
  let stage = "input";
  try {
    const payload = await first;
    const email = String(payload.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw offerError("identity_mismatch");
    if (payload.session?.chatgptBase && payload.session.chatgptBase !== chatgptBase) throw offerError("identity_mismatch");
    await transport.configure(proxyTemplate, { force: true });
    const client = new ProtocolClient({ transport, verbose: false, hideUrlQuery: true });
    let deviceId = payload.session?.deviceId || crypto.randomUUID();
    const request = async (target, identity) => {
      try {
        const result = await client.request("GET", `${chatgptBase}${target}`, {
          headers: { ...chatgptMfaHeaders({ chatgptBase, accessToken: identity.accessToken, deviceId }, target),
            "chatgpt-account-id": identity.accountId, accept: "application/json" }, referer: `${chatgptBase}/`,
        });
        return { status: result.res.status, body: result.text };
      } catch (error) { throw offerProtocolFailure(error, "offer_request", Boolean(proxyTemplate)); }
    };
    let result;
    if (loginOnly && payload.session) {
      offerIdentity(payload.session, email);
      send({ type: "result", result: { session: payload.session } });
      return;
    }
    if (payload.session) {
      try { result = await checkOffer(payload.session, email, request); }
      catch (error) { if (!["unauthorized", "token_expired", "authorization_invalid"].includes(error.offerCode)) throw error; }
    }
    if (!result) {
      stage = "login";
      if (!payload.credentials?.password && !payload.credentials?.mailApiUrl && !payload.allowManualLogin) throw offerError("authorization_invalid");
      const rl = { question: async (prompt) => {
        const kind = /^Password/.test(prompt) ? "password" : /^2FA/.test(prompt) ? "totp" : /^Email OTP/.test(prompt) ? "email" : "";
        if (!kind || (attempts[kind] = (attempts[kind] || 0) + 1) > 5) throw offerError("login_failed");
        const id = crypto.randomUUID();
        return new Promise((resolve) => { pending.set(id, resolve); send({ type: "prompt", kind, id }); });
      } };
      const web = await loginChatgptWeb(client, { chatgptBase, authBase, email, rl, existingOnly: true,
        password: payload.credentials?.password || "", totpSecret: payload.credentials?.totpSecret || "" });
      deviceId = web.deviceId;
      stage = "session_request";
      const { data } = await client.getJson("GET", `${chatgptBase}/api/auth/session`, { referer: `${chatgptBase}/` });
      const session = { type: "chatgpt-session", version: 1, email: data?.user?.email, accessToken: data?.accessToken,
        expiresAt: data?.expires, deviceId: web.deviceId, chatgptBase, tlsProfile: transport.profile };
      stage = "session_identity";
      session.accountId = offerIdentity(session, email).accountId;
      send({ type: "session", session });
      stage = "offer_request";
      result = loginOnly ? { session } : await checkOffer(session, email, request);
    }
    send({ type: "result", result });
  } catch (error) { const failure = offerProtocolFailure(error, error.offerStage || stage, Boolean(proxyTemplate)); send({ type: "error", code: failure.offerCode, retryable: failure.retryable === true, stage: failure.offerStage || stage,
    ...(loginOnly ? { loginMessage: loginErrorMessage(error) } : {}) }); }
  finally { console.log = log; channel.close(); }
}

async function detectLoginSession(client, { chatgptBase, transport, expectedEmail, sub2apiOutPath, deviceId }) {
  const sourcePath = path.join(path.dirname(sub2apiOutPath), ACCOUNT_SESSION_FILENAME);
  let source = { type: "chatgpt-session", version: 1, email: expectedEmail, accessToken: "" };
  try {
    const { data } = await client.getJson("GET", `${chatgptBase}/api/auth/session`, { referer: `${chatgptBase}/` });
    source = { ...source, email: data?.user?.email, accessToken: data?.accessToken, expiresAt: data?.expires, deviceId, chatgptBase };
    source.accountId = sessionIdentity(source, expectedEmail).accountId;
    await writePrivateJson(sourcePath, source);
    console.log("[account-session-saved] 已保存身份匹配的登录会话。");
  } catch {
    console.log("[account-insights] 登录会话暂不可用，稍后可重新登录检测。");
    // Do not replace an earlier usable credential with an invalid session.
    try { await fs.access(sourcePath); } catch { await writePrivateJson(sourcePath, { type: "chatgpt-session", version: 1, email: expectedEmail, accessToken: "" }); }
  }
  await detectAccountInsights(sourcePath, { chatgptBase, transport, expectedEmail });
}

async function detectAccountInsights(exportPath, { chatgptBase, transport, expectedEmail, updateExport = false }) {
  console.log("[account-insights] 正在检测额度、订阅到期时间和剩余重置次数。");
  try {
    const snapshot = await checkAccountInsights(exportPath, {
      chatgptBase, expectedEmail, updateExport, fetcher: (url, options) => transport.fetch(url, options),
    });
    for (const [field, label] of [["quota", "额度"], ["subscription", "订阅"], ["resetCredits", "剩余重置次数"]]) {
      const item = snapshot[field];
      console.log(`[account-insights] ${label}：${item.status === "ok" ? "检测完成" : item.message}`);
    }
    console.log(`[account-insights-saved] ${snapshot.status}`);
  } catch {
    console.log("[account-insights-failed] 检测结果保存失败，授权文件仍然可用。");
  }
}

async function addChatgptPassword(client, {
  chatgptBase,
  authBase,
  email,
  rl,
  deviceId,
  password,
  resultPath,
}) {
  const { data: csrf } = await client.getJson("GET", `${chatgptBase}/api/auth/csrf`, {
    referer: `${chatgptBase}/`,
  });
  if (!csrf.csrfToken) throw new Error("ADD_PASSWORD_CSRF_MISSING: ChatGPT did not return a CSRF token");

  const signinUrl = `${chatgptBase}/api/auth/signin/openai?${new URLSearchParams({
    connection: "password",
    login_hint: email,
    reauth: "password",
    post_login_add_password: "true",
    max_age: "0",
    "ext-oai-did": deviceId,
  })}`;
  const { data: signin } = await client.getJson("POST", signinUrl, {
    origin: chatgptBase,
    referer: `${chatgptBase}/`,
    form: {
      callbackUrl: `${chatgptBase}/`,
      csrfToken: csrf.csrfToken,
      json: "true",
    },
  });
  if (!signin.url) throw new Error("ADD_PASSWORD_AUTHORIZE_URL_MISSING: signin/openai did not return a URL");

  const authRequestStartedAt = new Date().toISOString();
  const authPage = await client.follow(signin.url, { referer: `${chatgptBase}/` });
  let passwordPageUrl = authPage.finalUrl;
  if (isEmailVerificationPage(authPage.finalUrl)) {
    console.log(`[email-otp-requested-at] ${authRequestStartedAt}`);
    console.log("[3/4] Add-password email verification reached. Enter code, or type r to resend.");
    const verified = await verifyAddPasswordEmailOtp(client, {
      authBase,
      rl,
      deviceId,
      referer: authPage.finalUrl,
    });
    passwordPageUrl = getContinueUrl(verified) || `${authBase}/reset-password/new-password`;
    if (!isNewPasswordPage(passwordPageUrl)) {
      throw new Error("ADD_PASSWORD_FLOW_INVALID: Email verification did not advance to the new-password page");
    }
    await client.follow(passwordPageUrl, { referer: authPage.finalUrl });
  } else if (!isNewPasswordPage(authPage.finalUrl)) {
    if (isAuthLoginPage(authPage.finalUrl)) {
      throw new Error("ADD_PASSWORD_LOGIN_REQUIRED: Saved login session has expired");
    }
    let pathname = authPage.finalUrl;
    try {
      pathname = new URL(authPage.finalUrl).pathname;
    } catch {}
    throw new Error(`ADD_PASSWORD_PAGE_INVALID: Expected email verification, received ${pathname}`);
  }

  console.log("[4/4] Submit the new account password");
  const sentinelHeaders = await createSentinelHeaders(client, {
    authBase,
    deviceId,
    flow: "password_reset",
  });
  const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/password/add", {
    password,
  }, {
    referer: passwordPageUrl,
    headers: sentinelHeaders,
  });
  if (data?.page?.type !== "external_url" && !getContinueUrl(data)) {
    throw new Error("ADD_PASSWORD_RESULT_INVALID: Password submission did not complete the flow");
  }

  await writePrivateJson(resultPath, {
    version: 1,
    email,
    password,
    added_at: new Date().toISOString(),
  });
  console.log("[ok] Account password added and saved securely");
}

async function verifyAddPasswordEmailOtp(client, { authBase, rl, deviceId, referer }) {
  for (;;) {
    const emailCode = await askEmailOtp(rl, client, authBase);
    try {
      const sentinelHeaders = await createSentinelHeaders(client, {
        authBase,
        deviceId,
        flow: "email_otp_validate",
      });
      const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/email-otp/validate", {
        code: emailCode,
      }, {
        referer,
        headers: sentinelHeaders,
      });
      return data;
    } catch (error) {
      if (!isRejectedEmailOtpError(error)) throw error;
      console.log("[email-otp-rejected] 邮箱验证码错误，请重新输入，或输入 r 重新发送。");
    }
  }
}

async function createSentinelHeaders(client, { authBase, deviceId, flow }) {
  console.log(`[sentinel] Requesting a fresh security token for ${flow}.`);
  const tokens = await dynamicSentinelTokens(client, { authBase, deviceId, flow });
  return {
    "openai-sentinel-token": tokens.token,
    ...(tokens.soToken ? { "openai-sentinel-so-token": tokens.soToken } : {}),
  };
}

async function dynamicSentinelTokens(client, { authBase, deviceId, flow }) {
  if (process.env.NODE_ENV === "test" && process.env.TOSUB2_TEST_SENTINEL_TOKEN) {
    return {
      token: JSON.stringify({ p: "test-proof", t: null, c: process.env.TOSUB2_TEST_SENTINEL_TOKEN, id: deviceId, flow }),
      soToken: process.env.TOSUB2_TEST_SENTINEL_SO_TOKEN || null,
    };
  }
  if (!client.transport?.enabled || typeof client.transport.generateSentinelTokens !== "function") {
    throw new Error("动态 Sentinel 令牌需要启用 Python curl_cffi 传输层");
  }
  return client.transport.generateSentinelTokens({
    flow,
    deviceID: deviceId,
    pageUrl: sentinelPageUrl(authBase, flow),
    includeSessionObserver: true,
  });
}

function sentinelPageUrl(authBase, flow) {
  const pathname = {
    email_otp_validate: "/email-verification",
    oauth_create_account: "/about-you",
    password_reset: "/reset-password/new-password",
    password_verify: "/log-in/password",
    username_password_create: "/create-account/password",
  }[flow] || "/log-in";
  return `${authBase}${pathname}`;
}

function validateNewAccountPassword(value) {
  const password = String(value || "");
  if (password.length < 12 || password.length > 128) {
    throw new Error("CHATGPT_NEW_PASSWORD must contain 12 to 128 characters");
  }
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
    throw new Error("CHATGPT_NEW_PASSWORD must include uppercase, lowercase, number, and symbol characters");
  }
  return password;
}

function isNewPasswordPage(value) {
  try {
    return new URL(value).pathname === "/reset-password/new-password";
  } catch {
    return false;
  }
}

async function rotateChatgptTotp({ email, chatgptBase, authBase, transport, resultPath, password, totpSecret, sessionPath, sessionOutputPath, autoRelogin = false, mailbox = null, verbose = false }) {
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("MFA_EMAIL_REQUIRED: A valid account email is required");
  }
  let state = {
    version: 1, mode: "rotate", email, chatgpt_base: chatgptBase, auth_base: authBase,
    stage: "pending", activation_succeeded: false, old_factor_disabled: false,
    created_at: new Date().toISOString(),
  };
  try {
    const saved = JSON.parse(await fs.readFile(resultPath, "utf8"));
    if (saved?.version !== 1 || saved.mode !== "rotate" || saved.email !== email
        || saved.chatgpt_base !== chatgptBase || saved.auth_base !== authBase
        || typeof saved.stage !== "string"
        || (saved.secret && !normalizeEnrolledTotpSecret(saved.secret))) {
      throw new Error("MFA_CHECKPOINT_INVALID: The saved operation does not match this account or service");
    }
    state = saved;
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw new Error("MFA_CHECKPOINT_INVALID: The saved operation is invalid; it has been preserved");
    }
  }
  if (state.activation_succeeded) {
    if (!state.secret || !state.activated_at || !state.factor_id) {
      throw new Error("MFA_CHECKPOINT_INVALID: The completed result is incomplete");
    }
    console.log("[ok] MFA rotation was already confirmed; keeping the existing result.");
    return;
  }
  let client = new ProtocolClient({ transport, verbose, hideUrlQuery: true, jar: CookieJar.fromJSON(state.cookies) });
  let accessToken = "";
  let sessionData = null;
  let loginAttempted = false;
  let loggedStage = "";
  const save = async (stage, fields = {}) => {
    state = { ...state, ...fields, stage, cookies: client.jar.toJSON(), updated_at: new Date().toISOString() };
    await writePrivateJson(resultPath, state);
    if (stage !== loggedStage) {
      console.log(`[mfa-stage] ${stage}`);
      loggedStage = stage;
    }
  };
  const readSession = async () => {
    let result;
    try {
      result = await client.request("GET", `${chatgptBase}/api/auth/session`, { referer: `${chatgptBase}/` });
    } catch {
      throw new Error("MFA_SESSION_UNAVAILABLE: Could not verify the account session");
    }
    if (result.res.status !== 200) throw new Error("MFA_SESSION_INVALID: The account session expired");
    let data;
    try { data = JSON.parse(result.text); } catch { data = null; }
    if (String(data?.user?.email || "").trim().toLowerCase() !== email) {
      throw new Error("MFA_SESSION_INVALID: Could not verify the session belongs to the requested account");
    }
    accessToken = typeof data.accessToken === "string" ? data.accessToken : "";
    if (!accessToken) throw new Error("MFA_SESSION_INVALID: The verified session has no access token");
    let accountId;
    try { accountId = decodeJwtPayload(accessToken)["https://api.openai.com/auth"]?.chatgpt_account_id; } catch {}
    sessionData = { type: "chatgpt-session", version: 1, email, accessToken, accountId: accountId || data.account?.id, expiresAt: data.expires, chatgptBase };
  };
  const request = async (endpoint, payload = null) => {
    const target = `/backend-api/accounts/${endpoint}`;
    let result;
    try {
      result = await client.request(payload === null ? "GET" : "POST", `${chatgptBase}${target}`, {
        headers: chatgptMfaHeaders({ chatgptBase, accessToken, deviceId: state.device_id }, target),
        origin: chatgptBase, referer: `${chatgptBase}/`,
        ...(payload === null ? {} : { json: payload }),
      });
    } catch {
      throw new Error("MFA_NETWORK_ERROR: The request did not complete; retry to reconcile the saved operation");
    }
    if (result.res.status !== 200) {
      if (result.res.status === 401) {
        const code = payload === null ? "MFA_SESSION_EXPIRED" : "MFA_AUTHENTICATION_REQUIRED";
        throw new Error(`${code}: MFA ${payload === null ? "session" : "write authorization"} rejected with HTTP 401 at ${target}`);
      }
      if (endpoint === "mfa/user/activate_enrollment"
          && /invalid_session|session_expired|enrollment_expired/i.test(result.text)) {
        throw new Error("MFA_ENROLLMENT_EXPIRED: The inactive enrollment expired; retry to request a new key");
      }
      throw new Error(`MFA_HTTP_ERROR: The account service returned HTTP ${result.res.status}`);
    }
    let data;
    try { data = JSON.parse(result.text); } catch { data = null; }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("MFA_RESPONSE_INVALID: The account service returned an invalid response");
    }
    return data;
  };
  const readInfo = async () => {
    const info = await request("mfa_info");
    if (!Array.isArray(info?.factors?.totp)
        || info.factors.totp.some((factor) => !factor || typeof factor.id !== "string" || !factor.id)) {
      throw new Error("MFA_INFO_INVALID: Could not verify the current TOTP factors");
    }
    return info;
  };
  const confirmsNewFactor = (info) => Boolean(
    state.factor_id && (info.mfa_enabled === true || info.mfa_enabled_v2 === true)
    && info.factors.totp.some((factor) => factor.id === state.factor_id),
  );
  const complete = async () => {
    await save("confirmed", { activation_succeeded: true, activated_at: new Date().toISOString(), error_code: "" });
    console.log("[ok] MFA rotation confirmed; the new key is saved in the private result file.");
  };
  const signIn = async () => {
    loginAttempted = true;
    if (!password && !mailbox?.url) throw new Error("MFA_PASSWORD_REQUIRED: No saved password or mailbox is available for automatic login");
    client = new ProtocolClient({ transport, verbose, hideUrlQuery: true });
    const emailOtp = await createMfaMailboxReader(mailbox || {});
    console.log("[mfa-rotation] Sign in and verify the existing account.");
    const web = await loginChatgptWeb(client, {
      chatgptBase, authBase, email, password,
      totpSecret: state.old_factor_disabled && state.secret ? state.secret : totpSecret,
      nonInteractive: true, existingOnly: true, emailOtp,
    });
    await readSession();
    await save(state.stage === "pending" ? "authenticated" : state.stage, { device_id: web.deviceId, error_code: "" });
    if (sessionOutputPath) await writeMfaSession(sessionOutputPath, { ...sessionData, deviceId: web.deviceId, chatgptBase }, email);
  };
  const performRotation = async () => {
    if (!state.device_id) await save(state.stage, { device_id: crypto.randomUUID() });
    let info = await readInfo();
    if (sessionOutputPath) await writeMfaSession(sessionOutputPath, { ...sessionData, deviceId: state.device_id, chatgptBase }, email);
    if (confirmsNewFactor(info)) {
      await complete();
      return;
    }
    const ids = info.factors.totp.map((factor) => factor.id);
    if (state.factor_id && ids.includes(state.factor_id)) {
      throw new Error("MFA_CONFIRMATION_PENDING: The new factor exists but its enabled status is unconfirmed");
    }
    if (state.old_factor_disabled && ids.length) {
      throw new Error("MFA_FACTOR_CONFLICT: The remote factors changed; the saved operation has been preserved");
    }
    if (!state.old_factor_disabled) {
      if (ids.length > 1 || (state.old_factor_id && ids.some((id) => id !== state.old_factor_id))) {
        throw new Error("MFA_FACTOR_CONFLICT: Expected at most the original TOTP factor");
      }
      if (ids.length) {
        await save("disable_requested", { old_factor_id: ids[0] });
        let disableError = null;
        try { await request("mfa/user/disable_in_house", { factor_id: state.old_factor_id }); }
        catch (error) { disableError = error; }
        info = await readInfo();
        if (info.factors.totp.length) {
          throw disableError || new Error("MFA_DISABLE_UNCONFIRMED: The original factor is still enabled");
        }
      }
      await save("disabled", { old_factor_disabled: true });
    }
    if (!state.secret || state.enrollment_expired) {
      await save("enroll_requested");
      const enrollment = await request("mfa/enroll", { factor_type: "totp", source: "settings" });
      const secret = normalizeEnrolledTotpSecret(enrollment.secret);
      const factorId = typeof enrollment.factor?.id === "string" ? enrollment.factor.id : "";
      const sessionId = typeof enrollment.session_id === "string" ? enrollment.session_id : "";
      if (!secret || !factorId || !sessionId) {
        throw new Error("MFA_ENROLL_INVALID: The enrollment response is incomplete; retry to recover");
      }
      // Persist the one-time key and enrollment before any activation request.
      await save("enrolled", {
        secret, factor_id: factorId, session_id: sessionId, enrollment_expired: false,
        activation_accepted: false, otpauth_uri: buildTotpUri(email, secret),
      });
    }
    if (!state.factor_id || !state.session_id) {
      throw new Error("MFA_CHECKPOINT_INVALID: The pending enrollment is incomplete");
    }
    const remainingMs = 30_000 - Date.now() % 30_000;
    if (remainingMs < 5_000) {
      console.log("[mfa-rotation] Waiting for the next 2FA time window before activation.");
      await new Promise((resolve) => setTimeout(resolve, remainingMs + 50));
    }
    await save("activating");
    let activationError = null;
    try {
      const activation = await request("mfa/user/activate_enrollment", {
        code: generateTotp(state.secret), factor_type: "totp", session_id: state.session_id, source: "settings",
      });
      if (activation.success === true) await save("activating", { activation_accepted: true });
      else activationError = new Error("MFA_ACTIVATION_UNCONFIRMED: Activation was not confirmed by the account service");
    } catch (error) { activationError = error; }
    info = await readInfo();
    if (confirmsNewFactor(info)) {
      await complete();
      return;
    }
    if (String(activationError?.message).startsWith("MFA_ENROLLMENT_EXPIRED:") && !info.factors.totp.length) {
      await save("enrolled", { enrollment_expired: true });
    }
    throw activationError || new Error("MFA_CONFIRMATION_PENDING: The new factor has not been confirmed; retry to reconcile it");
  };
  try {
    await save(state.stage);
    if (sessionPath) {
      try {
        sessionData = await readMfaSession(sessionPath, email);
        if (sessionData.chatgptBase && sessionData.chatgptBase !== chatgptBase) throw new Error("MFA_SESSION_INVALID: The saved authorization belongs to a different service");
        accessToken = sessionData.accessToken;
        if (sessionData.deviceId) state.device_id = sessionData.deviceId;
        console.log(`[mfa-rotation] Reusing saved account authorization; automatic login is ${autoRelogin ? "available if required" : "disabled"}.`);
      } catch (error) {
        if (!autoRelogin || !["MFA_SESSION_EXPIRED", "MFA_SESSION_MISSING"].includes(error.mfaCode)) throw error;
      }
    } else if (state.cookies?.length) {
      try { await readSession(); }
      catch (error) { if (!String(error.message).startsWith("MFA_SESSION_INVALID:")) throw error; }
    }
    if (!accessToken) {
      if (sessionPath && !autoRelogin) throw new Error("MFA_SESSION_EXPIRED: Saved authorization is unavailable; automatic login is disabled");
      await signIn();
    }
    try { await performRotation(); }
    catch (error) {
      if (!autoRelogin || loginAttempted || !/^MFA_(?:SESSION_EXPIRED|AUTHENTICATION_REQUIRED):/.test(String(error.message))) throw error;
      console.log("[mfa-rotation] Account authorization was rejected; signing in once and reconciling the saved MFA operation.");
      await signIn();
      await performRotation();
    }
  } catch (error) {
    const { message, ...diagnostics } = mfaOperationError(error);
    await save(state.stage, diagnostics).catch(() => {});
    throw new Error(message);
  }
}

function mfaOperationError(error, fallback = "MFA_ROTATION_FAILED") {
  const detail = String(error?.message || "");
  const httpStatus = /(?:HTTP|with status)\s+(\d{3})/i.exec(detail)?.[1] || "";
  const loginPage = /^UNEXPECTED_LOGIN_PAGE:/.test(detail);
  const securityCheck = /^PROXY_RISK_CONTROL:/.test(detail);
  const message = /^MFA_[A-Z_]+:/.test(detail) ? detail
    : loginPage ? "MFA_LOGIN_PAGE_CHANGED: The login service returned an unsupported page"
    : securityCheck ? "MFA_LOGIN_SECURITY_CHECK: The login service requires an additional security check"
    : httpStatus ? `MFA_LOGIN_HTTP_ERROR: The login service returned HTTP ${httpStatus}`
    : `${fallback}: The operation stopped; retry to check the saved result`;
  let endpoint = "";
  const targetUrl = /https?:\/\/[^\s]+/.exec(detail)?.[0];
  if (targetUrl) {
    try { endpoint = new URL(targetUrl).pathname; } catch {}
  } else if (loginPage) {
    endpoint = /received (\/[a-zA-Z0-9/_-]+)/.exec(detail)?.[1] || "";
  } else {
    endpoint = /\bat (\/backend-api\/[a-zA-Z0-9/_-]+)/.exec(detail)?.[1] || "";
  }
  return { message, error_code: message.split(":", 1)[0], error_http_status: httpStatus, error_endpoint: endpoint };
}

async function logoutAllChatgptDevices({ email, chatgptBase, transport, resultPath, attemptId, sessionPath, verbose = false }) {
  const state = { version: 1, mode: "logout_all", email, attempt_id: attemptId, stage: "pending", logout_succeeded: false };
  let loggedStage = "";
  const save = async (fields = {}) => {
    Object.assign(state, fields, { updated_at: new Date().toISOString() });
    await writePrivateJson(resultPath, state);
    if (state.stage !== loggedStage) {
      console.log(`[mfa-stage] ${state.stage}`);
      loggedStage = state.stage;
    }
  };
  try {
    await save();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("MFA_EMAIL_REQUIRED: A valid account email is required");
    const session = await readMfaSession(sessionPath, email);
    if (session.chatgptBase && session.chatgptBase !== chatgptBase) throw new Error("MFA_SESSION_INVALID: The saved authorization belongs to a different service");
    const client = new ProtocolClient({ transport, verbose, hideUrlQuery: true });
    const accountId = session.accountId;
    const deviceId = session.deviceId || crypto.randomUUID();
    if (typeof accountId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(accountId)) {
      throw new Error("MFA_LOGOUT_ACCOUNT_REQUIRED: The verified session has no account ID");
    }
    const target = "/backend-api/accounts/logout_all";
    await save({ stage: "logout_requested" });
    let result;
    try {
      // Reuse the verified session from authorization/MFA; never initiate login here.
      result = await client.request("POST", `${chatgptBase}${target}`, {
        headers: { ...chatgptMfaHeaders({ chatgptBase, accessToken: session.accessToken, deviceId }, target),
          "oai-did": deviceId, "ChatGPT-Account-Id": accountId },
        origin: chatgptBase, referer: `${chatgptBase}/`,
      });
    } catch {
      throw new Error("MFA_LOGOUT_NETWORK_ERROR: Logout was not confirmed; retry to check the account");
    }
    if (result.res.status === 401) throw new Error("MFA_SESSION_EXPIRED: The saved account authorization expired; sign in explicitly before retrying");
    if (result.res.status !== 200) throw new Error(`MFA_LOGOUT_HTTP_ERROR: Logout returned HTTP ${result.res.status}`);
    let response;
    try { response = JSON.parse(result.text); } catch {
      throw new Error("MFA_LOGOUT_RESPONSE_INVALID: Logout returned an invalid response");
    }
    if (response !== null && response?.success !== true) throw new Error("MFA_LOGOUT_UNCONFIRMED: Logout was not confirmed");
    await save({ stage: "logout_confirmed", logout_succeeded: true, logout_at: new Date().toISOString(), error_code: "" });
    console.log("[ok] Logout of all devices was accepted by the account service.");
  } catch (error) {
    const { message, ...diagnostics } = mfaOperationError(error, "MFA_LOGOUT_FAILED");
    await save(diagnostics).catch(() => {});
    throw new Error(message);
  }
}

async function setupChatgptTotp(client, { chatgptBase, email, rl, deviceId, resultPath }) {
  console.log("[2/3] Check current 2FA status");
  const enablePage = await client.follow(`${chatgptBase}/?action=enable&factor=totp`, {
    referer: `${chatgptBase}/`,
  });
  const accessToken = extractChatgptAccessToken(enablePage.last?.text || "");
  if (!accessToken) {
    throw new Error("TOTP_ACCESS_TOKEN_MISSING: Could not read the current ChatGPT access token");
  }

  const infoUrl = `${chatgptBase}/backend-api/accounts/mfa_info`;
  const { data: currentInfo } = await client.getJson("GET", infoUrl, {
    headers: chatgptMfaHeaders({ chatgptBase, accessToken, deviceId }, "/backend-api/accounts/mfa_info"),
    referer: `${chatgptBase}/`,
  });
  if (hasEnabledTotp(currentInfo)) {
    await writePrivateJson(resultPath, { version: 1, already_enabled: true, email });
    console.log("[2fa-already-enabled] This account already has TOTP 2FA enabled.");
    return;
  }

  const { data: enrollment } = await client.getJson(
    "POST",
    `${chatgptBase}/backend-api/accounts/mfa/enroll`,
    {
      headers: chatgptMfaHeaders({ chatgptBase, accessToken, deviceId }, "/backend-api/accounts/mfa/enroll"),
      origin: chatgptBase,
      referer: `${chatgptBase}/`,
      json: { factor_type: "totp" },
    },
  );
  const secret = normalizeEnrolledTotpSecret(enrollment?.secret);
  const sessionId = typeof enrollment?.session_id === "string" ? enrollment.session_id : "";
  if (!secret || !sessionId) {
    throw new Error("TOTP_ENROLL_INVALID: The 2FA enrollment response did not include a valid key and session ID");
  }
  const otpauthUri = buildTotpUri(email, secret);
  await writePrivateJson(resultPath, {
    version: 1,
    already_enabled: false,
    activation_mode: "automatic",
    activation_succeeded: false,
    email,
    secret,
    otpauth_uri: otpauthUri,
  });
  console.log("[2fa-setup-ready] 2FA key created; activating it automatically.");

  console.log("[3/3] Activate TOTP 2FA");
  let code = generateTotp(secret);
  let generatedFromSecret = true;
  console.log("[2fa] Generated a current 6-digit activation code from the new 2FA key.");
  for (;;) {
    try {
      const { data: activation } = await client.getJson(
        "POST",
        `${chatgptBase}/backend-api/accounts/mfa/user/activate_enrollment`,
        {
          headers: chatgptMfaHeaders({
            chatgptBase,
            accessToken,
            deviceId,
          }, "/backend-api/accounts/mfa/user/activate_enrollment"),
          origin: chatgptBase,
          referer: `${chatgptBase}/`,
          json: { code, factor_type: "totp", session_id: sessionId },
        },
      );
      if (activation?.success === true) {
        await writePrivateJson(resultPath, {
          version: 1,
          already_enabled: false,
          activation_mode: "automatic",
          activation_succeeded: true,
          activated_at: new Date().toISOString(),
          email,
          secret,
          otpauth_uri: otpauthUri,
        });
        break;
      }
      console.log(
        generatedFromSecret
          ? "[warn] The automatically generated 2FA setup code was rejected; enter a current code manually."
          : "[warn] 2FA setup code was rejected; enter a new code or type q to quit.",
      );
    } catch (error) {
      if (!/activate_enrollment failed with HTTP 400/i.test(String(error?.message || ""))) throw error;
      console.log(
        generatedFromSecret
          ? "[warn] The automatically generated 2FA setup code was rejected; enter a current code manually."
          : "[warn] 2FA setup code was rejected; enter a new code or type q to quit.",
      );
    }
    generatedFromSecret = false;
    code = await askSetupTotpOtp(rl);
  }
  try {
    const { data: confirmedInfo } = await client.getJson("GET", infoUrl, {
      headers: chatgptMfaHeaders({ chatgptBase, accessToken, deviceId }, "/backend-api/accounts/mfa_info"),
      referer: `${chatgptBase}/`,
    });
    if (!hasEnabledTotp(confirmedInfo)) {
      console.log("[warn] 2FA activation succeeded, but the follow-up status response did not confirm it.");
    }
  } catch (error) {
    console.log(`[warn] 2FA activation succeeded, but the follow-up status check failed: ${error.message}`);
  }
  console.log("[ok] 2FA setup activated");
}

function chatgptMfaHeaders({ chatgptBase, accessToken, deviceId }, targetPath) {
  return {
    authorization: `Bearer ${accessToken}`,
    "oai-device-id": deviceId,
    "oai-session-id": crypto.randomUUID(),
    "oai-language": "zh-CN",
    "x-openai-target-path": targetPath,
    "x-openai-target-route": targetPath,
    origin: chatgptBase,
  };
}

function extractChatgptAccessToken(html) {
  const sources = [String(html || ""), decodeHtml(String(html || ""))];
  for (const source of sources) {
    const match = /["']accessToken["']\s*:\s*"((?:\\.|[^"\\])+)"/.exec(source);
    if (!match) continue;
    try {
      const value = JSON.parse(`"${match[1]}"`);
      if (typeof value === "string" && value.length >= 20) return value;
    } catch {}
  }
  return null;
}

function normalizeEnrolledTotpSecret(value) {
  const normalized = String(value || "").toUpperCase().replace(/[\s=]/g, "");
  return /^[A-Z2-7]{16,128}$/.test(normalized) ? normalized : "";
}

function buildTotpUri(email, secret) {
  const label = encodeURIComponent(`OpenAI:${email}`);
  const query = new URLSearchParams({ secret, issuer: "OpenAI", algorithm: "SHA1", digits: "6", period: "30" });
  return `otpauth://totp/${label}?${query.toString()}`;
}

function hasEnabledTotp(info) {
  return Boolean(
    info?.mfa_enabled_v2
    && Array.isArray(info?.factors?.totp)
    && info.factors.totp.some((factor) => factor?.factor_type === "totp" || factor?.id),
  );
}

async function askSetupTotpOtp(rl) {
  for (;;) {
    const value = await ask(rl, "2FA setup OTP (6 digits, q=quit): ");
    if (value.toLowerCase() === "q") throw new Error("Stopped before 2FA setup activation");
    if (/^\d{6}$/.test(value)) return value;
    console.log("[warn] 2FA setup OTP should be exactly 6 digits.");
  }
}

async function loginChatgptWeb(client, { chatgptBase, authBase, email, rl, password, totpSecret, existingOnly = false, nonInteractive = false, emailOtp = null }) {
  await client.follow(`${chatgptBase}/`, { referer: `${chatgptBase}/` });
  await client.getJson("GET", `${chatgptBase}/api/auth/providers`, {
    referer: `${chatgptBase}/`,
  });

  const { data: csrf } = await client.getJson("GET", `${chatgptBase}/api/auth/csrf`, {
    referer: `${chatgptBase}/`,
  });
  if (!csrf.csrfToken) throw new Error("Missing csrfToken");
  if (!client.jar.has("__Host-next-auth.csrf-token")) {
    throw new Error("Missing __Host-next-auth.csrf-token cookie; open the ChatGPT home page first or retry.");
  }

  const deviceId = client.jar.value("oai-did", `${chatgptBase}/`) || crypto.randomUUID();
  const authSessionLoggingId = crypto.randomUUID();
  const signinUrl =
    `${chatgptBase}/api/auth/signin/openai?` +
    new URLSearchParams({
      prompt: "login",
      "ext-oai-did": deviceId,
      auth_session_logging_id: authSessionLoggingId,
      screen_hint: existingOnly ? "login" : "login_or_signup",
      login_hint: email,
    }).toString();

  const { data: signin } = await client.getJson("POST", signinUrl, {
    origin: chatgptBase,
    referer: `${chatgptBase}/`,
    form: {
      callbackUrl: `${chatgptBase}/`,
      csrfToken: csrf.csrfToken,
      json: "true",
    },
  });
  if (!signin.url) throw new Error("signin/openai did not return url");

  const authRequestStartedAt = new Date().toISOString();
  const authPage = await client.follow(signin.url, { referer: `${chatgptBase}/` });
  if (!nonInteractive) console.log(`[info] Auth page: ${safeUrl(authPage.finalUrl)}`);
  if (authPage.last?.text && !nonInteractive) {
    console.log(`[info] Page text: ${summarizeHtml(authPage.last.text)}`);
  }

  let authenticated;
  let loginMethod;
  let loginReferer = authPage.finalUrl;
  const preferPassword = Boolean(password) && isEmailVerificationPage(authPage.finalUrl);
  if (isPasswordLoginPage(authPage.finalUrl) || preferPassword) {
    loginMethod = "password";
    if (preferPassword) {
      // The web UI switches locally; password/verify accepts the same auth session.
      loginReferer = `${authBase}/log-in/password`;
      console.log("[login] Email OTP page reached; switching to the configured password login.");
    }
    console.log("[3/5] Password login page reached.");
    authenticated = await verifyPassword(client, {
      authBase,
      rl,
      deviceId,
      password,
      nonInteractive,
      referer: loginReferer,
    });
  } else if (isEmailVerificationPage(authPage.finalUrl)) {
    loginMethod = "email_otp";
  } else if (isCompletedChatgptLoginPage(authPage.finalUrl, chatgptBase, client)) {
    loginMethod = "existing_session";
    authenticated = { continue_url: authPage.finalUrl };
    console.log("[3/5] Existing ChatGPT web session accepted.");
  } else {
    let pathname = authPage.finalUrl;
    try {
      pathname = new URL(authPage.finalUrl).pathname;
    } catch {}
    throw new Error(`UNEXPECTED_LOGIN_PAGE: Expected password or email verification, received ${pathname}`);
  }

  if (loginMethod === "email_otp"
      || authenticated?.page?.type === "email_otp_verification"
      || isEmailVerificationPage(getContinueUrl(authenticated))) {
    if (nonInteractive && !emailOtp) throw new Error("MFA_EMAIL_VERIFICATION_REQUIRED: No saved mailbox is available for email verification");
    loginReferer = new URL(getContinueUrl(authenticated) || "/email-verification", authBase).toString();
    console.log(`[email-otp-requested-at] ${authRequestStartedAt}`);
    console.log("[3/5] Email OTP page reached. Enter code, or type r to resend.");
    authenticated = await verifyEmailOtp(client, {
      authBase,
      rl: emailOtp ? { question: () => emailOtp(Date.parse(authRequestStartedAt)) } : rl,
      deviceId,
      referer: loginReferer,
    });
  }

  const mfaRequired = isMfaChallengePayload(authenticated);
  authenticated = await completeTotpMfaIfNeeded(client, {
    authBase,
    rl,
    deviceId,
    payload: authenticated,
    totpSecret,
    nonInteractive,
    referer: loginReferer,
  });
  if (existingOnly && isAccountProfileRequired(authenticated)) {
    throw new Error("MFA_EXISTING_ACCOUNT_REQUIRED: The login flow requested account creation");
  }
  authenticated = await completeAccountProfileIfNeeded(client, {
    authBase,
    deviceId,
    payload: authenticated,
  });
  authenticated = await selectChatgptLoginWorkspaceIfNeeded(client, {
    authBase,
    payload: authenticated,
  });
  const callback = await continueFlow(client, authenticated);
  return {
    deviceId,
    authSessionLoggingId,
    callbackUrl: callback?.finalUrl || null,
    emailVerified: true,
    loginMethod,
    mfaVerified: mfaRequired,
  };
}

async function selectChatgptLoginWorkspaceIfNeeded(client, { authBase, payload }) {
  if (!isWorkspaceSelectionPayload(payload)) return payload;
  const workspaceId = pickWorkspaceId(payload);
  if (!workspaceId) {
    console.log("[web] Workspace page did not include a selectable workspace; skipping selection.");
    return payload;
  }
  const workspaceUrl = getContinueUrl(payload) || `${authBase}/workspace`;
  console.log("[web] Select ChatGPT login workspace");
  const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/workspace/select", {
    workspace_id: workspaceId,
  }, { referer: workspaceUrl });
  return data;
}

async function verifyPassword(client, { authBase, rl, deviceId, password, referer, nonInteractive = false }) {
  let nextPassword = password;
  for (;;) {
    if (nonInteractive && !nextPassword) throw new Error("MFA_PASSWORD_REQUIRED: A login password is required");
    const value = nextPassword || (await ask(rl, "Password (q=quit): "));
    nextPassword = "";
    if (!value || value.toLowerCase() === "q") throw new Error("Stopped before password validation");
    try {
      const sentinelHeaders = await createSentinelHeaders(client, {
        authBase,
        deviceId,
        flow: "password_verify",
      });
      const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/password/verify", {
        password: value,
      }, { referer, headers: sentinelHeaders });
      console.log("[ok] Password accepted");
      return data;
    } catch (error) {
      if (!isRejectedPasswordError(error)) throw error;
      if (nonInteractive) throw new Error("MFA_PASSWORD_REJECTED: The login password was rejected");
      console.log("[warn] Password was rejected. Enter it again, or q to quit.");
    }
  }
}

async function completeTotpMfaIfNeeded(client, { authBase, rl, deviceId, payload, totpSecret, referer, nonInteractive = false }) {
  if (!isMfaChallengePayload(payload)) return payload;
  const factor = pickTotpFactor(payload);
  if (!factor?.id) throw new Error("2FA is required, but the response does not contain a TOTP factor ID");

  console.log("[mfa] TOTP 2FA challenge reached.");
  await authJsonStep(client, authBase, "POST", "/api/accounts/mfa/issue_challenge", {
    type: "totp",
    id: factor.id,
    force_fresh_challenge: false,
  }, { referer });

  let code;
  let generatedFromSecret = false;
  if (totpSecret) {
    code = generateTotp(totpSecret);
    generatedFromSecret = true;
    console.log("[mfa] Generated a 6-digit code from the configured 2FA key.");
  } else {
    if (nonInteractive) throw new Error("MFA_SECRET_REQUIRED: The account requires its current 2FA key");
    code = await askTotpOtp(rl);
  }
  const challengeUrl = getContinueUrl(payload) || `${authBase}/mfa-challenge/${factor.id}`;
  for (;;) {
    try {
      const sentinelHeaders = await createSentinelHeaders(client, {
        authBase,
        deviceId,
        flow: "password_verify",
      });
      const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/mfa/verify", {
        type: "totp",
        id: factor.id,
        code,
      }, { referer: challengeUrl, headers: sentinelHeaders });
      console.log("[ok] 2FA verification accepted");
      return data;
    } catch (error) {
      if (!isRejectedTotpError(error)) throw error;
      if (nonInteractive) throw new Error("MFA_CODE_REJECTED: The current 2FA code was rejected");
      console.log(
        generatedFromSecret
          ? "[warn] The code generated from the configured 2FA key was rejected; enter a current code manually."
          : "[warn] The 2FA code was rejected; enter a new code.",
      );
      generatedFromSecret = false;
      code = await askTotpOtp(rl);
    }
  }
}

function isRejectedPasswordError(error) {
  return /(?:invalid|incorrect|wrong)[_\s-]*password|password[_\s-]*(?:invalid|incorrect|wrong)/i.test(
    String(error?.message || ""),
  );
}

function isRejectedTotpError(error) {
  return /(?:invalid|incorrect|wrong)[_\s-]*(?:totp|otp|code)|(?:totp|otp|code)[_\s-]*(?:invalid|incorrect|wrong)/i.test(
    String(error?.message || ""),
  );
}

function isPasswordLoginPage(url) {
  try {
    return new URL(url).pathname === "/log-in/password";
  } catch {
    return false;
  }
}

function isEmailVerificationPage(url) {
  try {
    return new URL(url).pathname === "/email-verification";
  } catch {
    return false;
  }
}

function isCompletedChatgptLoginPage(url, chatgptBase, client) {
  try {
    const current = new URL(url);
    const expected = new URL(chatgptBase);
    return current.origin === expected.origin
      && current.pathname === "/"
      && client.jar.has("__Secure-next-auth.session-token");
  } catch {
    return false;
  }
}

function isMfaChallengePayload(payload) {
  if (payload?.page?.type === "mfa_challenge") return true;
  try {
    return new URL(getContinueUrl(payload)).pathname.startsWith("/mfa-challenge/");
  } catch {
    return false;
  }
}

function isWorkspaceSelectionPayload(payload) {
  if (payload?.page?.type === "workspace") return true;
  try {
    return new URL(getContinueUrl(payload)).pathname === "/workspace";
  } catch {
    return false;
  }
}

function isAccountProfileRequired(payload) {
  if (payload?.page?.type === "about_you") return true;
  try {
    return new URL(getContinueUrl(payload)).pathname === "/about-you";
  } catch {
    return false;
  }
}

async function completeAccountProfileIfNeeded(client, { authBase, deviceId, payload }) {
  if (!isAccountProfileRequired(payload)) return payload;

  const profile = generateAccountProfile();
  const profileUrl = getContinueUrl(payload) || `${authBase}/about-you`;
  console.log(
    `[profile] Account profile is incomplete; generating a name and an age between ${PROFILE_MIN_AGE} and ${PROFILE_MAX_AGE}.`,
  );
  console.log("[sentinel] Requesting a fresh security token for account profile creation.");
  let sentinelHeaders;
  try {
    const tokens = await dynamicSentinelTokens(client, {
      authBase,
      deviceId,
      flow: "oauth_create_account",
    });
    sentinelHeaders = {
      "openai-sentinel-token": tokens.token,
      ...(tokens.soToken ? { "openai-sentinel-so-token": tokens.soToken } : {}),
    };
    console.log(`[sentinel] Dynamic SDK token ready${tokens.soToken ? " with Session Observer token" : " without Session Observer token"}.`);
  } catch (error) {
    throw new Error(
      `[profile-security-check-required] Could not generate the Sentinel security token: ${error.message}`,
    );
  }

  let data;
  try {
    ({ data } = await authJsonStep(
      client,
      authBase,
      "POST",
      "/api/accounts/create_account",
      profile,
      {
        referer: profileUrl,
        headers: sentinelHeaders,
      },
    ));
  } catch (error) {
    if (/registration_disallowed/i.test(String(error?.message || ""))) {
      throw new Error(
        "[profile-security-check-required] Account profile creation was rejected after Sentinel verification.",
      );
    }
    throw error;
  }
  if (isAccountProfileRequired(data)) {
    throw new Error("ACCOUNT_PROFILE_REQUIRED: Account profile submission did not advance the login flow.");
  }
  const continueUrl = getContinueUrl(data);
  let profileCompleted = data?.page?.type === "external_url";
  try {
    const target = new URL(continueUrl);
    const authHost = new URL(authBase).hostname;
    const expectedHost = authHost === "auth.openai.com" ? "chatgpt.com" : authHost;
    profileCompleted = profileCompleted
      && target.hostname === expectedHost
      && target.pathname === "/api/auth/callback/openai";
  } catch {
    profileCompleted = false;
  }
  if (!profileCompleted) {
    throw new Error("ACCOUNT_PROFILE_RESULT_INVALID: Profile submission did not return the ChatGPT callback.");
  }
  console.log("[ok] Account profile completed");
  return data;
}

function generateAccountProfile(now = new Date()) {
  const firstName = PROFILE_FIRST_NAMES[crypto.randomInt(PROFILE_FIRST_NAMES.length)];
  const lastName = PROFILE_LAST_NAMES[crypto.randomInt(PROFILE_LAST_NAMES.length)];
  return {
    name: `${firstName} ${lastName}`,
    birthdate: generateBirthdate(PROFILE_MIN_AGE, PROFILE_MAX_AGE, now),
  };
}

function generateBirthdate(minAge, maxAge, now) {
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const latest = new Date(todayUtc);
  latest.setUTCFullYear(latest.getUTCFullYear() - minAge);

  const earliest = new Date(todayUtc);
  earliest.setUTCFullYear(earliest.getUTCFullYear() - maxAge - 1);
  earliest.setUTCDate(earliest.getUTCDate() + 1);

  const dayMs = 24 * 60 * 60 * 1000;
  const dayCount = Math.floor((latest.getTime() - earliest.getTime()) / dayMs);
  const selected = new Date(earliest.getTime() + crypto.randomInt(dayCount + 1) * dayMs);
  return selected.toISOString().slice(0, 10);
}

function pickTotpFactor(payload) {
  const session = payload?.["oai-client-auth-session"] || {};
  const factors = [
    ...(Array.isArray(session.mfa_challenge_factors) ? session.mfa_challenge_factors : []),
    ...(Array.isArray(session.mfa_factors) ? session.mfa_factors : []),
  ];
  return factors.find((factor) => factor?.factor_type === "totp" && typeof factor.id === "string") || null;
}

async function askTotpOtp(rl) {
  for (;;) {
    const value = await ask(rl, "2FA OTP (6 digits, q=quit): ");
    if (value.toLowerCase() === "q") throw new Error("Stopped before 2FA validation");
    if (/^\d{6}$/.test(value)) return value;
    console.log("[warn] 2FA OTP should be exactly 6 digits.");
  }
}

function generateTotp(secret, timestamp = Date.now()) {
  const key = decodeBase32Secret(secret);
  const counter = BigInt(Math.floor(timestamp / 30_000));
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(counter);
  const digest = crypto.createHmac("sha1", key).update(counterBuffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

function decodeBase32Secret(value) {
  const normalized = String(value || "").toUpperCase().replace(/[\s=]/g, "");
  if (!/^[A-Z2-7]{16,128}$/.test(normalized)) {
    throw new Error("2FA key must be a Base32 string containing only A-Z and 2-7");
  }
  let bits = "";
  for (const char of normalized) {
    const index = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char);
    bits += index.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let offset = 0; offset + 8 <= bits.length; offset += 8) {
    bytes.push(Number.parseInt(bits.slice(offset, offset + 8), 2));
  }
  return Buffer.from(bytes);
}

async function runCodexOauth(client, options) {
  const codeVerifier = base64Url(crypto.randomBytes(48));
  const codeChallenge = base64Url(crypto.createHash("sha256").update(codeVerifier).digest());
  const state = base64Url(crypto.randomBytes(24));
  const authUrl =
    `${options.authBase}/oauth/authorize?` +
    new URLSearchParams({
      client_id: options.codexClientId,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      codex_cli_simplified_flow: "true",
      id_token_add_organizations: "true",
      redirect_uri: options.codexRedirectUri,
      response_type: "code",
      scope: "openid profile email offline_access",
      state,
    }).toString();

  const authorized = await client.follow(authUrl);
  if (isLocalCallback(authorized.finalUrl)) {
    const result = { callbackUrl: authorized.finalUrl, codeVerifier, state };
    await options.saveCheckpoint?.("callback_ready", { oauth: result });
    return result;
  }

  const html = authorized.last?.text || "";
  const sessionId = extractFirstSessionId(html);
  if (!sessionId) {
    if (isAuthLoginPage(authorized.finalUrl)) {
      throw new Error(
        "CODEX_AUTH_LOGIN_REQUIRED: Codex authorization returned to the login page because the ChatGPT web session is missing or expired.",
      );
    }
    throw new Error(
      "SESSION_SELECTION_INVALID: Could not find a us_ account session on choose-account page. " +
        "The authorization page may require a browser security check.",
    );
  }
  if (options.debugAuth || client.verbose) {
    console.log(`[debug] selected account session_id: ${maskSessionId(sessionId)}`);
  }

  const selectedAt = new Date().toISOString();
  const { data: selected } = await authJsonStep(client, options.authBase, "POST", "/api/accounts/session/select", {
    session_id: sessionId,
  }, { referer: `${options.authBase}/choose-an-account` });
  let current = selected;
  if (isCodexEmailVerificationPayload(current)) {
    if (options.skipPhoneBinding && options.deferCodexEmailVerification) {
      console.log("[codex-email-verification-deferred] Additional email verification will be handled when phone binding starts.");
      throw new Error("PHONE_BINDING_DISABLED");
    }
    current = await completeCodexEmailVerification(client, options, current, selectedAt);
  }
  const addPhoneUrl = getContinueUrl(current);
  const oauth = { codeVerifier, state, sessionId, addPhoneUrl };
  if (options.debugAuth) {
    logAuthSnapshot(client, "session/select", `${options.authBase}/api/accounts/session/select`, HAR_ADD_PHONE_COOKIE_NAMES);
    console.log(`[debug] session/select continue_url: ${addPhoneUrl || "<none>"}`);
  }

  if (isPhoneBindingRequired(current)) {
    await options.saveCheckpoint?.("phone_required", { oauth });
    current = await bindPhoneIfNeeded(client, { ...options, checkpointOauth: oauth }, current, addPhoneUrl);
  } else if (hasWorkspace(current)) {
    console.log("[4/5] Existing workspace/session selected; phone binding was not requested");
  } else if (isLocalCallback(getContinueUrl(current))) {
    console.log("[4/5] Account selected; phone binding and workspace selection were not requested");
  } else {
    throw unexpectedSessionSelectionError(current);
  }

  await options.saveCheckpoint?.("oauth_continue", { oauth: { ...oauth, current } });
  return finishCodexOauth(client, options, current, oauth);
}

function isCodexEmailVerificationPayload(payload) {
  if (["email_otp_send", "email_otp_verification", "email_verification"].includes(payload?.page?.type)) return true;
  try {
    return ["/api/accounts/email-otp/send", "/email-verification"].includes(new URL(getContinueUrl(payload)).pathname);
  } catch {
    return false;
  }
}

async function completeCodexEmailVerification(client, options, payload, requestedAt) {
  const target = new URL(getContinueUrl(payload)
    || (payload?.page?.type === "email_otp_send" ? "/api/accounts/email-otp/send" : "/email-verification"), options.authBase);
  if (target.origin !== new URL(options.authBase).origin) {
    throw new Error("CODEX_EMAIL_VERIFICATION_PAGE_INVALID: email verification must remain on the authentication origin");
  }
  console.log("[codex-email-verification] Codex authorization requires an additional email code.");
  if (target.pathname === "/api/accounts/email-otp/send") requestedAt = new Date().toISOString();
  const opened = await client.follow(target.toString(), { referer: `${options.authBase}/choose-an-account` });
  if (!isEmailVerificationPage(opened.finalUrl)) {
    throw new Error("CODEX_EMAIL_VERIFICATION_PAGE_INVALID: expected the email verification page");
  }
  console.log(`[email-otp-requested-at] ${requestedAt}`);
  const deviceId = options.deviceId || client.jar.value("oai-did", `${options.authBase}/`) || crypto.randomUUID();
  let verified = await verifyEmailOtp(client, {
    authBase: options.authBase, rl: options.rl, deviceId, referer: opened.finalUrl,
  });
  verified = await completeTotpMfaIfNeeded(client, {
    authBase: options.authBase, rl: options.rl, deviceId,
    payload: verified, totpSecret: options.totpSecret, referer: opened.finalUrl,
  });
  if (isCodexEmailVerificationPayload(verified)) {
    throw new Error("CODEX_EMAIL_VERIFICATION_INCOMPLETE: email verification did not advance the authorization flow");
  }
  console.log("[codex-email-verification] Additional email verification accepted; continuing authorization.");
  return verified;
}

async function resumeCodexOauth(client, options, checkpoint) {
  if (checkpoint.stage === "email_verified") {
    console.log("[resume] Email login is still available; starting Codex OAuth without a new email code.");
    return runCodexOauth(client, options);
  }

  const oauth = checkpoint.oauth || {};
  if (!oauth.codeVerifier || !oauth.state) throw new Error("CHECKPOINT_INVALID: missing OAuth PKCE state");
  if (checkpoint.stage === "callback_ready" && oauth.callbackUrl) {
    return {
      callbackUrl: oauth.callbackUrl,
      codeVerifier: oauth.codeVerifier,
      state: oauth.state,
      workspaceId: oauth.workspaceId || null,
    };
  }

  if (checkpoint.stage === "oauth_continue" && oauth.current) {
    return finishCodexOauth(client, options, oauth.current, oauth);
  }

  if (["phone_required", "phone_otp"].includes(checkpoint.stage)) {
    if (!isPhoneBindingUrl(oauth.addPhoneUrl)) {
      throw new Error("SESSION_SELECTION_INVALID: saved phone checkpoint does not point to an add-phone page");
    }
    console.log("[resume] Email verification already completed; continuing phone binding.");
    const current = await bindPhoneIfNeeded(
      client,
      {
        ...options,
        checkpointOauth: oauth,
        resumePhone: checkpoint.stage === "phone_otp"
          ? { phone: oauth.phone, phoneReferer: oauth.phoneReferer }
          : null,
      },
      null,
      oauth.addPhoneUrl,
    );
    await options.saveCheckpoint?.("oauth_continue", { oauth: { ...oauth, current, phone: null, phoneReferer: null } });
    return finishCodexOauth(client, options, current, oauth);
  }

  throw new Error(`CHECKPOINT_INVALID: unsupported stage ${checkpoint.stage || "unknown"}`);
}

async function finishCodexOauth(client, options, initial, oauth) {
  let current = initial;

  const workspaceId = pickWorkspaceId(current);
  if (workspaceId) {
    console.log("[5/5] Select workspace");
    const consentUrl = getContinueUrl(current);
    const consentReferer = consentUrl || `${options.authBase}/sign-in-with-chatgpt/codex/consent`;
    const selectedWorkspace = await authJsonStep(client, options.authBase, "POST", "/api/accounts/workspace/select", {
      workspace_id: workspaceId,
    }, { referer: consentReferer });
    current = selectedWorkspace.data;
  }

  const continued = await continueFlow(client, current);
  const result = {
    callbackUrl: continued?.finalUrl || current?.continue_url || null,
    codeVerifier: oauth.codeVerifier,
    state: oauth.state,
    workspaceId: workspaceId || null,
  };
  await options.saveCheckpoint?.("callback_ready", { oauth: result });
  return result;
}

async function bindPhoneIfNeeded(client, options, current, addPhoneUrl) {
  if (options.skipPhoneBinding) throw new Error("PHONE_BINDING_DISABLED");
  console.log("[4/5] Phone binding is required");
  const addPhonePageUrl = addPhoneUrl || `${options.authBase}/add-phone`;
  const addPhoneReferer = await prepareAddPhonePage(client, addPhonePageUrl);
  if (options.debugAuth) {
    console.log(`[debug] add-phone referer: ${addPhoneReferer}`);
    logAuthSnapshot(client, "before add-phone/send", `${options.authBase}/api/accounts/add-phone/send`, HAR_ADD_PHONE_COOKIE_NAMES);
    const sessionKeys = Object.keys(current?.["oai-client-auth-session"] || {});
    console.log(`[debug] session keys: ${sessionKeys.join(", ")}`);
  }

  let nextPhone = options.phone || "";
  let resumePhone = options.resumePhone || null;
  for (;;) {
    let phone;
    let phoneReferer;
    if (resumePhone?.phone && resumePhone?.phoneReferer) {
      phone = resumePhone.phone;
      phoneReferer = resumePhone.phoneReferer;
      resumePhone = null;
      console.log(`[resume] Continue waiting for the SMS sent to ${phone}.`);
    } else {
      phone = nextPhone || (await ask(options.rl, "Phone number, E.164 format (p=quit): "));
      nextPhone = "";
      if (!phone || phone.toLowerCase() === "p" || phone.toLowerCase() === "q") {
        throw new Error("Stopped before phone binding");
      }

      const sent = await trySendPhoneOtp(client, options.authBase, phone, addPhoneReferer);
      if (!sent.ok) {
        console.log(`[warn] Could not send SMS to ${phone}: ${sent.message}`);
        console.log("[info] Enter another phone number, or q to quit.");
        continue;
      }
      const phoneUrl = getContinueUrl(sent.data);
      phoneReferer = phoneUrl || `${options.authBase}/phone-verification`;
      await options.saveCheckpoint?.("phone_otp", {
        oauth: { ...options.checkpointOauth, phone, phoneReferer },
      });
    }
    for (;;) {
      const phoneCode = await ask(options.rl, "Phone OTP (r=resend, p=change phone, q=quit): ");
      const lower = phoneCode.toLowerCase();
      if (lower === "q") throw new Error("Stopped before phone OTP validation");
      if (lower === "p") {
        console.log("[info] Change phone number.");
        await options.saveCheckpoint?.("phone_required", { oauth: options.checkpointOauth });
        break;
      }
      if (lower === "r") {
        const resent = await trySendPhoneOtp(client, options.authBase, phone, addPhoneReferer);
        if (resent.ok) {
          console.log("[ok] SMS resend request accepted.");
        } else {
          console.log(`[warn] SMS resend failed: ${resent.message}`);
          console.log("[info] Use p to change phone number, or q to quit.");
        }
        continue;
      }
      if (!/^\d{4,8}$/.test(phoneCode)) {
        console.log("[warn] Phone OTP should be digits, or type r/p/q.");
        continue;
      }

      const phoneContext = await phoneEvidenceContext(phone);
      const pendingEvidence = await persistPhoneOutcome(phoneContext, "pending");
      const validated = await tryValidatePhoneOtp(client, options.authBase, phoneCode, phoneReferer);
      if (validated.ok) {
        await persistPhoneOutcome(phoneContext, "verified", pendingEvidence);
        if (phoneContext) console.log("[phone-verification-evidence] verified");
        console.log("[ok] Phone OTP validated");
        return validated.data;
      }
      await persistPhoneOutcome(phoneContext, validated.uncertain ? "unknown" : "rejected", pendingEvidence);
      if (phoneContext) console.log(`[phone-verification-evidence] ${validated.uncertain ? "unknown" : "rejected"}`);
      if (phoneContext && validated.uncertain) throw new Error("PHONE_VALIDATION_UNCERTAIN: Phone verification must be reconciled before another number is requested");
      if (loginSessionExpired(validated.message)) throw phoneLoginExpiredError(validated.message);
      if (isExpiredCheckpointError(new Error(validated.message))) {
        throw new Error(validated.message);
      }

      console.log(`[warn] Phone OTP validation failed: ${validated.message}`);
      console.log("[info] Enter another code, r to resend, p to change phone, or q to quit.");
    }
  }
}

async function trySendPhoneOtp(client, authBase, phone, referer) {
  const primary = await postAddPhoneSend(client, authBase, phone, referer, {
    phone_number: phone,
    channel: "sms",
  });
  if (primary.ok) return primary;
  if (loginSessionExpired(primary.message)) throw phoneLoginExpiredError(primary.message);

  if (shouldRetryAddPhoneWithoutChannel(primary.message)) {
    const fallback = await postAddPhoneSend(client, authBase, phone, referer, {
      phone_number: phone,
    });
    if (fallback.ok) {
      console.log("[info] add-phone/send accepted without channel field.");
      return fallback;
    }
    if (loginSessionExpired(fallback.message)) throw phoneLoginExpiredError(fallback.message);
    return {
      ok: false,
      message: `${primary.message}; fallback without channel also failed: ${fallback.message}`,
    };
  }

  return primary;
}

async function postAddPhoneSend(client, authBase, phone, referer, payload) {
  try {
    const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/add-phone/send", payload, { referer });
    return { ok: true, data };
  } catch (error) {
    if (isProxyRiskControlError(error)) throw error;
    return { ok: false, message: error.message };
  }
}

async function tryValidatePhoneOtp(client, authBase, code, referer) {
  try {
    const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/phone-otp/validate", {
      code,
    }, { referer });
    return { ok: true, data };
  } catch (error) {
    if (isProxyRiskControlError(error)) throw error;
    return { ok: false, message: error.message, uncertain: !Number.isInteger(error.httpStatus) || error.httpStatus >= 500 };
  }
}

async function authJsonStep(client, authBase, method, pathname, body, options = {}) {
  return client.getJson(method, `${authBase}${pathname}`, {
    origin: authBase,
    referer: options.referer || `${authBase}/`,
    headers: options.headers,
    json: body,
  });
}

async function prepareAddPhonePage(client, addPhoneUrl) {
  const opened = await client.follow(addPhoneUrl, { referer: addPhoneUrl });
  return opened.finalUrl || addPhoneUrl;
}

async function buildSub2apiOauthExport({
  authBase,
  callbackUrl,
  codeVerifier,
  clientId,
  redirectUri,
  accountName,
  expectedEmail,
  concurrency,
  priority,
  rateMultiplier,
  transport,
  cookie,
}) {
  const callback = new URL(callbackUrl);
  const code = callback.searchParams.get("code");
  if (!code) throw new Error("Codex callback URL does not contain OAuth code.");

  const tokenSet = await exchangeOAuthCode({
    authBase,
    clientId,
    code,
    codeVerifier,
    redirectUri,
    transport,
    cookie,
  });

  const credentials = normalizeOAuthCredentials({
    access_token: tokenSet.access_token,
    id_token: tokenSet.id_token,
    refresh_token: tokenSet.refresh_token,
  }, { tokenSet, clientId, expectedEmail });
  const email = credentials.email;
  const account = {
    name: accountName || buildAccountName(email),
    platform: "openai",
    type: "oauth",
    credentials,
    extra: {
      openai_long_context_billing_enabled: false,
      openai_oauth_responses_websockets_v2_enabled: false,
      openai_oauth_responses_websockets_v2_mode: "off",
    },
    concurrency: Number(concurrency ?? 10),
    priority: Number(priority ?? 1),
    rate_multiplier: Number(rateMultiplier ?? 1),
    auto_pause_on_expired: true,
  };

  return {
    account,
    data: validateSub2ApiData(withSub2ApiExpiry({
      type: "sub2api-data",
      version: 1,
      exported_at: new Date().toISOString(),
      proxies: [],
      accounts: [account],
    }), expectedEmail),
  };
}

async function exchangeOAuthCode({ authBase, clientId, code, codeVerifier, redirectUri, transport, cookie }) {
  const res = await (transport ? transport.fetch(`${authBase}/oauth/token`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      ...browserHeadersForTransport(transport),
      ...(cookie ? { cookie } : {}),
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    retryRiskControl: true,
  }) : fetch(`${authBase}/oauth/token`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      ...browserHeadersForTransport(transport),
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
  }));
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Token endpoint returned non-JSON HTTP ${res.status}: ${text.slice(0, 180)}`);
  }
  if (!res.ok) {
    const message = data?.error_description || data?.error || JSON.stringify(data).slice(0, 180);
    throw new Error(`Token exchange failed with HTTP ${res.status}: ${message}`);
  }
  for (const key of ["access_token", "refresh_token", "id_token"]) {
    if (!data[key]) throw new Error(`Token response missing ${key}.`);
  }
  return data;
}

async function refreshSub2apiOauthExport({ authBase, sourcePath, targetPath, fallbackClientId, transport }) {
  let data;
  try {
    data = JSON.parse(await fs.readFile(sourcePath, "utf8"));
  } catch (error) {
    throw new Error(`REFRESH_TOKEN_INVALID: 无法读取原 sub2api 文件：${error.message}`);
  }
  const account = data?.accounts?.[0];
  const previousCredentials = account?.credentials;
  const refreshToken = previousCredentials?.refresh_token;
  const clientId = previousCredentials?.client_id || account?.extra?.client_id || fallbackClientId;
  if (data?.type !== "sub2api-data" || !account || !refreshToken) {
    throw new Error("REFRESH_TOKEN_INVALID: 原文件缺少 OAuth 账号或 refresh_token");
  }

  const tokenSet = await refreshOAuthToken({ authBase, clientId, refreshToken, transport });
  const credentials = normalizeOAuthCredentials({
    ...previousCredentials,
    access_token: tokenSet.access_token,
    refresh_token: tokenSet.refresh_token || refreshToken,
    ...(tokenSet.id_token ? { id_token: tokenSet.id_token } : {}),
  }, { tokenSet, clientId, expectedEmail: previousCredentials.email, previousCredentials });
  account.credentials = credentials;
  account.extra = { ...(account.extra || {}) };
  for (const key of ["account_id", "chatgpt_account_id", "chatgpt_user_id", "client_id", "email"]) delete account.extra[key];
  if (credentials.email) account.name = buildAccountName(credentials.email);

  data.type = "sub2api-data";
  data.version = 1;
  data.exported_at = new Date().toISOString();
  if (!Array.isArray(data.proxies)) data.proxies = [];
  await writeJsonAtomic(targetPath, validateSub2ApiData(withSub2ApiExpiry(data), credentials.email));
  return { email: credentials.email || "" };
}

async function refreshOAuthToken({ authBase, clientId, refreshToken, transport }) {
  const res = await (transport ? transport.fetch(`${authBase}/oauth/token`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      ...browserHeadersForTransport(transport),
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
    }),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    retryRiskControl: true,
  }) : fetch(`${authBase}/oauth/token`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      ...browserHeadersForTransport(transport),
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
    }),
  }));
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`REFRESH_TOKEN_INVALID: OAuth 刷新接口返回非 JSON，HTTP ${res.status}`);
  }
  if (!res.ok) {
    const message = data?.error_description || data?.error?.message || data?.error || "刷新令牌已失效";
    throw new Error(`REFRESH_TOKEN_INVALID: OAuth 刷新失败，HTTP ${res.status}：${String(message).slice(0, 180)}`);
  }
  if (!data.access_token) throw new Error("REFRESH_TOKEN_INVALID: OAuth 刷新响应缺少 access_token");
  return data;
}

async function askEmailOtp(rl, client, authBase) {
  for (;;) {
    const value = await ask(rl, "Email OTP (r=resend, q=quit): ");
    if (value.toLowerCase() === "q") throw new Error("Stopped before email OTP validation");
    if (value.toLowerCase() === "r") {
      console.log("[info] Resending email OTP...");
      await resendEmailOtp(client, authBase);
      console.log("[ok] Resend request accepted. Check inbox and spam folder.");
      continue;
    }
    if (/^\d{6}$/.test(value)) return value;
    console.log("[warn] Email OTP should be 6 digits, or type r to resend.");
  }
}

async function verifyEmailOtp(client, { authBase, rl, deviceId, referer }) {
  for (;;) {
    const emailCode = await askEmailOtp(rl, client, authBase);
    try {
      const sentinelHeaders = await createSentinelHeaders(client, {
        authBase,
        deviceId,
        flow: "email_otp_validate",
      });
      const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/email-otp/validate", {
        code: emailCode,
      }, { referer, headers: sentinelHeaders });
      return data;
    } catch (error) {
      if (!isRejectedEmailOtpError(error)) throw error;
      console.log("[email-otp-rejected] 邮箱验证码错误，请重新输入，或输入 r 重新发送。");
    }
  }
}

function isRejectedEmailOtpError(error) {
  return /wrong_email_otp_code|wrong code|invalid (?:email )?(?:otp )?code|incorrect (?:email )?(?:otp )?code/i.test(
    String(error?.message || ""),
  );
}

async function resendEmailOtp(client, authBase) {
  const requestStartedAt = new Date().toISOString();
  const result = await client.request("POST", `${authBase}/api/accounts/email-otp/resend`, {
    origin: authBase,
    referer: `${authBase}/email-verification`,
    headers: {
      accept: "application/json, text/plain, */*",
    },
    json: {},
  });
  if (result.res.status === 429) {
    throw new Error("Too many email OTP resend attempts. Wait a while before retrying.");
  }
  assertOk(result, `POST ${authBase}/api/accounts/email-otp/resend`);
  console.log(`[email-otp-requested-at] ${requestStartedAt}`);
}

async function continueFlow(client, payload) {
  const url = payload?.continue_url || payload?.page?.payload?.url;
  if (!url) return null;
  if (isLocalCallback(url)) return { finalUrl: url, last: null };
  return client.follow(url);
}

function getContinueUrl(payload) {
  return payload?.continue_url || payload?.page?.payload?.url || null;
}

function logAuthSnapshot(client, label, url, expectedNames) {
  const actualNames = new Set(client.jar.namesFor(url));
  const actualSorted = [...actualNames].sort();
  const missing = [...expectedNames].filter((name) => !actualNames.has(name)).sort();
  const extra = actualSorted.filter((name) => !expectedNames.has(name)).sort();
  console.log(`[debug] ${label} cookie names: ${actualSorted.join(", ")}`);
  console.log(`[debug] ${label} missing vs HAR: ${missing.length ? missing.join(", ") : "<none>"}`);
  console.log(`[debug] ${label} extra vs HAR: ${extra.length ? extra.join(", ") : "<none>"}`);
  console.log(`[debug] ${label} target: ${url}`);
}

function extractFirstSessionId(html) {
  const text = decodeHtml(html);
  return (
    /"session_id"\s*:\s*"(us_[^"]+)"/.exec(text)?.[1] ||
    /session_id\\",\\"(us_[^"\\]+)/.exec(text)?.[1] ||
    /name="session_id"[^>]+value="(us_[^"]+)"/.exec(text)?.[1] ||
    /value="(us_[^"]+)"[^>]+name="session_id"/.exec(text)?.[1] ||
    /\bus_[A-Za-z0-9_-]{10,}\b/.exec(text)?.[0] ||
    null
  );
}

function maskSessionId(value) {
  if (!value || value.length <= 10) return "<redacted>";
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function mask(value) {
  if (!value) return "<none>";
  if (value.length <= 12) return "<redacted>";
  return `${value.slice(0, 8)}...${value.slice(-4)}`;
}

function decodeJwtPayload(jwt) {
  const [, payload] = String(jwt).split(".");
  if (!payload) throw new Error("Invalid id_token JWT.");
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

function buildAccountName(email) {
  return email ? `oauth---${email}` : `oauth---${new Date().toISOString()}`;
}

function pickWorkspaceId(payload) {
  const workspaces = payload?.["oai-client-auth-session"]?.workspaces;
  if (!Array.isArray(workspaces) || workspaces.length === 0) return null;
  const organization = workspaces.find((item) => item?.kind === "organization" && item?.id);
  const firstAvailable = workspaces.find((item) => item?.id);
  return (organization || firstAvailable)?.id || null;
}

function hasWorkspace(payload) {
  const workspaces = payload?.["oai-client-auth-session"]?.workspaces;
  return Array.isArray(workspaces) && workspaces.length > 0;
}

function isPhoneBindingRequired(payload) {
  return payload?.page?.type === "add_phone" || isPhoneBindingUrl(getContinueUrl(payload));
}

function isPhoneBindingUrl(value) {
  try {
    return new URL(value).pathname === "/add-phone";
  } catch {
    return false;
  }
}

function unexpectedSessionSelectionError(payload) {
  let continuePath = "<none>";
  try {
    continuePath = new URL(getContinueUrl(payload)).pathname;
  } catch {}
  const pageType = payload?.page?.type || "<none>";
  return new Error(
    `SESSION_SELECTION_INVALID: session/select returned page=${pageType}, continue_path=${continuePath}; ` +
      "the selected account session is not ready for Codex authorization",
  );
}

function assertOk(result, label) {
  const { res, text } = result;
  if (res.status >= 200 && res.status < 300) return;
  const body = text.replace(/\s+/g, " ").slice(0, 220);
  throw Object.assign(new Error(`${label} failed with HTTP ${res.status}: ${body}`), { httpStatus: res.status });
}

function isRiskControlResponse(res, text) {
  const mitigated = res?.headers?.get?.("cf-mitigated") || res?.headers?.get?.("x-cf-mitigated");
  if (mitigated && /challenge/i.test(mitigated)) return true;
  const contentType = String(res?.headers?.get?.("content-type") || "");
  const body = String(text || "");
  const challengePage = /Just a moment|cdn-cgi|challenge-platform|cf-challenge/i.test(body);
  if (res?.status === 403) return /text\/html/i.test(contentType) || challengePage;
  const htmlPage = /text\/html/i.test(contentType) || /<(?:!doctype\s+html|html|head|body)\b/i.test(body);
  return [400, 409].includes(Number(res?.status)) && htmlPage && challengePage;
}

function getSetCookie(headers) {
  if (Array.isArray(headers.rawSetCookie)) return headers.rawSetCookie;
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const combined = headers.get("set-cookie");
  if (!combined) return [];
  return combined.split(/,(?=\s*[^;,=\s]+=)/g).map((item) => item.trim());
}

function parseSetCookie(line, requestUrl) {
  const target = new URL(requestUrl);
  const parts = line.split(";").map((part) => part.trim());
  const [nameValue, ...attrs] = parts;
  const splitAt = nameValue.indexOf("=");
  if (splitAt <= 0) return null;
  const cookie = {
    name: nameValue.slice(0, splitAt),
    value: nameValue.slice(splitAt + 1),
    domain: target.hostname,
    path: "/",
    secure: false,
    expires: null,
  };
  for (const attr of attrs) {
    const [rawKey, ...rawValue] = attr.split("=");
    const key = rawKey.toLowerCase();
    const value = rawValue.join("=");
    if (key === "domain" && value) cookie.domain = value.replace(/^\./, "").toLowerCase();
    if (key === "path" && value) cookie.path = value;
    if (key === "secure") cookie.secure = true;
    if (key === "expires" && value) {
      const expires = Date.parse(value);
      if (!Number.isNaN(expires)) cookie.expires = expires;
    }
    if (key === "max-age" && value) {
      const seconds = Number(value);
      if (Number.isFinite(seconds)) cookie.expires = Date.now() + seconds * 1000;
    }
  }
  return cookie;
}

function cookieMatches(cookie, target) {
  const domain = cookie.domain.toLowerCase();
  const host = target.hostname.toLowerCase();
  const domainOk = host === domain || host.endsWith(`.${domain}`);
  const pathOk = target.pathname.startsWith(cookie.path || "/");
  const secureOk = !cookie.secure || target.protocol === "https:";
  return domainOk && pathOk && secureOk;
}

function isStoredCookie(cookie) {
  return Boolean(
    cookie &&
    typeof cookie === "object" &&
    typeof cookie.name === "string" &&
    typeof cookie.value === "string" &&
    typeof cookie.domain === "string" &&
    (!cookie.expires || Number.isFinite(Number(cookie.expires))),
  );
}

function createCheckpointWriter(checkpointPath, context) {
  return async (stage, payload = {}) => {
    const data = {
      version: 1,
      stage,
      updated_at: new Date().toISOString(),
      email: context.email,
      chatgpt_base: context.chatgptBase,
      auth_base: context.authBase,
      warning: "This file contains login cookies and OAuth state. Do not share it.",
      cookies: context.client.jar.toJSON(),
      web: context.web || null,
      ...payload,
    };
    await writePrivateJson(checkpointPath, data);
  };
}

async function readProtocolCheckpoint(checkpointPath) {
  const data = JSON.parse(await fs.readFile(checkpointPath, "utf8"));
  if (
    data?.version !== 1 ||
    typeof data.stage !== "string" ||
    typeof data.email !== "string" ||
    !Array.isArray(data.cookies)
  ) {
    throw new Error("CHECKPOINT_INVALID: malformed login checkpoint");
  }
  return data;
}

async function writePrivateJson(filePath, data) {
  await writeJsonAtomic(filePath, data, { mode: 0o600 });
  await fs.chmod(filePath, 0o600);
}

async function writeJsonAtomic(filePath, data, options = {}) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(
      tempPath,
      `${JSON.stringify(data, null, 2)}\n`,
      options.mode ? { mode: options.mode } : undefined,
    );
    JSON.parse(await fs.readFile(tempPath, "utf8"));
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function removeProtocolCheckpoint(checkpointPath) {
  try {
    await fs.unlink(checkpointPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function isExpiredCheckpointError(error) {
  // Phone binding must stop for explicit user action, rather than restart login.
  if (error?.code === "AUTH_LOGIN_EXPIRED") return false;
  if (isCodexEmailVerificationRequired(error?.message)) return false;
  return /CHECKPOINT_INVALID|SESSION_SELECTION_INVALID|CODEX_AUTH_LOGIN_REQUIRED|TOTP_ACCESS_TOKEN_MISSING|invalid_state|no longer valid|session.+(?:invalid|expired)|expired.+session/i.test(
    String(error?.message || ""),
  );
}

function shouldRetryAddPhoneWithoutChannel(message) {
  const text = String(message || "");
  return (
    text.includes("/api/accounts/add-phone/send") &&
    /HTTP (400|409)/i.test(text) &&
    /channel|invalid_state|no longer valid|session/i.test(text)
  );
}

function phoneLoginExpiredError(message) {
  const error = new Error(`AUTH_LOGIN_EXPIRED: ${LOGIN_EXPIRED_MESSAGE}；${message}`);
  error.code = "AUTH_LOGIN_EXPIRED";
  return error;
}

function securityCheckRequiredError() {
  return new Error(
    "[security-check-required] Phone binding was rejected because the browser security-check state is missing. " +
      "The verified email checkpoint was kept, but repeating email login will not fix this response.",
  );
}

function isSecurityCheckRequiredError(error) {
  return String(error?.message || "").includes("[security-check-required]");
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--verbose" || item === "-v") args.verbose = true;
    else if (item === "--debug-auth") args.debugAuth = true;
    else if (item === "--web-only") args.webOnly = true;
    else if (item === "--setup-totp") args.setupTotp = true;
    else if (item === "--rotate-totp") args.rotateTotp = true;
    else if (item === "--mfa-auto-relogin") args.mfaAutoRelogin = true;
    else if (item === "--logout-all") args.logoutAll = true;
    else if (item === "--offer-check") args.offerCheck = true;
    else if (item === "--team-login") args.teamLogin = true;
    else if (item === "--rebind-operation") args.rebindOperation = argv[++i];
    else if (item === "--rebind-result") args.rebindResult = argv[++i];
    else if (item.startsWith("--mfa-session=")) args.mfaSession = item.slice("--mfa-session=".length);
    else if (item === "--mfa-session") args.mfaSession = argv[++i];
    else if (item.startsWith("--mfa-session-output=")) args.mfaSessionOutput = item.slice("--mfa-session-output=".length);
    else if (item === "--mfa-session-output") args.mfaSessionOutput = argv[++i];
    else if (item.startsWith("--logout-result=")) args.logoutResult = item.slice("--logout-result=".length);
    else if (item === "--logout-result") args.logoutResult = argv[++i];
    else if (item.startsWith("--logout-attempt=")) args.logoutAttempt = item.slice("--logout-attempt=".length);
    else if (item === "--logout-attempt") args.logoutAttempt = argv[++i];
    else if (item === "--add-password") args.addPassword = true;
    else if (item.startsWith("--password-add-result=")) args.passwordAddResult = item.slice("--password-add-result=".length);
    else if (item === "--password-add-result") args.passwordAddResult = argv[++i];
    else if (item.startsWith("--totp-result=")) args.totpResult = item.slice("--totp-result=".length);
    else if (item === "--totp-result") args.totpResult = argv[++i];
    else if (item.startsWith("--email=")) args.email = item.slice("--email=".length);
    else if (item === "--email") args.email = argv[++i];
    else if (item.startsWith("--phone=")) args.phone = item.slice("--phone=".length);
    else if (item === "--phone") args.phone = argv[++i];
    else if (item === "--skip-phone-binding") args.skipPhoneBinding = true;
    else if (item === "--defer-codex-email-verification") args.deferCodexEmailVerification = true;
    else if (item.startsWith("--out=")) args.out = item.slice("--out=".length);
    else if (item === "--out") args.out = argv[++i];
    else if (item.startsWith("--sub2api-out=")) args.sub2apiOut = item.slice("--sub2api-out=".length);
    else if (item === "--sub2api-out") args.sub2apiOut = argv[++i];
    else if (item.startsWith("--output-mode=")) args.outputMode = item.slice("--output-mode=".length);
    else if (item === "--output-mode") args.outputMode = argv[++i];
    else if (item === "--no-sub2api-export") args.noSub2apiExport = true;
    else if (item.startsWith("--refresh-sub2api=")) args.refreshSub2api = item.slice("--refresh-sub2api=".length);
    else if (item === "--refresh-sub2api") args.refreshSub2api = argv[++i];
    else if (item.startsWith("--check-account-insights=")) args.checkAccountInsights = item.slice("--check-account-insights=".length);
    else if (item === "--check-account-insights") {
      const source = argv[++i];
      if (!source || source.startsWith("--")) throw new Error("--check-account-insights requires an OAuth file path");
      args.checkAccountInsights = source;
    }
    else if (item.startsWith("--checkpoint=")) args.checkpoint = item.slice("--checkpoint=".length);
    else if (item === "--checkpoint") args.checkpoint = argv[++i];
    else if (item.startsWith("--resume-checkpoint=")) args.resumeCheckpoint = item.slice("--resume-checkpoint=".length);
    else if (item === "--resume-checkpoint") args.resumeCheckpoint = argv[++i];
    else if (item.startsWith("--sub2api-name=")) args.sub2apiName = item.slice("--sub2api-name=".length);
    else if (item === "--sub2api-name") args.sub2apiName = argv[++i];
    else if (item.startsWith("--concurrency=")) args.concurrency = item.slice("--concurrency=".length);
    else if (item === "--concurrency") args.concurrency = argv[++i];
    else if (item.startsWith("--priority=")) args.priority = item.slice("--priority=".length);
    else if (item === "--priority") args.priority = argv[++i];
    else if (item.startsWith("--rate-multiplier=")) args.rateMultiplier = item.slice("--rate-multiplier=".length);
    else if (item === "--rate-multiplier") args.rateMultiplier = argv[++i];
    else if (item.startsWith("--proxy=")) args.proxy = item.slice("--proxy=".length);
    else if (item === "--proxy") args.proxy = argv[++i];
    else if (item.startsWith("--tls-profile=")) args.tlsProfile = item.slice("--tls-profile=".length);
    else if (item === "--tls-profile") args.tlsProfile = argv[++i];
    else if (item === "--native-http") args.nativeHttp = true;
    else if (item.startsWith("--chatgpt-base=")) args.chatgptBase = item.slice("--chatgpt-base=".length);
    else if (item === "--chatgpt-base") args.chatgptBase = argv[++i];
    else if (item.startsWith("--auth-base=")) args.authBase = item.slice("--auth-base=".length);
    else if (item === "--auth-base") args.authBase = argv[++i];
    else if (item.startsWith("--codex-client-id=")) args.codexClientId = item.slice("--codex-client-id=".length);
    else if (item === "--codex-client-id") args.codexClientId = argv[++i];
    else if (item.startsWith("--codex-redirect-uri=")) {
      args.codexRedirectUri = item.slice("--codex-redirect-uri=".length);
    } else if (item === "--codex-redirect-uri") args.codexRedirectUri = argv[++i];
    else throw new Error(`Unknown argument: ${item}`);
  }
  return args;
}

async function ask(rl, prompt) {
  return (await rl.question(prompt)).trim();
}

function trimSlash(value) {
  return value.replace(/\/+$/, "");
}

function normalizeProxyUrl(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error("账号代理必须是完整的 http://、https://、socks5:// 或 socks5h:// 地址");
  }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error("账号代理只支持 http、https、socks5 和 socks5h 协议");
  }
  return parsed.toString();
}

function base64Url(buffer) {
  return Buffer.from(buffer)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function safeUrl(url, hideQuery = false) {
  try {
    const parsed = new URL(url);
    if (hideQuery) return `${parsed.origin}${parsed.pathname}`;
    for (const key of parsed.searchParams.keys()) {
      if (/code|token|state|csrf|nonce|otp|email|phone|login_hint|challenge/i.test(key)) {
        parsed.searchParams.set(key, "<redacted>");
      }
    }
    return parsed.toString();
  } catch {
    return String(url);
  }
}

function summarizeHtml(html) {
  const title = /<title[^>]*>(.*?)<\/title>/is.exec(html)?.[1];
  const heading = /<h1[^>]*>.*?<span[^>]*>(.*?)<\/span>.*?<\/h1>/is.exec(html)?.[1];
  const text = decodeHtml((heading || title || "").replace(/<[^>]*>/g, "").trim());
  if (text) return text;
  if (/cdn-cgi|challenge-platform|cf-challenge/i.test(html)) return "Cloudflare challenge page";
  if (/sentinel/i.test(html)) return "Sentinel challenge page";
  return "HTML page";
}

function decodeHtml(text) {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function isLocalCallback(url) {
  try {
    const parsed = new URL(url);
    return (
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") &&
      parsed.pathname === "/auth/callback"
    );
  } catch {
    return false;
  }
}

function isAuthLoginPage(value) {
  try {
    return ["/log-in", "/log-in/password", "/log-in-or-create-account"].includes(new URL(value).pathname);
  } catch {
    return false;
  }
}

function printHelp() {
  console.log(`Usage:
  node src/protocol-login.mjs [options]

Options:
  --email <email>                 Email address. If omitted, prompt manually.
  --phone <phone>                 Phone number in E.164 format. If omitted, prompt when needed.
  --skip-phone-binding           Stop when phone binding is required; detect account info from the verified web session.
  --defer-codex-email-verification With --skip-phone-binding, also defer an additional Codex email challenge until phone binding starts.
  --web-only                      Only complete ChatGPT web login, skip Codex OAuth.
  --setup-totp                    Sign in and set up TOTP 2FA; skip Codex OAuth.
  --rotate-totp                   Replace existing TOTP or set it up, with resumable private state.
  --mfa-auto-relogin             For MFA rotation, sign in once with saved credentials if authorization is rejected.
  --logout-all                    Log out all devices using --mfa-session; never signs in.
  --mfa-session <file>           Reuse a saved account session; fail if missing or expired.
  --mfa-session-output <file>    Save the verified MFA session for subsequent logout.
  --logout-result <file>          Private logout result; required with --logout-all.
  --logout-attempt <id>           Unique operation ID; required with --logout-all.
  --totp-result <file>            Private 2FA setup result. Default: ${DEFAULT_TOTP_RESULT}
                                 With --rotate-totp, default: ${DEFAULT_TOTP_ROTATION_RESULT}
  --add-password                  Sign in and add a password to a passwordless account.
  --password-add-result <file>    Private add-password result. Default: ${DEFAULT_PASSWORD_ADD_RESULT}
  --out <file>                    Output JSON path. Default: ${DEFAULT_OUT}
  --sub2api-out <file>            sub2api import JSON path. Default: ${DEFAULT_SUB2API_OUT}
  --output-mode <mode>            both, session, or sub2api. Default: both
  --no-sub2api-export             Do not exchange OAuth code or write sub2api import JSON.
  --refresh-sub2api <file>        Refresh an existing sub2api OAuth file without email login.
  --check-account-insights <file> Query quota, Plus expiry and remaining resets using existing OAuth.
  --checkpoint <file>             Save resumable login state after email verification.
  --resume-checkpoint <file>      Resume a saved login state before requesting a new email code.
  --sub2api-name <name>           Account name in sub2api. Default: oauth---<email>
  --concurrency <number>          sub2api concurrency. Default: 10
  --priority <number>             sub2api priority. Default: 1
  --rate-multiplier <number>      sub2api rate_multiplier. Default: 1
  --proxy <url>                   Account proxy; supports http, socks5 and socks5h.
  --tls-profile <name>            curl_cffi browser profile. Default: ${DEFAULT_TLS_PROFILE}; use auto to enable probing
  --native-http                   Disable the Python TLS fingerprint transport.
  --chatgpt-base <url>            Default: ${DEFAULT_CHATGPT_BASE}
  --auth-base <url>               Default: ${DEFAULT_AUTH_BASE}
  --codex-client-id <id>          Default: ${DEFAULT_CODEX_CLIENT_ID}
  --codex-redirect-uri <url>      Default: ${DEFAULT_CODEX_REDIRECT_URI}
  --verbose                       Print HTTP request status lines.
  --debug-auth                    Print auth cookie/page state diagnostics.

Notes:
  Set CHATGPT_LOGIN_PASSWORD for password login, CHATGPT_TOTP_SECRET for automatic
  6-digit TOTP generation, and CHATGPT_NEW_PASSWORD for --add-password. These values
  are read from the environment and are not logged.
  Existing phone-bound accounts are supported. If session/select returns workspaces,
  the script skips add-phone/send and goes directly to workspace selection.
  OAuth code can only be exchanged once; rerun login if token exchange fails with invalid_grant.
`);
}

run().catch((error) => {
  if (isProxyRiskControlError(error)) {
    console.error(`[proxy-risk-retry] ${String(error.message || "Proxy security check").slice(0, 320)}`);
  } else {
    console.error(`[error] ${error.message}`);
  }
  process.exitCode = 1;
});

function isProxyRiskControlError(error) {
  return /PROXY_RISK_CONTROL|PROXY_CONNECTION_RETRY/i.test(String(error?.message || ""));
}
