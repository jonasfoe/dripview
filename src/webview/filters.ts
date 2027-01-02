import {
  formatFilterChipLabel,
  isNullFilterOp,
  isNumericColumnType,
  type ColumnFilter,
  type ColumnFilterOp,
} from "../shared/types";
import type { UiChrome, WebviewElements } from "./dom";
import { getActiveFilters, type ViewerState } from "./state";

export interface FilterAnchorRect {
  left: number;
  top: number;
  bottom: number;
}

export interface FiltersController {
  renderFilterBar(): void;
  openFilterPopover(opts: {
    anchorRect: FilterAnchorRect;
    column: string;
    columnType: string;
    existing?: ColumnFilter;
  }): void;
  closeFilterPopover(): void;
}

const FILTER_OPS: { op: ColumnFilterOp; label: string }[] = [
  { op: "eq", label: "=  (equals)" },
  { op: "neq", label: "!=  (not equals)" },
  { op: "contains", label: "contains" },
  { op: "gt", label: ">  (greater than)" },
  { op: "gte", label: ">=  (greater or equal)" },
  { op: "lt", label: "<  (less than)" },
  { op: "lte", label: "<=  (less or equal)" },
  { op: "is_null", label: "IS NULL" },
  { op: "is_not_null", label: "IS NOT NULL" },
];

export function createFiltersController(deps: {
  state: ViewerState;
  els: WebviewElements;
  ui: UiChrome;
  onApplyFilter: (filter: {
    id?: string;
    column: string;
    op: ColumnFilterOp;
    value?: string;
    columnType?: string;
  }) => void;
  onRemoveFilter: (id: string) => void;
  onClearFilters: () => void;
  onEditFiltersInSql: () => void;
  onAppendUndoRedoMenu: (menu: HTMLElement) => void;
}): FiltersController {
  const {
    state,
    els,
    ui,
    onApplyFilter,
    onRemoveFilter,
    onClearFilters,
    onEditFiltersInSql,
    onAppendUndoRedoMenu,
  } = deps;

  let activePopover: HTMLElement | null = null;
  let outsideListener: ((e: MouseEvent) => void) | null = null;

  function closeFilterPopover(): void {
    if (outsideListener) {
      document.removeEventListener("mousedown", outsideListener, true);
      outsideListener = null;
    }
    if (activePopover) {
      activePopover.remove();
      activePopover = null;
    }
    document.querySelectorAll(".filter-popover").forEach((el) => el.remove());
  }

  function openFilterPopover(opts: {
    anchorRect: FilterAnchorRect;
    column: string;
    columnType: string;
    existing?: ColumnFilter;
  }): void {
    ui.closeTransientPopovers();
    closeFilterPopover();

    const pop = document.createElement("div");
    pop.className = "filter-popover";

    const title = document.createElement("div");
    title.className = "filter-popover-title";
    title.textContent = `Filter: ${opts.column}`;
    title.title = opts.column;
    pop.appendChild(title);

    const select = document.createElement("select");
    select.id = "filter-popover-op";
    select.name = "filterOp";
    select.setAttribute("aria-label", "Filter operator");
    select.className = "filter-popover-select";
    for (const item of FILTER_OPS) {
      const opt = document.createElement("option");
      opt.value = item.op;
      opt.textContent = item.label;
      select.appendChild(opt);
    }
    select.value = opts.existing?.op ?? "eq";
    pop.appendChild(select);

    const input = document.createElement("input");
    input.id = "filter-popover-value";
    input.name = "filterValue";
    input.autocomplete = "off";
    input.setAttribute("aria-label", "Filter value");
    input.type = "text";
    input.className = "filter-popover-input";
    input.placeholder = isNumericColumnType(opts.columnType)
      ? "Enter number…"
      : "Enter value…";
    input.value = opts.existing?.value ?? "";
    pop.appendChild(input);

    const syncInputVisibility = () => {
      const op = select.value as ColumnFilterOp;
      const isNull = isNullFilterOp(op);
      input.style.display = isNull ? "none" : "";
      input.disabled = isNull;
    };
    syncInputVisibility();
    select.addEventListener("change", () => {
      syncInputVisibility();
      if (!isNullFilterOp(select.value as ColumnFilterOp)) {
        input.focus();
      }
    });

    const actions = document.createElement("div");
    actions.className = "filter-popover-actions";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn btn-secondary btn-sm";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => closeFilterPopover());

    const applyBtn = document.createElement("button");
    applyBtn.type = "button";
    applyBtn.className = "btn btn-primary btn-sm";
    applyBtn.textContent = "Apply";

    const submit = () => {
      const op = select.value as ColumnFilterOp;
      if (isNullFilterOp(op)) {
        closeFilterPopover();
        onApplyFilter({
          id: opts.existing?.id,
          column: opts.column,
          op,
          columnType: opts.columnType,
        });
        return;
      }
      const val = input.value;
      const needsNonEmpty =
        op === "contains" ||
        op === "gt" ||
        op === "gte" ||
        op === "lt" ||
        op === "lte" ||
        isNumericColumnType(opts.columnType);
      if (needsNonEmpty && val.trim() === "") {
        input.focus();
        return;
      }
      closeFilterPopover();
      onApplyFilter({
        id: opts.existing?.id,
        column: opts.column,
        op,
        value: val,
        columnType: opts.columnType,
      });
    };

    applyBtn.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        submit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeFilterPopover();
      }
    });
    select.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        submit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeFilterPopover();
      }
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(applyBtn);
    pop.appendChild(actions);

    pop.style.left = "0px";
    pop.style.top = "0px";
    document.body.appendChild(pop);
    activePopover = pop;

    const rect = pop.getBoundingClientRect();
    const left = Math.max(
      8,
      Math.min(opts.anchorRect.left, window.innerWidth - rect.width - 8)
    );
    const fitsBelow = opts.anchorRect.bottom + 4 + rect.height <= window.innerHeight - 8;
    const top = fitsBelow
      ? opts.anchorRect.bottom + 4
      : Math.max(8, opts.anchorRect.top - rect.height - 4);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    if (!isNullFilterOp(select.value as ColumnFilterOp)) {
      input.focus();
      input.select();
    } else {
      select.focus();
    }

    outsideListener = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target && pop.contains(target)) return;
      closeFilterPopover();
    };
    document.addEventListener("mousedown", outsideListener, true);
  }

  function renderFilterBar(): void {
    const filters = getActiveFilters(state.source);
    if (filters.length === 0) {
      els.filterChips.innerHTML = "";
      els.filterBar.style.display = "none";
      return;
    }

    els.filterBar.style.display = "flex";
    els.filterChips.innerHTML = "";

    for (const filter of filters) {
      const chip = document.createElement("span");
      chip.className = "filter-chip";

      const { text, title } = formatFilterChipLabel(filter);
      const labelBtn = document.createElement("button");
      labelBtn.type = "button";
      labelBtn.className = "filter-chip-label";
      labelBtn.textContent = text;
      labelBtn.title = `${title} — click to edit`;
      labelBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const rect = chip.getBoundingClientRect();
        const colType =
          filter.columnType ??
          state.columns.find((c) => c.name === filter.column)?.type ??
          "";
        openFilterPopover({
          anchorRect: {
            left: rect.left,
            top: rect.top,
            bottom: rect.bottom,
          },
          column: filter.column,
          columnType: colType,
          existing: filter,
        });
      });

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "filter-chip-remove";
      removeBtn.textContent = "×";
      removeBtn.title = `Remove filter: ${title}`;
      removeBtn.setAttribute("aria-label", `Remove filter ${title}`);
      removeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        onRemoveFilter(filter.id);
      });

      chip.appendChild(labelBtn);
      chip.appendChild(removeBtn);
      els.filterChips.appendChild(chip);
    }

    const editDisabled =
      state.source.kind === "query" && Boolean(state.source.disableEditInSql);
    const showEditInSql =
      !editDisabled && (state.source.kind === "query" || state.editorDirty);
    els.filterEditSqlBtn.style.display = showEditInSql ? "" : "none";
    els.filterEditSqlBtn.title = editDisabled
      ? "Filters run locally on the retrieved result snapshot"
      : "Apply active filters to the SQL editor";
  }

  els.filterClearBtn.addEventListener("click", () => onClearFilters());
  els.filterEditSqlBtn.addEventListener("click", () => onEditFiltersInSql());

  els.filterBar.addEventListener("contextmenu", (e) => {
    const me = e as MouseEvent;
    me.preventDefault();
    me.stopPropagation();
    ui.closeContextMenu();
    const menu = document.createElement("div");
    menu.className = "context-menu";
    ui.addContextMenuItem(menu, "Clear all filters", () => onClearFilters());
    const editDisabled =
      state.source.kind === "query" && Boolean(state.source.disableEditInSql);
    if (!editDisabled && (state.source.kind === "query" || state.editorDirty)) {
      ui.addContextMenuItem(menu, "Edit filters in SQL", () =>
        onEditFiltersInSql()
      );
    }
    onAppendUndoRedoMenu(menu);
    ui.mountContextMenu(menu, { x: me.clientX, y: me.clientY }, true);
  });

  window.addEventListener("blur", closeFilterPopover);
  window.addEventListener("resize", closeFilterPopover);
  els.gridContainer.addEventListener("scroll", closeFilterPopover, {
    passive: true,
  });

  return {
    renderFilterBar,
    openFilterPopover,
    closeFilterPopover,
  };
}
