import type { DiffResultMsg, SnapshotSavedMsg } from "../shared/types";
import type { HostBridge } from "./bridge";
import { esc, type UiChrome, type WebviewElements } from "./dom";
import { getResultId, type ViewerState } from "./state";

export interface DiffController {
  takeSnapshot(): void;
  handleSnapshotSaved(msg: SnapshotSavedMsg): void;
  showDiffView(): void;
  renderDiffResult(msg: DiffResultMsg): void;
}

export function createDiffController(deps: {
  state: ViewerState;
  els: WebviewElements;
  bridge: HostBridge;
  ui: UiChrome;
  onRenderPagination: () => void;
}): DiffController {
  const { state, els, bridge, ui, onRenderPagination } = deps;

  function takeSnapshot(): void {
    const resultId = getResultId(state.source);
    if (!state.columns.length || resultId === null) return;
    bridge.postMessage({ type: "takeSnapshot", resultId });
  }

  function handleSnapshotSaved(msg: SnapshotSavedMsg): void {
    state.diff.hasSnapshot = true;
    els.compareBtn.style.display = "";
    const capNote = msg.truncated ? " (capped)" : "";
    els.compareBtn.title = `Compare current view against snapshot "${msg.label}" (${msg.rowCount.toLocaleString()} rows${capNote})`;
    els.snapshotBtn.textContent = "Saved!";
    setTimeout(() => {
      els.snapshotBtn.textContent = "Snapshot";
    }, 1200);
    ui.showStatusNotice(
      `Snapshot saved (${msg.rowCount.toLocaleString()} rows${capNote})`
    );
  }

  function showDiffView(): void {
    if (!state.diff.hasSnapshot) return;
    ui.showLoading();
    bridge.postMessage({
      type: "compareSnapshot",
      resultId: getResultId(state.source) ?? undefined,
      onlyChanges: state.diff.pageState?.onlyChanges ?? false,
    });
  }

  function formatDiffCellHtml(val: unknown): { html: string; title: string } {
    if (val === null || val === undefined) {
      return { html: '<span class="diff-null">NULL</span>', title: "NULL" };
    }
    const str = String(val);
    if (str === "") {
      return {
        html: '<span class="diff-empty-str">""</span>',
        title: '"" (empty string)',
      };
    }
    return { html: esc(str), title: str };
  }

  function renderDiffResult(msg: DiffResultMsg): void {
    state.diff.pageState = {
      totalRows: msg.totalRows,
      page: msg.page,
      pageSize: msg.pageSize,
      onlyChanges: msg.onlyChanges,
    };

    const snapCap = msg.snapshotTruncated ? " capped" : "";
    const currCap = msg.currentTruncated ? " capped" : "";

    els.diffSummary.innerHTML = `
      <span class="diff-stat diff-stat-added">${msg.summary.added.toLocaleString()} added</span>
      <span class="diff-stat diff-stat-removed">${msg.summary.removed.toLocaleString()} removed</span>
      <span class="diff-stat diff-stat-changed">${msg.summary.changed.toLocaleString()} changed</span>
      <span class="diff-stat diff-stat-unchanged">${msg.summary.unchanged.toLocaleString()} unchanged</span>
      <span class="diff-meta">${esc(msg.snapshotLabel)}${snapCap ? ` (${snapCap.trim()})` : ""} → ${esc(msg.currentLabel)}${currCap ? ` (${currCap.trim()})` : ""}</span>
      <label class="diff-filter-toggle">
        <input type="checkbox" id="diff-only-changes"${msg.onlyChanges ? " checked" : ""}>
        Only changes
      </label>
    `;

    const onlyChangesCheckbox = document.getElementById(
      "diff-only-changes"
    ) as HTMLInputElement | null;
    onlyChangesCheckbox?.addEventListener("change", () => {
      if (!state.diff.pageState) return;
      state.diff.pageState.onlyChanges = onlyChangesCheckbox.checked;
      ui.showLoading();
      bridge.postMessage({
        type: "getDiffPage",
        page: 0,
        pageSize: state.diff.pageState.pageSize,
        onlyChanges: state.diff.pageState.onlyChanges,
      });
    });

    let html = "<thead><tr>";
    html += '<th class="row-num-header">#</th>';
    html += '<th class="diff-status-col">Status</th>';
    msg.columns.forEach((col) => {
      html += `<th>${esc(col.name)}<span class="col-type">${esc(col.type)}</span></th>`;
    });
    html += "</tr></thead><tbody>";

    if (msg.rows.length === 0) {
      html += `<tr><td colspan="${msg.columns.length + 2}" style="padding:20px;color:var(--vscode-descriptionForeground);font-style:italic">No rows match the current filter.</td></tr>`;
    } else {
      msg.rows.forEach((dr) => {
        html += `<tr class="diff-row-${dr.status}">`;
        html += `<td class="row-num">${dr.rowIndex + 1}</td>`;
        const statusLabel = dr.status === "unchanged" ? "—" : dr.status;
        html += `<td class="diff-status-cell">${statusLabel}</td>`;
        const changedMap = new Map<
          number,
          { oldVal: unknown; newVal: unknown }
        >();
        dr.changedCells?.forEach((cc) =>
          changedMap.set(cc.col, { oldVal: cc.oldVal, newVal: cc.newVal })
        );
        const totalCols = Math.max(msg.columns.length, dr.cells.length);
        for (let ci = 0; ci < totalCols; ci++) {
          const diffCell = changedMap.get(ci);
          if (diffCell) {
            const oldFmt = formatDiffCellHtml(diffCell.oldVal);
            const newFmt = formatDiffCellHtml(diffCell.newVal);
            html += `<td class="diff-cell-changed" title="${esc(`${oldFmt.title} → ${newFmt.title}`)}"><span class="diff-old">${oldFmt.html}</span> <span class="diff-arrow">→</span> <span class="diff-new">${newFmt.html}</span></td>`;
          } else {
            const val = dr.cells[ci];
            const fmt = formatDiffCellHtml(val);
            html += `<td>${fmt.html}</td>`;
          }
        }
        html += "</tr>";
      });
    }
    html += "</tbody>";

    els.diffGrid.innerHTML = html;

    state.activeView = "diff";
    els.gridWrapper.style.display = "none";
    els.chartPanel.style.display = "none";
    els.diffPanel.style.display = "flex";
    els.tableViewBtn.classList.remove("active");
    els.chartViewBtn.classList.remove("active");
    ui.setViewControlsVisible(true);
    onRenderPagination();
  }

  els.snapshotBtn.addEventListener("click", takeSnapshot);
  els.compareBtn.addEventListener("click", showDiffView);

  return {
    takeSnapshot,
    handleSnapshotSaved,
    showDiffView,
    renderDiffResult,
  };
}
