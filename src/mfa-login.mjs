import { fetchMailboxOtpCandidates, filterMailboxOtpCandidatesByRequestTime, validateMailApiUrl } from "./mail-otp.mjs";

export async function createMfaMailboxReader({ url, request = {} } = {}, { fetchCandidates = fetchMailboxOtpCandidates, now = Date.now, timeoutMs = 120_000, pollIntervalMs = 2500 } = {}) {
  if (!validateMailApiUrl(url)) return null;
  let baseline = new Set();
  let baselineKnown = false;
  try { baseline = new Set((await fetchCandidates(url, { timeoutMs: 10_000, request })).map(row => row.key)); baselineKnown = true; } catch {}
  const used = new Set();
  let attempts = 0;
  return async (requestedAt) => {
    if (++attempts > 5) throw new Error("MFA_EMAIL_VERIFICATION_FAILED: Saved mailbox codes were rejected");
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      try {
        const candidates = filterMailboxOtpCandidatesByRequestTime(await fetchCandidates(url, { timeoutMs: 10_000, request }), requestedAt)
          .filter(row => !baseline.has(row.key) && !used.has(row.code) && (baselineKnown || Number.isFinite(row.receivedAt) && row.receivedAt >= requestedAt));
        const codes = [...new Set(candidates.map(row => row.code).filter(code => /^\d{6}$/.test(code)))];
        if (codes.length === 1) { used.add(codes[0]); return codes[0]; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
    }
    throw new Error("MFA_EMAIL_VERIFICATION_TIMEOUT: No fresh unambiguous email code was received");
  };
}
