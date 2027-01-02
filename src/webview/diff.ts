import type {
  DiffColumnInfo,
  DiffResultMsg,
  SnapshotSavedMsg,
} from "../shared/types";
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
  onDiffTablesUpdated?: () => void;
  onViewChanged?: (view: "diff") => void;
  onCompareClick?: () => boolean;
}): DiffController {
  const {
    state,
    els,
    bridge,
    ui,
    onRenderPagination,
    onDiffTablesUpdated,
    onViewChanged,
    onCompareClick,
  } = deps;
  let activeDocClickHandler: ((ev: MouseEvent) => void) | null = null;
  let activeDocClickTimer: ReturnType<typeof setTimeout> | null = null;

  function takeSnapshot(): void {
    if (state.activeView !== "table") return;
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
    if (state.activeView !== "table" || !state.diff.hasSnapshot) return;
    ui.showLoading();
    bridge.postMessage({
      type: "compareSnapshot",
      resultId: getResultId(state.source) ?? undefined,
      onlyChanges: state.diff.pageState?.onlyChanges ?? false,
      keyColumns: state.diff.pageState?.keyColumns,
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

  function closeKeyPopover(): void {
    if (activeDocClickTimer !== null) {
      clearTimeout(activeDocClickTimer);
      activeDocClickTimer = null;
    }
    if (activeDocClickHandler) {
      document.removeEventListener("click", activeDocClickHandler);
      activeDocClickHandler = null;
    }
    document.querySelectorAll(".diff-key-popover").forEach((el) => el.remove());
  }

  function openKeyPopover(
    anchor: HTMLElement,
    sharedColumns: string[],
    currentKeys: string[],
    autoKeys: string[],
    onApply: (nextKeys: string[]) => void
  ): void {
    closeKeyPopover();
    const pop = document.createElement("div");
    pop.className = "diff-key-popover";
    pop.addEventListener("click", (e) => e.stopPropagation());

    const title = document.createElement("div");
    title.className = "diff-key-popover-title";
    title.textContent = "Row matching mode";
    pop.appendChild(title);

    const posBtn = document.createElement("button");
    posBtn.type = "button";
    posBtn.className =
      "btn btn-secondary btn-sm diff-key-pos-btn" +
      (currentKeys.length === 0 ? " is-selected" : "");
    posBtn.textContent = "Positional (by row index)";
    posBtn.addEventListener("click", () => {
      closeKeyPopover();
      onApply([]);
    });
    pop.appendChild(posBtn);

    if (sharedColumns.length > 0) {
      const sub = document.createElement("div");
      sub.className = "diff-key-popover-sub";
      sub.textContent = "Or match by key column(s):";
      pop.appendChild(sub);

      const list = document.createElement("div");
      list.className = "diff-key-popover-list";
      const selectedSet = new Set(currentKeys);
      const autoSet = new Set(autoKeys);

      for (const colName of sharedColumns) {
        const label = document.createElement("label");
        label.className = "diff-key-option";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.name = "diffKeyColumn";
        cb.value = colName;
        cb.checked = selectedSet.has(colName);
        const span = document.createElement("span");
        span.textContent = colName;
        label.appendChild(cb);
        label.appendChild(span);
        if (autoSet.has(colName)) {
          const autoTag = document.createElement("span");
          autoTag.className = "diff-auto-tag";
          autoTag.textContent = "auto";
          label.appendChild(autoTag);
        }
        list.appendChild(label);
      }
      pop.appendChild(list);

      const footer = document.createElement("div");
      footer.className = "diff-key-popover-footer";
      const applyBtn = document.createElement("button");
      applyBtn.type = "button";
      applyBtn.className = "btn btn-primary btn-sm";
      applyBtn.textContent = "Apply keys";
      applyBtn.addEventListener("click", () => {
        const chosen = Array.from(
          list.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')
        ).map((el) => el.value);
        closeKeyPopover();
        onApply(chosen);
      });
      footer.appendChild(applyBtn);
      pop.appendChild(footer);
    }

    document.body.appendChild(pop);
    const rect = anchor.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const left = Math.max(
      6,
      Math.min(rect.left, window.innerWidth - popRect.width - 8)
    );
    const top = Math.max(
      6,
      Math.min(rect.bottom + 4, window.innerHeight - popRect.height - 8)
    );
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    const onDocClick = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest(".diff-key-popover") || target === anchor) return;
      closeKeyPopover();
    };
    activeDocClickHandler = onDocClick;
    activeDocClickTimer = setTimeout(() => {
      activeDocClickTimer = null;
      if (activeDocClickHandler === onDocClick) {
        document.addEventListener("click", onDocClick);
      }
    }, 0);
  }

  function renderSchemaBarHtml(msg: DiffResultMsg): string {
    const sc = msg.schemaChanges;
    if (!sc) return "";
    const chips: string[] = [];
    for (const name of sc.added) {
      chips.push(
        `<span class="diff-schema-chip diff-schema-chip-added" title="Column added">+${esc(name)}</span>`
      );
    }
    for (const name of sc.removed) {
      chips.push(
        `<span class="diff-schema-chip diff-schema-chip-removed" title="Column removed">-${esc(name)}</span>`
      );
    }
    for (const tc of sc.typeChanged) {
      chips.push(
        `<span class="diff-schema-chip diff-schema-chip-changed" title="Column type changed">~${esc(tc.name)}: ${esc(tc.oldType)} → ${esc(tc.newType)}</span>`
      );
    }
    if (chips.length === 0) return "";
    return `<div class="diff-schema-bar"><span class="diff-schema-label">Schema:</span>${chips.join("")}</div>`;
  }

  function renderDiffResult(msg: DiffResultMsg): void {
    closeKeyPopover();
    const activeKeys = msg.keyColumns ?? [];
    const autoKeys = msg.autoKeyColumns ?? [];
    const sharedColumns =
      msg.sharedColumns ??
      msg.columns
        .filter((c) => c.status !== "added" && c.status !== "removed")
        .map((c) => c.name);

    state.diff.hasDiff = true;
    state.diff.tables = msg.tables ?? [];
    state.diff.pageState = {
      totalRows: msg.totalRows,
      page: msg.page,
      pageSize: msg.pageSize,
      onlyChanges: msg.onlyChanges,
      keyColumns: activeKeys,
      activeTable: msg.activeTable,
    };

    const snapCap = msg.snapshotTruncated ? " capped" : "";
    const currCap = msg.currentTruncated ? " capped" : "";
    const engineBadgeHtml = msg.engine
      ? `<span class="diff-engine-badge" title="${
          msg.engine === "duckdb"
            ? "Full-dataset DuckDB FULL OUTER JOIN diff"
            : "In-memory snapshot diff"
        }">${msg.engine === "duckdb" ? "DuckDB" : "Snapshot"}</span>`
      : "";

    let tableSelectHtml = "";
    if (msg.tables && msg.tables.length > 1) {
      const optsHtml = msg.tables
        .map((t) => {
          let suffix = "";
          if (t.status === "added") {
            suffix =
              t.changeCount !== undefined
                ? ` (+${t.changeCount.toLocaleString()})`
                : " (+)";
          } else if (t.status === "removed") {
            suffix =
              t.changeCount !== undefined
                ? ` (-${t.changeCount.toLocaleString()})`
                : " (-)";
          } else if ((t.changeCount ?? 0) > 0) {
            suffix = ` (Δ ${t.changeCount!.toLocaleString()})`;
          } else if (t.hasSchemaChanges) {
            suffix = " (schema)";
          } else if (t.changeCount === 0) {
            suffix = " (unchanged)";
          }
          const sel = t.name === msg.activeTable ? " selected" : "";
          return `<option value="${esc(t.name)}"${sel}>${esc(t.name + suffix)}</option>`;
        })
        .join("");
      tableSelectHtml = `<select class="diff-select" id="diff-table-select" title="Switch table or sheet in diff">${optsHtml}</select>`;
    }

    const isAutoKey =
      activeKeys.length > 0 &&
      autoKeys.length > 0 &&
      activeKeys.join("\0") === autoKeys.join("\0");
    const keyLabel =
      activeKeys.length === 0
        ? "Match: Positional"
        : `Match: ${activeKeys.join(", ")}`;
    const autoPill = isAutoKey ? ' <span class="diff-auto-tag">auto</span>' : "";
    const keyPickerHtml =
      sharedColumns.length > 0
        ? `<button type="button" class="diff-key-btn" id="diff-key-btn" title="Choose key column(s) or positional row matching">${esc(keyLabel)}${autoPill} ▾</button>`
        : "";
    const dupBadgeHtml = msg.duplicateKeys
      ? `<span class="diff-dup-badge" title="Duplicate key values exist; matched deterministically by per-key occurrence order">dup keys</span>`
      : "";

    els.diffSummary.innerHTML = `
      <div class="diff-summary-row">
        <span class="diff-stat diff-stat-added">${msg.summary.added.toLocaleString()} added</span>
        <span class="diff-stat diff-stat-removed">${msg.summary.removed.toLocaleString()} removed</span>
        <span class="diff-stat diff-stat-changed">${msg.summary.changed.toLocaleString()} changed</span>
        <span class="diff-stat diff-stat-unchanged">${msg.summary.unchanged.toLocaleString()} unchanged</span>
        ${engineBadgeHtml}
        <span class="diff-meta">${esc(msg.snapshotLabel)}${snapCap ? ` (${snapCap.trim()})` : ""} → ${esc(msg.currentLabel)}${currCap ? ` (${currCap.trim()})` : ""}</span>
        ${tableSelectHtml}
        ${keyPickerHtml}
        ${dupBadgeHtml}
        <label class="diff-filter-toggle">
          <input type="checkbox" id="diff-only-changes"${msg.onlyChanges ? " checked" : ""}>
          Only changes
        </label>
      </div>
      ${renderSchemaBarHtml(msg)}
    `;

    const onlyChangesCheckbox = document.getElementById(
      "diff-only-changes"
    ) as HTMLInputElement | null;
    onlyChangesCheckbox?.addEventListener("change", () => {
      if (!state.diff.pageState) return;
      state.diff.pageState.onlyChanges = onlyChangesCheckbox.checked;
      ui.showLoading();
      bridge.postMessage({
        type: "updateDiffOptions",
        page: 0,
        pageSize: state.diff.pageState.pageSize,
        onlyChanges: state.diff.pageState.onlyChanges,
      });
    });

    const tableSelect = document.getElementById(
      "diff-table-select"
    ) as HTMLSelectElement | null;
    tableSelect?.addEventListener("change", () => {
      if (!state.diff.pageState) return;
      ui.showLoading();
      bridge.postMessage({
        type: "updateDiffOptions",
        table: tableSelect.value,
        onlyChanges: state.diff.pageState.onlyChanges,
      });
    });

    const keyBtn = document.getElementById(
      "diff-key-btn"
    ) as HTMLButtonElement | null;
    keyBtn?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (document.querySelector(".diff-key-popover")) {
        closeKeyPopover();
        return;
      }
      openKeyPopover(keyBtn, sharedColumns, activeKeys, autoKeys, (nextKeys) => {
        ui.showLoading();
        bridge.postMessage({
          type: "updateDiffOptions",
          keyColumns: nextKeys,
          onlyChanges: state.diff.pageState?.onlyChanges ?? msg.onlyChanges,
          page: 0,
        });
      });
    });

    const activeKeySet = new Set(activeKeys);
    const colStatuses: (DiffColumnInfo["status"] | undefined)[] = msg.columns.map(
      (c) => c.status
    );

    let html = "<thead><tr>";
    html += '<th class="row-num-header">#</th>';
    html += '<th class="diff-status-col">Status</th>';
    msg.columns.forEach((col) => {
      const colCls =
        col.status === "added"
          ? "diff-col-added"
          : col.status === "removed"
            ? "diff-col-removed"
            : col.status === "type_changed"
              ? "diff-col-type-changed"
              : "";
      const keyBadge = activeKeySet.has(col.name)
        ? '<span class="diff-key-pill" title="Matching key column">KEY</span>'
        : "";
      const statusBadge =
        col.status === "added"
          ? '<span class="diff-col-badge diff-col-badge-added">+</span>'
          : col.status === "removed"
            ? '<span class="diff-col-badge diff-col-badge-removed">-</span>'
            : "";
      const typeLabel =
        col.status === "type_changed" && col.oldType
          ? `${col.oldType} → ${col.type}`
          : col.type;
      html += `<th class="${colCls}">${statusBadge}${esc(col.name)}${keyBadge}<span class="col-type">${esc(typeLabel)}</span></th>`;
    });
    html += "</tr></thead><tbody>";

    if (msg.rows.length === 0) {
      const emptyMsg =
        msg.onlyChanges && msg.summary.unchanged > 0
          ? `No differences found (${msg.summary.unchanged.toLocaleString()} unchanged rows — uncheck "Only changes" to inspect all rows).`
          : "No rows match the current filter.";
      html += `<tr><td colspan="${msg.columns.length + 2}" style="padding:20px;color:var(--vscode-descriptionForeground);font-style:italic">${esc(emptyMsg)}</td></tr>`;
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
          const cStatus = colStatuses[ci];
          const colCellCls =
            cStatus === "added"
              ? "diff-cell-col-added"
              : cStatus === "removed"
                ? "diff-cell-col-removed"
                : activeKeySet.has(msg.columns[ci]?.name ?? "")
                  ? "diff-cell-key"
                  : "";
          if (diffCell) {
            const oldFmt = formatDiffCellHtml(diffCell.oldVal);
            const newFmt = formatDiffCellHtml(diffCell.newVal);
            html += `<td class="diff-cell-changed ${colCellCls}" title="${esc(`${oldFmt.title} → ${newFmt.title}`)}"><span class="diff-old">${oldFmt.html}</span> <span class="diff-arrow">→</span> <span class="diff-new">${newFmt.html}</span></td>`;
          } else {
            const val = dr.cells[ci];
            const fmt = formatDiffCellHtml(val);
            html += `<td${colCellCls ? ` class="${colCellCls}"` : ""}>${fmt.html}</td>`;
          }
        }
        html += "</tr>";
      });
    }
    html += "</tbody>";

    els.diffGrid.innerHTML = html;

    state.activeView = "diff";
    els.emptyState.style.display = "none";
    els.gridWrapper.style.display = "none";
    els.chartPanel.style.display = "none";
    els.diagramPanel.style.display = "none";
    els.diffPanel.style.display = "flex";
    els.diffViewBtn.style.display = "";
    els.tableViewBtn.classList.remove("active");
    els.chartViewBtn.classList.remove("active");
    els.diagramViewBtn.classList.remove("active");
    els.diffViewBtn.classList.add("active");
    els.sparklinesBtn.style.display = "none";
    ui.setViewControlsVisible(true);
    onViewChanged?.("diff");
    onRenderPagination();
    onDiffTablesUpdated?.();
  }

  els.snapshotBtn.addEventListener("click", takeSnapshot);
  els.compareBtn.addEventListener("click", () => {
    if (onCompareClick?.()) return;
    showDiffView();
  });

  return {
    takeSnapshot,
    handleSnapshotSaved,
    showDiffView,
    renderDiffResult,
  };
}
