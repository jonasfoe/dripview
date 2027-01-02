export interface ViewerHtmlOptions {
  filePath: string;
  displayLabel?: string;
  styleHref: string;
  scriptHref: string;
  editorHref: string;
  diagramHref?: string;
  nonce: string;
  csp: string;
  modKey: "Cmd" | "Ctrl";
  preScripts?: readonly string[];
  bodyDataAttrs?: Readonly<Record<string, string>>;
  initialLoading?: boolean;
  initialLoadingTitle?: string;
  initialLoadingSubtitle?: string;
  title?: string;
  headExtra?: string;
  bodyPrefix?: string;
}

export function renderViewerDocumentHtml(opts: ViewerHtmlOptions): string {
  const fileName = opts.displayLabel || baseNameFromPath(opts.filePath);
  const titleText = opts.title ?? `DripView: ${fileName}`;
  const headExtraBlock = opts.headExtra ? `${opts.headExtra}\n` : "";
  const bodyPrefixBlock = opts.bodyPrefix ? `${opts.bodyPrefix}\n` : "";
  const bodyAttrs = opts.bodyDataAttrs
    ? Object.entries(opts.bodyDataAttrs)
        .map(([k, v]) => ` data-${esc(k)}="${esc(v)}"`)
        .join("")
    : "";
  const preScriptTags = (opts.preScripts ?? [])
    .map((src) => `  <script nonce="${opts.nonce}" src="${src}"></script>`)
    .join("\n");
  const preScriptsBlock = preScriptTags ? `${preScriptTags}\n` : "";
  const hasInitialLoadingMessage = Boolean(
    opts.initialLoading &&
      (opts.initialLoadingTitle || opts.initialLoadingSubtitle)
  );

  return /*html*/ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="${opts.csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${opts.styleHref}" rel="stylesheet">
${headExtraBlock}  <title>${esc(titleText)}</title>
</head>
<body${bodyAttrs}>
${bodyPrefixBlock}  <div class="app">
    <aside class="sidebar" id="sidebar">
      <div class="sidebar-header">
        <span class="sidebar-title">Schema</span>
        <div class="sidebar-header-actions">
          <button class="icon-btn" id="attach-file-btn" title="Attach a data file, database, or remote URL">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 5v14"/><path d="M5 12h14"/>
            </svg>
          </button>
          <button class="icon-btn" id="schema-toggle-all-btn" title="Expand all tables" aria-label="Expand all tables" style="display:none">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>
            </svg>
          </button>
          <button class="icon-btn" id="refresh-btn" title="Refresh (reconnect &amp; reload)">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/>
              <path d="M21 3v5h-5"/>
              <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/>
              <path d="M8 16H3v5"/>
            </svg>
          </button>
          <button class="icon-btn" id="sidebar-collapse-btn" title="Collapse schema sidebar" aria-label="Collapse schema sidebar">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m16 15-3-3 3-3"/>
            </svg>
          </button>
        </div>
      </div>
      <div class="sidebar-filter">
        <input type="text" id="schema-filter" class="sidebar-filter-input" placeholder="Filter tables or columns…" autocomplete="off" spellcheck="false" />
      </div>
      <ul class="table-list" id="table-list"></ul>
      <div class="sidebar-footer">
        <span class="db-name" title="${esc(opts.filePath)}">${esc(fileName)}</span>
      </div>
    </aside>
    <div class="sidebar-resizer" id="sidebar-resizer" title="Drag to resize sidebar (double-click to reset)"></div>

    <main class="main">
      <div class="companion-bar" id="companion-bar" style="display:none">
        <button class="icon-btn companion-sidebar-expand-btn" id="companion-sidebar-expand-btn" style="display:none" title="Show schema sidebar" aria-label="Show schema sidebar">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m14 9 3 3-3 3"/>
          </svg>
        </button>
        <div class="companion-info">
          <span class="companion-driven-label">Driven by <strong id="companion-source-name"></strong></span>
          <button type="button" class="companion-target-badge" id="companion-target-label" style="display:none" title="Configure SQL target &amp; execution options"></button>
          <button type="button" class="companion-rw-badge" id="companion-rw-badge" style="display:none" title="Read/Write access enabled — click to configure">RW</button>
          <button type="button" class="companion-multi-badge" id="companion-multi-badge" style="display:none" title="Multi-statement execution enabled — click to configure">multi</button>
        </div>
        <div class="companion-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="companion-expand-btn" title="Show or hide the built-in SQL editor">Expand SQL</button>
          <button type="button" class="icon-btn companion-detach-btn" id="companion-detach-btn" title="Detach from external .sql file" aria-label="Detach from external .sql file">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 6 6 18"/><path d="m6 6 12 12"/>
            </svg>
          </button>
        </div>
      </div>
      <div class="query-bar" id="query-bar">
        <button class="icon-btn sidebar-expand-btn" id="sidebar-expand-btn" style="display:none" title="Show schema sidebar" aria-label="Show schema sidebar">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m14 9 3 3-3 3"/>
          </svg>
        </button>
        <div class="query-editor-wrapper" id="query-editor-wrapper">
          <div id="query-editor" data-editor-src="${opts.editorHref}" data-csp-nonce="${opts.nonce}"></div>
          <button type="button" class="editor-reset-btn" id="editor-reset-btn" style="display:none" title="Reset to default table query (SELECT *)" aria-label="Reset to default table query">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>
            </svg>
          </button>
        </div>
        <div class="query-actions">
          <button class="btn btn-primary" id="run-btn" title="${opts.modKey}+Enter (runs selection if highlighted)">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none">
              <polygon points="6 3 20 12 6 21 6 3"/>
            </svg>
            Run
          </button>
          <button class="btn btn-ai" id="ask-ai-btn" style="display:none" title="Ask AI about this data in VS Code Chat (/dripview)">
            <svg class="ai-sparkle-icon" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">
              <path d="M11 2l2.1 5.9L19 10l-5.9 2.1L11 18l-2.1-5.9L3 10l5.9-2.1L11 2z"/>
              <path d="M19 14.5l1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1 1-2.5z" opacity="0.85"/>
            </svg>
            Ask AI
          </button>
          <button class="icon-btn" id="more-btn" title="More actions">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>
            </svg>
          </button>
          <div class="actions-dropdown" id="actions-dropdown" style="display:none">
            <button class="dropdown-item" id="csv-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M8 13h2"/><path d="M14 13h2"/><path d="M8 17h2"/><path d="M14 17h2"/>
              </svg>
              Copy page as CSV
            </button>
            <button class="dropdown-item" id="json-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1"/><path d="M16 21h1a2 2 0 0 0 2-2v-5a2 2 0 0 1 2-2 2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1"/>
              </svg>
              Copy page as JSON
            </button>
            <button class="dropdown-item" id="profile-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M7 16h.01"/><path d="M11 12h.01"/><path d="M15 8h.01"/><path d="M19 4h.01"/>
              </svg>
              Profile table
            </button>
            <div class="dropdown-separator"></div>
            <button class="dropdown-item" id="export-csv-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 17V3"/><path d="m6 11 6 6 6-6"/><path d="M19 21H5"/>
              </svg>
              Export as CSV...
            </button>
            <button class="dropdown-item" id="export-parquet-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 17V3"/><path d="m6 11 6 6 6-6"/><path d="M19 21H5"/>
              </svg>
              Export as Parquet...
            </button>
            <button class="dropdown-item" id="export-json-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 17V3"/><path d="m6 11 6 6 6-6"/><path d="M19 21H5"/>
              </svg>
              Export as JSON...
            </button>
            <div class="dropdown-separator"></div>
            <button class="dropdown-item" id="history-btn">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
              </svg>
              Query history
            </button>
          </div>
          <div class="history-dropdown" id="history-dropdown" style="display:none"></div>
        </div>
      </div>
      <div class="query-resizer" id="query-resizer" title="Drag to resize SQL editor (double-click to reset)"></div>

      <div class="workspace-bar" id="workspace-bar">
        <div class="view-toggle-left" id="view-toggle-left" style="display:none">
          <button class="view-btn active" id="table-view-btn">Table</button>
          <button class="view-btn" id="diagram-view-btn" style="display:none" title="Schema &amp; ER Diagram">Diagram</button>
          <button class="view-btn" id="chart-view-btn">Chart</button>
          <button class="view-btn" id="diff-view-btn" style="display:none">Diff</button>
        </div>
        <div class="status-bar" id="status-bar"></div>
        <span class="dataset-badge" id="dataset-badge" style="display:none"></span>
        <select class="snapshot-select" id="snapshot-select" style="display:none" title="Switch Iceberg snapshot"></select>
        <button type="button" class="git-diff-launch-btn" id="git-unified-diff-btn" style="display:none" title="Open unified DripView tabular diff against Working Tree">Unified Diff ⇄</button>
        <button type="button" class="engine-mode-btn" id="engine-mode-btn" style="display:none"></button>
        <div class="view-toggle-right" id="view-toggle-right" style="display:none">
          <button type="button" class="btn btn-secondary btn-sm sparklines-toggle-btn active" id="sparklines-btn" aria-pressed="true" aria-haspopup="menu" aria-expanded="false" title="Configure inline column-header sparklines">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <rect x="1" y="9" width="2.5" height="6" rx="0.5"/>
              <rect x="5" y="4" width="2.5" height="11" rx="0.5"/>
              <rect x="9" y="6" width="2.5" height="9" rx="0.5"/>
              <rect x="13" y="2" width="2.5" height="13" rx="0.5"/>
            </svg>
            Sparklines <span class="sparklines-caret" aria-hidden="true">▾</span>
          </button>
          <button type="button" class="btn btn-secondary btn-sm" id="pin-result-btn" style="display:none" title="Pin this query result to keep it across runs and compare tabs">Pin</button>
          <button class="btn btn-secondary btn-sm" id="snapshot-btn" title="Save a snapshot of the current view to compare against another query or attached file/table (use + in Schema to attach files)">Snapshot</button>
          <button class="btn btn-secondary btn-sm" id="compare-btn" style="display:none">Compare</button>
        </div>
      </div>

      <div class="filter-bar" id="filter-bar" style="display:none">
        <div class="filter-chips" id="filter-chips"></div>
        <div class="filter-bar-actions" id="filter-bar-actions">
          <button type="button" class="status-link-btn" id="filter-clear-btn" title="Clear all active filters">Clear</button>
          <button type="button" class="status-link-btn" id="filter-edit-sql-btn" style="display:none" title="Apply active filters to the SQL editor">Edit in SQL</button>
        </div>
      </div>

      <div class="error-banner" id="error-banner" style="display:none">
        <span class="error-banner-text" id="error-banner-text"></span>
        <button class="icon-btn error-banner-close" id="error-banner-close" title="Dismiss error" aria-label="Dismiss error">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 6 6 18"/><path d="m6 6 12 12"/>
          </svg>
        </button>
      </div>

      <div class="result-tabs-bar" id="result-tabs-bar" style="display:none"></div>
      <div class="result-area" id="result-area">
        <div class="empty-state" id="empty-state">
          <svg width="48" height="48" viewBox="0 0 48 48" fill="currentColor" opacity="0.35">
            <path d="M24 4C12.954 4 4 8.477 4 14v20c0 5.523 8.954 10 20 10s20-4.477 20-10V14c0-5.523-8.954-10-20-10zm16 10c0 2.418-6.611 6-16 6S8 16.418 8 14s6.611-6 16-6 16 3.582 16 6zM8 19.37C10.924 21.627 17.035 23 24 23s13.076-1.373 16-3.63V24c0 2.418-6.611 6-16 6S8 26.418 8 24v-4.63zM24 40c-9.389 0-16-3.582-16-6v-4.63C10.924 31.627 17.035 33 24 33s13.076-1.373 16-3.63V34c0 2.418-6.611 6-16 6z"/>
          </svg>
          <p id="empty-state-title">Select a table or run a query</p>
          <p class="empty-state-hint" id="empty-state-hint" style="display:none">
            Run DuckDB SQL above (e.g. <code>SELECT 42</code> or <code>SELECT * FROM 'hf://...'</code>) or attach local files, remote URLs, and databases.
          </p>
          <div class="empty-state-actions" id="empty-state-actions" style="display:none">
            <button type="button" class="btn btn-primary" id="empty-attach-btn">+ Attach Data Source…</button>
          </div>
        </div>
        <div class="status-result-card" id="status-result-card" style="display:none"></div>
        <div class="grid-wrapper" id="grid-wrapper" style="display:none">
          <div class="grid-container" id="grid-container" tabindex="0">
            <table class="data-grid" id="data-grid"></table>
          </div>
        </div>
        <div class="chart-panel" id="chart-panel" style="display:none">
          <div class="chart-controls">
            <div class="chart-control-group">
              <label for="chart-type">Type</label>
              <select class="builder-select" id="chart-type">
                <option value="bar">Bar</option>
                <option value="hbar">Horizontal Bar</option>
                <option value="line">Line</option>
                <option value="scatter">Scatter</option>
                <option value="histogram">Histogram</option>
              </select>
            </div>
            <div class="chart-control-group">
              <label for="chart-x-col">X</label>
              <select class="builder-select" id="chart-x-col"></select>
            </div>
            <button type="button" class="icon-btn chart-swap-btn" id="chart-swap-btn" title="Swap X and Y axes" aria-label="Swap X and Y axes">⇄</button>
            <div class="chart-control-group" id="chart-y-group">
              <label for="chart-y-col">Y</label>
              <select class="builder-select" id="chart-y-col"></select>
            </div>
            <div class="chart-control-group" id="chart-agg-group">
              <label for="chart-agg">Agg</label>
              <select class="builder-select" id="chart-agg">
                <option value="count">Count</option>
                <option value="sum">Sum</option>
                <option value="avg">Avg</option>
                <option value="median">Median</option>
                <option value="min">Min</option>
                <option value="max">Max</option>
                <option value="none">None</option>
              </select>
            </div>
            <div class="chart-control-group" id="chart-group-group">
              <label for="chart-group-col">Color</label>
              <select class="builder-select" id="chart-group-col"></select>
            </div>
            <div class="chart-control-group" id="chart-sort-group">
              <label for="chart-sort">Sort</label>
              <select class="builder-select" id="chart-sort">
                <option value="value_desc">Value ↓</option>
                <option value="value_asc">Value ↑</option>
                <option value="label_asc">Label A–Z</option>
              </select>
            </div>
            <div class="chart-control-group" id="chart-bins-group" style="display:none">
              <label for="chart-bins">Bins</label>
              <select class="builder-select" id="chart-bins">
                <option value="10">10</option>
                <option value="15">15</option>
                <option value="20" selected>20</option>
                <option value="30">30</option>
                <option value="50">50</option>
              </select>
            </div>
            <div class="chart-control-group" id="chart-date-gran-group" style="display:none">
              <label for="chart-date-gran">Interval</label>
              <select class="builder-select" id="chart-date-gran">
                <option value="auto">Auto</option>
                <option value="none">Exact</option>
                <option value="hour">Hour</option>
                <option value="day">Day</option>
                <option value="week">Week</option>
                <option value="month">Month</option>
                <option value="year">Year</option>
              </select>
            </div>
            <div class="chart-actions">
              <button type="button" class="btn btn-secondary btn-sm" id="chart-edit-sql-btn" title="Open generated DuckDB chart query in SQL editor" disabled>Edit in SQL</button>
              <button type="button" class="btn btn-secondary btn-sm" id="chart-export-svg-btn" title="Save chart as SVG image" disabled>Save SVG</button>
            </div>
          </div>
          <div class="chart-canvas" id="chart-canvas"></div>
        </div>
        <div class="diagram-panel" id="diagram-panel" data-diagram-src="${opts.diagramHref ? esc(opts.diagramHref) : ""}" data-csp-nonce="${opts.nonce}" style="display:none">
          <div class="diagram-controls">
            <div class="diagram-control-group diagram-filter-group">
              <input type="text" class="diagram-filter-input" id="diagram-filter" placeholder="Filter tables…" autocomplete="off" spellcheck="false" aria-label="Filter tables in diagram" />
            </div>
            <div class="diagram-control-group">
              <label for="diagram-direction">Layout</label>
              <select class="builder-select" id="diagram-direction">
                <option value="RIGHT" selected>Left → Right</option>
                <option value="DOWN">Top → Bottom</option>
              </select>
            </div>
            <div class="diagram-control-group" id="diagram-schema-group" style="display:none">
              <label for="diagram-schema-filter">Schema</label>
              <select class="builder-select" id="diagram-schema-filter" aria-label="Filter diagram by schema"></select>
            </div>
            <button type="button" class="btn btn-secondary btn-sm diagram-toggle-btn" id="diagram-keys-only-btn" aria-pressed="false" title="Show only primary, foreign, and unique key columns">Keys only</button>
            <button type="button" class="btn btn-secondary btn-sm diagram-toggle-btn" id="diagram-views-btn" aria-pressed="false" style="display:none" title="Show or hide database views in the diagram">Views</button>
            <button type="button" class="btn btn-secondary btn-sm diagram-toggle-btn" id="diagram-inferred-btn" aria-pressed="false" title="Show inferred candidate foreign-key links (*_id name matching)">Inferred</button>
            <button type="button" class="btn btn-secondary btn-sm diagram-toggle-btn" id="diagram-isolate-btn" aria-pressed="false" style="display:none" title="Show only the selected table and its directly linked neighbors">Isolate</button>
            <div class="diagram-actions">
              <div class="diagram-zoom-group" role="group" aria-label="Diagram zoom controls">
                <button type="button" class="icon-btn diagram-zoom-btn" id="diagram-zoom-out-btn" title="Zoom out" aria-label="Zoom out">−</button>
                <span class="diagram-zoom-label" id="diagram-zoom-label">100%</span>
                <button type="button" class="icon-btn diagram-zoom-btn" id="diagram-zoom-in-btn" title="Zoom in" aria-label="Zoom in">+</button>
              </div>
              <button type="button" class="btn btn-secondary btn-sm" id="diagram-fit-btn" title="Fit diagram to viewport">Fit</button>
              <button type="button" class="btn btn-secondary btn-sm" id="diagram-reset-layout-btn" title="Re-run automatic layout">Reset</button>
              <button type="button" class="btn btn-secondary btn-sm" id="diagram-export-svg-btn" title="Save ER diagram as SVG image" disabled>Save SVG</button>
            </div>
          </div>
          <div class="diagram-viewport" id="diagram-viewport" tabindex="0">
            <div class="diagram-stage" id="diagram-stage">
              <svg class="diagram-edges-svg" id="diagram-edges-svg" aria-hidden="true"></svg>
              <div class="diagram-nodes-layer" id="diagram-nodes-layer"></div>
            </div>
            <div class="diagram-status" id="diagram-status" style="display:none"></div>
            <div class="diagram-tooltip" id="diagram-tooltip" role="tooltip" style="display:none"></div>
          </div>
        </div>
        <div class="diff-panel" id="diff-panel" style="display:none">
          <div class="diff-summary" id="diff-summary"></div>
          <div class="diff-grid-container" id="diff-grid-container">
            <table class="data-grid diff-grid" id="diff-grid"></table>
          </div>
        </div>
        <div class="inspector-resizer" id="inspector-resizer" style="display:none" title="Drag to resize column inspector (double-click to reset)"></div>
        <aside class="column-inspector" id="column-inspector" style="display:none" aria-label="Column Summary">
          <div class="inspector-header">
            <div class="inspector-title-group">
              <span class="inspector-col-name" id="inspector-col-name"></span>
              <span class="inspector-col-type" id="inspector-col-type"></span>
            </div>
            <div class="inspector-header-actions">
              <button type="button" class="icon-btn" id="inspector-copy-name-btn" title="Copy column name" aria-label="Copy column name">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>
                </svg>
              </button>
              <button type="button" class="icon-btn" id="inspector-close-btn" title="Close column inspector (Esc)" aria-label="Close column inspector">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M18 6 6 18"/><path d="m6 6 12 12"/>
                </svg>
              </button>
            </div>
          </div>
          <div class="inspector-body" id="inspector-body"></div>
        </aside>
      </div>

      <div class="pagination" id="pagination" style="display:none"></div>
    </main>
  </div>

  <div class="loading-overlay" id="loading" style="display:${opts.initialLoading ? "flex" : "none"}">
    <div class="loading-card">
      <div class="spinner"></div>
      <div class="loading-message" id="loading-message" style="display:${hasInitialLoadingMessage ? "flex" : "none"}">
        <div class="loading-title" id="loading-title">${esc(opts.initialLoadingTitle ?? "")}</div>
        <div class="loading-subtitle" id="loading-subtitle">${esc(opts.initialLoadingSubtitle ?? "")}</div>
      </div>
      <button type="button" class="btn btn-secondary btn-sm" id="cancel-query-btn" style="display:none">Cancel</button>
    </div>
  </div>

  <div class="cell-preview-overlay" id="cell-preview" style="display:none">
    <div class="cell-preview-modal">
      <div class="cell-preview-header">
        <div class="cell-preview-title-wrap">
          <span id="cell-preview-title"></span>
          <span class="cell-preview-badge" id="cell-preview-badge" style="display:none"></span>
        </div>
        <div class="cell-preview-actions">
          <button class="btn btn-secondary btn-sm" id="cell-preview-search" style="display:none" title="Search column:value across workspace datasets in DripGrep">Search in DripGrep</button>
          <button class="btn btn-secondary btn-sm" id="cell-preview-download" style="display:none" title="Download image">Download</button>
          <button class="btn btn-secondary btn-sm" id="cell-preview-copy">Copy</button>
          <button class="icon-btn" id="cell-preview-close" title="Close">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 6 6 18"/><path d="m6 6 12 12"/>
            </svg>
          </button>
        </div>
      </div>
      <div class="cell-preview-media" id="cell-preview-media" style="display:none"></div>
      <pre class="cell-preview-body" id="cell-preview-body"></pre>
    </div>
  </div>

${preScriptsBlock}  <script nonce="${opts.nonce}" src="${opts.scriptHref}"></script>
</body>
</html>`;
}

export function getNonce(): string {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  let nonce = "";
  for (let i = 0; i < bytes.length; i++) {
    nonce += chars.charAt(bytes[i] % chars.length);
  }
  return nonce;
}

function baseNameFromPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function esc(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
