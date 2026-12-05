import assert from "node:assert/strict";
import { createMfaMailboxReader } from "../src/mfa-login.mjs";

assert.equal(await createMfaMailboxReader({ url: "invalid" }), null);
let reads = 0;
const reader = await createMfaMailboxReader({ url: "https://mail.fixture.invalid" }, {
  fetchCandidates: async () => ++reads === 1 ? [{ key: "old", code: "123456", receivedAt: 1 }] : [
    { key: "old", code: "123456", receivedAt: 1 }, { key: `new-${reads}`, code: reads === 2 ? "654321" : "987654", receivedAt: 500 },
  ], now: () => 1000, timeoutMs: 1, pollIntervalMs: 1,
});
assert.equal(await reader(100), "654321");
assert.equal(await reader(100), "987654");
let clock = 0;
const noBaseline = await createMfaMailboxReader({ url: "https://mail.fixture.invalid" }, {
  fetchCandidates: async () => { if (!clock) { clock++; throw new Error("fixture unavailable"); } return [{ key: "unknown-age", code: "123456" }]; },
  now: () => clock++, timeoutMs: 3, pollIntervalMs: 1,
});
await assert.rejects(noBaseline(1), /MFA_EMAIL_VERIFICATION_TIMEOUT/);
console.log("MFA mailbox login tests passed (fresh codes, rejected-code exclusion and unknown-age protection).");
