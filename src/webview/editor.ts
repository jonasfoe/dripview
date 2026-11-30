import { EditorState } from "@codemirror/state";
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
} from "@codemirror/commands";
import {
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
  defaultHighlightStyle,
} from "@codemirror/language";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { vscodeTheme, vscodeHighlight } from "./codemirror-theme";
import { duckdbCompletion, updateSchema } from "./sql-completion";
import type { SchemaTable } from "../shared/types";

export interface EditorController {
  getValue(): string;
  getSelectedText(): string;
  setValue(text: string, cursorPos?: number): void;
  focus(): void;
  updateSchema(tables: SchemaTable[]): void;
  insertAtCursor(text: string): void;
  destroy(): void;
}

export function createEditor(
  parent: HTMLElement,
  options: {
    onRun: () => void;
    onExplain: () => void;
    onUserEdit?: (isEmpty: boolean) => void;
    placeholder?: string;
  }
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
    getValue(): string {
      return view.state.doc.toString();
    },
    getSelectedText(): string {
      const { from, to } = view.state.selection.main;
      return from === to ? "" : view.state.sliceDoc(from, to);
    },
    setValue(text: string, cursorPos?: number): void {
      suppressUserEdit = true;
      try {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: text },
          ...(cursorPos !== undefined
            ? { selection: { anchor: Math.max(0, Math.min(cursorPos, text.length)) } }
            : {}),
        });
      } finally {
        suppressUserEdit = false;
      }
    },
    focus(): void {
      view.focus();
    },
    updateSchema(tables: SchemaTable[]): void {
      updateSchema(tables);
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
