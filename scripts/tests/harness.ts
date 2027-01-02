import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AI_PRIVACY_NOTICE_KEY,
  ensureAiNoticeAcknowledged,
} from "../../src/aiNotice";
import { validateReadOnlySql } from "../../src/aiSqlGuard";
import {
  execAttachSource,
  execDiscoverSources,
  execGetActiveContext,
  execRunQuery,
} from "../../src/aiTools";
import * as resolver from "../../src/connectionResolver";
import { receiveConnectionParams } from "../../src/credentialInbox";
import {
  DripViewEditorProvider,
  resolveCustomEditorViewType,
} from "../../src/customEditorProvider";
import { RemoteDbAdapter } from "../../src/duckdbAdapters";
import * as duckdbDiff from "../../src/duckdbDiff";
import * as extensions from "../../src/duckdbExtensions";
import * as formats from "../../src/duckdbFormats";
import * as provider from "../../src/duckdbProvider";
import * as gitSupport from "../../src/gitSupport";
import * as remote from "../../src/remoteDbProvider";
import * as resultState from "../../src/resultState";
import * as sessionExport from "../../src/sessionExport";
import * as registry from "../../src/sessionRegistry";
import {
  SessionRegistry,
  sessionRegistry,
} from "../../src/sessionRegistry";
import * as cellInspect from "../../src/shared/cellInspect";
import * as types from "../../src/shared/types";
import {
  DripViewSession,
  computeTableColumnSparklines,
  computeTableColumnSummary,
  getViewerHtml,
} from "../../src/viewerSession";
import * as webviewState from "../../src/webview/state";
import { DripViewPanel } from "../../src/webviewPanel";
import {
  ChatRequestTurn,
  ChatResponseMarkdownPart,
  ChatResponseTurn,
  CancellationTokenSource,
  CodeLens,
  ConfigurationTarget,
  Disposable,
  EventEmitter,
  LanguageModelChatMessage,
  LanguageModelChatMessageRole,
  LanguageModelTextPart,
  LanguageModelToolCallPart,
  LanguageModelToolResult,
  LanguageModelToolResultPart,
  MockChatRequestTurn,
  MockChatResponseMarkdownPart,
  MockChatResponseTurn,
  MockLanguageModelChatMessage,
  MockLanguageModelTextPart,
  MockLanguageModelToolCallPart,
  MockLanguageModelToolResultPart,
  QuickPickItemKind,
  Range,
  ThemeIcon,
  ViewColumn,
  setActiveMockVscode,
} from "./vscodeMock";

export {
  MockLanguageModelTextPart,
  MockLanguageModelToolCallPart,
  MockLanguageModelToolResultPart,
  MockLanguageModelChatMessage,
  MockChatResponseMarkdownPart,
  MockChatRequestTurn,
  MockChatResponseTurn,
};

export const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function writeStoredZip(
  outPath: string,
  files: Array<[string, string | Buffer]>
): void {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of files) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.isBuffer(content)
      ? content
      : Buffer.from(content, "utf8");
    const sum = crc32(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, dataBuf);
    centralParts.push(central);
    offset += local.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  writeFileSync(outPath, Buffer.concat([...localParts, centralBuf, eocd]));
}

export function writeMinimalXlsx(
  outPath: string,
  opts: { withDimensions?: boolean; sheetNames?: [string, string] } = {}
): void {
  const sheet1Dim = opts.withDimensions ? '<dimension ref="A1:B2"/>' : "";
  const sheet2Dim = opts.withDimensions ? '<dimension ref="A1:A2"/>' : "";
  const sheet1Name = opts.sheetNames?.[0] ?? "Users";
  const sheet2Name = opts.sheetNames?.[1] ?? "Orders";
  const files: Array<[string, string]> = [
    [
      "[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    ],
    [
      "_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    ],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheet1Name}" sheetId="1" r:id="rId1"/><sheet name="${sheet2Name}" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
    ],
    [
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${sheet1Dim}<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>name</t></is></c></row><row r="2"><c r="A2"><v>1</v></c><c r="B2" t="inlineStr"><is><t>Alice</t></is></c></row></sheetData></worksheet>`,
    ],
    [
      "xl/worksheets/sheet2.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${sheet2Dim}<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>order_id</t></is></c></row><row r="2"><c r="A2"><v>10</v></c></row></sheetData></worksheet>`,
    ],
  ];

  writeStoredZip(outPath, files);
}

export function writeDimensionedXlsx(outPath: string): void {
  const buildSheet = (headers: string[], rows: Array<Array<string | number>>) => {
    const colLetter = (idx: number) => String.fromCharCode(65 + idx);
    const totalRows = rows.length + 1;
    const dimRef = `A1:${colLetter(headers.length - 1)}${totalRows}`;
    const makeCell = (ref: string, val: string | number) =>
      typeof val === "number"
        ? `<c r="${ref}"><v>${val}</v></c>`
        : `<c r="${ref}" t="inlineStr"><is><t>${val}</t></is></c>`;

    const headerCells = headers.map((h, i) => makeCell(`${colLetter(i)}1`, h)).join("");
    const dataRows = rows
      .map((row, rIdx) => {
        const rNum = rIdx + 2;
        const cells = row.map((v, cIdx) => makeCell(`${colLetter(cIdx)}${rNum}`, v)).join("");
        return `<row r="${rNum}">${cells}</row>`;
      })
      .join("");

    return (
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<dimension ref="${dimRef}"/>` +
      `<sheetData><row r="1">${headerCells}</row>${dataRows}</sheetData></worksheet>`
    );
  };

  const files: Array<[string, string]> = [
    [
      "[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    ],
    [
      "_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    ],
    [
      "xl/workbook.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Artist" sheetId="1" r:id="rId1"/><sheet name="Customer" sheetId="2" r:id="rId2"/><sheet name="Invoice" sheetId="3" r:id="rId3"/></sheets></workbook>',
    ],
    [
      "xl/_rels/workbook.xml.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/></Relationships>',
    ],
    [
      "xl/worksheets/sheet1.xml",
      buildSheet(["ArtistId", "Name"], [
        [1, "AC/DC"],
        [2, "Accept"],
        [74, "Faith No More"],
      ]),
    ],
    [
      "xl/worksheets/sheet2.xml",
      buildSheet(["CustomerId", "FirstName", "Country"], [
        [1, "Luis", "Brazil"],
        [2, "Leonie", "Germany"],
        [3, "Francois", "Canada"],
        [36, "Hannah", "Germany"],
        [38, "Niklas", "Germany"],
      ]),
    ],
    [
      "xl/worksheets/sheet3.xml",
      buildSheet(["InvoiceId", "CustomerId", "Total"], [
        [29, 36, 1.98],
        [30, 36, 3.96],
        [31, 1, 5.94],
        [32, 2, 8.91],
      ]),
    ],
  ];

  writeStoredZip(outPath, files);
}

export function createDefaultMockState(): Record<string, any> {
  return {
    remoteEngine: "auto",
    maxQueryRows: undefined,
    semanticTypeColoring: undefined,
    columnHoverHighlight: undefined,
    columnSparklines: undefined,
    showAskAiButton: undefined,
    defaultPageSize: undefined,
    maxAutoColumnWidth: undefined,
    configListeners: [],
    fireConfigurationChange: null,
    allowCredentialDelivery: true,
    deliverCredentialsCallCount: 0,
    lastNativeWhereCall: null,
    largeRemoteMode: false,
    remoteGetTableDataCount: 0,
    remoteCountCalls: 0,
    noticeDecision: "Continue",
    noticePromptCount: 0,
    noticeGate: null,
    workspaceFiles: [],
    workspaceFolders: [],
    registeredChatHandler: null,
    lmInvokeTool: async () => ({ content: [] }),
    selectChatModels: async () => [],
    saveDialogUri: undefined,
    lastClipboardText: "",
    dripViewExports: null,
    virtualFiles: new Map(),
    quickPickHandler: null,
    inputBoxValue: undefined,
  };
}

export function createMockVscode(state: Record<string, any> = createDefaultMockState()) {
  const mockParams = {
    id: "conn-1",
    name: "Mock MySQL",
    dialect: "mysql",
    host: "127.0.0.1",
    port: 1,
    database: "appdb",
    user: "ro",
    password: "secret",
    ssl: "disable",
    defaultEnabled: true,
    readOnly: true,
  };
  const mockSummary = {
    id: "conn-1",
    uri: "dripdb://mysql/conn-1",
    name: "Mock MySQL",
    detail: "ro@127.0.0.1:1/appdb",
    format: "mysql",
  };
  const mockApi = {
    version: 1,
    async listConnections() {
      return [
        {
          id: "conn-1",
          name: "Mock MySQL",
          dialect: "mysql",
          host: "127.0.0.1",
          port: 1,
          database: "appdb",
          uri: "dripdb://mysql/conn-1",
          defaultEnabled: true,
          detail: "ro@127.0.0.1:1/appdb",
          format: "mysql",
        },
      ];
    },
    async deliverCredentials(
      uri: string,
      requestId: string,
      recipientExtensionId = "dripgrep.dripview"
    ) {
      state.deliverCredentialsCallCount++;
      if (
        !state.allowCredentialDelivery ||
        (uri !== "dripdb://mysql/conn-1" && uri !== "dripdb://postgres/conn-1")
      ) {
        return false;
      }
      if (
        recipientExtensionId !== "dripgrep.dripview" ||
        !state.dripViewExports?.receiveConnectionParams
      ) {
        return false;
      }
      return Boolean(
        state.dripViewExports.receiveConnectionParams(requestId, mockParams)
      );
    },
    async getSchema() {
      if (state.largeRemoteMode) {
        return {
          tables: [
            {
              name: "huge_events",
              rowCount: 5_000_000,
              rowCountEstimated: true,
              columns: [
                { name: "id", type: "BIGINT" },
                { name: "payload", type: "VARCHAR" },
              ],
            },
          ],
        };
      }
      return {
        tables: [
          {
            name: "users",
            rowCount: 2,
            columns: [
              { name: "id", type: "INT" },
              { name: "email", type: "VARCHAR" },
            ],
          },
        ],
      };
    },
    async getTableData(
      _uri: string,
      table: string,
      page: number,
      _pageSize?: number,
      _sortCol?: string,
      _sortDir?: string,
      where?: { column: string; value: string }
    ) {
      state.remoteGetTableDataCount++;
      if (state.largeRemoteMode) {
        return {
          columns: [
            { name: "id", type: "BIGINT" },
            { name: "payload", type: "VARCHAR" },
          ],
          rows: [[1, `${table}@page${page}`]],
          totalRows: 5_000_000,
          totalRowsEstimated: true,
          hasMore: true,
          timeMs: 2,
        };
      }
      if (where) {
        state.lastNativeWhereCall = { table, where };
        return {
          columns: [
            { name: "id", type: "INT" },
            { name: "email", type: "VARCHAR" },
          ],
          rows: [[1, `${where.column}=${where.value}`]],
          totalRows: 1,
          timeMs: 1,
        };
      }
      return {
        columns: [
          { name: "id", type: "INT" },
          { name: "email", type: "VARCHAR" },
        ],
        rows: [
          [1, `${table}@page${page}`],
          [2, "b@example.com"],
        ],
        totalRows: 2,
        timeMs: 1,
      };
    },
    async describeTable(_uri: string, table: string) {
      return {
        columns: [
          { name: "Field", type: "VARCHAR" },
          { name: "Type", type: "VARCHAR" },
        ],
        rows: [
          ["id", "INT"],
          ["email", `described:${table}`],
        ],
        totalRows: 2,
        timeMs: 1,
      };
    },
    async countTableRows(_uri: string, _table: string) {
      state.remoteCountCalls++;
      return 4_987_654;
    },
    async runReadOnlyQuery() {
      return {
        columns: [{ name: "id", type: "INT" }],
        rows: [[1], [2], [3]],
        totalRows: 3,
        timeMs: 1,
      };
    },
  };

  const mockVscode = {
    LanguageModelTextPart,
    LanguageModelToolCallPart,
    LanguageModelToolResultPart,
    LanguageModelToolResult,
    LanguageModelChatMessage,
    LanguageModelChatMessageRole,
    ChatResponseMarkdownPart,
    ChatRequestTurn,
    ChatResponseTurn,
    CancellationTokenSource,
    CodeLens,
    Disposable,
    EventEmitter,
    Range,
    ThemeIcon,
    ViewColumn,
    ConfigurationTarget,
    QuickPickItemKind,
    Uri: {
      file(fsPath: string) {
        return {
          scheme: "file",
          fsPath,
          toString: () => `file://${fsPath}`,
        };
      },
      joinPath(base: { scheme: string; fsPath: string }, ...segments: string[]) {
        const joined = join(base.fsPath, ...segments);
        return {
          scheme: base.scheme,
          fsPath: joined,
          toString: () => `${base.scheme}://${joined}`,
        };
      },
      parse(raw: string) {
        const qIdx = raw.indexOf("?");
        const rawNoQuery = qIdx === -1 ? raw : raw.slice(0, qIdx);
        const query = qIdx === -1 ? "" : raw.slice(qIdx + 1);
        const idx = rawNoQuery.indexOf(":");
        const scheme = idx === -1 ? "" : rawNoQuery.slice(0, idx);
        const rest = idx === -1 ? "" : rawNoQuery.slice(idx + 1);
        const authMatch = rest.startsWith("//")
          ? /^\/\/([^/]*)(.*)$/.exec(rest)
          : null;
        return {
          scheme,
          authority: authMatch ? authMatch[1] : "",
          path: authMatch ? authMatch[2] : rest,
          query,
          fsPath: rawNoQuery,
          toString: () => raw,
        };
      },
    },
    window: {
      async showInformationMessage(
        _message: string,
        optionsOrAction?: unknown,
        ...actions: string[]
      ) {
        state.noticePromptCount++;
        if (state.noticeGate) {
          await state.noticeGate;
        }
        const allActions =
          typeof optionsOrAction === "string"
            ? [optionsOrAction, ...actions]
            : actions;
        return state.noticeDecision && allActions.includes(state.noticeDecision)
          ? state.noticeDecision
          : undefined;
      },
      async showWarningMessage(
        _message: string,
        optionsOrAction?: unknown,
        ...actions: string[]
      ) {
        state.warningPromptCount = (state.warningPromptCount ?? 0) + 1;
        const allActions =
          typeof optionsOrAction === "string"
            ? [optionsOrAction, ...actions]
            : actions;
        return state.noticeDecision && allActions.includes(state.noticeDecision)
          ? state.noticeDecision
          : undefined;
      },
      showErrorMessage() {},
      async showSaveDialog() {
        return state.saveDialogUri;
      },
      async showQuickPick(items: any[], options?: unknown) {
        if (state.quickPickHandler) {
          return state.quickPickHandler(items, options);
        }
        return items[0];
      },
      async showInputBox() {
        return state.inputBoxValue;
      },
    },
    env: {
      clipboard: {
        async writeText(text: string) {
          state.lastClipboardText = text;
        },
      },
    },
    commands: {
      async getCommands() {
        return ["workbench.action.chat.open"];
      },
      async executeCommand(command: string, ...args: unknown[]) {
        state.lastExecutedCommand = { command, args };
      },
    },
    chat: {
      createChatParticipant(_id: string, handler: unknown) {
        state.registeredChatHandler = handler;
        return { dispose() {} };
      },
    },
    lm: {
      registerTool() {
        return { dispose() {} };
      },
      tools: [
        {
          name: "dripview_get_active_context",
          description: "Inspect active DripView tab",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      async invokeTool(name: string, options: unknown, token: unknown) {
        return state.lmInvokeTool(name, options, token);
      },
      async selectChatModels(selector: unknown) {
        return state.selectChatModels(selector);
      },
    },
    extensions: {
      all: [
        {
          id: "dripgrep.dripdb",
          packageJSON: {
            dataConnectionProvider: { version: 1, schemes: ["dripdb"] },
            dataSearchSource: {
              version: 1,
              addCommand: "dripgrepDb.addConnection",
            },
          },
        },
      ],
      getExtension(id: string) {
        if (id === "dripgrep.dripdb") {
          return { isActive: true, exports: mockApi };
        }
        if (id === "dripgrep.dripview" && state.dripViewExports) {
          return { isActive: true, exports: state.dripViewExports };
        }
        return undefined;
      },
    },
    workspace: {
      get workspaceFolders() {
        return state.workspaceFolders;
      },
      async findFiles() {
        return state.workspaceFiles;
      },
      fs: {
        async readFile(uri: { toString(): string }) {
          const key = uri.toString();
          const val = state.virtualFiles.get(key);
          if (!val) {
            throw new Error(`FileNotFound: ${key}`);
          }
          return val instanceof Uint8Array ? val : Buffer.from(val);
        },
        async writeFile(uri: { fsPath: string }, data: Uint8Array) {
          writeFileSync(uri.fsPath, data);
        },
      },
      getConfiguration() {
        return {
          get(key: string, fallback: unknown) {
            if (key === "remoteEngine") return state.remoteEngine ?? fallback;
            if (key === "maxQueryRows") return state.maxQueryRows ?? fallback;
            if (key === "semanticTypeColoring") {
              return state.semanticTypeColoring ?? fallback;
            }
            if (key === "columnHoverHighlight") {
              return state.columnHoverHighlight ?? fallback;
            }
            if (key === "columnSparklines") {
              return state.columnSparklines ?? fallback;
            }
            if (key === "showAskAiButton") {
              return state.showAskAiButton ?? fallback;
            }
            if (key === "defaultPageSize") {
              return state.defaultPageSize ?? fallback;
            }
            if (key === "maxAutoColumnWidth") {
              return state.maxAutoColumnWidth ?? fallback;
            }
            return fallback;
          },
        };
      },
      onDidChangeConfiguration(listener: (evt: unknown) => void) {
        state.configListeners.push(listener);
        return {
          dispose() {
            const idx = state.configListeners.indexOf(listener);
            if (idx >= 0) state.configListeners.splice(idx, 1);
          },
        };
      },
    },
  };

  state.fireConfigurationChange = (section = "dripview") => {
    const evt = {
      affectsConfiguration(target: string) {
        return target === section || target.startsWith(`${section}.`);
      },
    };
    for (const listener of [...state.configListeners]) {
      listener(evt);
    }
  };

  return { mockVscode, mockApi, mockParams, mockSummary };
}

export function createMockContext(
  mockVscode: ReturnType<typeof createMockVscode>["mockVscode"],
  initialGlobalState: Array<[string, unknown]> = []
) {
  const globalMap = new Map<string, unknown>(initialGlobalState);
  return {
    globalMap,
    extensionUri: mockVscode.Uri.file(REPO_ROOT),
    globalState: {
      get(key: string, defaultVal?: unknown) {
        return globalMap.has(key) ? globalMap.get(key) : defaultVal;
      },
      async update(key: string, val: unknown) {
        globalMap.set(key, val);
      },
    },
  };
}

export function createMockWebview() {
  const postedMessages: any[] = [];
  let handler: ((msg: any) => unknown) | null = null;
  const webview = {
    html: "",
    cspSource: "vscode-webview://smoke",
    asWebviewUri(uri: unknown) {
      return uri;
    },
    async postMessage(msg: any) {
      postedMessages.push(msg);
      return true;
    },
    onDidReceiveMessage(cb: (msg: any) => unknown) {
      handler = cb;
      return { dispose() {} };
    },
  };
  return {
    webview,
    postedMessages,
    dispatch(msg: any) {
      if (!handler) {
        throw new Error("Webview message handler not registered yet");
      }
      return handler(msg);
    },
  };
}

export const DEFAULT_LIFECYCLE_MODES = [
  "init-then-ready",
  "ready-before-init",
  "concurrent-immediate",
  "concurrent-delayed-ready",
] as const;

export async function runSessionLifecyclePermutations<
  T extends {
    session: { initialize: (t: any) => Promise<unknown>; dispose: () => void };
    initialTarget: any;
    dispatch: (msg: any) => unknown;
    extraDispose?: () => unknown;
  },
>({
  modes = DEFAULT_LIFECYCLE_MODES,
  readyDelayMs = 2,
  createSession,
  verify,
}: {
  modes?: readonly string[];
  readyDelayMs?: number;
  createSession: (mode: string) => Promise<T> | T;
  verify: (arg: T & { mode: string }) => Promise<void> | void;
}): Promise<void> {
  for (const mode of modes) {
    const created = await createSession(mode);
    try {
      if (mode === "init-then-ready") {
        await created.session.initialize(created.initialTarget);
        await created.dispatch({ type: "ready" });
      } else if (mode === "ready-before-init") {
        await created.dispatch({ type: "ready" });
        await created.session.initialize(created.initialTarget);
      } else if (mode === "concurrent-immediate") {
        await Promise.all([
          created.session.initialize(created.initialTarget),
          created.dispatch({ type: "ready" }),
        ]);
      } else if (mode === "concurrent-delayed-ready") {
        const initPromise = created.session.initialize(created.initialTarget);
        await new Promise((r) => setTimeout(r, readyDelayMs));
        const readyPromise = created.dispatch({ type: "ready" });
        await Promise.all([initPromise, readyPromise]);
      } else {
        throw new Error(`Unknown lifecycle mode: ${mode}`);
      }
      await verify({ mode, ...created });
    } finally {
      created.session?.dispose();
      await created.extraDispose?.();
    }
  }
}

export async function loadTestEnv() {
  const workDir = mkdtempSync(join(tmpdir(), "dripview-test-"));

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    rmSync(workDir, { recursive: true, force: true });
  };
  process.once("exit", cleanup);

  const mockState = createDefaultMockState();
  const { mockVscode, mockApi, mockParams, mockSummary } =
    createMockVscode(mockState);
  setActiveMockVscode(mockVscode);

  mockState.dripViewExports = {
    receiveConnectionParams: (requestId: string, params: unknown) =>
      Boolean(receiveConnectionParams(requestId, params as any)),
  };

  const exports = {
    ...provider,
    extensions,
    formats,
    ...types,
    ...cellInspect,
    ...registry,
    ...remote,
    ...resolver,
    resultState,
    webviewState,
    sessionExport,
    gitSupport,
    duckdbDiff,
    ai: {
      validateReadOnlySql,
      ensureAiNoticeAcknowledged,
      AI_PRIVACY_NOTICE_KEY,
      DripViewSession,
      computeTableColumnSummary,
      computeTableColumnSparklines,
      getViewerHtml,
      DripViewPanel,
      DripViewEditorProvider,
      resolveCustomEditorViewType,
      sessionRegistry,
      SessionRegistry,
      execGetActiveContext,
      execDiscoverSources,
      execAttachSource,
      execRunQuery,
      RemoteDbAdapter,
      receiveConnectionParams,
    },
  };

  return {
    workDir,
    mockState,
    mockVscode,
    mockApi,
    mockParams,
    mockSummary,
    exports,
    dispose: cleanup,
  };
}
