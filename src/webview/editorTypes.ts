import type { SchemaTable, SqlDialect } from "../shared/types";

export interface EditorController {
  readonly dom: HTMLElement;
  getValue(): string;
  getSelectedText(): string;
  setValue(
    text: string,
    cursorPos?: number,
    opts?: { addToHistory?: boolean }
  ): void;
  focus(): void;
  isFocused(): boolean;
  undo(): boolean;
  redo(): boolean;
  canUndo(): boolean;
  canRedo(): boolean;
  selectAll(): void;
  setSelection?(anchor: number, head: number): void;
  replaceSelection(text: string): void;
  updateSchema(tables: SchemaTable[], dialect?: SqlDialect): void;
  insertAtCursor(text: string): void;
  scheduleIdleHydration?(): void;
  destroy(): void;
}

export interface CreateEditorOptions {
  onRun: () => void;
  onExplain: () => void;
  onUserEdit?: (isEmpty: boolean) => void;
  placeholder?: string;
}
