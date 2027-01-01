export type RemoteDatasetScheme =
  | "https"
  | "http"
  | "hf"
  | "s3"
  | "s3a"
  | "gs"
  | "r2"
  | "md";

export interface ParsedRemoteDatasetUri {
  raw: string;
  scheme: RemoteDatasetScheme;
  normalizedUri: string;
  displayLabel: string;
  tableName: string;
  fileName: string;
  isGlob: boolean;
  isMotherDuck: boolean;
  motherDuckDatabase?: string;
}

export interface PublicRemoteDatasetPreset {
  id: string;
  label: string;
  uri: string;
  format: string;
  description: string;
  browserCors: boolean;
}

/**
 * Curated public remote datasets for both DripView Desktop (`hf://`, `s3://`, `https://`, `md:`)
 * and the browser DuckDB-Wasm playground (only entries with `browserCors: true`).
 */
export const PUBLIC_REMOTE_DATASETS: readonly PublicRemoteDatasetPreset[] = [
  {
    id: "hf-sst2",
    label: "GLUE SST-2 Sentiment",
    uri: "hf://datasets/nyu-mll/glue/sst2/validation-00000-of-00001.parquet",
    format: "Parquet",
    description: "Hugging Face Parquet · 872 rows of movie sentiment labels",
    browserCors: true,
  },
  {
    id: "hf-imdb",
    label: "IMDb Movie Reviews (25k)",
    uri: "hf://datasets/stanfordnlp/imdb/plain_text/test-00000-of-00001.parquet",
    format: "Parquet",
    description: "Hugging Face Parquet · 25,000 review texts and labels",
    browserCors: true,
  },
  {
    id: "hf-mnist",
    label: "MNIST Digits (10k, Images)",
    uri: "hf://datasets/ylecun/mnist/mnist/test-00000-of-00001.parquet",
    format: "Parquet",
    description: "Hugging Face Parquet · 10,000 handwritten digit PNGs + labels (2.6 MB)",
    browserCors: true,
  },
  {
    id: "hf-beans",
    label: "Bean Leaf Photos (128, Images)",
    uri: "hf://datasets/AI-Lab-Makerere/beans/data/test-00000-of-00001.parquet",
    format: "Parquet",
    description: "Hugging Face Parquet · 128 color 500×500 JPEG leaf photos + disease labels",
    browserCors: true,
  },
  {
    id: "gh-diamonds",
    label: "Diamonds (53.9k)",
    uri: "https://raw.githubusercontent.com/mwaskom/seaborn-data/master/diamonds.csv",
    format: "CSV",
    description: "GitHub Raw CSV · 53,940 diamonds with carat, cut, color, price",
    browserCors: true,
  },
  {
    id: "gh-penguins",
    label: "Palmer Penguins",
    uri: "https://raw.githubusercontent.com/mwaskom/seaborn-data/master/penguins.csv",
    format: "CSV",
    description: "GitHub Raw CSV · 344 Antarctic penguin measurements",
    browserCors: true,
  },
  {
    id: "gh-sakila",
    label: "Sakila DVD Rental (16 tables, 21 FKs)",
    uri: "https://raw.githubusercontent.com/neilotoole/sq/master/drivers/duckdb/testdata/sakila.duckdb",
    format: "DuckDB",
    description: "GitHub Raw DuckDB · 16 tables, 7 views, 21 foreign keys — great for ER diagrams (21 MB)",
    browserCors: true,
  },
  {
    id: "nyc-taxi",
    label: "NYC Yellow Taxi (Jan 2024)",
    uri: "https://d37ci6vzurychx.cloudfront.net/trip-data/yellow_tripdata_2024-01.parquet",
    format: "Parquet",
    description: "CloudFront Parquet · ~3M rows (HTTP range requests, Desktop)",
    browserCors: false,
  },
] as const;

const REMOTE_SCHEME_RE = /^(?:(https?|hf|s3a?|gs|r2):\/\/|md:)/i;
const HF_BLOB_URL_RE =
  /^https?:\/\/huggingface\.co\/datasets\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i;
const HF_URI_RE =
  /^hf:\/\/datasets\/([^/]+)\/([^/@?#]+)(?:@([^/?#]+))?\/(.+)$/i;

function stripSurroundingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function sanitizeTableName(fileName: string): string {
  const withoutCompound = fileName
    .replace(/\.(?:csv|tsv|json|jsonl|ndjson)\.(?:gz|zst)$/i, "")
    .replace(/\.[^./\\]+$/, "");
  const clean = withoutCompound
    .replace(/[^a-zA-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!clean) return "remote_data";
  return /^\d/.test(clean) ? `t_${clean}` : clean;
}

const CLOUD_BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;

function isValidCloudBucket(bucket: string): boolean {
  return CLOUD_BUCKET_RE.test(bucket) && !bucket.includes("..");
}

function hasTraversalSegment(relPath: string): boolean {
  for (const seg of relPath.split(/[\\/]/)) {
    if (seg === "..") return true;
    try {
      if (decodeURIComponent(seg) === "..") return true;
    } catch {
      /* ignore malformed percent encoding */
    }
  }
  return false;
}

function extractPathWithoutQuery(uri: string): string {
  const qIdx = uri.indexOf("?");
  const hIdx = uri.indexOf("#");
  let end = uri.length;
  if (qIdx >= 0 && qIdx < end) end = qIdx;
  if (hIdx >= 0 && hIdx < end) end = hIdx;
  return uri.slice(0, end);
}

/**
 * Strip URL userinfo credentials (`user:pass@`) and query/fragment tokens
 * (such as presigned signatures or `motherduck_token`) before displaying a
 * remote dataset URI in labels, tooltips, or error messages.
 */
export function redactRemoteDatasetUri(raw: string): string {
  const cleaned = stripSurroundingQuotes(raw);
  const withoutQuery = extractPathWithoutQuery(cleaned);
  if (withoutQuery.toLowerCase().startsWith("md:")) {
    return withoutQuery;
  }
  return withoutQuery.replace(/^([a-z0-9+.-]+:\/\/)([^/?#]*@)/i, "$1");
}

/**
 * Returns true if `raw` is a remote dataset URI (`https://`, `http://`, `hf://`, `s3://`, `s3a://`,
 * `gs://`, `r2://`, or MotherDuck `md:`).
 */
export function isRemoteDatasetUri(raw: string): boolean {
  const cleaned = stripSurroundingQuotes(raw);
  return REMOTE_SCHEME_RE.test(cleaned);
}

/**
 * Parse and normalize a remote dataset URI for DripView Desktop and Web Playground.
 * Automatically rewrites Hugging Face `/blob/` web URLs to `/resolve/`.
 */
export function parseRemoteDatasetUri(raw: string): ParsedRemoteDatasetUri {
  const cleaned = stripSurroundingQuotes(raw);
  if (!cleaned) {
    throw new Error("Remote dataset URI cannot be empty.");
  }

  const safeInput = redactRemoteDatasetUri(cleaned);
  const match = cleaned.match(REMOTE_SCHEME_RE);
  if (!match) {
    throw new Error(
      `Unsupported remote URI scheme in '${safeInput}'. Supported schemes: hf://, s3://, gs://, r2://, https://, http://, and md:.`
    );
  }

  const isMotherDuck = cleaned.toLowerCase().startsWith("md:");
  if (isMotherDuck) {
    const rawAfterMd = cleaned.slice(3).trim();
    const qIdx = rawAfterMd.indexOf("?");
    const hIdx = rawAfterMd.indexOf("#");
    let end = rawAfterMd.length;
    if (qIdx >= 0 && qIdx < end) end = qIdx;
    if (hIdx >= 0 && hIdx < end) end = hIdx;
    const dbPart = rawAfterMd.slice(0, end).trim();
    const queryAndHash = rawAfterMd.slice(end);
    const motherDuckDatabase = dbPart || undefined;
    const baseUri = motherDuckDatabase ? `md:${motherDuckDatabase}` : "md:";
    const normalizedUri = `${baseUri}${queryAndHash}`;
    const label = motherDuckDatabase ? `md:${motherDuckDatabase}` : "MotherDuck";
    return {
      raw: cleaned,
      scheme: "md",
      normalizedUri,
      displayLabel: label,
      tableName: sanitizeTableName(motherDuckDatabase || "motherduck"),
      fileName: "",
      isGlob: false,
      isMotherDuck: true,
      motherDuckDatabase,
    };
  }

  const scheme = match[1].toLowerCase() as RemoteDatasetScheme;
  let normalizedUri = cleaned;

  if (scheme === "http" || scheme === "https") {
    const blobMatch = cleaned.match(HF_BLOB_URL_RE);
    if (blobMatch) {
      const [, owner, repo, rev, restPath] = blobMatch;
      normalizedUri = `https://huggingface.co/datasets/${owner}/${repo}/resolve/${rev}/${restPath}`;
    }
  }

  const redactedUri = redactRemoteDatasetUri(normalizedUri);
  const afterScheme = redactedUri.replace(/^[a-z0-9+.-]+:\/\//i, "");
  if (!afterScheme) {
    throw new Error(
      `Invalid remote URI '${redactedUri}': missing host or bucket path.`
    );
  }
  if (!afterScheme.includes("/")) {
    throw new Error(
      `Invalid remote URI '${redactedUri}': specify a file path or glob pattern after the host or bucket.`
    );
  }
  if (afterScheme.endsWith("/") && !/[*?[]/.test(afterScheme)) {
    throw new Error(
      `Remote URI '${redactedUri}' points to a directory. Specify a file path or a glob pattern (e.g. *.parquet).`
    );
  }

  const parts = afterScheme.split("/").filter(Boolean);
  const rawBase = parts[parts.length - 1] || parts[0] || "remote_data";
  let decodedBase = rawBase;
  try {
    decodedBase = decodeURIComponent(rawBase);
  } catch {
    /* keep raw segment */
  }
  const isGlob = /[*?[]/.test(afterScheme);
  const fileName = isGlob ? decodedBase : decodedBase;
  const displayLabel = isGlob
    ? parts.slice(-2).join("/")
    : decodedBase;

  return {
    raw: cleaned,
    scheme,
    normalizedUri,
    displayLabel,
    tableName: isGlob
      ? sanitizeTableName(parts[parts.length - 2] || "remote_data")
      : sanitizeTableName(fileName),
    fileName,
    isGlob,
    isMotherDuck: false,
  };
}

/**
 * Resolve a parsed remote URI into a browser-fetchable HTTPS/HTTP URL for DuckDB-Wasm.
 */
export function resolveBrowserRemoteUrl(
  parsed: ParsedRemoteDatasetUri
): { ok: true; url: string; fileName: string } | { ok: false; reason: string } {
  if (parsed.isMotherDuck) {
    return {
      ok: false,
      reason: "MotherDuck (md:) databases require DripView Desktop.",
    };
  }
  if (parsed.isGlob) {
    return {
      ok: false,
      reason: "Wildcard globs (*) on remote URLs require DripView Desktop.",
    };
  }

  switch (parsed.scheme) {
    case "https":
    case "http":
      return { ok: true, url: parsed.normalizedUri, fileName: parsed.fileName };
    case "hf": {
      const m = parsed.normalizedUri.match(HF_URI_RE);
      if (!m) {
        return {
          ok: false,
          reason:
            "Expected Hugging Face URI format: hf://datasets/<owner>/<repo>[@<rev>]/<path>",
        };
      }
      const [, owner, repo, rev, restPath] = m;
      const revision = rev || "main";
      if (
        hasTraversalSegment(owner) ||
        hasTraversalSegment(repo) ||
        hasTraversalSegment(revision) ||
        hasTraversalSegment(restPath)
      ) {
        return {
          ok: false,
          reason: "Invalid Hugging Face URI: path traversal ('..') is not allowed.",
        };
      }
      const url = `https://huggingface.co/datasets/${owner}/${repo}/resolve/${revision}/${restPath}`;
      try {
        if (new URL(url).hostname !== "huggingface.co") {
          return {
            ok: false,
            reason: "Invalid Hugging Face URI: resolved host mismatch.",
          };
        }
      } catch {
        return { ok: false, reason: "Invalid Hugging Face URI." };
      }
      return {
        ok: true,
        url,
        fileName: parsed.fileName,
      };
    }
    case "s3":
    case "s3a": {
      const rest = parsed.normalizedUri.replace(/^s3a?:\/\//i, "");
      const slash = rest.indexOf("/");
      if (slash <= 0 || slash === rest.length - 1) {
        return {
          ok: false,
          reason: "Expected S3 URI format: s3://<bucket>/<key>",
        };
      }
      const bucket = rest.slice(0, slash);
      const key = rest.slice(slash + 1);
      if (!isValidCloudBucket(bucket)) {
        return {
          ok: false,
          reason: `Invalid S3 bucket name '${bucket}'.`,
        };
      }
      const expectedHost = `${bucket}.s3.amazonaws.com`;
      const url = `https://${expectedHost}/${key}`;
      try {
        const resolvedHost = new URL(url).hostname;
        if (
          resolvedHost !== expectedHost ||
          !resolvedHost.endsWith(".s3.amazonaws.com")
        ) {
          return {
            ok: false,
            reason: "Invalid S3 URI: resolved host mismatch.",
          };
        }
      } catch {
        return { ok: false, reason: "Invalid S3 URI." };
      }
      return {
        ok: true,
        url,
        fileName: parsed.fileName,
      };
    }
    case "gs": {
      const rest = parsed.normalizedUri.replace(/^gs:\/\//i, "");
      const slash = rest.indexOf("/");
      if (slash <= 0 || slash === rest.length - 1) {
        return {
          ok: false,
          reason: "Expected GCS URI format: gs://<bucket>/<key>",
        };
      }
      const bucket = rest.slice(0, slash);
      const key = rest.slice(slash + 1);
      if (!isValidCloudBucket(bucket)) {
        return {
          ok: false,
          reason: `Invalid GCS bucket name '${bucket}'.`,
        };
      }
      if (hasTraversalSegment(key)) {
        return {
          ok: false,
          reason: "Invalid GCS URI: path traversal ('..') is not allowed.",
        };
      }
      const url = `https://storage.googleapis.com/${bucket}/${key}`;
      try {
        if (new URL(url).hostname !== "storage.googleapis.com") {
          return {
            ok: false,
            reason: "Invalid GCS URI: resolved host mismatch.",
          };
        }
      } catch {
        return { ok: false, reason: "Invalid GCS URI." };
      }
      return {
        ok: true,
        url,
        fileName: parsed.fileName,
      };
    }
    case "r2":
      return {
        ok: false,
        reason:
          "Private R2 (r2://) URIs require DripView Desktop or a public https:// R2 URL.",
      };
    case "md":
      return {
        ok: false,
        reason: "MotherDuck (md:) databases require DripView Desktop.",
      };
  }
}
