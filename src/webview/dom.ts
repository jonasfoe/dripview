import type { ViewerState } from "./state";

export interface WebviewElements {
  tableList: HTMLElement;
  queryBar: HTMLElement | null;
  companionBar: HTMLElement | null;
  companionSidebarExpandBtn: HTMLButtonElement | null;
  companionSourceName: HTMLElement | null;
  companionTargetLabel: HTMLElement | null;
  companionRwBadge: HTMLElement | null;
  companionMultiBadge: HTMLElement | null;
  companionExpandBtn: HTMLButtonElement | null;
  companionDetachBtn: HTMLButtonElement | null;
  queryEditorEl: HTMLElement;
  runBtn: HTMLElement;
  askAiBtn: HTMLButtonElement;
  csvBtn: HTMLButtonElement;
  jsonBtn: HTMLButtonElement;
  historyBtn: HTMLElement;
  moreBtn: HTMLElement;
  actionsDropdown: HTMLElement;
  profileBtn: HTMLButtonElement;
  exportCsvBtn: HTMLButtonElement;
  exportParquetBtn: HTMLButtonElement;
  exportJsonBtn: HTMLButtonElement;
  refreshBtn: HTMLElement;
  schemaToggleAllBtn: HTMLButtonElement | null;
  statusBar: HTMLElement;
  datasetBadge: HTMLElement;
  snapshotSelect: HTMLSelectElement;
  engineModeBtn: HTMLButtonElement;
  emptyState: HTMLElement;
  emptyStateTitle: HTMLElement | null;
  emptyStateHint: HTMLElement | null;
  emptyStateActions: HTMLElement | null;
  emptyAttachBtn: HTMLElement | null;
  gridWrapper: HTMLElement;
  gridContainer: HTMLElement;
  dataGrid: HTMLElement;
  errorBanner: HTMLElement;
  errorBannerText: HTMLElement;
  errorBannerClose: HTMLElement;
  pagination: HTMLElement;
  loading: HTMLElement;
  cancelQueryBtn: HTMLButtonElement;
  cellPreview: HTMLElement;
  cellPreviewTitle: HTMLElement;
  cellPreviewBadge: HTMLElement;
  cellPreviewMedia: HTMLElement;
  cellPreviewBody: HTMLElement;
  cellPreviewSearchBtn: HTMLButtonElement;
  cellPreviewDownloadBtn: HTMLButtonElement;
  cellPreviewCopyBtn: HTMLElement;
  cellPreviewCloseBtn: HTMLElement;
  historyDropdown: HTMLElement;
  sidebar: HTMLElement;
  sidebarResizer: HTMLElement;
  sidebarCollapseBtn: HTMLElement;
  sidebarExpandBtn: HTMLElement;
  schemaFilterInput: HTMLInputElement;
  queryEditorWrapper: HTMLElement;
  editorResetBtn: HTMLButtonElement;
  queryResizer: HTMLElement;
  filterBar: HTMLElement;
  filterChips: HTMLElement;
  filterClearBtn: HTMLButtonElement;
  filterEditSqlBtn: HTMLButtonElement;
  attachFileBtn: HTMLElement;
  viewToggleLeft: HTMLElement;
  viewToggleRight: HTMLElement;
  tableViewBtn: HTMLElement;
  chartViewBtn: HTMLButtonElement;
  diagramViewBtn: HTMLButtonElement;
  diffViewBtn: HTMLElement;
  gitUnifiedDiffBtn: HTMLButtonElement;
  sparklinesBtn: HTMLButtonElement;
  pinResultBtn: HTMLButtonElement | null;
  snapshotBtn: HTMLButtonElement;
  compareBtn: HTMLButtonElement;
  resultTabsBar: HTMLElement | null;
  statusResultCard: HTMLElement | null;
  chartPanel: HTMLElement;
  chartTypeSelect: HTMLSelectElement;
  chartXColSelect: HTMLSelectElement;
  chartSwapBtn: HTMLButtonElement;
  chartYGroup: HTMLElement;
  chartYColSelect: HTMLSelectElement;
  chartAggGroup: HTMLElement;
  chartAggSelect: HTMLSelectElement;
  chartGroupGroup: HTMLElement;
  chartGroupColSelect: HTMLSelectElement;
  chartSortGroup: HTMLElement;
  chartSortSelect: HTMLSelectElement;
  chartBinsGroup: HTMLElement;
  chartBinsSelect: HTMLSelectElement;
  chartDateGranGroup: HTMLElement;
  chartDateGranSelect: HTMLSelectElement;
  chartEditSqlBtn: HTMLButtonElement;
  chartExportSvgBtn: HTMLButtonElement;
  chartCanvas: HTMLElement;
  diagramPanel: HTMLElement;
  diagramFilterInput: HTMLInputElement;
  diagramDirectionSelect: HTMLSelectElement;
  diagramSchemaGroup: HTMLElement;
  diagramSchemaSelect: HTMLSelectElement;
  diagramKeysOnlyBtn: HTMLButtonElement;
  diagramViewsBtn: HTMLButtonElement;
  diagramInferredBtn: HTMLButtonElement;
  diagramIsolateBtn: HTMLButtonElement;
  diagramZoomOutBtn: HTMLButtonElement;
  diagramZoomLabel: HTMLElement;
  diagramZoomInBtn: HTMLButtonElement;
  diagramFitBtn: HTMLButtonElement;
  diagramResetLayoutBtn: HTMLButtonElement;
  diagramExportSvgBtn: HTMLButtonElement;
  diagramViewport: HTMLElement;
  diagramStage: HTMLElement;
  diagramEdgesSvg: SVGSVGElement;
  diagramNodesLayer: HTMLElement;
  diagramStatus: HTMLElement;
  diagramTooltip: HTMLElement;
  diffPanel: HTMLElement;
  diffSummary: HTMLElement;
  diffGrid: HTMLElement;
  inspectorResizer: HTMLElement;
  columnInspector: HTMLElement;
  inspectorColName: HTMLElement;
  inspectorColType: HTMLElement;
  inspectorCopyNameBtn: HTMLButtonElement;
  inspectorCloseBtn: HTMLButtonElement;
  inspectorBody: HTMLElement;
}

export function getElements(): WebviewElements {
  const $ = (id: string) => document.getElementById(id)!;
  return {
    tableList: $("table-list"),
    queryBar: document.getElementById("query-bar"),
    companionBar: document.getElementById("companion-bar"),
    companionSidebarExpandBtn: document.getElementById(
      "companion-sidebar-expand-btn"
    ) as HTMLButtonElement | null,
    companionSourceName: document.getElementById("companion-source-name"),
    companionTargetLabel: document.getElementById("companion-target-label"),
    companionRwBadge: document.getElementById("companion-rw-badge"),
    companionMultiBadge: document.getElementById("companion-multi-badge"),
    companionExpandBtn: document.getElementById(
      "companion-expand-btn"
    ) as HTMLButtonElement | null,
    companionDetachBtn: document.getElementById(
      "companion-detach-btn"
    ) as HTMLButtonElement | null,
    queryEditorEl: $("query-editor"),
    runBtn: $("run-btn"),
    askAiBtn: $("ask-ai-btn") as HTMLButtonElement,
    csvBtn: $("csv-btn") as HTMLButtonElement,
    jsonBtn: $("json-btn") as HTMLButtonElement,
    historyBtn: $("history-btn"),
    moreBtn: $("more-btn"),
    actionsDropdown: $("actions-dropdown"),
    profileBtn: $("profile-btn") as HTMLButtonElement,
    exportCsvBtn: $("export-csv-btn") as HTMLButtonElement,
    exportParquetBtn: $("export-parquet-btn") as HTMLButtonElement,
    exportJsonBtn: $("export-json-btn") as HTMLButtonElement,
    refreshBtn: $("refresh-btn"),
    schemaToggleAllBtn: document.getElementById(
      "schema-toggle-all-btn"
    ) as HTMLButtonElement | null,
    statusBar: $("status-bar"),
    datasetBadge: $("dataset-badge"),
    snapshotSelect: $("snapshot-select") as HTMLSelectElement,
    engineModeBtn: $("engine-mode-btn") as HTMLButtonElement,
    emptyState: $("empty-state"),
    emptyStateTitle: document.getElementById("empty-state-title"),
    emptyStateHint: document.getElementById("empty-state-hint"),
    emptyStateActions: document.getElementById("empty-state-actions"),
    emptyAttachBtn: document.getElementById("empty-attach-btn"),
    gridWrapper: $("grid-wrapper"),
    gridContainer: $("grid-container"),
    dataGrid: $("data-grid"),
    errorBanner: $("error-banner"),
    errorBannerText: $("error-banner-text"),
    errorBannerClose: $("error-banner-close"),
    pagination: $("pagination"),
    loading: $("loading"),
    cancelQueryBtn: $("cancel-query-btn") as HTMLButtonElement,
    cellPreview: $("cell-preview"),
    cellPreviewTitle: $("cell-preview-title"),
    cellPreviewBadge: $("cell-preview-badge"),
    cellPreviewMedia: $("cell-preview-media"),
    cellPreviewBody: $("cell-preview-body"),
    cellPreviewSearchBtn: $("cell-preview-search") as HTMLButtonElement,
    cellPreviewDownloadBtn: $("cell-preview-download") as HTMLButtonElement,
    cellPreviewCopyBtn: $("cell-preview-copy"),
    cellPreviewCloseBtn: $("cell-preview-close"),
    historyDropdown: $("history-dropdown"),
    sidebar: $("sidebar"),
    sidebarResizer: $("sidebar-resizer"),
    sidebarCollapseBtn: $("sidebar-collapse-btn"),
    sidebarExpandBtn: $("sidebar-expand-btn"),
    schemaFilterInput: $("schema-filter") as HTMLInputElement,
    queryEditorWrapper: $("query-editor-wrapper"),
    editorResetBtn: $("editor-reset-btn") as HTMLButtonElement,
    queryResizer: $("query-resizer"),
    filterBar: $("filter-bar"),
    filterChips: $("filter-chips"),
    filterClearBtn: $("filter-clear-btn") as HTMLButtonElement,
    filterEditSqlBtn: $("filter-edit-sql-btn") as HTMLButtonElement,
    attachFileBtn: $("attach-file-btn"),
    viewToggleLeft: $("view-toggle-left"),
    viewToggleRight: $("view-toggle-right"),
    tableViewBtn: $("table-view-btn"),
    chartViewBtn: $("chart-view-btn") as HTMLButtonElement,
    diagramViewBtn: $("diagram-view-btn") as HTMLButtonElement,
    diffViewBtn: $("diff-view-btn"),
    gitUnifiedDiffBtn: $("git-unified-diff-btn") as HTMLButtonElement,
    sparklinesBtn: $("sparklines-btn") as HTMLButtonElement,
    pinResultBtn: document.getElementById(
      "pin-result-btn"
    ) as HTMLButtonElement | null,
    snapshotBtn: $("snapshot-btn") as HTMLButtonElement,
    compareBtn: $("compare-btn") as HTMLButtonElement,
    resultTabsBar: document.getElementById("result-tabs-bar"),
    statusResultCard: document.getElementById("status-result-card"),
    chartPanel: $("chart-panel"),
    chartTypeSelect: $("chart-type") as HTMLSelectElement,
    chartXColSelect: $("chart-x-col") as HTMLSelectElement,
    chartSwapBtn: $("chart-swap-btn") as HTMLButtonElement,
    chartYGroup: $("chart-y-group"),
    chartYColSelect: $("chart-y-col") as HTMLSelectElement,
    chartAggGroup: $("chart-agg-group"),
    chartAggSelect: $("chart-agg") as HTMLSelectElement,
    chartGroupGroup: $("chart-group-group"),
    chartGroupColSelect: $("chart-group-col") as HTMLSelectElement,
    chartSortGroup: $("chart-sort-group"),
    chartSortSelect: $("chart-sort") as HTMLSelectElement,
    chartBinsGroup: $("chart-bins-group"),
    chartBinsSelect: $("chart-bins") as HTMLSelectElement,
    chartDateGranGroup: $("chart-date-gran-group"),
    chartDateGranSelect: $("chart-date-gran") as HTMLSelectElement,
    chartEditSqlBtn: $("chart-edit-sql-btn") as HTMLButtonElement,
    chartExportSvgBtn: $("chart-export-svg-btn") as HTMLButtonElement,
    chartCanvas: $("chart-canvas"),
    diagramPanel: $("diagram-panel"),
    diagramFilterInput: $("diagram-filter") as HTMLInputElement,
    diagramDirectionSelect: $("diagram-direction") as HTMLSelectElement,
    diagramSchemaGroup: $("diagram-schema-group"),
    diagramSchemaSelect: $("diagram-schema-filter") as HTMLSelectElement,
    diagramKeysOnlyBtn: $("diagram-keys-only-btn") as HTMLButtonElement,
    diagramViewsBtn: $("diagram-views-btn") as HTMLButtonElement,
    diagramInferredBtn: $("diagram-inferred-btn") as HTMLButtonElement,
    diagramIsolateBtn: $("diagram-isolate-btn") as HTMLButtonElement,
    diagramZoomOutBtn: $("diagram-zoom-out-btn") as HTMLButtonElement,
    diagramZoomLabel: $("diagram-zoom-label"),
    diagramZoomInBtn: $("diagram-zoom-in-btn") as HTMLButtonElement,
    diagramFitBtn: $("diagram-fit-btn") as HTMLButtonElement,
    diagramResetLayoutBtn: $("diagram-reset-layout-btn") as HTMLButtonElement,
    diagramExportSvgBtn: $("diagram-export-svg-btn") as HTMLButtonElement,
    diagramViewport: $("diagram-viewport"),
    diagramStage: $("diagram-stage"),
    diagramEdgesSvg: $("diagram-edges-svg") as unknown as SVGSVGElement,
    diagramNodesLayer: $("diagram-nodes-layer"),
    diagramStatus: $("diagram-status"),
    diagramTooltip: $("diagram-tooltip"),
    diffPanel: $("diff-panel"),
    diffSummary: $("diff-summary"),
    diffGrid: $("diff-grid"),
    inspectorResizer: $("inspector-resizer"),
    columnInspector: $("column-inspector"),
    inspectorColName: $("inspector-col-name"),
    inspectorColType: $("inspector-col-type"),
    inspectorCopyNameBtn: $("inspector-copy-name-btn") as HTMLButtonElement,
    inspectorCloseBtn: $("inspector-close-btn") as HTMLButtonElement,
    inspectorBody: $("inspector-body"),
  };
}

export function esc(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function formatTime(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const min = Math.floor(ms / 60_000);
  const sec = ((ms % 60_000) / 1000).toFixed(0);
  return `${min}m ${sec}s`;
}

export function formatNumber(n: number): string {
  if (n < 0) return "?";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return String(n);
}

export interface UiChrome {
  showError(message: string): void;
  clearError(): void;
  showStatusNotice(message: string): void;
  showLoading(cancellable?: boolean): void;
  hideLoading(): void;
  setViewControlsVisible(visible: boolean): void;
  closeContextMenu(): void;
  closeTransientPopovers(): void;
  addContextMenuItem(
    menu: HTMLElement,
    label: string,
    onClick: () => void,
    title?: string,
    opts?: { disabled?: boolean; shortcut?: string }
  ): void;
  addContextMenuSubmenu(
    menu: HTMLElement,
    label: string,
    buildSubmenu: (submenu: HTMLElement) => void
  ): void;
  addContextMenuSeparator(menu: HTMLElement): void;
  mountContextMenu(
    menu: HTMLElement,
    pos: { x: number; y: number },
    clampToViewport?: boolean
  ): void;
}

export function createUiChrome(
  state: ViewerState,
  els: WebviewElements
): UiChrome {
  let statusNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelBtnTimer: ReturnType<typeof setTimeout> | null = null;
  let activeOutsideClickListener: (() => void) | null = null;
  let outsideClickTimer: ReturnType<typeof setTimeout> | null = null;

  function showError(message: string): void {
    if (state.columns.length === 0) {
      els.emptyState.style.display = "none";
    }
    els.errorBannerText.textContent = message;
    els.errorBanner.style.display = "flex";
  }

  function clearError(): void {
    els.errorBanner.style.display = "none";
    els.errorBannerText.textContent = "";
  }

  function showStatusNotice(message: string): void {
    if (statusNoticeTimer !== null) {
      clearTimeout(statusNoticeTimer);
      statusNoticeTimer = null;
    }
    els.statusBar
      .querySelectorAll(".status-notice-sep, .status-notice")
      .forEach((el) => el.remove());
    if (els.statusBar.children.length > 0) {
      const sep = document.createElement("span");
      sep.className = "status-notice-sep";
      sep.style.opacity = "0.3";
      sep.textContent = "|";
      els.statusBar.appendChild(sep);
    }
    const notice = document.createElement("span");
    notice.className = "status-item status-notice";
    notice.textContent = message;
    els.statusBar.appendChild(notice);
    statusNoticeTimer = setTimeout(() => {
      statusNoticeTimer = null;
      els.statusBar
        .querySelectorAll(".status-notice-sep, .status-notice")
        .forEach((el) => el.remove());
    }, 2500);
  }

  function showLoading(cancellable = true): void {
    if (cancelBtnTimer !== null) {
      clearTimeout(cancelBtnTimer);
      cancelBtnTimer = null;
    }
    els.cancelQueryBtn.disabled = false;
    els.cancelQueryBtn.textContent = "Cancel";
    els.cancelQueryBtn.style.display = "none";
    els.loading.style.display = "flex";
    if (cancellable) {
      cancelBtnTimer = setTimeout(() => {
        cancelBtnTimer = null;
        if (els.loading.style.display !== "none") {
          els.cancelQueryBtn.style.display = "";
        }
      }, 250);
    }
  }

  function hideLoading(): void {
    if (cancelBtnTimer !== null) {
      clearTimeout(cancelBtnTimer);
      cancelBtnTimer = null;
    }
    els.cancelQueryBtn.style.display = "none";
    els.cancelQueryBtn.disabled = false;
    els.cancelQueryBtn.textContent = "Cancel";
    els.loading.style.display = "none";
    const loadingMsg = document.getElementById("loading-message");
    if (loadingMsg) {
      loadingMsg.style.display = "none";
    }
  }

  function setViewControlsVisible(visible: boolean): void {
    els.viewToggleLeft.style.display = visible ? "flex" : "none";
    els.viewToggleRight.style.display = visible ? "flex" : "none";
  }

  function closeContextMenu(): void {
    if (outsideClickTimer !== null) {
      clearTimeout(outsideClickTimer);
      outsideClickTimer = null;
    }
    if (activeOutsideClickListener) {
      document.removeEventListener("click", activeOutsideClickListener);
      activeOutsideClickListener = null;
    }
    document.querySelectorAll(".context-menu").forEach((el) => el.remove());
    els.sparklinesBtn.setAttribute("aria-expanded", "false");
  }

  function closeTransientPopovers(): void {
    closeContextMenu();
    document.querySelectorAll(".filter-popover").forEach((el) => el.remove());
    document.querySelectorAll(".diff-key-popover").forEach((el) => el.remove());
    els.historyDropdown.style.display = "none";
    els.actionsDropdown.style.display = "none";
  }

  function closeChildSubmenus(menu: HTMLElement): void {
    menu
      .querySelectorAll(".context-menu-submenu.open")
      .forEach((el) => el.classList.remove("open"));
    menu
      .querySelectorAll(".context-menu-submenu-trigger.submenu-open")
      .forEach((el) => el.classList.remove("submenu-open"));
  }

  function addContextMenuItem(
    menu: HTMLElement,
    label: string,
    onClick: () => void,
    title?: string,
    opts?: { disabled?: boolean; shortcut?: string }
  ): void {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "dropdown-item";
    if (opts?.shortcut) {
      const labelSpan = document.createElement("span");
      labelSpan.className = "context-menu-label";
      labelSpan.textContent = label;
      const shortcutSpan = document.createElement("span");
      shortcutSpan.className = "context-menu-shortcut";
      shortcutSpan.textContent = opts.shortcut;
      item.appendChild(labelSpan);
      item.appendChild(shortcutSpan);
    } else {
      item.textContent = label;
    }
    if (title) item.title = title;
    item.addEventListener("mouseenter", () => {
      closeChildSubmenus(menu);
    });
    if (opts?.disabled) {
      item.disabled = true;
    } else {
      item.addEventListener("click", (ev) => {
        ev.stopPropagation();
        closeContextMenu();
        onClick();
      });
    }
    menu.appendChild(item);
  }

  function addContextMenuSubmenu(
    menu: HTMLElement,
    label: string,
    buildSubmenu: (submenu: HTMLElement) => void
  ): void {
    const wrap = document.createElement("div");
    wrap.className = "context-menu-submenu-wrap";

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "dropdown-item context-menu-submenu-trigger";
    trigger.setAttribute("aria-haspopup", "menu");

    const labelSpan = document.createElement("span");
    labelSpan.className = "context-menu-label";
    labelSpan.textContent = label;
    const arrowSpan = document.createElement("span");
    arrowSpan.className = "context-menu-arrow";
    arrowSpan.setAttribute("aria-hidden", "true");
    arrowSpan.textContent = "▸";
    trigger.appendChild(labelSpan);
    trigger.appendChild(arrowSpan);

    const submenu = document.createElement("div");
    submenu.className = "context-menu context-menu-submenu";
    buildSubmenu(submenu);

    const openSubmenu = () => {
      closeChildSubmenus(menu);
      submenu.classList.add("open");
      trigger.classList.add("submenu-open");
      submenu.style.left = "";
      submenu.style.right = "";
      submenu.style.top = "";
      const triggerRect = trigger.getBoundingClientRect();
      const subRect = submenu.getBoundingClientRect();
      const fitsRight =
        triggerRect.right + subRect.width + 8 <= window.innerWidth;
      if (fitsRight) {
        submenu.style.left = "100%";
        submenu.style.right = "auto";
      } else {
        submenu.style.left = "auto";
        submenu.style.right = "100%";
      }
      const overflowBottom =
        triggerRect.top + subRect.height + 8 - window.innerHeight;
      if (overflowBottom > 0) {
        submenu.style.top = `${Math.max(-triggerRect.top + 4, -overflowBottom)}px`;
      } else {
        submenu.style.top = "-4px";
      }
    };

    wrap.addEventListener("mouseenter", openSubmenu);
    trigger.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (submenu.classList.contains("open")) {
        closeChildSubmenus(menu);
      } else {
        openSubmenu();
      }
    });

    wrap.appendChild(trigger);
    wrap.appendChild(submenu);
    menu.appendChild(wrap);
  }

  function addContextMenuSeparator(menu: HTMLElement): void {
    const sep = document.createElement("div");
    sep.className = "dropdown-separator";
    menu.appendChild(sep);
  }

  function mountContextMenu(
    menu: HTMLElement,
    pos: { x: number; y: number },
    clampToViewport = true
  ): void {
    if (clampToViewport) {
      menu.style.left = "0px";
      menu.style.top = "0px";
      document.body.appendChild(menu);
      const rect = menu.getBoundingClientRect();
      const left = Math.max(
        4,
        Math.min(pos.x, window.innerWidth - rect.width - 8)
      );
      const top = Math.max(
        4,
        Math.min(pos.y, window.innerHeight - rect.height - 8)
      );
      menu.style.left = left + "px";
      menu.style.top = top + "px";
    } else {
      menu.style.left = pos.x + "px";
      menu.style.top = pos.y + "px";
      document.body.appendChild(menu);
    }

    outsideClickTimer = setTimeout(() => {
      outsideClickTimer = null;
      const close = () => {
        closeContextMenu();
      };
      activeOutsideClickListener = close;
      document.addEventListener("click", close);
    }, 0);
  }

  els.errorBannerClose.addEventListener("click", clearError);
  window.addEventListener("blur", closeTransientPopovers);
  window.addEventListener("resize", closeContextMenu);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) closeTransientPopovers();
  });
  document.addEventListener(
    "mousedown",
    (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".context-menu")) return;
      closeContextMenu();
    },
    true
  );
  els.gridContainer.addEventListener("scroll", closeContextMenu, {
    passive: true,
  });

  return {
    showError,
    clearError,
    showStatusNotice,
    showLoading,
    hideLoading,
    setViewControlsVisible,
    closeContextMenu,
    closeTransientPopovers,
    addContextMenuItem,
    addContextMenuSubmenu,
    addContextMenuSeparator,
    mountContextMenu,
  };
}
