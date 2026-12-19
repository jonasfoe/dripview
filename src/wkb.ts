export const DEFAULT_MAX_WKT_CHARS = 65_536;

const MAX_WKB_DEPTH = 16;

const EWKB_Z_FLAG = 0x80000000;
const EWKB_M_FLAG = 0x40000000;
const EWKB_SRID_FLAG = 0x20000000;
const EWKB_TYPE_MASK = 0x1fffffff;

const GEOM_TYPE_NAMES: Record<number, string> = {
  1: "POINT",
  2: "LINESTRING",
  3: "POLYGON",
  4: "MULTIPOINT",
  5: "MULTILINESTRING",
  6: "MULTIPOLYGON",
  7: "GEOMETRYCOLLECTION",
};

interface WkbReader {
  readonly view: DataView;
  readonly byteLength: number;
  offset: number;
  readonly maxChars: number;
  out: string;
  truncated: boolean;
}

function append(r: WkbReader, chunk: string): boolean {
  if (r.truncated) return false;
  if (r.out.length + chunk.length > r.maxChars) {
    const remaining = Math.max(0, r.maxChars - r.out.length);
    if (remaining > 0) {
      r.out += chunk.slice(0, remaining);
    }
    r.truncated = true;
    return false;
  }
  r.out += chunk;
  return true;
}

function readUint8(r: WkbReader): number | null {
  if (r.offset + 1 > r.byteLength) return null;
  const v = r.view.getUint8(r.offset);
  r.offset += 1;
  return v;
}

function readUint32(r: WkbReader, le: boolean): number | null {
  if (r.offset + 4 > r.byteLength) return null;
  const v = r.view.getUint32(r.offset, le);
  r.offset += 4;
  return v;
}

function readFloat64(r: WkbReader, le: boolean): number | null {
  if (r.offset + 8 > r.byteLength) return null;
  const v = r.view.getFloat64(r.offset, le);
  r.offset += 8;
  return v;
}

function formatCoord(n: number): string {
  return Object.is(n, -0) ? "0" : String(n);
}

function readHeader(
  r: WkbReader
): { le: boolean; baseType: number; hasZ: boolean; hasM: boolean } | null {
  const order = readUint8(r);
  if (order !== 0 && order !== 1) return null;
  const le = order === 1;

  const rawType = readUint32(r, le);
  if (rawType === null) return null;

  let hasZ = (rawType & EWKB_Z_FLAG) !== 0;
  let hasM = (rawType & EWKB_M_FLAG) !== 0;
  const hasSrid = (rawType & EWKB_SRID_FLAG) !== 0;

  if (hasSrid) {
    if (readUint32(r, le) === null) return null;
  }

  const maskedType = rawType & EWKB_TYPE_MASK;
  const isoDim = Math.floor(maskedType / 1000);
  const baseType = maskedType % 1000;
  if (!(baseType in GEOM_TYPE_NAMES)) return null;

  if (isoDim === 1) {
    hasZ = true;
  } else if (isoDim === 2) {
    hasM = true;
  } else if (isoDim === 3) {
    hasZ = true;
    hasM = true;
  } else if (isoDim !== 0) {
    return null;
  }

  return { le, baseType, hasZ, hasM };
}

function dimSuffix(hasZ: boolean, hasM: boolean): string {
  if (hasZ && hasM) return " ZM";
  if (hasZ) return " Z";
  if (hasM) return " M";
  return "";
}

function readPointCoords(
  r: WkbReader,
  le: boolean,
  coordCount: number
): { empty: boolean; text: string } | null {
  if (r.offset + coordCount * 8 > r.byteLength) return null;
  const coords: number[] = new Array(coordCount);
  let allNaN = true;
  for (let i = 0; i < coordCount; i++) {
    const val = readFloat64(r, le);
    if (val === null) return null;
    coords[i] = val;
    if (!Number.isNaN(val)) {
      allNaN = false;
    }
  }
  const xyEmpty = Number.isNaN(coords[0]) && Number.isNaN(coords[1]);
  if (allNaN || xyEmpty) {
    return { empty: true, text: "EMPTY" };
  }
  return { empty: false, text: coords.map(formatCoord).join(" ") };
}

function writeRingBody(
  r: WkbReader,
  le: boolean,
  coordCount: number
): boolean | null {
  const numPoints = readUint32(r, le);
  if (numPoints === null) return null;
  if (numPoints === 0) {
    return append(r, "EMPTY");
  }
  // Guard against absurd claimed point counts on malformed buffers.
  const minBytes = numPoints * coordCount * 8;
  if (r.offset + minBytes > r.byteLength) return null;
  if (!append(r, "(")) return false;
  for (let i = 0; i < numPoints; i++) {
    if (i > 0 && !append(r, ", ")) return false;
    const pt = readPointCoords(r, le, coordCount);
    if (!pt) return null;
    if (!append(r, pt.text)) return false;
  }
  return append(r, ")");
}

function writePolygonBody(
  r: WkbReader,
  le: boolean,
  coordCount: number
): boolean | null {
  const numRings = readUint32(r, le);
  if (numRings === null) return null;
  if (numRings === 0) {
    return append(r, "EMPTY");
  }
  if (!append(r, "(")) return false;
  for (let i = 0; i < numRings; i++) {
    if (i > 0 && !append(r, ", ")) return false;
    const ok = writeRingBody(r, le, coordCount);
    if (ok === null) return null;
    if (!ok) return false;
  }
  return append(r, ")");
}

function writeGeometry(
  r: WkbReader,
  depth: number,
  options?: { bareChild?: boolean; expectedBaseType?: number }
): boolean | null {
  if (depth > MAX_WKB_DEPTH) return null;
  const header = readHeader(r);
  if (!header) return null;
  const { le, baseType, hasZ, hasM } = header;
  if (
    options?.expectedBaseType !== undefined &&
    baseType !== options.expectedBaseType
  ) {
    return null;
  }

  const coordCount = 2 + (hasZ ? 1 : 0) + (hasM ? 1 : 0);
  const bare = Boolean(options?.bareChild);
  const prefix = `${GEOM_TYPE_NAMES[baseType]}${dimSuffix(hasZ, hasM)} `;

  switch (baseType) {
    case 1: {
      const pt = readPointCoords(r, le, coordCount);
      if (!pt) return null;
      if (bare) {
        return append(r, pt.text);
      }
      return append(r, pt.empty ? `${prefix}EMPTY` : `${prefix}(${pt.text})`);
    }
    case 2: {
      if (!bare && !append(r, prefix)) return false;
      return writeRingBody(r, le, coordCount);
    }
    case 3: {
      if (!bare && !append(r, prefix)) return false;
      return writePolygonBody(r, le, coordCount);
    }
    case 4:
    case 5:
    case 6: {
      const numGeoms = readUint32(r, le);
      if (numGeoms === null) return null;
      if (!append(r, prefix)) return false;
      if (numGeoms === 0) {
        return append(r, "EMPTY");
      }
      if (!append(r, "(")) return false;
      const childBaseType = baseType - 3;
      for (let i = 0; i < numGeoms; i++) {
        if (i > 0 && !append(r, ", ")) return false;
        const ok = writeGeometry(r, depth + 1, {
          bareChild: true,
          expectedBaseType: childBaseType,
        });
        if (ok === null) return null;
        if (!ok) return false;
      }
      return append(r, ")");
    }
    case 7: {
      const numGeoms = readUint32(r, le);
      if (numGeoms === null) return null;
      if (!append(r, prefix)) return false;
      if (numGeoms === 0) {
        return append(r, "EMPTY");
      }
      if (!append(r, "(")) return false;
      for (let i = 0; i < numGeoms; i++) {
        if (i > 0 && !append(r, ", ")) return false;
        const ok = writeGeometry(r, depth + 1);
        if (ok === null) return null;
        if (!ok) return false;
      }
      return append(r, ")");
    }
    default:
      return null;
  }
}

/**
 * Decode ISO/OGC Well-Known Binary (WKB) or PostGIS EWKB bytes into a readable
 * Well-Known Text (WKT) string matching DuckDB's `GEOMETRY::VARCHAR` output.
 * Returns `null` if the input is malformed, truncated, or exceeds nesting limits.
 */
export function formatWkbAsWkt(
  bytes: Uint8Array,
  opts?: { maxChars?: number }
): string | null {
  if (bytes.byteLength < 5) return null;
  const maxChars = Math.max(
    1,
    Math.floor(opts?.maxChars ?? DEFAULT_MAX_WKT_CHARS)
  );
  const reader: WkbReader = {
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    byteLength: bytes.byteLength,
    offset: 0,
    maxChars,
    out: "",
    truncated: false,
  };
  const ok = writeGeometry(reader, 0);
  if (ok === null) {
    return null;
  }
  if (reader.truncated) {
    return `${reader.out}… (${bytes.byteLength.toLocaleString("en-US")} bytes WKB)`;
  }
  return reader.out;
}
