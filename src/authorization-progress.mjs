import { LOGIN_EXPIRED_MESSAGE, loginSessionExpired } from "./account-login-errors.mjs";

const STEPS = [
  ["login", "登录账号"], ["insights", "检测账号信息"],
  ["authorize", "完成授权"], ["save", "保存授权文件"],
];
const PHASES = new Set(STEPS.map(([id]) => id));
const WAITING = new Set(["password", "email_otp", "mfa_otp", "totp_setup_otp", "phone", "phone_otp", "phone_skipped", "resume_available", "reauth_required"]);

export function authorizationMessage(value, fallback = "本次操作未完成，请重试") {
  const text = String(value || "");
  if (!text) return null;
  if (loginSessionExpired(text)) return LOGIN_EXPIRED_MESSAGE;
  const rules = [
    [/邮箱验证码.*(?:错误|失效)|email.*(?:otp|code).*(?:invalid|expired)/i, "邮箱验证码错误或已失效，请重新输入或重发"],
    [/密码.*(?:错误|不正确)|invalid.*password|incorrect.*password/i, "账号密码错误，请更新密码后重试"],
    [/短信.*(?:超时|未收到)|收码超时|sms.*timeout/i, "收码超时，可重发验证码或更换手机号"],
    [/验证码.*(?:错误|失效)|otp.*(?:invalid|expired)/i, "验证码错误或已失效，请重新输入或重发"],
    [/安全校验|security.check|captcha|challenge_required/i, "需要额外安全验证，可稍后手动重试"],
    [/停用|封禁|deactivated|account_disabled/i, "账号当前不可用，请检查账号状态"],
    [/余额不足|次数不足|余额.*不足/i, "可用次数不足，请补充次数后重试"],
    [/未开通|未授权|无权|权限|forbidden/i, "当前操作不可用，请检查 CDK 权限或配置"],
    [/手机号.*(?:不可用|拒绝|无法|不能)|phone.*(?:invalid|unsupported|rejected)/i, "当前手机号不可用，请更换手机号"],
    [/代理|网络|连接|超时|timeout|ECONN|fetch failed|TLS/i, "连接失败或超时，请检查网络配置后重试"],
    [/邮件|收码接口|mail.*(?:failed|error)/i, "自动收码未完成，可手动输入验证码或重试"],
    [/已.*(?:取消|停止)|cancel/i, "本次操作已取消，可以重新开始"],
    [/正在进行|正在运行|忙碌|busy/i, "账号正在处理中，请等待当前操作完成"],
    [/不存在|not found/i, "任务不存在，请刷新列表后重试"],
    [/配置|凭据.*(?:无法|缺少)|缺少.*凭据/i, "请检查账号资料和配置后重试"],
  ];
  return rules.find(([pattern]) => pattern.test(text))?.[1] || fallback;
}

export function restoreAuthorizationProgress(value) {
  if (value?.version !== 1 || !PHASES.has(value.phase) || !Array.isArray(value.done)) return null;
  return { version: 1, phase: value.phase, done: [...new Set(value.done.filter(id => PHASES.has(id)))],
    insightsFailed: value.insightsFailed === true, mode: value.mode === "refresh" ? "refresh" : "full", attempt: Math.max(1, Number(value.attempt) || 1) };
}

export function resetAuthorizationProgress(job, mode) {
  if (!["full", "refresh"].includes(mode)) return;
  const previous = restoreAuthorizationProgress(job.authorizationProgress);
  const resume = mode === "full" && job.loginCheckpointAvailable && ["resume", "start_phone"].includes(job.lastOperationType);
  job.authorizationProgress = { version: 1, phase: mode === "refresh" ? "authorize" : resume ? "authorize" : "login",
    done: resume ? (previous?.done || ["login"]).filter(id => ["login", "insights"].includes(id)) : [],
    insightsFailed: resume && previous?.insightsFailed === true, mode, attempt: job.attempt || 1 };
}

// Consume complete protocol lines once. Never send protocol text to the step UI.
export function recordAuthorizationOutput(job, text) {
  if (["account_insights", "totp_setup", "password_add"].includes(job.runMode)) return;
  job.authorizationProgress ||= { version: 1, phase: "login", done: [], insightsFailed: false, mode: "full", attempt: job.attempt || 1 };
  const progress = job.authorizationProgress;
  const complete = id => { if (!progress.done.includes(id)) progress.done.push(id); };
  const lines = `${job.authorizationLineTail || ""}${text}`.split(/\r?\n/);
  job.authorizationLineTail = lines.pop().slice(-2_000);
  for (const outputLine of lines) {
    // readline prompts do not end with a newline when stdin is piped.
    const marker = outputLine.search(/\[(?:auth-expired|1\/5|checkpoint|resume|account-insights(?:-saved|-failed)?|2\/5|codex-email-verification|phone-skipped|6\/6|ok)\]/);
    const line = marker < 0 ? outputLine : outputLine.slice(marker);
    if (/^\[auth-expired\]|^\[1\/5\] Start ChatGPT/.test(line)) {
      progress.phase = "login"; progress.done = []; progress.insightsFailed = false; progress.mode = "full";
    } else if (/^\[checkpoint\] Saved verified email|^\[resume\] Continue saved login/.test(line)) {
      complete("login"); progress.phase = "authorize";
    } else if (/^\[account-insights\] 正在检测/.test(line)) {
      complete("login"); progress.phase = "insights";
    } else if (/^\[account-insights-(saved|failed)\]/.test(line)) {
      complete("insights"); progress.insightsFailed = /^\[account-insights-failed\]|^\[account-insights-saved\]\s+(?!ok\b)/.test(line);
      progress.phase = "authorize";
    } else if (/^\[2\/5\] Start Codex|^\[codex-email-verification\]|^\[phone-skipped\]/.test(line)) {
      complete("login"); progress.phase = "authorize";
    } else if (/^\[6\/6\] Convert OAuth callback/.test(line)) {
      complete("authorize"); progress.phase = "save";
    } else if (/^\[ok\] Saved sub2api import:/.test(line)) {
      complete("authorize"); complete("save"); progress.phase = "save";
    }
  }
}

export function publicAuthorizationProgress(job) {
  const saved = restoreAuthorizationProgress(job.authorizationProgress);
  const done = new Set(saved?.done || []);
  let phase = saved?.phase || "login";
  const mode = job.status === "queued" ? job.queuedMode : job.runMode;
  const auxiliary = ({ account_insights: ["insights", "检测账号信息"], totp_setup: ["totp", "设置 2FA"], password_add: ["password_add", "添加密码"] })[mode];
  let summary;
  if (auxiliary) summary = job.status === "queued" ? `等待${auxiliary[1]}` : `正在${auxiliary[1]}`;
  else if (job.status === "queued") summary = `排队中，前方还有 ${Math.max(0, Number(job.queuePosition || 1) - 1)} 条任务`;
  else if (job.status === "completed") summary = job.resultSaved || job.canDownload ? "授权文件已生成，可以下载" : "本次操作已完成";
  else if (job.status === "phone_skipped") { phase = "authorize"; summary = "待接码，点击开始接码继续授权"; }
  else if (job.status === "login_ready") summary = "登录已完成，可以继续授权";
  else if (job.status === "resume_available") summary = "流程可继续，点击继续流程恢复授权";
  else if (job.status === "reauth_required") summary = LOGIN_EXPIRED_MESSAGE;
  else if (job.status === "canceled") summary = "本次操作已取消，可以继续或重试";
  else if (job.status === "failed") summary = authorizationMessage(job.lastError, "本次授权未完成，请重试");
  else if (job.accountInsightsDetecting || job.status === "checking_account") { phase = "insights"; summary = "正在检测账号信息"; }
  else if (job.status === "password") summary = "请输入账号密码";
  else if (job.status === "email_otp") summary = job.autoEmailOtp || job.mailApiUrl ? "正在等待邮箱验证码，也可手动输入" : "请输入邮箱验证码";
  else if (job.status === "mfa_otp") summary = "请输入 6 位 2FA 验证码";
  else if (job.status === "totp_setup_otp") summary = "请将密钥添加到验证器，并输入验证码";
  else if (job.status === "phone") { phase = "authorize"; summary = job.smsStatus === "requesting" ? "正在获取手机号" : "请输入手机号或使用接码平台取号"; }
  else if (job.status === "phone_otp") { phase = "authorize"; summary = "正在等待短信验证码，也可手动输入"; }
  else if (job.status === "refreshing") { phase = "authorize"; summary = "正在刷新授权"; }
  else summary = ({ login: "正在登录账号", insights: "正在检测账号信息", authorize: "正在完成授权", save: "正在保存授权文件" })[phase];
  if (auxiliary) {
    const input = { password: "请输入账号密码", email_otp: job.mailApiUrl ? "正在等待邮箱验证码，也可手动输入" : "请输入邮箱验证码", mfa_otp: "请输入 6 位 2FA 验证码", totp_setup_otp: "请将密钥添加到验证器，并输入验证码" };
    summary = input[job.status] || summary;
  }
  if (job.smsRetryPending && ["phone", "working"].includes(job.status)) summary = "正在重新获取手机号，请稍候";
  else if (job.proxyRiskRestarting || job.status === "starting" && /(?:重试|更换会话)/.test(job.prompt || "")) summary = "正在重新连接，请稍候";
  const state = job.status === "failed" ? "failed" : job.status === "canceled" ? "canceled" : WAITING.has(job.status) ? "waiting" : job.status === "queued" ? "pending" : "running";
  let definitions = STEPS;
  if (auxiliary) { definitions = [auxiliary]; phase = auxiliary[0]; }
  // Legacy records have no per-step evidence: show only their known current state.
  else if (!saved) definitions = [["current", "当前状态"]];
  const message = job.status === "reauth_required" ? LOGIN_EXPIRED_MESSAGE
    : job.status === "failed" ? null : authorizationMessage(job.phoneError || job.smsError || job.mailApiError || job.totpSetupError || job.passwordAddError);
  return { summary, message, current: auxiliary ? phase : saved ? phase : "current", steps: definitions.map(([id, label]) => {
    let stepState = "pending";
    let detail = null;
    if (!saved && !auxiliary) { stepState = ["completed", "login_ready"].includes(job.status) ? "completed" : state; detail = summary; }
    else if (auxiliary || id === phase) { stepState = job.status === "completed" && !auxiliary ? "completed" : state; detail = summary; }
    else if (done.has(id)) stepState = "completed";
    if (saved?.mode === "refresh" && ["login", "insights"].includes(id)) { stepState = "skipped"; detail = "本次使用已有授权"; }
    if (!auxiliary && id === "insights" && saved?.insightsFailed) { stepState = "warning"; detail = "未检测成功，可单独重试"; }
    // Previous files may survive a failed new attempt; they do not complete it.
    if (job.status === "queued" && stepState !== "skipped") { stepState = done.has(id) ? "completed" : "pending"; detail = null; }
    return { id, label, state: stepState, detail };
  }) };
}

export function ordinaryAuthorizationResponse(value, errors = false) {
  if (Array.isArray(value)) return value.map(item => ordinaryAuthorizationResponse(item, errors));
  if (!value || typeof value !== "object") return value;
  if (value.authorizationProgress?.steps && value.id && value.email) {
    const job = { ...value, prompt: value.authorizationProgress.summary };
    for (const key of ["lastError", "mailApiError", "phoneError", "smsError", "totpSetupError", "passwordAddError", "accountInsightsError", "autoRepairBlockedReason", "autoRepairLastError"]) {
      if (job[key]) job[key] = authorizationMessage(job[key]);
    }
    if (job.accountInsights) job.accountInsights = sanitizeInsightMessages(job.accountInsights);
    delete job.logs;
    return job;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    errors && key === "error" && typeof item === "string" ? authorizationMessage(item) : ordinaryAuthorizationResponse(item, errors)]));
}

function sanitizeInsightMessages(value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sanitizeInsightMessages);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    ["message", "error"].includes(key) && typeof item === "string" ? authorizationMessage(item, "未检测成功，可稍后重试") : sanitizeInsightMessages(item)]));
}
