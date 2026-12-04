import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCdkVault } from "../src/cdk-vault.mjs";
import { createTeamClient } from "../src/team-client.mjs";
import { createTeamWorkspace } from "../src/team-workspace.mjs";
import { createTeamFixture, fixtureSession, TEAM_A, TEAM_B } from "./team-fixture.mjs";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-team-health-")), fixture = await createTeamFixture();
const previousKey = process.env.TOSUB2_ENCRYPTION_KEY;
process.env.TOSUB2_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
const vault = await createCdkVault(root), modes = new Map();
let clock = Date.parse("2026-12-04T02:00:00Z"), workspace;
const stamp = () => new Date(clock).toISOString(), advance = () => { clock += 60_000; };
const options = { root, vault, now: () => clock, refreshRetryDelayMs: 0, parseText: () => [],
  clientFactory: (input) => createTeamClient({ ...input, chatgptBase: fixture.base, fetcher: async (url, init) => {
    const mode = modes.get(input.email);
    if (mode === "network") throw new Error("fixture connection lost");
    if (mode === "expired") return Response.json({}, { status: 401 });
    if (mode === "forbidden") return Response.json({ error: { message: "Forbidden" } }, { status: 403 });
    if (mode === "snapshot-ban" && new URL(url).pathname.endsWith("/users")) return Response.json({ error: { code: "account_deactivated", message: "Your account has been deactivated." } }, { status: 403 });
    if (mode === "partial" && new URL(url).pathname === "/backend-api/subscriptions") return Response.json({}, { status: 503 });
    return fetch(url, init);
  } }) };
async function wait() {
  const until = Date.now() + 5000;
  while (Date.now() < until) { workspace.tick(3); if (!workspace.query().overview.active && !workspace.activeCount()) return; await new Promise((resolve) => setTimeout(resolve, 10)); }
  throw new Error("Account health fixture did not settle");
}
const sync = async (id) => { await workspace.queue({ ids: [id] }, "fixture"); await wait(); };
const detail = (id) => workspace.detail(id).team;
try {
  workspace = await createTeamWorkspace(options);
  const text = JSON.stringify(["owner@example.com", "other-owner@example.com"].map((email) => fixtureSession(email, fixture.base)));
  const preview = workspace.preview({ text });
  const imported = await workspace.importAccounts({ text, digest: preview.digest, requestKey: crypto.randomUUID() }, "fixture");
  assert.ok(workspace.query().rows.every((row) => row.accountHealth.state === "unknown" && row.accountHealth.checkedAt === null), "importing a saved credential is not proof of life");
  await wait();
  const owner = imported.accounts.find((row) => row.email === "owner@example.com"), peer = imported.accounts.find((row) => row.email === "other-owner@example.com");
  const teamA = workspace.query().rows.find((row) => row.workspaceId === TEAM_A), teamB = workspace.query().rows.find((row) => row.workspaceId === TEAM_B);
  const initial = { state: "alive", checkedAt: stamp() };
  assert.deepEqual(detail(teamA.id).accountHealth, initial);
  assert.deepEqual(detail(teamB.id).accountHealth, initial, "one manager's spaces share its health observation");
  advance(); modes.set(owner.email, "network"); await sync(owner.id);
  assert.equal(detail(teamA.id).status, "failed");
  assert.deepEqual(detail(teamA.id).accountHealth, initial, "network failures preserve the last confirmed result and timestamp");
  const beforeCachedQueries = fixture.state.requests.length;
  workspace.query(); workspace.detail(teamA.id); workspace.transferAccounts(teamA.id);
  assert.equal(fixture.state.requests.length, beforeCachedQueries);
  assert.deepEqual(detail(teamA.id).accountHealth, initial, "cached list and drawer reads never count as a detection");
  advance();
  await workspace.mutate(teamA.id, { accountId: peer.id, emails: ["health-invite@example.com"], requestKey: crypto.randomUUID() }, "fixture", "invite");
  assert.deepEqual(workspace.detail(teamA.id, { accountId: peer.id }).team.accountHealth, { state: "alive", checkedAt: stamp() });
  assert.deepEqual(detail(teamA.id).accountHealth, initial, "another account's successful operation must not update this manager's health");
  advance(); modes.set(owner.email, "partial"); await sync(owner.id);
  assert.ok(detail(teamA.id).errors.subscription);
  assert.deepEqual(detail(teamA.id).accountHealth, { state: "alive", checkedAt: stamp() }, "successful authenticated reads count even when another section fails");
  advance(); modes.set(owner.email, "snapshot-ban"); await sync(owner.id);
  const banned = { state: "banned", checkedAt: stamp() };
  assert.deepEqual(detail(teamA.id).accountHealth, banned, "a ban in one parallel snapshot section wins over other successful sections");
  assert.deepEqual(detail(teamB.id).accountHealth, banned);
  for (const mode of ["network", "expired", "forbidden"]) {
    advance(); modes.set(owner.email, mode); await sync(owner.id);
    assert.deepEqual(detail(teamA.id).accountHealth, banned, `${mode} cannot clear or refresh a confirmed ban`);
  }
  advance(); modes.delete(owner.email); await sync(owner.id);
  assert.deepEqual(detail(teamA.id).accountHealth, { state: "alive", checkedAt: stamp() }, "a later valid response can confirm account recovery");
  advance(); fixture.state.accountFailures.set(owner.email, { code: "account_deactivated", message: "Your account has been deactivated." }); await sync(owner.id);
  const sourceBan = detail(teamB.id).accountHealth;
  advance();
  const transferBody = { currentAccountId: owner.id, targetAccountId: peer.id, requestKey: crypto.randomUUID() };
  assert.equal((await workspace.transferPreview(teamA.id, transferBody)).canTransfer, true);
  assert.deepEqual(detail(teamA.id).accountHealth, sourceBan, "checking a recipient does not update the former owner's health");
  assert.equal((await workspace.transfer(teamA.id, transferBody, "fixture")).success, true);
  assert.deepEqual(detail(teamA.id).accountHealth, { state: "alive", checkedAt: stamp() }, "a transferred row follows its new manager's health");
  assert.equal(detail(teamA.id).accountId, peer.id);
  assert.deepEqual(detail(teamB.id).accountHealth, sourceBan, "the former account's other space retains its own ban evidence");
  const savedA = detail(teamA.id).accountHealth, savedB = detail(teamB.id).accountHealth;
  await workspace.shutdown(); workspace = await createTeamWorkspace(options);
  assert.deepEqual(detail(teamA.id).accountHealth, savedA); assert.deepEqual(detail(teamB.id).accountHealth, savedB);
  // Legacy snapshots and task timestamps cannot establish when an account was checked.
  await workspace.shutdown(); workspace = null;
  const filename = path.join(root, "team-space/state.json"), state = JSON.parse(await fs.readFile(filename, "utf8"));
  for (const account of state.accounts) delete account.health;
  await fs.writeFile(filename, JSON.stringify(state)); workspace = await createTeamWorkspace(options);
  assert.deepEqual(detail(teamA.id).accountHealth, { state: "unknown", checkedAt: null });
  assert.deepEqual(detail(teamB.id).accountHealth, { state: "banned", checkedAt: null }, "a legacy explicit ban remains visible without inventing its detection time");
  modes.set(owner.email, "network"); await sync(owner.id);
  assert.deepEqual(detail(teamB.id).accountHealth, { state: "banned", checkedAt: null }, "legacy ban evidence survives retrying with an inconclusive network failure");
  console.log("Team account health passed: authenticated evidence, shared manager identity, cache/peer isolation, failure retention, parallel ban priority, recovery, transfer, persistence and legacy records");
} finally {
  await workspace?.shutdown(); await fixture.close(); await fs.rm(root, { recursive: true, force: true });
  if (previousKey === undefined) delete process.env.TOSUB2_ENCRYPTION_KEY; else process.env.TOSUB2_ENCRYPTION_KEY = previousKey;
}
