export type ImageMimeType =
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp"
  | "image/bmp"
  | "image/x-icon"
  | "image/avif"
  | "image/svg+xml";

export const MAX_IMAGE_PREVIEW_BYTES = 10 * 1024 * 1024;
export const MAX_BUFFERED_RESULT_IMAGE_BYTES = 64 * 1024 * 1024;

export interface SniffedImageInfo {
  mime: ImageMimeType;
  formatLabel: string;
  width?: number;
  height?: number;
}

export interface DetectedImageBytes extends SniffedImageInfo {
  sourceKind: "blob" | "struct";
  bytes: Uint8Array;
  byteLength: number;
  path?: string;
}

export interface StoredCellImage extends Omit<DetectedImageBytes, "bytes"> {
  bytes: Uint8Array | null;
}

export interface CellImageBadge {
  row: number;
  col: number;
  mime: ImageMimeType;
  formatLabel: string;
  byteLength: number;
  width?: number;
  height?: number;
  path?: string;
}

export interface CellImagePreview {
  dataUrl: string;
  mime: ImageMimeType;
  formatLabel: string;
  byteLength: number;
  width?: number;
  height?: number;
  path?: string;
}

const IMAGE_STRUCT_BYTE_KEYS = ["bytes", "image", "data", "content", "img"] as const;
const IMAGE_STRUCT_PATH_KEYS = ["path", "filename", "name"] as const;
const IMAGE_JSON_URL_KEYS = [
  "bytes",
  "image",
  "data",
  "dataUrl",
  "url",
  "src",
  "thumbnail",
] as const;

const DATA_IMAGE_URI_RE =
  /^data:(image\/(?:png|jpeg|jpg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon|svg\+xml));base64,([A-Za-z0-9+/=\s]+)$/i;

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)
  );
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return readInt32LE(bytes, offset) >>> 0;
}

function asciiAt(bytes: Uint8Array, offset: number, expected: string): boolean {
  if (offset + expected.length > bytes.byteLength) return false;
  for (let i = 0; i < expected.length; i++) {
    if (bytes[offset + i] !== expected.charCodeAt(i)) return false;
  }
  return true;
}

export function normalizeImageMime(raw: string): ImageMimeType | null {
  const lower = raw.trim().toLowerCase();
  switch (lower) {
    case "image/png":
      return "image/png";
    case "image/jpeg":
    case "image/jpg":
      return "image/jpeg";
    case "image/gif":
      return "image/gif";
    case "image/webp":
      return "image/webp";
    case "image/bmp":
      return "image/bmp";
    case "image/x-icon":
    case "image/vnd.microsoft.icon":
      return "image/x-icon";
    case "image/avif":
      return "image/avif";
    case "image/svg+xml":
      return "image/svg+xml";
    default:
      return null;
  }
}

export function imageMimeLabel(mime: ImageMimeType): string {
  switch (mime) {
    case "image/png":
      return "PNG";
    case "image/jpeg":
      return "JPEG";
    case "image/gif":
      return "GIF";
    case "image/webp":
      return "WebP";
    case "image/bmp":
      return "BMP";
    case "image/x-icon":
      return "ICO";
    case "image/avif":
      return "AVIF";
    case "image/svg+xml":
      return "SVG";
  }
}

export function imageMimeToExt(mime: ImageMimeType): string {
  switch (mime) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/bmp":
      return "bmp";
    case "image/x-icon":
      return "ico";
    case "image/avif":
      return "avif";
    case "image/svg+xml":
      return "svg";
  }
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function sniffImageBytes(bytes: Uint8Array): SniffedImageInfo | null {
  const len = bytes.byteLength;
  if (len < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    let width: number | undefined;
    let height: number | undefined;
    if (len >= 24 && asciiAt(bytes, 12, "IHDR")) {
      const w = readUint32BE(bytes, 16);
      const h = readUint32BE(bytes, 20);
      if (w > 0 && h > 0) {
        width = w;
        height = h;
      }
    }
    return { mime: "image/png", formatLabel: "PNG", width, height };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", formatLabel: "JPEG" };
  }

  // GIF: GIF87a / GIF89a
  if (asciiAt(bytes, 0, "GIF87a") || asciiAt(bytes, 0, "GIF89a")) {
    const w = readUint16LE(bytes, 6);
    const h = readUint16LE(bytes, 8);
    return {
      mime: "image/gif",
      formatLabel: "GIF",
      ...(w > 0 && h > 0 ? { width: w, height: h } : {}),
    };
  }

  // WebP: RIFF....WEBP
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) {
    return { mime: "image/webp", formatLabel: "WebP" };
  }

  // BMP: BM + valid DIB header size
  if (bytes[0] === 0x42 && bytes[1] === 0x4d && len >= 26) {
    const dibSize = readUint32LE(bytes, 14);
    if (
      dibSize === 12 ||
      dibSize === 40 ||
      dibSize === 52 ||
      dibSize === 56 ||
      dibSize === 108 ||
      dibSize === 124
    ) {
      const w = readInt32LE(bytes, 18);
      const h = Math.abs(readInt32LE(bytes, 22));
      return {
        mime: "image/bmp",
        formatLabel: "BMP",
        ...(w > 0 && h > 0 ? { width: w, height: h } : {}),
      };
    }
  }

  // ICO: 00 00 01 00 + non-zero count
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x01 &&
    bytes[3] === 0x00
  ) {
    const count = readUint16LE(bytes, 4);
    if (count >= 1 && count <= 256) {
      return { mime: "image/x-icon", formatLabel: "ICO" };
    }
  }

  // AVIF: ....ftypavif / ....ftypavis
  if (
    asciiAt(bytes, 4, "ftypavif") ||
    asciiAt(bytes, 4, "ftypavis")
  ) {
    return { mime: "image/avif", formatLabel: "AVIF" };
  }

  return null;
}

function readOptionalStructPath(obj: Record<string, unknown>): string | undefined {
  for (const key of IMAGE_STRUCT_PATH_KEYS) {
    const v = obj[key];
    if (typeof v === "string" && v.trim().length > 0) {
      return v.trim();
    }
  }
  return undefined;
}

export function extractImageFromRawCell(value: unknown): DetectedImageBytes | null {
  if (value === null || value === undefined) return null;

  if (value instanceof Uint8Array) {
    const info = sniffImageBytes(value);
    if (!info) return null;
    return {
      sourceKind: "blob",
      ...info,
      bytes: value,
      byteLength: value.byteLength,
    };
  }

  if (typeof value !== "object" || Array.isArray(value) || value instanceof Date) {
    return null;
  }

  const candidateObjs: Record<string, unknown>[] = [
    value as Record<string, unknown>,
  ];
  const maybeToJson = (value as { toJSON?: () => unknown }).toJSON;
  if (typeof maybeToJson === "function") {
    try {
      const converted = maybeToJson.call(value);
      if (converted && typeof converted === "object" && !Array.isArray(converted)) {
        candidateObjs.push(converted as Record<string, unknown>);
      }
    } catch {
      /* ignore toJSON errors */
    }
  }

  for (const obj of candidateObjs) {
    for (const key of IMAGE_STRUCT_BYTE_KEYS) {
      const rawBytes = obj[key];
      if (rawBytes instanceof Uint8Array) {
        const info = sniffImageBytes(rawBytes);
        if (!info) continue;
        const imgPath = readOptionalStructPath(obj);
        return {
          sourceKind: "struct",
          ...info,
          bytes: rawBytes,
          byteLength: rawBytes.byteLength,
          ...(imgPath ? { path: imgPath } : {}),
        };
      }
    }
  }

  return null;
}

export function extractCellImagesFromRawRows(
  rawRows: readonly unknown[][],
  maxTotalBytes = MAX_BUFFERED_RESULT_IMAGE_BYTES
): Map<string, StoredCellImage> {
  const result = new Map<string, StoredCellImage>();
  let bufferedBytes = 0;

  for (let r = 0; r < rawRows.length; r++) {
    const row = rawRows[r];
    if (!row) continue;
    for (let c = 0; c < row.length; c++) {
      const detected = extractImageFromRawCell(row[c]);
      if (!detected) continue;
      const canBuffer =
        detected.byteLength <= MAX_IMAGE_PREVIEW_BYTES &&
        bufferedBytes + detected.byteLength <= maxTotalBytes;
      if (canBuffer) {
        bufferedBytes += detected.byteLength;
        result.set(`${r}:${c}`, {
          sourceKind: detected.sourceKind,
          mime: detected.mime,
          formatLabel: detected.formatLabel,
          byteLength: detected.byteLength,
          ...(detected.width !== undefined ? { width: detected.width } : {}),
          ...(detected.height !== undefined ? { height: detected.height } : {}),
          ...(detected.path !== undefined ? { path: detected.path } : {}),
          bytes: detected.bytes,
        });
      } else {
        result.set(`${r}:${c}`, {
          sourceKind: detected.sourceKind,
          mime: detected.mime,
          formatLabel: detected.formatLabel,
          byteLength: detected.byteLength,
          ...(detected.width !== undefined ? { width: detected.width } : {}),
          ...(detected.height !== undefined ? { height: detected.height } : {}),
          ...(detected.path !== undefined ? { path: detected.path } : {}),
          bytes: null,
        });
      }
    }
  }

  return result;
}

type NodeBufferLike = {
  from(input: ArrayBufferLike, byteOffset?: number, length?: number): {
    toString(encoding: string): string;
  };
  from(input: string, encoding: string): Uint8Array;
};

function getNodeBuffer(): NodeBufferLike | undefined {
  const b = (globalThis as { Buffer?: NodeBufferLike }).Buffer;
  return b && typeof b.from === "function" ? b : undefined;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const nodeBuf = getNodeBuffer();
  if (nodeBuf) {
    return nodeBuf.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
      "base64"
    );
  }
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytesPrefix(b64: string, maxBytes = 32): Uint8Array | null {
  const maxChars = Math.ceil(maxBytes / 3) * 4;
  const slice = b64.slice(0, maxChars);
  try {
    const nodeBuf = getNodeBuffer();
    if (nodeBuf) {
      return new Uint8Array(nodeBuf.from(slice, "base64"));
    }
    const bin = atob(slice);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function estimateBase64ByteLength(cleanB64: string): number {
  const len = cleanB64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (cleanB64.endsWith("==")) padding = 2;
  else if (cleanB64.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

function isValidBase64Body(cleanB64: string): boolean {
  if (cleanB64.length === 0 || cleanB64.length % 4 === 1) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64);
}

export function decodeImageDataUrl(
  dataUrl: string
): { mime: ImageMimeType; bytes: Uint8Array } | null {
  const match = DATA_IMAGE_URI_RE.exec(dataUrl.trim());
  if (!match) return null;
  const mime = normalizeImageMime(match[1]);
  if (!mime) return null;
  const cleanB64 = match[2].replace(/\s+/g, "");
  if (!isValidBase64Body(cleanB64)) return null;
  const estLen = estimateBase64ByteLength(cleanB64);
  if (estLen === 0 || estLen > MAX_IMAGE_PREVIEW_BYTES) return null;
  try {
    const nodeBuf = getNodeBuffer();
    if (nodeBuf) {
      const decoded = nodeBuf.from(cleanB64, "base64");
      const bytes = new Uint8Array(decoded.byteLength);
      bytes.set(decoded);
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_PREVIEW_BYTES) {
        return null;
      }
      return { mime, bytes };
    }
    const bin = atob(cleanB64);
    if (bin.length === 0 || bin.length > MAX_IMAGE_PREVIEW_BYTES) return null;
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return { mime, bytes };
  } catch {
    return null;
  }
}

export function toCellImagePreview(
  stored: Pick<
    StoredCellImage,
    "bytes" | "mime" | "formatLabel" | "byteLength" | "width" | "height" | "path"
  >
): CellImagePreview | null {
  if (!stored.bytes || stored.byteLength > MAX_IMAGE_PREVIEW_BYTES) {
    return null;
  }
  const b64 = bytesToBase64(stored.bytes);
  return {
    dataUrl: `data:${stored.mime};base64,${b64}`,
    mime: stored.mime,
    formatLabel: stored.formatLabel,
    byteLength: stored.byteLength,
    ...(stored.width !== undefined ? { width: stored.width } : {}),
    ...(stored.height !== undefined ? { height: stored.height } : {}),
    ...(stored.path !== undefined ? { path: stored.path } : {}),
  };
}

export function toCellImageBadge(
  row: number,
  col: number,
  info: Pick<
    CellImagePreview,
    "mime" | "formatLabel" | "byteLength" | "width" | "height" | "path"
  >
): CellImageBadge {
  return {
    row,
    col,
    mime: info.mime,
    formatLabel: info.formatLabel,
    byteLength: info.byteLength,
    ...(info.width !== undefined ? { width: info.width } : {}),
    ...(info.height !== undefined ? { height: info.height } : {}),
    ...(info.path !== undefined ? { path: info.path } : {}),
  };
}

function detectDataUriOrRawBase64(
  trimmed: string,
  pathHint?: string
): CellImagePreview | null {
  const dataMatch = DATA_IMAGE_URI_RE.exec(trimmed);
  if (dataMatch) {
    const mime = normalizeImageMime(dataMatch[1]);
    if (!mime) return null;
    const cleanB64 = dataMatch[2].replace(/\s+/g, "");
    if (!isValidBase64Body(cleanB64)) return null;
    const byteLength = estimateBase64ByteLength(cleanB64);
    if (byteLength === 0 || byteLength > MAX_IMAGE_PREVIEW_BYTES) return null;
    let width: number | undefined;
    let height: number | undefined;
    if (mime !== "image/svg+xml") {
      const prefix = base64ToBytesPrefix(cleanB64, 32);
      const sniffed = prefix ? sniffImageBytes(prefix) : null;
      if (sniffed?.width !== undefined) width = sniffed.width;
      if (sniffed?.height !== undefined) height = sniffed.height;
    }
    return {
      dataUrl: `data:${mime};base64,${cleanB64}`,
      mime,
      formatLabel: imageMimeLabel(mime),
      byteLength,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(pathHint ? { path: pathHint } : {}),
    };
  }

  // Raw base64 detection (strict prefix + length + alphabet checks)
  if (trimmed.length >= 32) {
    const looksPng = trimmed.startsWith("iVBORw0KGgo");
    const looksJpeg = trimmed.startsWith("/9j/");
    const looksGif =
      trimmed.startsWith("R0lGODlh") || trimmed.startsWith("R0lGODdh");
    const looksWebp = trimmed.startsWith("UklGR");
    const looksBmp = trimmed.startsWith("Qk");
    if (looksPng || looksJpeg || looksGif || looksWebp || looksBmp) {
      const cleanB64 = trimmed.replace(/\s+/g, "");
      if (!isValidBase64Body(cleanB64)) return null;
      const byteLength = estimateBase64ByteLength(cleanB64);
      if (byteLength < 16 || byteLength > MAX_IMAGE_PREVIEW_BYTES) return null;
      const prefix = base64ToBytesPrefix(cleanB64, 32);
      const sniffed = prefix ? sniffImageBytes(prefix) : null;
      if (!sniffed) return null;
      return {
        dataUrl: `data:${sniffed.mime};base64,${cleanB64}`,
        mime: sniffed.mime,
        formatLabel: sniffed.formatLabel,
        byteLength,
        ...(sniffed.width !== undefined ? { width: sniffed.width } : {}),
        ...(sniffed.height !== undefined ? { height: sniffed.height } : {}),
        ...(pathHint ? { path: pathHint } : {}),
      };
    }
  }

  return null;
}

export function detectImageInString(raw: string | null): CellImagePreview | null {
  if (!raw || raw.length < 32) return null;
  const trimmed = raw.trim();
  if (trimmed.length < 32) return null;

  if (trimmed.startsWith("data:image/") || trimmed.startsWith("DATA:IMAGE/")) {
    return detectDataUriOrRawBase64(trimmed);
  }

  const first = trimmed[0];
  if (first === "{" && trimmed.endsWith("}")) {
    if (trimmed.includes("data:image/") || trimmed.includes("DATA:IMAGE/")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          const pathHint = readOptionalStructPath(obj);
          for (const key of IMAGE_JSON_URL_KEYS) {
            const val = obj[key];
            if (typeof val === "string") {
              const found = detectDataUriOrRawBase64(val.trim(), pathHint);
              if (found) return found;
            }
          }
        }
      } catch {
        /* ignore malformed JSON */
      }
    }
    return null;
  }

  return detectDataUriOrRawBase64(trimmed);
}

export function buildCellImageRowMap(
  rows: readonly unknown[][],
  cellImages?: Map<string, StoredCellImage>
): WeakMap<unknown[], Map<number, StoredCellImage>> {
  const rowMap = new WeakMap<unknown[], Map<number, StoredCellImage>>();
  if (!cellImages || cellImages.size === 0) return rowMap;
  for (const [key, img] of cellImages) {
    const colon = key.indexOf(":");
    if (colon < 0) continue;
    const r = Number(key.slice(0, colon));
    const c = Number(key.slice(colon + 1));
    const rowArr = rows[r];
    if (!rowArr) continue;
    let colMap = rowMap.get(rowArr);
    if (!colMap) {
      colMap = new Map<number, StoredCellImage>();
      rowMap.set(rowArr, colMap);
    }
    colMap.set(c, img);
  }
  return rowMap;
}

export function collectPageImageBadges(
  pageRows: readonly unknown[][],
  rowMap?: WeakMap<unknown[], Map<number, StoredCellImage>>
): CellImageBadge[] {
  const badges: CellImageBadge[] = [];
  for (let r = 0; r < pageRows.length; r++) {
    const rowArr = pageRows[r];
    if (!rowArr) continue;
    const storedCols = rowMap?.get(rowArr);
    if (storedCols) {
      for (const [c, stored] of storedCols) {
        badges.push(toCellImageBadge(r, c, stored));
      }
    }
    for (let c = 0; c < rowArr.length; c++) {
      if (storedCols?.has(c)) continue;
      const cell = rowArr[c];
      if (typeof cell === "string" && cell.length >= 32) {
        const preview = detectImageInString(cell);
        if (preview) {
          badges.push(toCellImageBadge(r, c, preview));
        }
      }
    }
  }
  return badges;
}
