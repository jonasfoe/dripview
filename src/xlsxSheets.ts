import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;

const MAX_XLSX_STAT_BYTES = 50 * 1024 * 1024;
const MAX_SHEET_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_SHEET_UNKNOWN_COMPRESSED_BYTES = 2 * 1024 * 1024;
const DIMENSION_SCAN_PREFIX_BYTES = 16384;
const ROW_TAG_NEEDLE = Buffer.from("<row");

export interface XlsxSheetMeta {
  name: string;
  estimatedRows: number;
}

interface ZipEntryInfo {
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) =>
      String.fromCodePoint(parseInt(hex, 16))
    );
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
    const idMatch = /\bId="([^"]+)"/.exec(attrs);
    const targetMatch = /\bTarget="([^"]+)"/.exec(attrs);
    if (!idMatch || !targetMatch) continue;
    const id = decodeXmlEntities(idMatch[1]);
    const target = normalizeWorksheetTarget(decodeXmlEntities(targetMatch[1]));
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

/**
 * Extract ordered worksheet names and instant `<dimension ref="..."/>` row-count
 * estimates from an `.xlsx` ZIP archive without running a full workbook parse.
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

    const sheets: XlsxSheetMeta[] = [];
    const sheetRegex = /<(?:\w+:)?sheet\b([^>]*)\/?>/g;
    let match: RegExpExecArray | null;
    while ((match = sheetRegex.exec(workbookXml)) !== null) {
      const attrs = match[1];
      const nameMatch = /\bname="([^"]*)"/.exec(attrs);
      if (!nameMatch) continue;
      const name = decodeXmlEntities(nameMatch[1]).trim();
      if (!name) continue;

      let estimatedRows = -1;
      const ridMatch = /(?:\br:id|\bid)="([^"]+)"/.exec(attrs);
      const relTarget = ridMatch
        ? relMap.get(decodeXmlEntities(ridMatch[1]))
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
            }
          } catch {
            /* ignore single-sheet inflate/parse issues */
          }
        }
      }

      sheets.push({ name, estimatedRows });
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
