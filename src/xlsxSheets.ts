import * as fs from "fs";
import * as zlib from "zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;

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

function readZipEntry(buf: Buffer, entryName: string): Buffer | null {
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

  for (let idx = 0; idx < totalEntries && cursor + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(cursor) !== CD_SIGNATURE) break;
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf
      .subarray(cursor + 46, cursor + 46 + fileNameLen)
      .toString("utf8");

    cursor += 46 + fileNameLen + extraLen + commentLen;

    if (name !== entryName) continue;
    if (
      localHeaderOffset + 30 > buf.length ||
      buf.readUInt32LE(localHeaderOffset) !== LOCAL_HEADER_SIGNATURE
    ) {
      return null;
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const payload = buf.subarray(dataStart, dataStart + compressedSize);
    if (compressionMethod === 0) return payload;
    if (compressionMethod === 8) return zlib.inflateRawSync(payload);
    return null;
  }

  return null;
}

/**
 * Extract ordered worksheet names from an `.xlsx` ZIP archive's `xl/workbook.xml`.
 * Returns `[]` if parsing fails so callers can gracefully fall back to DuckDB's default sheet.
 */
export function readXlsxSheetNames(filePath: string): string[] {
  try {
    const fileBuf = fs.readFileSync(filePath);
    const workbookXml = readZipEntry(fileBuf, "xl/workbook.xml");
    if (!workbookXml) return [];
    const xml = workbookXml.toString("utf8");
    const names: string[] = [];
    const sheetRegex = /<(?:\w+:)?sheet\b[^>]*\bname="([^"]*)"/g;
    let match: RegExpExecArray | null;
    while ((match = sheetRegex.exec(xml)) !== null) {
      const decoded = decodeXmlEntities(match[1]).trim();
      if (decoded) names.push(decoded);
    }
    return names;
  } catch {
    return [];
  }
}
