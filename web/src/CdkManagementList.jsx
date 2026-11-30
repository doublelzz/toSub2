import React, { useEffect, useState } from "react";
import { Search } from "lucide-react";
import { MoreActions } from "./WorkspaceUi.jsx";

const statuses = { active: "正常", disabled: "已禁用", merged: "已融合" };
const defaults = () => ({ query: "", binding: "all", status: "active", usage: "all", balance: "all" });
const pageSize = 20;

export default function CdkManagementList({ items, deletedItems, busy, selectionVersion, onDetail, onTopup, onDelete }) {
  const [deleted, setDeleted] = useState(false);
  const [filters, setFilters] = useState(defaults);
  const [selected, setSelected] = useState([]);
  const [page, setPage] = useState(1);
  useEffect(() => { setSelected([]); }, [selectionVersion]);

  function changeFilters(patch) {
    setFilters((current) => ({ ...current, ...patch })); setSelected([]); setPage(1);
  }
  function changeScope() {
    setDeleted(!deleted); setFilters({ ...defaults(), status: deleted ? "active" : "all" }); setSelected([]); setPage(1);
  }

  const keyword = filters.query.trim().toLowerCase();
  const matched = (deleted ? deletedItems : items).filter((item) => {
    if (!`${item.label} ${item.note} ${item.email || ""}`.toLowerCase().includes(keyword)) return false;
    if (filters.binding !== "all" && (filters.binding === "bound") !== Boolean(item.email)) return false;
    if (filters.status !== "all" && item.status !== filters.status) return false;
    if (filters.usage !== "all" && (item.role === "admin" || (filters.usage === "unused" ? item.everConsumed || item.consumed > 0 : !item.everConsumed && item.consumed === 0))) return false;
    if (filters.balance !== "all" && (item.role === "admin" || (filters.balance === "positive" ? item.balance <= 0 : item.balance !== 0))) return false;
    return true;
  });
  const pages = Math.max(1, Math.ceil(matched.length / pageSize));
  const currentPage = Math.min(page, pages);
  const visible = matched.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const selectable = visible.filter((item) => item.role === "user" && !item.deletedAt).map((item) => item.id);
  const selectableKey = selectable.join(",");
  useEffect(() => {
    const available = new Set(selectableKey.split(","));
    setSelected((current) => {
      const next = current.filter((id) => available.has(id));
      return next.length === current.length ? current : next;
    });
  }, [selectableKey]);
  const selectedIds = selected.filter((id) => selectable.includes(id));
  const allSelected = selectable.length > 0 && selectedIds.length === selectable.length;
  function changePage(next) { setPage(next); setSelected([]); }

  return <>
    <div className="cdk-list-scope"><strong>{deleted ? "已删除记录" : "CDK 列表"}</strong><button type="button" className="cdk-link" disabled={busy} onClick={changeScope}>{deleted ? "返回日常记录" : `查看已删除记录（${deletedItems.length}）`}</button></div>
    <div className="cdk-management-filters">
      <label className="cdk-management-search"><Search size={16} /><input aria-label="搜索 CDK" value={filters.query} disabled={busy} onChange={(event) => changeFilters({ query: event.target.value })} placeholder="搜索 CDK 标识、邮箱或备注" /></label>
      <div className="cdk-filter-options">
        <label>邮箱绑定<select aria-label="邮箱绑定" value={filters.binding} disabled={busy} onChange={(event) => changeFilters({ binding: event.target.value })}><option value="all">全部</option><option value="bound">已绑定</option><option value="unbound">未绑定</option></select></label>
        <label>状态<select aria-label="CDK 状态" value={filters.status} disabled={busy} onChange={(event) => changeFilters({ status: event.target.value })}><option value="all">全部</option><option value="active">正常</option><option value="disabled">已禁用</option><option value="merged">已融合</option></select></label>
        <label>使用情况<select aria-label="CDK 使用情况" value={filters.usage} disabled={busy} onChange={(event) => changeFilters({ usage: event.target.value })}><option value="all">全部</option><option value="unused">从未消耗</option><option value="used">已有消耗</option></select></label>
        <label>剩余次数<select aria-label="CDK 剩余次数" value={filters.balance} disabled={busy} onChange={(event) => changeFilters({ balance: event.target.value })}><option value="all">全部</option><option value="positive">大于 0</option><option value="zero">等于 0</option></select></label>
        <button type="button" className="secondary-button" disabled={busy} onClick={() => changeFilters({ ...defaults(), status: deleted ? "all" : "active" })}>重置筛选</button>
      </div>
    </div>
    <div className="table-frame cdk-table-frame cdk-management-frame">
      <div className="list-heading"><span>共匹配 <strong>{matched.length}</strong> 张</span>{!deleted && <div className="cdk-batch-actions"><span>当前页已选 {selectedIds.length} 张</span><button type="button" className="secondary-button cdk-danger-action" disabled={busy || !selectedIds.length} onClick={() => onDelete(selectedIds)}>批量删除</button></div>}</div>
      <table className="cdk-management-table"><thead><tr><th className="cdk-select-column"><input type="checkbox" aria-label="全选当前页普通 CDK" checked={allSelected} ref={(node) => { if (node) node.indeterminate = selectedIds.length > 0 && !allSelected; }} disabled={busy || !selectable.length} onChange={(event) => setSelected(event.target.checked ? selectable : [])} /></th><th>CDK</th><th className="cdk-hide-mobile">备注</th><th className="cdk-number cdk-hide-mobile">已用</th><th className="cdk-number">{deleted ? "删除时剩余" : "可用"}</th><th className="cdk-hide-mobile">状态</th><th>操作</th></tr></thead>
        <tbody>{visible.map((item) => <tr key={item.id}>
          <td className="cdk-select-column">{!deleted && item.role === "user" && <input type="checkbox" aria-label={`选择 ${item.label}${item.note ? ` ${item.note}` : ""}`} checked={selectedIds.includes(item.id)} disabled={busy} onChange={(event) => setSelected(event.target.checked ? [...selectedIds, item.id] : selectedIds.filter((id) => id !== item.id))} />}</td>
          <td><strong className="cdk-code">{item.label}</strong><small>{item.role === "admin" ? "管理员" : item.email ? `已绑定：${item.email.replace(/^(.{1,2})[^@]*@/, "$1***@")}` : <span className="cdk-binding-label">未绑定</span>}</small><small className="cdk-mobile-only">{item.note}{item.status !== "active" ? ` / ${statuses[item.status]}` : ""}</small>{deleted && <small>删除于 {new Date(item.deletedAt).toLocaleString()}</small>}</td>
          <td className="cdk-hide-mobile">{item.note || "—"}</td><td className="cdk-number cdk-hide-mobile">{item.role === "admin" ? "—" : item.consumed}</td><td className="cdk-number">{item.role === "admin" ? "不限" : item.balance}</td><td className="cdk-hide-mobile"><span className={`cdk-state ${item.status}`}>{deleted ? `已删除 / ${statuses[item.status]}` : statuses[item.status]}</span></td>
          <td><div className="cdk-row-actions"><button type="button" disabled={busy} onClick={() => onDetail(item)}>详情</button>{!deleted && item.role === "user" && <MoreActions label="更多"><button type="button" disabled={busy || item.status === "merged"} onClick={() => onTopup(item)}>追加次数</button><button type="button" className="cdk-danger-action" disabled={busy} onClick={() => onDelete([item.id])}>删除 CDK</button></MoreActions>}</div></td>
        </tr>)}{!visible.length && <tr><td colSpan={7} className="cdk-empty">{deleted ? "没有匹配的已删除记录。" : "没有匹配的 CDK，请调整筛选。"}</td></tr>}</tbody>
      </table>
      <div className="cdk-pagination"><span>第 {currentPage} / {pages} 页，每页 {pageSize} 张</span><div><button type="button" className="secondary-button" disabled={busy || currentPage === 1} onClick={() => changePage(currentPage - 1)}>上一页</button><button type="button" className="secondary-button" disabled={busy || currentPage === pages} onClick={() => changePage(currentPage + 1)}>下一页</button></div></div>
    </div>
  </>;
}
