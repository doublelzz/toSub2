export const LOGIN_EXPIRED_MESSAGE = "账号登录失效，需要重新登录后操作";

export function loginSessionExpired(value) {
  const message = typeof value === "string" ? value : value instanceof Error ? value.message : JSON.stringify(value || {});
  return /\b(?:AUTH_LOGIN_EXPIRED|invalid_state|invalid_auth_step|invalid_session|session_expired)\b|sign-in session is no longer valid|Invalid authorization step|session[^\r\n]{0,80}(?:expired|invalid|no longer valid)|expired[^\r\n]{0,40}session|(?:账号登录|登录状态).*(?:失效|过期)|授权.*过期|reauth/i.test(message);
}

// Only extract the upstream user-facing message, never a full response or request trace.
export function accountUnavailable(value) {
  const message = typeof value === "string" ? value : value instanceof Error ? value.message : JSON.stringify(value || {});
  return /\b(?:account|user)_(?:deactivated|deleted|suspended|disabled)\b|\b(?:your|this) account (?:has been|is) (?:deleted|deactivated|suspended|disabled)\b|\bdeleted or deactivated\b/i.test(message);
}

export function sanitizeLoginMessage(value, secrets = []) {
  if (typeof value !== "string") return "";
  let message = value.slice(0, 8000);
  for (const secret of secrets.filter((item) => typeof item === "string" && item.length).sort((a, b) => b.length - a.length)) message = message.replaceAll(secret, "[redacted]");
  return message
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){1,2}\b/g, "[redacted]")
    .replace(/\b(https?|socks5h?):\/\/[^\s/]*@/gi, "$1://[redacted]@")
    .replace(/([?&](?:code|token|state|csrf|nonce|otp|login_hint|code_challenge)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/(["']?\b(?:access_token|accessToken|refresh_token|id_token|password|totp_secret|totpSecret|2fa_key|secret|cookie|authorization|otp|token)["']?\s*[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^,}\s]+)/gi, "$1[redacted]")
    .replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 1000);
}

export function loginErrorMessage(value, secrets = []) {
  let data = value;
  if (value instanceof Error || typeof value === "string") {
    const raw = value instanceof Error ? value.message : value;
    const start = raw.indexOf("{");
    if (start < 0) return "";
    try { data = JSON.parse(raw.slice(start)); } catch { return ""; }
  }
  return sanitizeLoginMessage(data?.error?.message || (typeof data?.error === "string" ? data.error : data?.message), secrets);
}
