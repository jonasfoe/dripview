import { EditorState, Transaction } from "@codemirror/state";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { sql, PostgreSQL } from "@codemirror/lang-sql";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo,
  redoDepth,
  undo,
  undoDepth,
} from "@codemirror/commands";
import {
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
  defaultHighlightStyle,
} from "@codemirror/language";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { vscodeTheme, vscodeHighlight } from "./codemirror-theme";
import type { CreateEditorOptions, EditorController } from "./editorTypes";
import { duckdbCompletion, updateSchema } from "./sql-completion";
import type { SchemaTable, SqlDialect } from "../shared/types";

declare global {
  interface Window {
    __dripviewCreateCodeMirrorEditor?: (
      parent: HTMLElement,
      options: CreateEditorOptions
    ) => EditorController;
  }
}

export function createCodeMirrorEditor(
  parent: HTMLElement,
  options: CreateEditorOptions
): EditorController {
  let suppressUserEdit = false;

  const runKeymap = keymap.of([
    {
      key: "Mod-Enter",
      run: () => {
        options.onRun();
        return true;
      },
    },
    {
      key: "Mod-Shift-Enter",
      run: () => {
        options.onExplain();
        return true;
      },
    },
    {
      key: "Mod-z",
      run: (view) => undo(view),
    },
    {
      key: "Mod-Shift-z",
      run: (view) => redo(view),
    },
    {
      key: "Mod-y",
      run: (view) => redo(view),
    },
  ]);

  const userEditListener = EditorView.updateListener.of((update) => {
    if (update.docChanged && !suppressUserEdit) {
      options.onUserEdit?.(update.state.doc.length === 0);
    }
  });

  const state = EditorState.create({
    doc: "",
    extensions: [
      runKeymap,
      userEditListener,
      vscodeTheme,
      vscodeHighlight,
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      history(),
      closeBrackets(),
      bracketMatching(),
      indentOnInput(),
      highlightSelectionMatches(),
      autocompletion({
        override: [duckdbCompletion],
        activateOnTyping: true,
        maxRenderedOptions: 30,
      }),
      sql({ dialect: PostgreSQL, upperCaseKeywords: true }),
      keymap.of([
        indentWithTab,
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...historyKeymap,
        ...completionKeymap,
        ...searchKeymap,
      ]),
      placeholder(options.placeholder ?? ""),
      EditorView.lineWrapping,
    ],
  });

  const view = new EditorView({ state, parent });

  return {
    dom: view.dom,
    getValue(): string {
      return view.state.doc.toString();
    },
    getSelectedText(): string {
      const { from, to } = view.state.selection.main;
      return from === to ? "" : view.state.sliceDoc(from, to);
    },
    setValue(
      text: string,
      cursorPos?: number,
      opts?: { addToHistory?: boolean }
    ): void {
      suppressUserEdit = true;
      try {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: text },
          ...(cursorPos !== undefined
            ? { selection: { anchor: Math.max(0, Math.min(cursorPos, text.length)) } }
            : {}),
          ...(opts?.addToHistory === false
            ? { annotations: Transaction.addToHistory.of(false) }
            : {}),
        });
      } finally {
        suppressUserEdit = false;
      }
    },
    focus(): void {
      view.focus();
    },
    isFocused(): boolean {
      return view.hasFocus;
    },
    undo(): boolean {
      return undo(view);
    },
    redo(): boolean {
      return redo(view);
    },
    canUndo(): boolean {
      return undoDepth(view.state) > 0;
    },
    canRedo(): boolean {
      return redoDepth(view.state) > 0;
    },
    selectAll(): void {
      view.dispatch({
        selection: { anchor: 0, head: view.state.doc.length },
      });
      view.focus();
    },
    setSelection(anchor: number, head: number): void {
      const len = view.state.doc.length;
      const clamp = (pos: number) => Math.max(0, Math.min(pos, len));
      view.dispatch({
        selection: { anchor: clamp(anchor), head: clamp(head) },
      });
    },
    replaceSelection(text: string): void {
      const { from, to } = view.state.selection.main;
      view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
      });
      view.focus();
    },
    updateSchema(tables: SchemaTable[], dialect?: SqlDialect): void {
      updateSchema(tables, dialect);
    },
    insertAtCursor(text: string): void {
      const cursor = view.state.selection.main.head;
      view.dispatch({ changes: { from: cursor, insert: text } });
      view.focus();
    },
    destroy(): void {
      view.destroy();
    },
  };
}

window.__dripviewCreateCodeMirrorEditor = createCodeMirrorEditor;
