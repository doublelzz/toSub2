import assert from "node:assert/strict";
import { accountUnavailable, loginErrorMessage, sanitizeLoginMessage } from "../src/account-login-errors.mjs";
import { offerProtocolFailure } from "../src/offer-checker.mjs";
import { createTeamClient, publicTeamError } from "../src/team-client.mjs";
import { fixtureSession } from "./team-fixture.mjs";

const message = "You do not have an account because it has been deleted or deactivated. If you believe this was an error, please contact us through our help center at help.openai.com.";
const upstream = { error: { code: "account_deactivated", message }, private_trace: "must-not-expose-response-trace" };
const failure = new Error(`POST https://auth.fixture.invalid/api/accounts/password/verify failed with HTTP 401: ${JSON.stringify(upstream)}`);
assert.equal(accountUnavailable(failure), true);
assert.equal(offerProtocolFailure(failure, "login").offerCode, "account_deactivated");
assert.equal(loginErrorMessage(failure), message);
assert.equal(loginErrorMessage(new Error("Unexpected internal private trace")), "", "unstructured diagnostics must not become a user-facing login error");
assert.equal(loginErrorMessage({ error: { code: "invalid_session", message: "The login session has expired. Please try again." } }), "The login session has expired. Please try again.");
const sensitive = "fixture-private-password";
assert.doesNotMatch(sanitizeLoginMessage(`Account disabled. ${sensitive} access_token=private-token Bearer private-bearer https://user:private-proxy@proxy.invalid/path?token=private-query`, [sensitive]), /fixture-private-password|private-token|private-bearer|private-proxy|private-query/);
assert.ok(sanitizeLoginMessage("a".repeat(2000)).length <= 1000);
for (const [status, data, headers, code] of [
  [401, upstream, {}, "TEAM_ACCOUNT_DEACTIVATED"],
  [403, upstream, {}, "TEAM_ACCOUNT_DEACTIVATED"],
  [403, { error: { code: "account_deleted" } }, {}, "TEAM_ACCOUNT_DEACTIVATED"],
  [401, {}, {}, "TEAM_AUTH_EXPIRED"],
  [403, { error: { message: "Forbidden" } }, {}, "TEAM_FORBIDDEN"],
  [403, "<html>challenge</html>", { "cf-mitigated": "challenge" }, "TEAM_CHALLENGE"],
]) {
  const client = await createTeamClient({ email: "owner@example.com", session: fixtureSession("owner@example.com", "https://chatgpt.com"),
    fetcher: async () => new Response(typeof data === "string" ? data : JSON.stringify(data), { status, headers }) });
  try {
    await assert.rejects(client.discover(), (error) => {
      assert.equal(error.code, code);
      const safe = publicTeamError(error);
      if (data === upstream) assert.equal(safe.message, message);
      assert.doesNotMatch(JSON.stringify(safe), /private_trace|must-not-expose|password\/verify|auth.fixture/);
      return true;
    });
  } finally { await client.close(); }
}
console.log("Team login errors passed: concrete deactivation messages, login classification, credential redaction and distinct expired/forbidden/challenge responses");
