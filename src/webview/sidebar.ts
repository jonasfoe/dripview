import {
  getColumnTypeFamily,
  type DiffTableOption,
  type SchemaTable,
} from "../shared/types";
import type { HostBridge } from "./bridge";
import { formatNumber, type UiChrome, type WebviewElements } from "./dom";
import {
  NARROW_SIDEBAR_BREAKPOINT,
  clearHighlightTarget,
  computeResponsiveSidebarState,
  getActiveTable,
  getContextTable,
  type ViewerState,
} from "./state";

export interface SidebarController {
  renderSchemaTree(): void;
  syncSidebarActiveState(): void;
  syncExpandedForActiveTable(activeTable: string | null): boolean;
  setSidebarCollapsed(collapsed: boolean, opts?: { manual?: boolean }): void;
}

export function createSidebarController(deps: {
  state: ViewerState;
  els: WebviewElements;
  bridge: HostBridge;
  ui: UiChrome;
  onSelectTable: (table: string) => void;
  onSelectColumn: (table: string, colName: string) => void;
  onOpenTableDiff: (tableName: string) => void;
  onShowColumnContextMenu: (
    pos: { x: number; y: number },
    colName: string,
    colIdx?: number,
    tableName?: string
  ) => void;
  onCollapsedChanged?: (collapsed: boolean) => void;
}): SidebarController {
  const {
    state,
    els,
    bridge,
    ui,
    onSelectTable,
    onSelectColumn,
    onOpenTableDiff,
    onShowColumnContextMenu,
    onCollapsedChanged,
  } = deps;

  function applySidebarDom(collapsed: boolean): void {
    state.sidebarCollapsed = collapsed;
    els.sidebar.style.display = collapsed ? "none" : "flex";
    els.sidebarResizer.style.display = collapsed ? "none" : "block";
    els.sidebarExpandBtn.style.display = collapsed ? "flex" : "none";
    onCollapsedChanged?.(collapsed);
  }

  function setSidebarCollapsed(
    collapsed: boolean,
    opts?: { manual?: boolean }
  ): void {
    applySidebarDom(collapsed);
    if (opts?.manual) {
      state.sidebarAutoCollapsed = false;
      state.sidebarExpandedWhileNarrow =
        !collapsed &&
        window.innerWidth > 0 &&
        window.innerWidth < NARROW_SIDEBAR_BREAKPOINT;
    }
  }

  function syncResponsiveSidebar(viewportWidth = window.innerWidth): void {
    const next = computeResponsiveSidebarState(
      {
        collapsed: state.sidebarCollapsed,
        autoCollapsed: state.sidebarAutoCollapsed,
        expandedWhileNarrow: state.sidebarExpandedWhileNarrow,
      },
      viewportWidth
    );
    state.sidebarAutoCollapsed = next.autoCollapsed;
    state.sidebarExpandedWhileNarrow = next.expandedWhileNarrow;
    if (next.collapsed !== state.sidebarCollapsed) {
      applySidebarDom(next.collapsed);
    }
  }

  function showTableContextMenu(e: MouseEvent, tableName: string): void {
    ui.closeContextMenu();
    const menu = document.createElement("div");
    menu.className = "context-menu";

    ui.addContextMenuItem(menu, "Describe", () => {
      state.pendingTable = null;
      state.isLoadingResult = true;
      clearHighlightTarget(state);
      ui.showLoading();
      ui.clearError();
      bridge.postMessage({ type: "describeTable", table: tableName });
    });

    ui.addContextMenuItem(menu, "Profile", () => {
      state.pendingTable = null;
      state.isLoadingResult = true;
      clearHighlightTarget(state);
      ui.showLoading();
      ui.clearError();
      bridge.postMessage({ type: "summarize", table: tableName });
    });

    if (
      state.engineState.engineKind === "duckdb" &&
      state.schemaTables.length > 1
    ) {
      ui.addContextMenuSeparator(menu);
      const activeTable = getActiveTable(state.source);
      if (activeTable && activeTable !== tableName) {
        ui.addContextMenuItem(
          menu,
          `Compare with ${activeTable}`,
          () => {
            ui.showLoading();
            ui.clearError();
            bridge.postMessage({
              type: "compareTables",
              leftTable: tableName,
              rightTable: activeTable,
            });
          },
          `Compare "${tableName}" against "${activeTable}" with DuckDB`
        );
      }
      ui.addContextMenuItem(
        menu,
        "Compare with table…",
        () => {
          bridge.postMessage({
            type: "promptCompareTable",
            table: tableName,
          });
        },
        `Choose another table or attached file to compare against "${tableName}"`
      );
    }

    ui.mountContextMenu(menu, { x: e.clientX, y: e.clientY }, false);
  }

  function findDiffTableForSchemaEntry(
    t: SchemaTable
  ): DiffTableOption | undefined {
    const diffTables = state.diff.tables;
    if (diffTables.length === 0) return undefined;
    if (!t.catalog) {
      return diffTables.find(
        (dt) => dt.name === t.name && dt.status !== "removed"
      );
    }
    if (t.catalog.startsWith("git_base")) {
      return diffTables.find(
        (dt) =>
          dt.status === "removed" &&
          (t.tableName === dt.name || t.name.endsWith("." + dt.name))
      );
    }
    return undefined;
  }

  function createSchemaTableItem(
    t: SchemaTable,
    displayLabel: string,
    filterNeedle?: string
  ): HTMLLIElement {
    const li = document.createElement("li");
    li.className = "tree-item";

    const activeTable = state.pendingTable ?? getActiveTable(state.source);
    const contextTable = state.pendingTable
      ? null
      : getContextTable(state.source);
    const isActive = activeTable === t.name;
    const isContextActive = !activeTable && contextTable === t.name;

    const row = document.createElement("div");
    row.className =
      "tree-table" +
      (isActive ? " active" : isContextActive ? " context-active" : "");
    row.setAttribute("data-table", t.name);
    if (isContextActive) {
      row.title = `Showing query results from ${t.name} — click to browse full table`;
    }

    const matchingCols = filterNeedle
      ? t.columns.filter((c) => c.name.toLowerCase().includes(filterNeedle))
      : t.columns;
    const tableMatches = filterNeedle
      ? t.name.toLowerCase().includes(filterNeedle) ||
        (t.catalog?.toLowerCase().includes(filterNeedle) ?? false) ||
        (t.schema?.toLowerCase().includes(filterNeedle) ?? false)
      : true;
    const isExpanded =
      state.expandedTables.has(t.name) ||
      Boolean(filterNeedle && !tableMatches && matchingCols.length > 0);

    const toggle = document.createElement("span");
    toggle.className = "tree-toggle" + (isExpanded ? " expanded" : "");
    toggle.textContent = "▶";
    toggle.addEventListener("click", (e) => {
      e.stopPropagation();
      if (t.name === state.autoExpandedTable) {
        state.autoExpandedTable = null;
      }
      if (state.expandedTables.has(t.name)) {
        state.expandedTables.delete(t.name);
      } else {
        state.expandedTables.add(t.name);
      }
      renderSchemaTree();
    });

    const name = document.createElement("span");
    name.className = "tree-table-name";
    name.textContent = displayLabel;
    name.title = t.name;

    const badge = document.createElement("span");
    badge.className = "table-badge";
    if (t.rowCount < 0) {
      badge.textContent = "";
      badge.title = "Row count loads when opened";
    } else if (t.rowCountEstimated) {
      badge.textContent = `~${formatNumber(t.rowCount)}`;
      badge.title = `~${t.rowCount.toLocaleString()} rows (estimated)`;
    } else {
      badge.textContent = formatNumber(t.rowCount);
      badge.title = t.rowCount.toLocaleString() + " rows";
    }

    row.appendChild(toggle);
    row.appendChild(name);

    const diffOpt = findDiffTableForSchemaEntry(t);
    if (
      diffOpt &&
      ((diffOpt.changeCount ?? 0) > 0 ||
        diffOpt.hasSchemaChanges ||
        diffOpt.status !== "both")
    ) {
      const diffBadge = document.createElement("button");
      diffBadge.type = "button";
      diffBadge.dataset.diffTable = diffOpt.name;
      const isDiffActive =
        state.activeView === "diff" &&
        state.diff.pageState?.activeTable === diffOpt.name;
      let variantClass = "table-diff-badge-changed";
      let badgeText = "Δ";
      let badgeTitle = "Schema changed — click to view diff";
      if (diffOpt.status === "added") {
        variantClass = "table-diff-badge-added";
        badgeText =
          diffOpt.changeCount !== undefined
            ? `+${formatNumber(diffOpt.changeCount)}`
            : "+new";
        badgeTitle = `Added table (${diffOpt.changeCount?.toLocaleString() ?? "?"} rows) — click to view diff`;
      } else if (diffOpt.status === "removed") {
        variantClass = "table-diff-badge-removed";
        badgeText =
          diffOpt.changeCount !== undefined
            ? `-${formatNumber(diffOpt.changeCount)}`
            : "-del";
        badgeTitle = `Removed table (${diffOpt.changeCount?.toLocaleString() ?? "?"} rows) — click to view diff`;
      } else if ((diffOpt.changeCount ?? 0) > 0) {
        badgeText = `Δ${formatNumber(diffOpt.changeCount!)}`;
        badgeTitle = `${diffOpt.changeCount!.toLocaleString()} changed row(s) — click to view diff`;
      }
      diffBadge.className =
        `table-diff-badge ${variantClass}` + (isDiffActive ? " is-active" : "");
      diffBadge.textContent = badgeText;
      diffBadge.title = badgeTitle;
      diffBadge.addEventListener("click", (e) => {
        e.stopPropagation();
        onOpenTableDiff(diffOpt.name);
      });
      row.appendChild(diffBadge);
    }

    row.appendChild(badge);
    row.addEventListener("click", () => onSelectTable(t.name));
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      showTableContextMenu(e as MouseEvent, t.name);
    });
    li.appendChild(row);

    if (isExpanded) {
      const colsToShow =
        filterNeedle && !tableMatches && matchingCols.length > 0
          ? matchingCols
          : t.columns;
      const colList = document.createElement("ul");
      colList.className = "tree-columns";
      if (colsToShow.length === 0) {
        const emptyItem = document.createElement("li");
        if (t.rowCount === 0) {
          emptyItem.className = "tree-column-empty";
          emptyItem.textContent = "Empty table";
        } else {
          emptyItem.className = "tree-column-empty clickable";
          emptyItem.textContent = "Open table to load columns";
          emptyItem.title = `Click to open "${t.name}" and load columns`;
          emptyItem.addEventListener("click", (e) => {
            e.stopPropagation();
            onSelectTable(t.name);
          });
        }
        colList.appendChild(emptyItem);
      }
      colsToShow.forEach((col) => {
        const colItem = document.createElement("li");
        colItem.className = "tree-column";
        colItem.title = `Click to highlight "${col.name}" in grid · Right-click for actions`;
        colItem.addEventListener("click", (e) => {
          e.stopPropagation();
          onSelectColumn(t.name, col.name);
        });

        const colName = document.createElement("span");
        colName.className = "tree-col-name";
        colName.textContent = col.name;

        colItem.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const me = e as MouseEvent;
          onShowColumnContextMenu(
            { x: me.clientX, y: me.clientY },
            col.name,
            undefined,
            t.name
          );
        });

        const typeFamily = getColumnTypeFamily(col.type);
        const colType = document.createElement("span");
        colType.className = `tree-col-type col-type-${typeFamily}`;
        if (t.columnsEstimated) {
          colType.title =
            "Estimated from sheet XML — open sheet for exact types";
        }
        const colDot = document.createElement("span");
        colDot.className = "col-type-dot";
        colDot.setAttribute("aria-hidden", "true");
        colType.appendChild(colDot);
        colType.appendChild(document.createTextNode(col.type.toLowerCase()));

        colItem.appendChild(colName);
        colItem.appendChild(colType);
        colList.appendChild(colItem);
      });
      li.appendChild(colList);
    }

    return li;
  }

  function getVisibleSchemaTables(): SchemaTable[] {
    const needle = state.schemaFilterText.trim().toLowerCase();
    return needle
      ? state.schemaTables.filter(
          (t) =>
            t.name.toLowerCase().includes(needle) ||
            (t.catalog?.toLowerCase().includes(needle) ?? false) ||
            (t.schema?.toLowerCase().includes(needle) ?? false) ||
            t.columns.some((c) => c.name.toLowerCase().includes(needle))
        )
      : state.schemaTables;
  }

  function syncToggleAllButton(visibleTables: readonly SchemaTable[]): void {
    const btn = els.schemaToggleAllBtn;
    if (!btn) return;
    if (state.schemaTables.length === 0) {
      btn.style.display = "none";
      return;
    }
    btn.style.display = "";
    btn.disabled = visibleTables.length === 0;
    const anyExpanded = visibleTables.some((t) =>
      state.expandedTables.has(t.name)
    );
    const label = anyExpanded ? "Collapse all tables" : "Expand all tables";
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.innerHTML = anyExpanded
      ? `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 20 5-5 5 5"/><path d="m7 4 5 5 5-5"/></svg>`
      : `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/></svg>`;
  }

  function renderSchemaTree(): void {
    els.tableList.innerHTML = "";
    if (state.schemaTables.length === 0) {
      syncToggleAllButton([]);
      const li = document.createElement("li");
      li.className = "table-empty";
      li.textContent = "No tables found";
      els.tableList.appendChild(li);
      return;
    }

    const needle = state.schemaFilterText.trim().toLowerCase();
    const filteredTables = getVisibleSchemaTables();
    syncToggleAllButton(filteredTables);

    if (filteredTables.length === 0) {
      const li = document.createElement("li");
      li.className = "table-empty";
      li.textContent = "No matching tables or columns";
      els.tableList.appendChild(li);
      return;
    }

    const hasGroups = filteredTables.some((t) =>
      Boolean(t.catalog || (t.schema && t.schema !== "main"))
    );
    if (!hasGroups) {
      filteredTables.forEach((t) => {
        els.tableList.appendChild(
          createSchemaTableItem(t, t.name, needle || undefined)
        );
      });
      return;
    }

    const groups = new Map<string, SchemaTable[]>();
    for (const t of filteredTables) {
      const groupName =
        t.catalog === "temp"
          ? "attached"
          : t.catalog
            ? t.schema && t.schema !== "main"
              ? `${t.catalog}.${t.schema}`
              : t.catalog
            : t.schema ?? "main";
      if (!groups.has(groupName)) groups.set(groupName, []);
      groups.get(groupName)!.push(t);
    }

    for (const [groupName, tables] of groups) {
      const header = document.createElement("li");
      header.className = "tree-schema-header";
      header.textContent = groupName;
      header.title = `Schema: ${groupName}`;
      els.tableList.appendChild(header);
      for (const t of tables) {
        els.tableList.appendChild(
          createSchemaTableItem(t, t.tableName ?? t.name, needle || undefined)
        );
      }
    }
  }

  function syncSidebarActiveState(): void {
    const activeTable =
      state.activeView === "diagram"
        ? state.diagram.selectedTable
        : (state.pendingTable ?? getActiveTable(state.source));
    const contextTable =
      state.activeView === "diagram" || state.pendingTable
        ? null
        : getContextTable(state.source);
    let sidebarTargetEl: Element | null = null;
    document.querySelectorAll(".tree-table").forEach((el) => {
      const tName = el.getAttribute("data-table");
      const isActive = Boolean(activeTable && tName === activeTable);
      const isContextActive = Boolean(
        !activeTable && contextTable && tName === contextTable
      );
      el.classList.toggle("active", isActive);
      el.classList.toggle("context-active", isContextActive);
      if (el instanceof HTMLElement) {
        if (isContextActive && tName) {
          el.title = `Showing query results from ${tName} — click to browse full table`;
        } else {
          el.removeAttribute("title");
        }
      }
      if (isActive || isContextActive) {
        sidebarTargetEl = el;
      }
    });
    if (sidebarTargetEl) {
      (sidebarTargetEl as HTMLElement).scrollIntoView({ block: "nearest" });
    }
    const activeDiffTable =
      state.activeView === "diff" ? state.diff.pageState?.activeTable : undefined;
    document.querySelectorAll<HTMLElement>(".table-diff-badge").forEach((el) => {
      const target = el.dataset.diffTable;
      el.classList.toggle(
        "is-active",
        Boolean(activeDiffTable && target === activeDiffTable)
      );
    });
  }

  els.sidebarCollapseBtn.addEventListener("click", () =>
    setSidebarCollapsed(true, { manual: true })
  );
  els.sidebarExpandBtn.addEventListener("click", () =>
    setSidebarCollapsed(false, { manual: true })
  );
  els.companionSidebarExpandBtn?.addEventListener("click", () =>
    setSidebarCollapsed(false, { manual: true })
  );

  syncResponsiveSidebar();
  window.addEventListener("resize", () => syncResponsiveSidebar());
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => syncResponsiveSidebar());
    ro.observe(document.documentElement);
  }

  els.sidebarResizer.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = els.sidebar.offsetWidth;
    els.sidebarResizer.classList.add("active");

    function onMove(ev: MouseEvent): void {
      const newWidth = Math.max(
        150,
        Math.min(480, startWidth + (ev.clientX - startX))
      );
      els.sidebar.style.width = `${newWidth}px`;
    }
    function onUp(): void {
      els.sidebarResizer.classList.remove("active");
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    }
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });

  els.sidebarResizer.addEventListener("dblclick", () => {
    els.sidebar.style.width = "240px";
  });

  els.schemaFilterInput.addEventListener("input", () => {
    state.schemaFilterText = els.schemaFilterInput.value;
    renderSchemaTree();
  });

  els.schemaToggleAllBtn?.addEventListener("click", () => {
    const visibleTables = getVisibleSchemaTables();
    if (visibleTables.length === 0) return;
    state.autoExpandedTable = null;
    const anyExpanded = visibleTables.some((t) =>
      state.expandedTables.has(t.name)
    );
    if (anyExpanded) {
      for (const t of visibleTables) {
        state.expandedTables.delete(t.name);
      }
    } else {
      for (const t of visibleTables) {
        state.expandedTables.add(t.name);
      }
    }
    renderSchemaTree();
  });

  function syncExpandedForActiveTable(activeTable: string | null): boolean {
    if (!activeTable || activeTable === state.lastActiveTable) {
      return false;
    }
    if (!state.schemaTables.some((t) => t.name === activeTable)) {
      return false;
    }
    state.lastActiveTable = activeTable;
    if (
      state.autoExpandedTable &&
      state.autoExpandedTable !== activeTable
    ) {
      state.expandedTables.delete(state.autoExpandedTable);
    }
    if (!state.expandedTables.has(activeTable)) {
      state.expandedTables.add(activeTable);
      state.autoExpandedTable = activeTable;
    } else {
      // User already expanded this table manually; preserve it when switching away.
      state.autoExpandedTable = null;
    }
    renderSchemaTree();
    return true;
  }

  els.attachFileBtn.addEventListener("click", () => {
    bridge.postMessage({ type: "requestAttachFile" });
  });

  return {
    renderSchemaTree,
    syncSidebarActiveState,
    syncExpandedForActiveTable,
    setSidebarCollapsed,
  };
}
