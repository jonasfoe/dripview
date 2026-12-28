import type { SchemaTable, SqlDialect } from "../shared/types";
import type { CreateEditorOptions, EditorController } from "./editorTypes";

export type { CreateEditorOptions, EditorController };

let editorScriptLoadPromise: Promise<boolean> | null = null;

function loadCodeMirrorScript(src: string, nonce: string): Promise<boolean> {
  if (window.__dripviewCreateCodeMirrorEditor) {
    return Promise.resolve(true);
  }
  if (!editorScriptLoadPromise) {
    editorScriptLoadPromise = new Promise<boolean>((resolve) => {
      const script = document.createElement("script");
      if (nonce) {
        script.setAttribute("nonce", nonce);
      }
      script.src = src;
      script.async = true;
      script.onload = () => {
        resolve(typeof window.__dripviewCreateCodeMirrorEditor === "function");
      };
      script.onerror = () => {
        editorScriptLoadPromise = null;
        resolve(false);
      };
      document.head.appendChild(script);
    });
  }
  return editorScriptLoadPromise;
}

export function createEditor(
  parent: HTMLElement,
  options: CreateEditorOptions
): EditorController {
  const textarea = document.createElement("textarea");
  textarea.id = "query-editor-input";
  textarea.name = "query";
  textarea.setAttribute("aria-label", "SQL query");
  textarea.className = "query-textarea";
  textarea.rows = 1;
  textarea.spellcheck = false;
  textarea.autocomplete = "off";
  textarea.placeholder = options.placeholder ?? "";
  parent.appendChild(textarea);

  let cm: EditorController | null = null;
  let upgradePromise: Promise<void> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let idleScheduled = false;
  let pendingFocus = false;
  let destroyed = false;
  let latestSchema: SchemaTable[] = [];
  let latestDialect: SqlDialect = "duckdb";

  function syncTextareaHeight(): void {
    if (cm) return;
    const wrapper = parent.closest(".query-editor-wrapper");
    if (wrapper?.classList.contains("resized")) {
      textarea.style.height = "";
      return;
    }
    textarea.style.height = "auto";
    const nextHeight = Math.min(160, Math.max(30, textarea.scrollHeight));
    textarea.style.height = `${nextHeight}px`;
  }

  function applyTextareaEdit(
    from: number,
    to: number,
    text: string,
    focusAfter: boolean
  ): void {
    const val = textarea.value;
    textarea.value = val.slice(0, from) + text + val.slice(to);
    const nextPos = from + text.length;
    textarea.selectionStart = nextPos;
    textarea.selectionEnd = nextPos;
    syncTextareaHeight();
    options.onUserEdit?.(textarea.value.length === 0);
    if (focusAfter) {
      textarea.focus();
    }
  }

  async function ensureCodeMirror(focusAfter: boolean): Promise<void> {
    if (destroyed) return;
    if (focusAfter) {
      pendingFocus = true;
    }
    if (cm) {
      if (pendingFocus) {
        pendingFocus = false;
        cm.focus();
      }
      return;
    }
    const editorSrc = parent.getAttribute("data-editor-src");
    const nonce = parent.getAttribute("data-csp-nonce") ?? "";
    if (!editorSrc) {
      if (pendingFocus) {
        pendingFocus = false;
        textarea.focus();
      }
      return;
    }
    if (!upgradePromise) {
      upgradePromise = (async () => {
        const loaded = await loadCodeMirrorScript(editorSrc, nonce);
        if (destroyed || !loaded || cm) return;
        const factory = window.__dripviewCreateCodeMirrorEditor;
        if (!factory) return;

        const currentText = textarea.value;
        const selStart = textarea.selectionStart ?? currentText.length;
        const selEnd = textarea.selectionEnd ?? selStart;
        const wasFocused = pendingFocus || document.activeElement === textarea;
        pendingFocus = false;

        const instance = factory(parent, options);
        textarea.remove();
        cm = instance;
        if (currentText.length > 0) {
          instance.setValue(currentText, undefined, { addToHistory: false });
          if (instance.setSelection) {
            instance.setSelection(selStart, selEnd);
          } else {
            instance.setValue(currentText, selEnd, { addToHistory: false });
          }
        }
        if (latestSchema.length > 0) {
          instance.updateSchema(latestSchema, latestDialect);
        }
        if (wasFocused) {
          instance.focus();
        }
      })().finally(() => {
        upgradePromise = null;
      });
    }
    await upgradePromise;
  }

  textarea.addEventListener("input", () => {
    syncTextareaHeight();
    options.onUserEdit?.(textarea.value.length === 0);
  });

  textarea.addEventListener("keydown", (e) => {
    const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
    if (mod && e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) {
        options.onExplain();
      } else {
        options.onRun();
      }
    }
  });

  textarea.addEventListener("focus", () => {
    void ensureCodeMirror(true);
  });

  parent.addEventListener("contextmenu", () => {
    void ensureCodeMirror(false);
  });

  syncTextareaHeight();

  return {
    get dom(): HTMLElement {
      return cm ? cm.dom : textarea;
    },
    getValue(): string {
      return cm ? cm.getValue() : textarea.value;
    },
    getSelectedText(): string {
      if (cm) return cm.getSelectedText();
      const start = textarea.selectionStart ?? 0;
      const end = textarea.selectionEnd ?? start;
      return start === end ? "" : textarea.value.slice(start, end);
    },
    setValue(
      text: string,
      cursorPos?: number,
      opts?: { addToHistory?: boolean }
    ): void {
      if (cm) {
        cm.setValue(text, cursorPos, opts);
        return;
      }
      textarea.value = text;
      const pos =
        cursorPos !== undefined
          ? Math.max(0, Math.min(cursorPos, text.length))
          : text.length;
      textarea.selectionStart = pos;
      textarea.selectionEnd = pos;
      syncTextareaHeight();
    },
    focus(): void {
      if (cm) {
        cm.focus();
        return;
      }
      textarea.focus();
      void ensureCodeMirror(true);
    },
    isFocused(): boolean {
      return cm ? cm.isFocused() : document.activeElement === textarea;
    },
    undo(): boolean {
      return cm ? cm.undo() : false;
    },
    redo(): boolean {
      return cm ? cm.redo() : false;
    },
    canUndo(): boolean {
      return cm ? cm.canUndo() : false;
    },
    canRedo(): boolean {
      return cm ? cm.canRedo() : false;
    },
    selectAll(): void {
      if (cm) {
        cm.selectAll();
        return;
      }
      textarea.focus();
      textarea.setSelectionRange(0, textarea.value.length);
      void ensureCodeMirror(true);
    },
    replaceSelection(text: string): void {
      if (cm) {
        cm.replaceSelection(text);
        return;
      }
      const start = textarea.selectionStart ?? 0;
      const end = textarea.selectionEnd ?? start;
      applyTextareaEdit(start, end, text, true);
      void ensureCodeMirror(true);
    },
    updateSchema(tables: SchemaTable[], dialect?: SqlDialect): void {
      latestSchema = tables;
      if (dialect) {
        latestDialect = dialect;
      }
      cm?.updateSchema(tables, latestDialect);
    },
    insertAtCursor(text: string): void {
      if (cm) {
        cm.insertAtCursor(text);
        return;
      }
      const cursor = textarea.selectionEnd ?? textarea.value.length;
      applyTextareaEdit(cursor, cursor, text, true);
      void ensureCodeMirror(true);
    },
    scheduleIdleHydration(): void {
      if (destroyed || cm || idleScheduled) return;
      idleScheduled = true;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (destroyed || cm) return;
        const ric = (
          window as Window & {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
          }
        ).requestIdleCallback;
        if (typeof ric === "function") {
          ric(() => {
            if (!destroyed && !cm) {
              void ensureCodeMirror(false);
            }
          }, { timeout: 1000 });
        } else {
          void ensureCodeMirror(false);
        }
      }, 400);
    },
    destroy(): void {
      destroyed = true;
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (cm) {
        cm.destroy();
      } else {
        textarea.remove();
      }
    },
  };
}
