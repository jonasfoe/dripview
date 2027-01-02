import * as vscode from "vscode";
import type { SqlDialect } from "../shared/types";
import { findSqlStatements } from "./sqlStatement";

export interface SqlCodeLensHost {
  isCodeLensEnabled(document: vscode.TextDocument): boolean;
  getTargetDialect(document: vscode.TextDocument): SqlDialect;
  getTargetLensLabel(document: vscode.TextDocument): string;
}

export class SqlCodeLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;

  constructor(private readonly host: SqlCodeLensHost) {}

  refresh(): void {
    this.emitter.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (document.languageId !== "sql") {
      return [];
    }
    if (!this.host.isCodeLensEnabled(document)) {
      return [];
    }

    const text = document.getText();
    if (!text.trim()) {
      return [];
    }

    const dialect = this.host.getTargetDialect(document);
    const parsed = findSqlStatements(text, dialect);
    const lenses: vscode.CodeLens[] = [];

    const topRange = new vscode.Range(0, 0, 0, 0);
    lenses.push(
      new vscode.CodeLens(topRange, {
        title: this.host.getTargetLensLabel(document),
        command: "dripview.sql.selectTarget",
        tooltip: "Select target database, file, or scratchpad for this SQL file",
      })
    );

    if (!parsed.ambiguousReason) {
      for (const span of parsed.statements) {
        const line = Math.max(0, Math.min(span.startLine, document.lineCount - 1));
        const range = new vscode.Range(line, 0, line, 0);
        lenses.push(
          new vscode.CodeLens(range, {
            title: "▶ Run",
            command: "dripview.sql.runStatementAtRange",
            arguments: [document.uri, span.startOffset, span.endOffset],
            tooltip: "Run this SQL statement in DripView",
          })
        );
      }
    }

    return lenses;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
