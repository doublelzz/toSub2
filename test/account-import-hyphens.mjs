import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createConsoleWorkspace } from "../src/console-server.mjs";
import { startCdkServer } from "../src/cdk-server.mjs";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-import-hyphens-"));
process.env.TOSUB2_ADMIN_CDK = "synthetic-hyphen-import-admin";
process.env.TOSUB2_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
const secret = "JBSWY3DPEHPK3PXP";
const mailbox = "https://mail.fixture.invalid/latest?token=synthetic-token";
const passwords = ["fixture-password-", "-fixture-password", "-fixture-password-", "--fixture-password--", "---fixture-password---", "-----fixture-password-----", "-", "pass----word-"];
let app;
try {
  app = await startCdkServer({ root, listen: false, emailVerification: false, createWorkspace: createConsoleWorkspace });
  const workspace = await app.workspaceFor(app.store.adminId);
  workspace.pause();
  const fixtures = passwords.flatMap((password, index) => [
    { email: `with-key-${index}@example.com`, password, secret, mailbox },
    { email: `key-only-${index}@example.com`, password, secret, mailbox: "" },
    { email: `mail-only-${index}@example.com`, password, secret: "", mailbox },
  ]);
  fixtures.push({ email: "password-only@example.com", password: `-${secret}`, secret: "", mailbox: "" });
  const text = fixtures.map(row => [row.email, row.password, ...(row.secret ? [row.secret] : []), ...(row.mailbox ? [row.mailbox] : [])].join("----")).join("\n");
  assert.deepEqual(workspace.planImport("authorization", { text }), fixtures.map(row => row.email));
  const imported = await workspace.applyImport("authorization", { text, phoneBindingEnabled: false });
  assert.equal(imported.data.jobs.length, fixtures.length);
  const exported = await workspace.dispatch("POST", "/api/jobs/export-source", { ids: imported.data.jobs.map(row => row.id) });
  assert.equal(exported.status, 200);
  const actual = exported.body.toString("utf8").replace(/^\uFEFF/, "").trim().split("\n").sort();
  assert.deepEqual(actual, text.split("\n").sort(), "imports must preserve passwords and 2FA exactly, including boundary hyphens");
  assert.ok(workspace.publicJobs().every(row => row.status === "queued"), "parser tests never start a login or mailbox request");

  const legacy = [
    `empty-key@example.com--------${secret}`,
    `extra-empty@example.com----fixture-password--------${secret}`,
    `user---tag@example.com----fixture-password`,
    `${mailbox}|${secret}|fixture-password|unordered@example.com`,
    `spaces@example.com  fixture-password  ${secret}`,
    `mixed-width@example.com---fixture-password----${mailbox}`,
    `base32-password@example.com----ABCDEFGHIJKLMNOP----${mailbox}`,
    `grouped-key@example.com  fixture-password  JBSW  Y3DP  EHPK  3PXP`,
    `MFRGGZDFMZTWQ2LK::fixture-password::colon@example.com`,
    `${mailbox},mail-first@example.com`,
  ];
  assert.equal(workspace.planImport("authorization", { text: legacy.join("\n") }).length, legacy.length);
  const legacyImported = await workspace.applyImport("authorization", { text: legacy.join("\n"), phoneBindingEnabled: false });
  const legacyExport = await workspace.dispatch("POST", "/api/jobs/export-source", { ids: legacyImported.data.jobs.map(row => row.id) });
  assert.deepEqual(legacyExport.body.toString("utf8").replace(/^\uFEFF/, "").trim().split("\n").sort(), [
    `empty-key@example.com--------${secret}`,
    `extra-empty@example.com----fixture-password----${secret}`,
    `user---tag@example.com----fixture-password`,
    `unordered@example.com----fixture-password----${secret}----${mailbox}`,
    `spaces@example.com----fixture-password----${secret}`,
    `mixed-width@example.com----fixture-password----${mailbox}`,
    `base32-password@example.com----ABCDEFGHIJKLMNOP----${mailbox}`,
    `grouped-key@example.com----fixture-password----${secret}`,
    `colon@example.com----fixture-password----MFRGGZDFMZTWQ2LK`,
    `mail-first@example.com----${mailbox}`,
  ].sort());
  for (const line of [
    `first@example.com----second@example.com----${mailbox}`,
    `mixed@example.com----password|${mailbox}|${secret}`,
  ]) assert.throws(() => workspace.planImport("authorization", { text: line }), { status: 400 });
  console.log("Account import hyphen tests passed (leading/trailing hyphens, 2FA, mailbox, exact export and legacy delimiters; no login).");
} finally {
  await app?.close();
  await fs.rm(root, { recursive: true, force: true });
}
