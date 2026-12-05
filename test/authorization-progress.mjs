import assert from "node:assert/strict";
import { authorizationMessage, ordinaryAuthorizationResponse, publicAuthorizationProgress, recordAuthorizationOutput, resetAuthorizationProgress, restoreAuthorizationProgress } from "../src/authorization-progress.mjs";
import { LOGIN_EXPIRED_MESSAGE, loginSessionExpired } from "../src/account-login-errors.mjs";

const job = { id: "fixture", email: "steps@fixture.invalid", status: "queued", attempt: 1, queuedMode: "full" };
resetAuthorizationProgress(job, "full");
assert.deepEqual(publicAuthorizationProgress(job).steps.map(step => step.state), ["pending", "pending", "pending", "pending"]);
job.status = "working";
recordAuthorizationOutput(job, "Email OTP (r=resend, q=quit): [checkpoint] Saved verified email login sta");
assert.equal(job.authorizationProgress.done.length, 0, "partial protocol lines cannot invent completed milestones");
recordAuthorizationOutput(job, "te.\n[account-insights] 正在检测额度\n");
assert.equal(publicAuthorizationProgress(job).current, "insights");
assert.equal(publicAuthorizationProgress(job).steps[0].state, "completed");
recordAuthorizationOutput(job, "[account-insights-failed] synthetic\n[2/5] Start Codex OAuth flow\n");
job.status = "phone_skipped";
let view = publicAuthorizationProgress(job);
assert.equal(view.steps[1].state, "warning");
assert.equal(view.steps[2].state, "waiting");
assert.match(view.summary, /待接码/);
job.status = "email_otp";
recordAuthorizationOutput(job, "[codex-email-verification] Codex authorization requires an additional email code.\n");
assert.equal(publicAuthorizationProgress(job).current, "authorize", "additional email verification stays in authorization");
const restored = restoreAuthorizationProgress(JSON.parse(JSON.stringify(job.authorizationProgress)));
assert.deepEqual(restored.done, ["login", "insights"]);
job.authorizationProgress = restored;
job.status = "phone_otp";
assert.equal(publicAuthorizationProgress(job).steps[2].state, "waiting");
job.status = "finalizing";
recordAuthorizationOutput(job, "[6/6] Convert OAuth callback to sub2api import\n");
assert.equal(publicAuthorizationProgress(job).current, "save");
recordAuthorizationOutput(job, "[ok] Saved sub2api import: synthetic.json\n");
job.status = "completed"; job.resultSaved = true;
view = publicAuthorizationProgress(job);
assert.deepEqual(view.steps.map(step => step.state), ["completed", "warning", "completed", "completed"]);
job.attempt = 2; job.loginCheckpointAvailable = false;
resetAuthorizationProgress(job, "full"); job.status = "failed";
assert.deepEqual(publicAuthorizationProgress(job).steps.map(step => step.state), ["failed", "pending", "pending", "pending"], "an older result never completes a failed new attempt");
resetAuthorizationProgress(job, "refresh"); job.status = "refreshing";
assert.deepEqual(publicAuthorizationProgress(job).steps.map(step => step.state), ["skipped", "skipped", "running", "pending"]);
recordAuthorizationOutput(job, "[auth-expired] Restarting login\n");
job.status = "starting";
assert.equal(publicAuthorizationProgress(job).steps[0].state, "running");
job.status = "queued"; job.queuedMode = "account_insights";
assert.deepEqual(publicAuthorizationProgress(job).steps.map(step => step.id), ["insights"], "standalone operations cannot rerun the whole authorization timeline");
assert.equal(publicAuthorizationProgress({ status: "canceled" }).steps.length, 1, "legacy history is not reconstructed");

const raw = 'HTTP 500 https://private.fixture/token {"access_token":"synthetic-private-output"}\nError: synthetic stack';
const fullJob = { ...job, status: "failed", prompt: raw, lastError: raw, mailApiError: raw, phoneError: raw, smsError: raw,
  autoRepairLastError: raw, accountInsights: { quota: { status: "error", message: raw, error: raw } },
  authorizationProgress: publicAuthorizationProgress({ ...job, status: "failed", lastError: raw }) };
const ordinary = ordinaryAuthorizationResponse({ jobs: [fullJob], failures: [{ error: raw }] }, true);
assert.equal(JSON.stringify(ordinary).includes("synthetic-private-output"), false);
assert.equal(JSON.stringify(ordinary).includes("https://"), false);
assert.equal(fullJob.lastError, raw, "ordinary projections leave administrator diagnostics intact");
assert.match(authorizationMessage("邮箱验证码错误，HTTP 400"), /邮箱验证码/);
assert.match(authorizationMessage("短信收码超时"), /重发.*更换手机号/);
for (const reason of ["Your sign-in session is no longer valid. Please start over to continue.", '{"error":{"code":"invalid_state"}}', "invalid_auth_step", LOGIN_EXPIRED_MESSAGE]) {
  assert.equal(loginSessionExpired(reason), true);
  assert.equal(authorizationMessage(reason), LOGIN_EXPIRED_MESSAGE);
}
assert.equal(loginSessionExpired('HTTP 400 {"error":{"message":"unexpected channel field"}}'), false);
assert.equal(loginSessionExpired('phone_number_in_use: phone number already in use'), false);
const expired = { id: "expired", email: "expired@fixture.invalid", status: "reauth_required", lastError: LOGIN_EXPIRED_MESSAGE };
expired.authorizationProgress = publicAuthorizationProgress(expired);
assert.equal(expired.authorizationProgress.summary, LOGIN_EXPIRED_MESSAGE);
assert.equal(expired.authorizationProgress.message, LOGIN_EXPIRED_MESSAGE);
assert.equal(ordinaryAuthorizationResponse(expired).lastError, LOGIN_EXPIRED_MESSAGE);
assert.equal(restoreAuthorizationProgress({ version: 1, phase: "arbitrary", done: [] }), null);
console.log("Authorization progress passed (milestones, split output, verification branches, retries, restore, legacy tasks, isolated operations and ordinary diagnostics).");
