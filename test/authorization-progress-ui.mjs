import assert from "node:assert/strict";
import fs from "node:fs/promises";
import React, { act, useEffect, useState } from "react";
import * as icons from "lucide-react";
import { JSDOM } from "jsdom";
import { transformWithEsbuild } from "vite";
import { publicAuthorizationProgress } from "../src/authorization-progress.mjs";

const source = await fs.readFile(new URL("../web/src/main.jsx", import.meta.url), "utf8");
const rowSource = source.slice(source.indexOf("function JobRow("), source.indexOf("function StatusBadge("));
const compiled = await transformWithEsbuild(rowSource, "JobRow.jsx", { loader: "jsx", jsx: "transform" });
const usedIcons = Object.fromEntries([...rowSource.matchAll(/<([A-Z]\w*)/g)].map(match => match[1]).filter(name => icons[name]).map(name => [name, icons[name]]));
const noop = () => null;
const calls = [];
const bindings = { React, useState, useEffect, ...usedIcons,
  getInputConfig: status => status === "email_otp" ? { action: "email_otp", placeholder: "邮箱验证码", submitLabel: "提交验证码" } : null,
  QuotaInfo: noop, SubscriptionInfo: noop, SmsSummary: noop, StatusBadge: noop, LoginMethodBadge: noop, MoreActions: ({ children }) => children,
  formatInsightDate: String, formatDateTime: String, shortId: String, operationLabel: String, extractResponseMessage: String,
  apiFetch: async (_token, route, options) => { calls.push({ route, options }); return { logs: "synthetic administrator protocol output" }; },
};
const JobRow = new Function(...Object.keys(bindings), `${compiled.code};return JobRow;`)(...Object.values(bindings));
const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
globalThis.window = dom.window; globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
const container = document.getElementById("root"); const root = createRoot(container);
const job = { id: "steps-fixture", email: "steps@fixture.invalid", status: "email_otp", prompt: "HTTP 400 private upstream output", lastError: "synthetic private diagnostics",
  authorizationProgress: { version: 1, phase: "authorize", done: ["login", "insights"], attempt: 1 } };
job.authorizationProgress = publicAuthorizationProgress(job);
const props = { job, token: "synthetic", detail: true, smsProvider: {}, onError() {}, onToggleLogs() {} };
const render = extra => act(async () => { root.render(React.createElement(JobRow, { ...props, ...extra })); });
try {
  await render();
  assert.equal(container.querySelectorAll(".authorization-step").length, 4);
  assert.equal(container.querySelector(".authorization-step[aria-current='step'] input")?.getAttribute("aria-label"), "邮箱验证码", "input belongs to the current step");
  assert.equal(container.textContent.includes("private"), false);
  assert.equal(container.textContent.includes("执行日志"), false);
  assert.equal(calls.length, 0, "ordinary details never mount a log fetch or poller");
  const field = container.querySelector("input");
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(field, "123456");
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => container.querySelector('button[title="提交验证码"]').click());
  assert.equal(calls.at(-1).route, "/api/jobs/steps-fixture/input");
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), { action: "email_otp", value: "123456" });
  await render({ showExecutionLogs: true });
  assert.equal(container.querySelector(".authorization-steps"), null);
  assert.ok(container.textContent.includes("执行日志"));
  assert.ok(container.textContent.includes("synthetic administrator protocol output"));
  assert.ok(calls.some(call => call.route.endsWith("/logs")));
  await render({ job: { id: "legacy", email: "legacy@fixture.invalid", status: "canceled" } });
  assert.equal(container.querySelectorAll(".authorization-step").length, 1);
  assert.match(container.querySelector(".authorization-steps").textContent, /已取消/);
  const expired = { id: "expired", email: "expired@fixture.invalid", status: "reauth_required", lastError: "账号登录失效，需要重新登录后操作" };
  expired.authorizationProgress = publicAuthorizationProgress(expired);
  await render({ job: expired });
  assert.equal(container.querySelector(".row-error")?.textContent, "账号登录失效，需要重新登录后操作");
  assert.equal(container.textContent.includes("本次操作未完成，请重试"), false);
  assert.equal(container.querySelector(".inline-input"), null);
  console.log("Authorization progress UI passed (ordinary log suppression, inline verification, administrator logs and legacy state).");
} finally { await act(() => root.unmount()); dom.window.close(); }
