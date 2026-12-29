import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { createHash } from "node:crypto";
import { logInfo, logWarn, logError } from "./log.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// FTS5's query parser treats NUL as end-of-string, so a NUL inside a quoted
// phrase throws "unterminated string". Control characters become word breaks.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/** Escape a value for safe FTS5 phrase matching. Returns null if input is empty after stripping.
 *  Strips FTS5 operators and bracket characters; preserves hyphens (safe inside quoted phrases). */
export function escapeFts5(value: string): string | null {
  const cleaned = value.replace(CONTROL_CHARS, " ").replace(/[.*^():{}[\]\\]/g, "").replace(/"/g, '""').trim();
  if (!cleaned) return null;
  return `"${cleaned}"`;
}

/** What the FTS5 tokenizer sees of a word: no case, accents or punctuation. */
const tokenKey = (word: string) =>
  word.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();

/** Escape a multi-word value as individual AND-ed FTS5 terms.
 *  Returns null if fewer than 2 words remain after stripping.
 *  Repeats are dropped: they match nothing more, but FTS5 ranks every row once per term. */
export function escapeFts5Terms(value: string): string | null {
  const words = value.replace(CONTROL_CHARS, " ").replace(/[.*^():{}[\]\\"/]/g, " ").trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return null;
  const distinct = new Map(words.map(w => [tokenKey(w), w]));
  return [...distinct.values()].map(w => `"${w}"`).join(" AND ");
}

/** Build the ArtResearch.net resource URL for a notation. The notation is a
 *  path segment inside a `uri=` query-param value that is itself a URL, so it is
 *  percent-encoded twice. encodeURIComponent handles ':' '+' and friends but
 *  leaves '(' ')' alone, so those are encoded explicitly in the first pass. */
export function artResearchUrl(notation: string): string {
  const once = encodeURIComponent(notation).replace(
    /[()]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  const twice = encodeURIComponent(once);
  return `https://artresearch.net/resource/?uri=http%3A%2F%2Ficonclass.org%2F${twice}`;
}

/** Resolve a database path from environment variable or default data/ location.
 *  Returns null if the file doesn't exist at either location. */
export function resolveDbPath(envVarName: string, defaultFilename: string): string | null {
  const envPath = process.env[envVarName];
  if (envPath && fs.existsSync(envPath)) return envPath;

  const defaultPath = path.join(PROJECT_ROOT, "data", defaultFilename);
  if (fs.existsSync(defaultPath)) return defaultPath;

  return null;
}

// ─── DB download helper ─────────────────────────────────────────────

/** Timeout per download operation (single file or individual chunk). */
const DOWNLOAD_TIMEOUT_MS = 330_000;
/** A valid local copy can serve, so its refresh must not outlast the 360 s healthcheck. */
const REFRESH_TIMEOUT_MS = 30_000;

class DownloadTimeoutError extends Error {}

export interface DbSpec {
  name: string;
  pathEnvVar: string;
  urlEnvVar: string;
  defaultFile: string;
  /** SQL query that must succeed for the DB to be considered valid. */
  validationQuery: string;
  /** When true, re-download from urlEnvVar on every startup even if the local file passes validation.
   *  Use for small rolling-release sidecars whose content changes without a schema bump.
   *  The existing local file is preserved if the download or post-download validation fails.
   *  With a valid local file this is one single-file fetch: chunked assets are not probed. */
  refreshOnStartup?: boolean;
  /** SHA-256 of the database file itself, decompressed. A download that differs is refused;
   *  a local file is not checked. */
  sha256?: string;
  downloadTimeoutMs?: number;
  refreshTimeoutMs?: number;
}

function resolveDbPathForSpec(spec: DbSpec): string {
  return process.env[spec.pathEnvVar] || path.join(PROJECT_ROOT, "data", spec.defaultFile);
}

/** Generate the two-letter suffix that `split -b` produces for index i (0→aa, 1→ab, …). */
function chunkSuffix(i: number): string {
  return String.fromCharCode(97 + Math.floor(i / 26)) + String.fromCharCode(97 + (i % 26));
}

/** Fetch a single URL to a writable path, with timeout. */
async function fetchToFile(url: string, destPath: string, timeoutMs: number, flags: "w" | "a" = "w"): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { redirect: "follow", signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    await pipeline(res.body, fs.createWriteStream(destPath, { flags }));
  } catch (err) {
    if (controller.signal.aborted) throw new DownloadTimeoutError(`timed out after ${timeoutMs} ms: ${url}`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Try downloading a URL as split chunks (.part-aa, .part-ab, …).
 * Returns true if chunks were found and downloaded, false if no chunks exist.
 * Downloaded chunks are reassembled into `assembledPath` and decompressed to `destPath` if gzip.
 */
async function tryChunkedDownload(baseUrl: string, destPath: string, assembledPath: string, isGzip: boolean, timeoutMs: number): Promise<boolean> {
  let chunkCount = 0;

  for (let i = 0; ; i++) {
    const partUrl = `${baseUrl}.part-${chunkSuffix(i)}`;
    try {
      await fetchToFile(partUrl, assembledPath, timeoutMs, i === 0 ? "w" : "a");
      chunkCount++;
      logInfo(`chunk ${chunkCount} (${chunkSuffix(i)}) ✓`);
    } catch (err) {
      // A stall is not a missing chunk: falling through would spend a second timeout.
      if (err instanceof DownloadTimeoutError) throw err;
      if (i === 0) return false; // no chunks exist
      break; // end of chunk sequence
    }
  }

  logInfo(`${chunkCount} chunks downloaded, decompressing...`);
  if (isGzip) {
    await pipeline(fs.createReadStream(assembledPath), createGunzip(), fs.createWriteStream(destPath));
    fs.unlinkSync(assembledPath);
  } else {
    fs.renameSync(assembledPath, destPath);
  }
  return true;
}

/**
 * Ensure a SQLite database exists and passes validation.
 * Downloads from the URL env var if missing or invalid.
 * Supports both single-file and chunked (.part-aa/ab/…) release assets.
 */
export async function ensureDb(spec: DbSpec): Promise<void> {
  const dbPath = resolveDbPathForSpec(spec);
  const url = process.env[spec.urlEnvVar];
  const shouldRefresh = !!spec.refreshOnStartup && !!url;

  let localValid = false;
  if (fs.existsSync(dbPath)) {
    try {
      const { default: Database } = await import("better-sqlite3");
      const db = new Database(dbPath, { readonly: true });
      const row = db.prepare(spec.validationQuery).get();
      db.close();
      if (!row) throw new Error("validation query returned no rows");
      localValid = true;
    } catch {
      logWarn(`${spec.name} DB invalid or outdated — will re-download`);
    }
  }

  if (localValid && !shouldRefresh) return;
  if (!url) return;

  logInfo(shouldRefresh ? `Refreshing ${spec.name} DB from ${spec.urlEnvVar}...` : `Downloading ${spec.name} DB...`);
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const tmpPath = dbPath + ".tmp";
  const gzTmpPath = tmpPath + ".gz";
  try {
    const isGzip = url.endsWith(".gz");
    const timeoutMs = localValid
      ? spec.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS
      : spec.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS;

    // Try chunked download first (split-for-release.sh assets), fall back to single file
    const chunked = !localValid && await tryChunkedDownload(url, tmpPath, gzTmpPath, isGzip, timeoutMs);
    if (!chunked) {
      logInfo("single-file download...");
      await fetchToFile(url, isGzip ? gzTmpPath : tmpPath, timeoutMs);
      if (isGzip) {
        await pipeline(fs.createReadStream(gzTmpPath), createGunzip(), fs.createWriteStream(tmpPath));
        fs.unlinkSync(gzTmpPath);
      }
    }

    if (spec.sha256) {
      const hash = createHash("sha256");
      await pipeline(fs.createReadStream(tmpPath), hash);
      const actual = hash.digest("hex");
      if (actual !== spec.sha256) throw new Error(`SHA-256 mismatch: expected ${spec.sha256}, got ${actual}`);
    }

    // Validate the downloaded file before swapping it in. Protects against corrupt
    // downloads or schema-incompatible builds replacing a working local DB.
    const { default: Database } = await import("better-sqlite3");
    const newDb = new Database(tmpPath, { readonly: true });
    try {
      const row = newDb.prepare(spec.validationQuery).get();
      if (!row) throw new Error("validation query returned no rows on downloaded file");
    } finally {
      newDb.close();
    }

    fs.renameSync(tmpPath, dbPath);
    logInfo(`${spec.name} DB ready: ${dbPath}`);
  } catch (err) {
    logError(`Failed to download ${spec.name} DB`, err);
    for (const f of [tmpPath, gzTmpPath]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
}
