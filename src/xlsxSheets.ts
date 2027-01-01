import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import type { SchemaColumn } from "./shared/primitives";

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;

const MAX_XLSX_STAT_BYTES = 50 * 1024 * 1024;
const MAX_SHEET_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_STYLES_UNCOMPRESSED_BYTES = 4 * 1024 * 1024;
const MAX_SHEET_UNKNOWN_COMPRESSED_BYTES = 2 * 1024 * 1024;
const DIMENSION_SCAN_PREFIX_BYTES = 16384;
const COLUMN_SCAN_PREFIX_BYTES = 256 * 1024;
const MAX_SAMPLE_DATA_ROWS = 30;
const MAX_INFERRED_COLUMNS = 500;
const ROW_TAG_NEEDLE = Buffer.from("<row");

type XlsxTemporalType = "DATE" | "TIMESTAMP" | "TIME";

export interface XlsxSheetMeta {
  name: string;
  estimatedRows: number;
  columns: SchemaColumn[];
}

interface ZipEntryInfo {
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export function decodeXmlEntities(str: string): string {
  return str.replace(
    /&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-fA-F]+));/g,
    (match, named, dec, hex) => {
      if (named) {
        switch (named) {
          case "amp":
            return "&";
          case "lt":
            return "<";
          case "gt":
            return ">";
          case "quot":
            return '"';
          case "apos":
            return "'";
        }
      }
      const cp = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return match;
      return String.fromCodePoint(cp);
    }
  );
}

function getXmlAttr(attrs: string, namePattern: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)(?:${namePattern})\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const match = re.exec(attrs);
  if (!match) return undefined;
  return match[1] ?? match[2];
}

function indexZipEntries(buf: Buffer): Map<string, ZipEntryInfo> | null {
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return null;

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;
  const entries = new Map<string, ZipEntryInfo>();

  for (let idx = 0; idx < totalEntries && cursor + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(cursor) !== CD_SIGNATURE) break;
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf
      .subarray(cursor + 46, cursor + 46 + fileNameLen)
      .toString("utf8");

    cursor += 46 + fileNameLen + extraLen + commentLen;
    entries.set(name, {
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  return entries;
}

function readIndexedZipEntry(
  buf: Buffer,
  entry: ZipEntryInfo,
  maxUncompressedBytes?: number
): Buffer | null {
  if (maxUncompressedBytes !== undefined) {
    if (entry.uncompressedSize > maxUncompressedBytes) {
      return null;
    }
    if (
      entry.compressionMethod === 0 &&
      entry.compressedSize > maxUncompressedBytes
    ) {
      return null;
    }
    if (
      entry.uncompressedSize === 0 &&
      entry.compressedSize > MAX_SHEET_UNKNOWN_COMPRESSED_BYTES
    ) {
      return null;
    }
  }
  if (
    entry.localHeaderOffset + 30 > buf.length ||
    buf.readUInt32LE(entry.localHeaderOffset) !== LOCAL_HEADER_SIGNATURE
  ) {
    return null;
  }
  const localNameLen = buf.readUInt16LE(entry.localHeaderOffset + 26);
  const localExtraLen = buf.readUInt16LE(entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  if (dataStart + entry.compressedSize > buf.length) {
    return null;
  }
  const payload = buf.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.compressionMethod === 0) {
    if (
      maxUncompressedBytes !== undefined &&
      payload.byteLength > maxUncompressedBytes
    ) {
      return null;
    }
    return payload;
  }
  if (entry.compressionMethod === 8) {
    return zlib.inflateRawSync(
      payload,
      maxUncompressedBytes !== undefined
        ? { maxOutputLength: maxUncompressedBytes }
        : undefined
    );
  }
  return null;
}

function normalizeWorksheetTarget(rawTarget: string): string {
  const cleaned = rawTarget.replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleaned.startsWith("xl/")) {
    return path.posix.normalize(cleaned);
  }
  return path.posix.normalize(path.posix.join("xl", cleaned));
}

function parseWorkbookRels(relsXml: string): Map<string, string> {
  const relMap = new Map<string, string>();
  const relRegex = /<(?:\w+:)?Relationship\b([^>]*)\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = relRegex.exec(relsXml)) !== null) {
    const attrs = match[1];
    const idRaw = getXmlAttr(attrs, "Id");
    const targetRaw = getXmlAttr(attrs, "Target");
    if (!idRaw || !targetRaw) continue;
    const id = decodeXmlEntities(idRaw);
    const target = normalizeWorksheetTarget(decodeXmlEntities(targetRaw));
    relMap.set(id, target);
  }
  return relMap;
}

export function parseDimensionEstimatedRows(ref: string): number {
  const match = /^\$?[A-Za-z]+\$?(\d+)(?::\$?[A-Za-z]+\$?(\d+))?$/.exec(
    ref.trim()
  );
  if (!match || !match[2]) {
    return -1;
  }
  const startRow = parseInt(match[1], 10);
  const endRow = parseInt(match[2], 10);
  if (!Number.isFinite(startRow) || !Number.isFinite(endRow) || endRow < startRow) {
    return -1;
  }
  return Math.max(0, endRow - startRow);
}

/**
 * Count `<row ...>` elements in a worksheet XML buffer (minus 1 header row).
 */
export function countXmlWorksheetRows(sheetBuf: Buffer): number {
  let count = 0;
  let pos = 0;
  while ((pos = sheetBuf.indexOf(ROW_TAG_NEEDLE, pos)) !== -1) {
    const nextByte = sheetBuf[pos + 4];
    if (nextByte === 0x20 || nextByte === 0x3e || nextByte === 0x2f) {
      count++;
    }
    pos += 4;
  }
  return count === 0 ? 0 : Math.max(0, count - 1);
}

function classifyBuiltinNumFmt(numFmtId: number): XlsxTemporalType | undefined {
  if (numFmtId === 22) return "TIMESTAMP";
  if ((numFmtId >= 18 && numFmtId <= 21) || (numFmtId >= 45 && numFmtId <= 47)) {
    return "TIME";
  }
  if (
    (numFmtId >= 14 && numFmtId <= 17) ||
    (numFmtId >= 27 && numFmtId <= 36) ||
    (numFmtId >= 50 && numFmtId <= 58)
  ) {
    return "DATE";
  }
  return undefined;
}

function classifyCustomNumFmt(rawFormatCode: string): XlsxTemporalType | undefined {
  const withoutQuotesAndEscapes = rawFormatCode
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "");
  const hasElapsedTime = /\[(?:h+|m+|s+)\]/i.test(withoutQuotesAndEscapes);
  const stripped = withoutQuotesAndEscapes.replace(/\[[^\]]*\]/g, "");
  const hasDate = /[yd]/i.test(stripped);
  const hasTime = hasElapsedTime || /[hs]/i.test(stripped);
  if (hasDate && hasTime) return "TIMESTAMP";
  if (hasDate) return "DATE";
  if (hasTime) return "TIME";
  return undefined;
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRegex = /<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g;
  const rPhRegex = /<(?:\w+:)?rPh\b[^>]*>[\s\S]*?<\/(?:\w+:)?rPh>/g;
  const tRegex = /<(?:\w+:)?t\b(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRegex.exec(xml)) !== null) {
    const body = siMatch[1].replace(rPhRegex, "");
    let text = "";
    let tMatch: RegExpExecArray | null;
    tRegex.lastIndex = 0;
    while ((tMatch = tRegex.exec(body)) !== null) {
      text += decodeXmlEntities(tMatch[1]);
    }
    strings.push(text);
  }
  return strings;
}

function parseDateStyleIndices(xml: string): Map<number, XlsxTemporalType> {
  const customFmts = new Map<number, XlsxTemporalType>();
  const numFmtRegex = /<(?:\w+:)?numFmt\b([^>]*)\/?>/g;
  let nfMatch: RegExpExecArray | null;
  while ((nfMatch = numFmtRegex.exec(xml)) !== null) {
    const attrs = nfMatch[1];
    const idMatch = /\bnumFmtId="(\d+)"/.exec(attrs);
    const codeMatch = /\bformatCode="([^"]*)"/.exec(attrs);
    if (!idMatch || !codeMatch) continue;
    const id = parseInt(idMatch[1], 10);
    const kind = classifyCustomNumFmt(decodeXmlEntities(codeMatch[1]));
    if (kind) {
      customFmts.set(id, kind);
    }
  }

  const styleMap = new Map<number, XlsxTemporalType>();
  const cellXfsMatch = /<(?:\w+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:\w+:)?cellXfs>/.exec(
    xml
  );
  if (!cellXfsMatch) return styleMap;

  const xfRegex = /<(?:\w+:)?xf\b([^>]*)(?:\/>|>[\s\S]*?<\/(?:\w+:)?xf>)/g;
  let xfMatch: RegExpExecArray | null;
  let idx = 0;
  while ((xfMatch = xfRegex.exec(cellXfsMatch[1])) !== null) {
    const idMatch = /\bnumFmtId="(\d+)"/.exec(xfMatch[1]);
    if (idMatch) {
      const numFmtId = parseInt(idMatch[1], 10);
      const kind = customFmts.get(numFmtId) ?? classifyBuiltinNumFmt(numFmtId);
      if (kind) {
        styleMap.set(idx, kind);
      }
    }
    idx++;
  }
  return styleMap;
}

function colRefToIndex(ref: string): number {
  let idx = 0;
  let sawLetter = false;
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64);
      sawLetter = true;
    } else if (code >= 97 && code <= 122) {
      idx = idx * 26 + (code - 96);
      sawLetter = true;
    } else {
      break;
    }
  }
  return sawLetter ? idx - 1 : -1;
}

function extractInlineText(cellBody: string): string {
  const withoutRPh = cellBody.replace(
    /<(?:\w+:)?rPh\b[^>]*>[\s\S]*?<\/(?:\w+:)?rPh>/g,
    ""
  );
  const tRegex = /<(?:\w+:)?t\b(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g;
  let text = "";
  let tMatch: RegExpExecArray | null;
  while ((tMatch = tRegex.exec(withoutRPh)) !== null) {
    text += decodeXmlEntities(tMatch[1]);
  }
  return text;
}

function extractValueText(cellBody: string): string | null {
  const vMatch = /<(?:\w+:)?v\b(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/.exec(
    cellBody
  );
  return vMatch ? decodeXmlEntities(vMatch[1]) : null;
}

function mergeInferredType(
  existing: string | undefined,
  next: string
): string {
  if (!existing) return next;
  if (existing === next) return existing;
  if (
    (existing === "DATE" && next === "TIMESTAMP") ||
    (existing === "TIMESTAMP" && next === "DATE")
  ) {
    return "TIMESTAMP";
  }
  return "VARCHAR";
}

function parseSheetColumns(
  sheetBuf: Buffer,
  sharedStrings: string[] | null,
  dateStyles: Map<number, XlsxTemporalType>
): SchemaColumn[] {
  const prefix = sheetBuf
    .subarray(0, COLUMN_SCAN_PREFIX_BYTES)
    .toString("utf8");
  const sdStart = /<(?:\w+:)?sheetData\b[^>]*>/.exec(prefix);
  if (!sdStart) return [];
  const dataStart = sdStart.index + sdStart[0].length;
  const sdEndMatch = /<\/(?:\w+:)?sheetData>/.exec(prefix.slice(dataStart));
  const dataXml = sdEndMatch
    ? prefix.slice(dataStart, dataStart + sdEndMatch.index)
    : prefix.slice(dataStart);

  const rowRegex = /<(?:\w+:)?row\b[^>]*>([\s\S]*?)<\/(?:\w+:)?row>/g;
  const cellRegex = /<(?:\w+:)?c\b([^>]*)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g;

  let headerCols: Map<number, string> | null = null;
  const colTypes = new Map<number, string>();
  let sampledDataRows = 0;

  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(dataXml)) !== null) {
    const rowBody = rowMatch[1];
    let nextColIdx = 0;
    cellRegex.lastIndex = 0;
    let cellMatch: RegExpExecArray | null;

    if (!headerCols) {
      const candidate = new Map<number, string>();
      while ((cellMatch = cellRegex.exec(rowBody)) !== null) {
        const attrs = cellMatch[1];
        const body = cellMatch[2] ?? "";
        const refMatch = /\br="([^"]+)"/.exec(attrs);
        const colIdx = refMatch ? colRefToIndex(refMatch[1]) : nextColIdx;
        if (colIdx < 0) continue;
        nextColIdx = colIdx + 1;
        if (colIdx >= MAX_INFERRED_COLUMNS) continue;

        const typeMatch = /\bt="([^"]+)"/.exec(attrs);
        const cellType = typeMatch ? typeMatch[1] : "";
        let value = "";
        if (cellType === "s") {
          if (sharedStrings === null) return [];
          const rawIdx = extractValueText(body);
          const sIdx = rawIdx !== null ? parseInt(rawIdx, 10) : -1;
          value = sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : "";
        } else if (cellType === "inlineStr") {
          value = extractInlineText(body);
        } else {
          value = extractValueText(body) ?? "";
        }
        const trimmed = value.trim();
        if (trimmed) {
          candidate.set(colIdx, trimmed);
        }
      }
      if (candidate.size > 0) {
        headerCols = candidate;
      }
      continue;
    }

    while ((cellMatch = cellRegex.exec(rowBody)) !== null) {
      const attrs = cellMatch[1];
      const body = cellMatch[2] ?? "";
      const refMatch = /\br="([^"]+)"/.exec(attrs);
      const colIdx = refMatch ? colRefToIndex(refMatch[1]) : nextColIdx;
      if (colIdx < 0) continue;
      nextColIdx = colIdx + 1;
      if (!headerCols.has(colIdx)) continue;

      const typeMatch = /\bt="([^"]+)"/.exec(attrs);
      const cellType = typeMatch ? typeMatch[1] : "";
      let inferred: string | null = null;
      if (cellType === "s") {
        if (sharedStrings === null) return [];
        const rawIdx = extractValueText(body);
        const sIdx = rawIdx !== null ? parseInt(rawIdx, 10) : -1;
        const strVal =
          sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : "";
        if (strVal.trim().length > 0) inferred = "VARCHAR";
      } else if (cellType === "inlineStr") {
        if (extractInlineText(body).trim().length > 0) inferred = "VARCHAR";
      } else if (cellType === "str") {
        const raw = extractValueText(body);
        if (raw && raw.trim().length > 0) inferred = "VARCHAR";
      } else if (cellType === "b") {
        const raw = extractValueText(body);
        if (raw && raw.trim().length > 0) inferred = "BOOLEAN";
      } else if (cellType === "d") {
        const raw = extractValueText(body);
        if (raw && raw.trim().length > 0) {
          inferred =
            raw.includes("T") || raw.includes(":") ? "TIMESTAMP" : "DATE";
        }
      } else if (cellType === "e") {
        inferred = null;
      } else {
        const raw = extractValueText(body);
        if (raw !== null && raw.trim().length > 0) {
          const styleMatch = /\bs="(\d+)"/.exec(attrs);
          const styleIdx = styleMatch ? parseInt(styleMatch[1], 10) : -1;
          inferred =
            styleIdx >= 0 ? dateStyles.get(styleIdx) ?? "DOUBLE" : "DOUBLE";
        }
      }

      if (inferred) {
        colTypes.set(colIdx, mergeInferredType(colTypes.get(colIdx), inferred));
      }
    }

    sampledDataRows++;
    if (sampledDataRows >= MAX_SAMPLE_DATA_ROWS) break;
  }

  if (!headerCols || headerCols.size === 0) return [];
  const sortedIndices = Array.from(headerCols.keys()).sort((a, b) => a - b);
  return sortedIndices.map((idx) => ({
    name: headerCols!.get(idx)!,
    type: colTypes.get(idx) ?? "VARCHAR",
  }));
}

/**
 * Extract ordered worksheet names, instant `<dimension ref="..."/>` row-count
 * estimates, and inferred header columns/types from an `.xlsx` ZIP archive
 * without running a full workbook parse.
 * Returns `[]` if parsing fails so callers can gracefully fall back to DuckDB's default sheet.
 */
export function readXlsxSheetMetadata(filePath: string): XlsxSheetMeta[] {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > MAX_XLSX_STAT_BYTES) {
      return [];
    }
    const fileBuf = fs.readFileSync(filePath);
    const entries = indexZipEntries(fileBuf);
    if (!entries) return [];

    const workbookEntry = entries.get("xl/workbook.xml");
    if (!workbookEntry) return [];
    const workbookBuf = readIndexedZipEntry(
      fileBuf,
      workbookEntry,
      MAX_SHEET_UNCOMPRESSED_BYTES
    );
    if (!workbookBuf) return [];
    const workbookXml = workbookBuf.toString("utf8");

    const relsEntry = entries.get("xl/_rels/workbook.xml.rels");
    let relMap = new Map<string, string>();
    if (relsEntry) {
      try {
        const relsBuf = readIndexedZipEntry(
          fileBuf,
          relsEntry,
          MAX_SHEET_UNCOMPRESSED_BYTES
        );
        if (relsBuf) {
          relMap = parseWorkbookRels(relsBuf.toString("utf8"));
        }
      } catch {
        /* ignore malformed rels */
      }
    }

    const sharedStringsEntry = entries.get("xl/sharedStrings.xml");
    let sharedStrings: string[] | null = [];
    if (sharedStringsEntry) {
      sharedStrings = null;
      try {
        const ssBuf = readIndexedZipEntry(
          fileBuf,
          sharedStringsEntry,
          MAX_SHEET_UNCOMPRESSED_BYTES
        );
        if (ssBuf) {
          sharedStrings = parseSharedStrings(ssBuf.toString("utf8"));
        }
      } catch {
        sharedStrings = null;
      }
    }

    const stylesEntry = entries.get("xl/styles.xml");
    let dateStyles = new Map<number, XlsxTemporalType>();
    if (stylesEntry) {
      try {
        const stylesBuf = readIndexedZipEntry(
          fileBuf,
          stylesEntry,
          MAX_STYLES_UNCOMPRESSED_BYTES
        );
        if (stylesBuf) {
          dateStyles = parseDateStyleIndices(stylesBuf.toString("utf8"));
        }
      } catch {
        /* ignore malformed styles */
      }
    }

    const sheets: XlsxSheetMeta[] = [];
    const sheetRegex = /<(?:\w+:)?sheet\b([^>]*)\/?>/g;
    let match: RegExpExecArray | null;
    while ((match = sheetRegex.exec(workbookXml)) !== null) {
      const attrs = match[1];
      const nameRaw = getXmlAttr(attrs, "name");
      if (nameRaw === undefined) continue;
      const name = decodeXmlEntities(nameRaw);
      if (!name.trim()) continue;

      let estimatedRows = -1;
      let columns: SchemaColumn[] = [];
      const ridRaw = getXmlAttr(attrs, "r:id|id");
      const relTarget = ridRaw
        ? relMap.get(decodeXmlEntities(ridRaw))
        : undefined;
      if (relTarget) {
        const sheetEntry = entries.get(relTarget);
        if (sheetEntry) {
          try {
            const sheetBuf = readIndexedZipEntry(
              fileBuf,
              sheetEntry,
              MAX_SHEET_UNCOMPRESSED_BYTES
            );
            if (sheetBuf) {
              const prefix = sheetBuf
                .subarray(0, DIMENSION_SCAN_PREFIX_BYTES)
                .toString("utf8");
              const dimMatch = /<(?:\w+:)?dimension\b[^>]*\bref="([^"]+)"/.exec(
                prefix
              );
              if (dimMatch) {
                estimatedRows = parseDimensionEstimatedRows(dimMatch[1]);
              }
              if (estimatedRows < 0) {
                estimatedRows = countXmlWorksheetRows(sheetBuf);
              }
              columns = parseSheetColumns(sheetBuf, sharedStrings, dateStyles);
            }
          } catch {
            /* ignore single-sheet inflate/parse issues */
          }
        }
      }

      sheets.push({ name, estimatedRows, columns });
    }
    return sheets;
  } catch {
    return [];
  }
}

/**
 * Extract ordered worksheet names from an `.xlsx` ZIP archive's `xl/workbook.xml`.
 * Returns `[]` if parsing fails so callers can gracefully fall back to DuckDB's default sheet.
 */
export function readXlsxSheetNames(filePath: string): string[] {
  return readXlsxSheetMetadata(filePath).map((s) => s.name);
}
