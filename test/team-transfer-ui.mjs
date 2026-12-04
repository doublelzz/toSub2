import assert from "node:assert/strict";
import fs from "node:fs/promises";
import React, { act, useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as icons from "lucide-react";
import { JSDOM } from "jsdom";
import { transformWithEsbuild } from "vite";

const current = { id: "current", email: "source@example.com", status: "ready", roleLabel: "所有者" };
const other = { id: "target", email: "recipient@example.com", status: "failed", linked: false, roleLabel: "身份待确认" };
const third = { id: "third", email: "third@example.com", status: "ready", linked: false, roleLabel: "身份待确认" };
let team = { id: "second-team", accountId: current.id, email: current.email, name: "Second fixture team", accounts: [current] };
const requests = [], intervals = new Map(); let timerId = 0;
let responseApi;
async function api(route, body) {
  requests.push({ route, body });
  if (route.endsWith("/transfer-accounts")) return { accounts: [current, other, third] };
  if (route === "state") return { rows: [{ kind: "team", id: team.id, accounts: [current] }, { kind: "team", id: "first-team", accounts: [other], transferChain: ["previous@example.com", other.email] }] };
  if (route.endsWith("/transfer-preview")) {
    return { canTransfer: true, current, target: body.targetAccountId === other.id ? other : third, owners: 2 };
  }
  throw new Error(`Unexpected fixture request: ${route}`);
}
const iconNames = ["CalendarDays", "Check", "ChevronLeft", "ChevronRight", "CircleAlert", "Clock3", "LoaderCircle", "Mail", "Plus", "RefreshCw", "Search", "ShieldCheck", "Trash2", "Users", "X", "ChevronDown", "Moon", "MoreHorizontal", "Sun"];
const bindings = { React, act, useCallback, useEffect, useMemo, useRef, useState, useId: React.useId, ...Object.fromEntries(iconNames.map((name) => [name, icons[name]])),
  cdkFetch: async (url, options) => Response.json(await responseApi(url.slice("/api/teams/".length), options.body ? JSON.parse(options.body) : {})),
  setInterval: (callback) => { const id = ++timerId; intervals.set(id, callback); return id; }, clearInterval: (id) => intervals.delete(id) };
async function load(file, exports) {
  const source = (await fs.readFile(new URL(`../web/src/${file}`, import.meta.url), "utf8")).replace(/^import[^\n]+\n/gm, "").replace("export default function", "function").replace(/^export /gm, "");
  const compiled = await transformWithEsbuild(source, file, { loader: "jsx", jsx: "transform" });
  return new Function(...Object.keys(bindings), `${compiled.code};return {${exports}};`)(...Object.values(bindings));
}
Object.assign(bindings, await load("WorkspaceUi.jsx", "Drawer,useDialogFocus"));
const { TeamTransfer, TeamManage, TeamWorkspace } = await load("TeamWorkspace.jsx", "TeamTransfer,TeamManage,TeamWorkspace");
const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
dom.window.HTMLElement.prototype.getClientRects = function () { return this.isConnected ? [{ width: 10, height: 10 }] : []; };
const { createRoot } = await import("react-dom/client"); const root = createRoot(document.getElementById("root"));
const select = () => document.querySelector('[aria-label="选择新的 Team 管理账号"]');
const button = (label) => [...document.querySelectorAll("button")].find((element) => element.textContent.trim() === label);
const render = () => root.render(React.createElement(TeamTransfer, { api, team, onClose: () => {}, onChanged: async () => {} }));
const choose = async (value) => { await act(async () => { select().value = value; select().dispatchEvent(new window.Event("change", { bubbles: true })); }); };
async function poll() { await act(async () => { await Promise.all([...intervals.values()].map((callback) => callback())); }); }
try {
  await act(async () => render());
  assert.ok([...select().options].some((row) => row.value === other.id));
  await choose(other.id); await poll();
  assert.equal(select().value, other.id, "selecting an account that manages another team must not remove it from this selector");
  assert.match(document.body.textContent, /将使用 recipient@example.com/);
  for (let i = 0; i < 3; i++) await poll();
  assert.equal(select().value, other.id);
  team = { ...team, accounts: [{ ...current }] }; await act(async () => render()); await poll();
  assert.equal(select().value, other.id, "parent snapshot refresh must preserve the selection and full candidate list");
  await act(async () => button("检查转让条件").click());
  assert.deepEqual(requests.findLast((entry) => entry.route.endsWith("/transfer-preview")).body, { currentAccountId: current.id, targetAccountId: other.id });
  assert.equal(button("确认转让并移除原账号").disabled, false);
  await choose(third.id);
  assert.equal(button("确认转让并移除原账号").disabled, true, "changing the target invalidates the previous successful preview");
  assert.equal(requests.some((entry) => entry.route.endsWith("/transfer")), false, "selection and checks must not execute a transfer");
  const managementCalls = [], updated = [];
  let managed = { ...team, accountId: other.id, email: other.email, accounts: [other], displayEmail: current.email,
    status: "auth_expired", message: "请重新登录当前管理账号", capabilities: {}, errors: {}, logs: [], membersTotal: 0, pendingInvites: 0, transferChain: [current.email, other.email] };
  const managementApi = async (route, body) => {
    managementCalls.push({ route, body });
    if (route.endsWith("/query")) return { team: managed, items: [], total: 0, page: 1, pages: 1 };
    if (route === "sync") return { queued: 1 };
    if (route.endsWith("/transfer-accounts")) return { accounts: [current, other, third] };
    if (route.endsWith("/transfer-preview")) return { canTransfer: true, current: third, target: other, owners: 2 };
    throw new Error(`Unexpected management request: ${route}`);
  };
  let revision = 1;
  const renderManager = () => root.render(React.createElement(TeamManage, { api: managementApi, selected: { id: team.id, accountId: current.id }, revision,
    onClose: () => {}, onChanged: async () => {}, onUpdate: (account) => updated.push(account), onDelete: () => {} }));
  await act(async () => renderManager());
  assert.equal(document.querySelector('[aria-label="选择团队管理账号"]').value, other.id, "opening a stale team selection follows the server's management account");
  assert.equal(managementCalls[0].body.accountId, undefined, "detail refresh must not pin the former account from an earlier render");
  await act(async () => button("更新登录").click());
  assert.deepEqual(updated.at(-1), { id: other.id, email: other.email });
  await act(async () => button("同步团队").click());
  assert.deepEqual(managementCalls.findLast((entry) => entry.route === "sync").body, { ids: [other.id] });
  managed = { ...managed, accountId: third.id, email: third.email, accounts: [third] }; revision += 1;
  await act(async () => renderManager());
  assert.equal(document.querySelector('[aria-label="选择团队管理账号"]').value, third.id, "a refreshed management binding replaces the open drawer's previous account");
  await act(async () => button("更新登录").click());
  assert.deepEqual(updated.at(-1), { id: third.id, email: third.email });
  await act(async () => button("同步团队").click());
  assert.deepEqual(managementCalls.findLast((entry) => entry.route === "sync").body, { ids: [third.id] });
  const bannedMessage = "You do not have an account because it has been deleted or deactivated.";
  managed = { ...managed, status: "failed", errorCode: "TEAM_ACCOUNT_DEACTIVATED", message: bannedMessage, capabilities: { canChangeRoles: false, canInvite: false } }; revision += 1;
  await act(async () => renderManager());
  assert.match(document.querySelector(".team-attention").textContent, /deleted or deactivated/);
  assert.match(document.querySelector(".team-manage-account-actions").textContent, /账号已停用/);
  assert.equal(button("一键转让").disabled, false, "a banned source account must retain the transfer entry even when cached role capabilities are unavailable");
  await act(async () => button("一键转让").click());
  assert.match(document.querySelector(".team-transfer-dialog").textContent, /被停用或无法登录时/);
  await choose(other.id);
  await act(async () => button("检查转让条件").click());
  assert.equal(button("确认转让并移除原账号").disabled, false, "a verified new owner may transfer a banned source's team");
  assert.deepEqual(managementCalls.findLast((entry) => entry.route.endsWith("/transfer-preview")).body, { currentAccountId: third.id, targetAccountId: other.id });
  responseApi = async (route) => {
    assert.equal(route, "query");
    return { rows: [{ kind: "team", ...managed, accountId: other.id, email: other.email, accountHealth: { state: "alive", checkedAt: "2026-12-04T02:05:00Z" } },
      { kind: "team", ...managed, id: "first-team", accountId: third.id, email: third.email, accountHealth: { state: "banned", checkedAt: "2026-12-04T02:06:00Z" } },
      { kind: "account", id: current.id, accountId: current.id, email: current.email, name: "待识别团队", status: "queued", accountHealth: { state: "unknown", checkedAt: null } }],
      tasks: [], overview: { accounts: 3, teams: 2, active: 0 }, total: 3, page: 1, pages: 1 };
  };
  await act(async () => root.render(React.createElement(TeamWorkspace, { token: "fixture-token" })));
  assert.deepEqual([...document.querySelectorAll(".team-table .team-email")].map((element) => element.textContent), [other.email, third.email, current.email], "each team's main email must display its current manager, even with old display data");
  assert.equal(document.querySelectorAll(".team-transfer-chain").length, 2, "former owners remain visible as transfer history");
  assert.deepEqual([...document.querySelectorAll(".team-table .team-error-message")].map((element) => element.textContent), [bannedMessage, bannedMessage], "the Team list displays each account's concrete failure reason");
  assert.deepEqual([...document.querySelectorAll(".team-status-cell .team-status")].map((element) => element.textContent), ["账号已停用", "账号已停用", "排队中"]);
  const headings = [...document.querySelectorAll(".team-table th")].map((element) => element.textContent);
  assert.equal(headings.indexOf("母号状态"), headings.indexOf("管理账号") + 1);
  const healthCells = [...document.querySelectorAll(".team-account-health")];
  assert.deepEqual(healthCells.map((element) => element.querySelector(".team-status").textContent), ["存活", "已封号", "未检测"]);
  assert.equal(healthCells[0].querySelector("time").dateTime, "2026-12-04T02:05:00Z");
  assert.match(healthCells[0].textContent, /2026\/12\/04 10:05/, "detection times must use Asia/Shanghai");
  assert.match(healthCells[1].textContent, /2026\/12\/04 10:06/);
  assert.match(healthCells[2].textContent, /上次检测：—/);
  assert.ok(healthCells[0].querySelector(".team-status-success")); assert.ok(healthCells[1].querySelector(".team-status-danger"));
  console.log("Team transfer UI passed: stable selection, correct manager/health/time display, banned errors and enabled transfer through another owner");
} finally {
  await act(async () => root.unmount()); dom.window.close();
  for (const name of ["window", "document", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"]) delete globalThis[name];
}
