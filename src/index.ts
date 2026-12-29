#!/usr/bin/env node
import { McpServer, createMcpHandler, type McpServerOptions } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import express from "express";
import cors from "cors";
import compression from "compression";
import { execSync } from "node:child_process";
import fs from "node:fs";
import { createServer as createHttpServer } from "node:http";
import path from "node:path";
import { Readable, pipeline } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";

import { IconclassDb } from "./api/IconclassDb.js";
import { KeywordSearchPool } from "./api/KeywordSearchPool.js";
import { EmbeddingModel } from "./api/EmbeddingModel.js";
import { ensureDb, type DbSpec } from "./utils/db.js";
import { log, logInfo, logWarn, logError } from "./utils/log.js";
import { clientFields, ENVELOPE_REVISION } from "./utils/clientFields.js";
import {
  cachedFor,
  captureMemorySnapshot,
  formatMemorySnapshotDetailed,
  startGcObserver,
  type DbHandle,
} from "./utils/MemoryStats.js";
import { registerTools } from "./registration.js";
import {
  isAllowedHost,
  isAllowedOrigin,
  isLoopbackBind,
  parseMcpAllowedOrigins,
  resolveAllowedHosts,
  resolveBindHost,
} from "./utils/origin.js";
import { UsageStats } from "./utils/UsageStats.js";

const SERVER_NAME = "rijksmuseum-iconclass-mcp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf-8"));
const SERVER_VERSION: string = pkg.version;

function getGitCommit(): string {
  // Railway webhook deploys inject the SHA — no .git needed at runtime.
  if (process.env.RAILWAY_GIT_COMMIT_SHA) {
    return process.env.RAILWAY_GIT_COMMIT_SHA.slice(0, 7);
  }
  // `railway up` / CLI deploys — read the hash baked into dist/ at build time.
  try {
    const commitFile = new URL("commit.txt", import.meta.url);
    return fs.readFileSync(commitFile, "utf-8").trim();
  } catch { /* no build artifact */ }
  // Local dev with git repo available.
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
}

const GIT_COMMIT = getGitCommit();

// ─── Determine transport mode ────────────────────────────────────────

function shouldUseHttp(): boolean {
  return process.argv.includes("--http") || !!process.env.PORT;
}

function getHttpPort(): number {
  return parseInt(process.env.PORT ?? "3000", 10);
}

// Skips the page warm-up and the eager embedding-model load in both transports;
// the first semantic query loads the model. Set by the CLI (a one-shot keyword
// lookup shouldn't wait) and on Railway, where most scale-to-zero wakes are
// handshakes that never need the model.
const SKIP_STARTUP_WARM = process.env.MCP_SKIP_STARTUP_WARM === "1";

// ─── Database spec ──────────────────────────────────────────────────

const ICONCLASS_DB_SPEC: DbSpec = {
  name: "Iconclass",
  pathEnvVar: "ICONCLASS_DB_PATH",
  urlEnvVar: "ICONCLASS_DB_URL",
  defaultFile: "iconclass.db",
  validationQuery: "SELECT 1 FROM version_info WHERE key = 'schema_version' AND CAST(value AS INTEGER) >= 5",
  // Digest of the iconclass-db-latest release; a new release needs a new value.
  sha256: process.env.ICONCLASS_DB_SHA256?.trim() || "642bb6b9a0c261066e024a0761d652f37a8832d27baeebae8f5c1f814e278e0c",
};

const COUNTS_DB_SPEC: DbSpec = {
  name: "Counts",
  pathEnvVar: "COUNTS_DB_PATH",
  urlEnvVar: "COUNTS_DB_URL",
  defaultFile: "iconclass-counts.db",
  validationQuery: "SELECT 1 FROM version_info WHERE key = 'schema_version' AND CAST(value AS INTEGER) >= 3",
  refreshOnStartup: true,
};

// ─── Shared instances ───────────────────────────────────────────────

let iconclassDb: IconclassDb | null = null;
let embeddingModel: EmbeddingModel | null = null;
// Workers start on the first keyword search, so after initDatabase() has fetched the DBs.
const keywordSearch = new KeywordSearchPool();
// Per-tool usage telemetry (#326). Module-scope singleton: createServer() runs
// per-request in HTTP mode, so this must NOT be created inside it.
let usageStats: UsageStats | undefined;

function buildMemoryDbHandles(): DbHandle[] {
  return [
    { name: "iconclass", schema: "main", filePath: iconclassDb?.dbPath ?? null, db: iconclassDb?.rawDb ?? null },
    { name: "counts", schema: "counts", filePath: iconclassDb?.countsDbPath ?? null, db: iconclassDb?.rawDb ?? null },
  ];
}

async function initDatabase(): Promise<void> {
  await ensureDb(ICONCLASS_DB_SPEC);
  await ensureDb(COUNTS_DB_SPEC);
  iconclassDb = new IconclassDb();

  if (iconclassDb.embeddingsAvailable) {
    embeddingModel = new EmbeddingModel();
    // KICK OFF the model load without awaiting it — the ~seconds-long ONNX
    // init must not gate app.listen() / a scale-to-zero wake. embed() awaits
    // this same load lazily (so the first semantic query after a wake waits,
    // within the /mcp 30s net), and runStdio() awaits whenReady() to keep
    // stdio startup eager. warmCorePages() likewise moves off the boot path.
    // Under SKIP_STARTUP_WARM the first semantic query starts the load instead.
    if (!SKIP_STARTUP_WARM) embeddingModel.init();
  }

  // Per-tool usage telemetry (#326). Instantiated once here (both runStdio and
  // runHttp call initDatabase), shared read-only by every per-request server.
  usageStats = new UsageStats();
}

/** Non-blocking warm-up run AFTER the transport is serving: pages in the DB
 *  mmap regions and waits on the (already-kicked-off) model load, yielding to
 *  the event loop first so a concurrent /health or MCP `initialize` during a
 *  wake is never starved. Not awaited by HTTP mode. */
async function warmInBackground(): Promise<void> {
  const yieldTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  try {
    await yieldTick(); // let listen()'s callback + any queued wake requests flush first
    iconclassDb?.warmCorePages();
    await embeddingModel?.whenReady();
    logInfo("Background warmup complete");
    // One entry, not one per line: JSON-encoding collapses the multi-line
    // snapshot. Don't split it into a loop.
    logInfo(formatMemorySnapshotDetailed(captureMemorySnapshot(buildMemoryDbHandles())));
  } catch (err) {
    // Warm failure only costs latency on the first real query — the server serves.
    logWarn("Background warmup failed", err);
  }
}

// Stateless 2025 clients name themselves only in `initialize`, a request of its own
// whose server closes holding that identity; the tool calls that follow carry none.
// 2026-07-28 clients are named on each tool-call line instead (createLogger).
function logInitialize(mcp: McpServer): McpServer {
  const { server } = mcp;
  server.onclose = () => {
    const protocol = server.getNegotiatedProtocolVersion();
    const info = server.getClientVersion();
    if (!info || !protocol || protocol >= ENVELOPE_REVISION) return;
    logInfo("initialize", clientFields(info, protocol, server.getClientCapabilities()));
  };
  return mcp;
}

// ─── Create a configured McpServer ──────────────────────────────────

// Cache hints (SEP-2549), read only on the 2026-07-28 wire. The tool list and
// instructions are fixed for the process lifetime (the DB opens before the server
// answers), so they change only on deploy. Keep the TTL at an hour or less: every
// inputSchema is strict, so a client holding a pre-deploy tools/list gets hard
// errors until it expires. A degraded boot sends no hint (see createServer).
const DEPLOY_STABLE_CACHE_HINT = { ttlMs: 60 * 60 * 1000, cacheScope: "public" } as const;
const CACHE_HINTS: McpServerOptions["cacheHints"] = {
  "server/discover": DEPLOY_STABLE_CACHE_HINT,
  "tools/list": DEPLOY_STABLE_CACHE_HINT,
};

function createServer(): McpServer {
  // Without the DB no tools register, and without embeddings `search` is listed with
  // semantic mode marked unavailable. A fixed redeploy must reach clients at once.
  const healthy = !!(iconclassDb?.available && iconclassDb.embeddingsAvailable);
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      // listChanged explicitly false: the SDK fills a missing value with true, and
      // this stateless server never sends notifications/tools/list_changed.
      capabilities: { tools: { listChanged: false } },
      cacheHints: healthy ? CACHE_HINTS : undefined,
      instructions:
        "Iconclass subject classification explorer — a hierarchical taxonomy for art subjects " +
        "covering 1.3 million notations across 13 languages.\n\n" +

        "Notations are hierarchical and encode left-to-right: broader → narrower. " +
        "A parent notation covers all its descendants. " +
        "Key expansions add modifiers in parentheses (e.g. 25F23(+46) = beasts of prey, sleeping).\n\n" +

        "Collection presence shows which loaded collections have artworks for each notation. " +
        "Use collectionId to filter results to a specific collection.\n\n" +

        "Workflow: iconclass_search or iconclass_browse_hierarchy here to find notation codes, then pass them to a collection server's " +
        "search_artwork(iconclass=...) for artworks matching that subject; multiple codes are AND-combined.",
    }
  );

  if (iconclassDb?.available) {
    registerTools(server, iconclassDb, embeddingModel, keywordSearch, usageStats);
  }

  return server;
}

// ─── Stdio mode ─────────────────────────────────────────────────────

async function runStdio(): Promise<void> {
  await initDatabase();
  if (!iconclassDb?.available) {
    logError("FATAL: Iconclass DB is not available — cannot register tools. Exiting.");
    process.exit(1);
  }
  // stdio has no wake/connect-race concern, so keep startup eager: finish the
  // model load (kicked off non-blocking in initDatabase) and warm before serving.
  if (!SKIP_STARTUP_WARM) {
    await embeddingModel?.whenReady();
    iconclassDb.warmCorePages();
  }
  // The factory is invoked once per connection; the opening exchange pins the
  // era (2025-era clients are served exactly as the hand-wired transport did).
  serveStdio(() => createServer(), {
    onerror: (err) => logError("transport error", err),
  });
  // The transport closes on stdin EOF but leaves the exit to the event loop, which
  // a model load in flight keeps alive; exit as soon as the client hangs up.
  process.stdin.once("end", shutdown);
  logInfo(`${SERVER_NAME} v${SERVER_VERSION} running on stdio`);
}

// ─── HTTP mode ──────────────────────────────────────────────────────

let httpServer: import("node:http").Server | undefined;

const MAX_REQUEST_BODY_BYTES = 100 * 1024;
// Messages per JSON-RPC batch, which only the 2025-03-26 protocol has. The SDK allows 100, and
// semantic searches run one after another on the event loop.
const MAX_BATCH_MESSAGES = 8;
/** For a request to arrive, body included; a running call is not limited by it. */
const REQUEST_TIMEOUT_MS = 10_000;
const MEMORY_SNAPSHOT_TTL_MS = 5_000;
const REJECTED_BODY: Record<number, { code: number; message: string }> = {
  400: { code: -32700, message: "Parse error: the request body is not valid JSON" },
  413: { code: -32000, message: `Payload Too Large: Request body must not exceed ${MAX_REQUEST_BODY_BYTES} bytes` },
  415: { code: -32000, message: "Unsupported Media Type: compressed or non-UTF-8 request bodies are not accepted" },
};

// Static on purpose: nothing from the request may reach the page.
const LANDING_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Rijksmuseum Iconclass MCP</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1.25rem; line-height: 1.55; color: #222; }
  a { color: #1a5fb4; }
</style>
</head>
<body>
<h2>Rijksmuseum Iconclass MCP</h2>
<p>The <a href="https://github.com/kintopp/rijksmuseum-iconclass-mcp">rijksmuseum-iconclass-mcp server</a> lets you search and explore <a href="https://iconclass.org">Iconclass</a>, the classification system for the subjects of works of art, with the help of an AI assistant. It works with the <a href="https://github.com/iconclass/data">open-access Iconclass data</a> and was designed as a companion to the <a href="https://github.com/kintopp/rijksmuseum-mcp-plus">Rijksmuseum MCP+ server</a>.</p>
<p>Important: This web address is not meant to be opened in a web browser. Please follow <a href="https://github.com/kintopp/rijksmuseum-iconclass-mcp#installation">our instructions</a> to set up the rijksmuseum-iconclass-mcp server correctly.</p>
<p>If you still have difficulties using the rijksmuseum-iconclass-mcp server, please don't hesitate to <a href="mailto:rise@unibas.ch">contact</a> the <a href="https://rise.unibas.ch/en/">Research and Infrastructure Support</a> (RISE) group at the University of Basel for assistance.</p>
</body>
</html>
`;

// Glama's connector claim token, served at /.well-known/glama.json as the domain
// ownership proof (a *.up.railway.app host cannot carry a DNS TXT record).
const GLAMA_CLAIM = process.env.GLAMA_CLAIM?.trim() || undefined;

async function runHttp(): Promise<void> {
  // The token is public by design, but anything else in it would be served verbatim.
  if (GLAMA_CLAIM !== undefined && !/^[A-Za-z0-9_-]{1,200}$/.test(GLAMA_CLAIM)) {
    logError('FATAL: GLAMA_CLAIM is not a Glama claim token (letters, digits, "_" and "-" only). Exiting.');
    process.exit(1);
  }
  await initDatabase();
  if (!iconclassDb?.available) {
    logError("FATAL: Iconclass DB is not available — cannot register tools. Exiting.");
    process.exit(1);
  }
  const port = getHttpPort();
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use((_req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    // No includeSubDomains: other people's apps share Railway's up.railway.app.
    res.setHeader("Strict-Transport-Security", "max-age=31536000");
    next();
  });

  const allowedOrigins = process.env.ALLOWED_ORIGINS;
  app.use(
    cors({
      origin: allowedOrigins ? allowedOrigins.split(",") : "*",
    })
  );
  app.use(compression({ threshold: 1024 })); // gzip responses >= 1 KB

  // Origin and Host checks guard /mcp only: Railway's health probe sends its
  // own Host, and a 403 on /health would fail the deploy. cors() above has
  // already answered preflights.
  const originAllowlist = parseMcpAllowedOrigins(process.env.MCP_ALLOWED_ORIGINS);
  const bindHost = resolveBindHost(process.env);
  const allowedHosts = resolveAllowedHosts(process.env, bindHost);
  const allowNullOrigin = !isLoopbackBind(bindHost);
  if (originAllowlist === "*") logWarn("MCP origin validation disabled (MCP_ALLOWED_ORIGINS=*)");
  if (allowedHosts.length === 0) {
    log("warn", "MCP Host validation disabled: non-loopback bind and no MCP_ALLOWED_HOSTS", undefined, { bindHost });
  }
  app.use("/mcp", (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const forbidden = !isAllowedHost(req.headers.host, allowedHosts)
      ? "Host not allowed"
      : !isAllowedOrigin(req.headers.origin, originAllowlist, allowNullOrigin)
        ? "Origin not allowed"
        : undefined;
    if (!forbidden) {
      next();
      return;
    }
    log("warn", "MCP request rejected", undefined, { reason: forbidden, host: req.headers.host, origin: req.headers.origin });
    res.status(403).json({ jsonrpc: "2.0", error: { code: -32000, message: forbidden }, id: null });
  });
  // inflate: false rejects Content-Encoding'd bodies (415): MCP clients never
  // compress requests, and it keeps zlib/Brotli decoding off attacker input.
  app.use(express.json({ inflate: false, limit: MAX_REQUEST_BODY_BYTES }));

  // ── MCP endpoint (stateless — no sessions) ─────────────────────
  //
  // createMcpHandler invokes the server factory per request, so a fresh
  // McpServer still backs every POST: the SDK enforces one transport per
  // server (Protocol.connect rejects re-binding), so a shared server breaks
  // under concurrent POSTs. The expensive state — IconclassDb and
  // EmbeddingModel — is initialized once in initDatabase() and shared
  // read-only via the closure captured by registerTools().

  app.use("/mcp", (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!Array.isArray(req.body) || req.body.length <= MAX_BATCH_MESSAGES) {
      next();
      return;
    }
    log("warn", "MCP batch rejected", undefined, { messages: req.body.length });
    const message = `Batch must not exceed ${MAX_BATCH_MESSAGES} messages; send the rest in further requests.`;
    res.status(400).json({ jsonrpc: "2.0", error: { code: -32600, message }, id: null });
  });

  // 30s safety net — respond 504 before Railway's proxy kills the connection silently
  app.use("/mcp", (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.setTimeout(30_000, () => {
      if (!res.headersSent) {
        res.status(504).json({ error: "Request timeout" });
      }
    });
    next();
  });

  // One handler for the endpoint's lifetime; it invokes the factory per
  // request internally. 2026-era requests are served statelessly; 2025-era
  // clients fall back to the same `sessionIdGenerator: undefined` idiom this
  // replaces, so existing connectors keep working unchanged.
  const mcpHandler = createMcpHandler(() => logInitialize(createServer()), {
    // Fires for rejected client requests as well as serving failures.
    onerror: (err) => logWarn("MCP handler error", err),
  });

  app.post("/mcp", async (req: express.Request, res: express.Response) => {
    // A client disconnect must reach the SDK: without the signal and the
    // pipeline's cancel, an SSE response (subscriptions/listen) outlives its
    // socket and its keep-alive timer queues chunks forever (#427).
    const disconnect = new AbortController();
    res.on("close", () => disconnect.abort());
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        // Framing headers describe the raw stream express.json() already
        // consumed and decoded; re-sending them would misdescribe the body.
        if (key === "content-length" || key === "content-encoding") continue;
        if (typeof value === "string") headers.set(key, value);
        else if (Array.isArray(value)) for (const v of value) headers.append(key, v);
      }
      const response = await mcpHandler.fetch(
        new Request(`http://${req.headers.host ?? "localhost"}/mcp`, {
          method: "POST",
          headers,
          body: JSON.stringify(req.body),
          signal: disconnect.signal,
        }),
        { parsedBody: req.body }
      );
      res.status(response.status);
      response.headers.forEach((value, key) => {
        // Let Node recompute framing; compression middleware may transform.
        if (key === "content-length") return;
        res.setHeader(key, value);
      });
      if (response.body) {
        // pipeline (unlike pipe) destroys the source when res closes, which
        // cancels the web stream. A premature close is the client leaving.
        pipeline(Readable.fromWeb(response.body as ReadableStream), res, () => {});
      } else {
        res.end();
      }
    } catch (err) {
      logError("MCP endpoint error", err);
      if (!res.headersSent) {
        res.status(500).json({ error: "Internal server error" });
      }
    }
  });

  // A browser navigation gets a static page; MCP clients never accept text/html.
  // Vary: one URL answers HTML or 405 by Accept, so no cache may hand one to the other.
  app.all("/mcp", (req: express.Request, res: express.Response) => {
    res.vary("Accept");
    if (req.method === "GET" && /\btext\/html\b/i.test(req.headers.accept ?? "")) {
      res
        .set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
        .type("html")
        .send(LANDING_PAGE_HTML);
      return;
    }
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Method not allowed — this server is stateless (POST only)" });
  });

  // ── Health check ───────────────────────────────────────────────

  app.get("/health", (_req: express.Request, res: express.Response) => {
    res.json({
      status: "ok",
      server: SERVER_NAME,
      version: SERVER_VERSION,
      commit: GIT_COMMIT,
      notations: iconclassDb?.available ? "loaded" : "unavailable",
      embeddings: iconclassDb?.embeddingsAvailable ? "loaded" : "unavailable",
      collections: iconclassDb?.collections.map(c => c.collectionId) ?? [],
      countsDb: iconclassDb?.countsDbVersion ?? null,
    });
  });

  if (GLAMA_CLAIM) {
    app.get("/.well-known/glama.json", (_req: express.Request, res: express.Response) => {
      res.json({ $schema: "https://glama.ai/mcp/schemas/connector.json", claim: GLAMA_CLAIM });
    });
  }

  // ── Memory observability (issue #272) ──────────────────────────
  //
  // Startup logs a detailed snapshot; /debug/memory exposes the same shape
  // on demand. Unauthenticated to match /health — operational signal, not
  // sensitive.

  startGcObserver();
  const memorySnapshot = cachedFor(MEMORY_SNAPSHOT_TTL_MS, () => captureMemorySnapshot(buildMemoryDbHandles()));
  app.get("/debug/memory", (_req: express.Request, res: express.Response) => {
    res.json(memorySnapshot());
  });

  // Per-tool usage counters (#326). Same convention as /debug/memory:
  // unauthenticated operational signal — tool names, counts, latencies only.
  app.get("/debug/stats", (_req: express.Request, res: express.Response) => {
    res.json(usageStats?.toJSON() ?? { error: "usage stats not initialized" });
  });

  // ── Rejected requests ──────────────────────────────────────────
  //
  // express.json() fails here. Express's default handler answers in HTML and
  // writes the stack to bare stderr, which Railway tags level=error.
  app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const status = err.status ?? 500;
    const rejection = REJECTED_BODY[status];
    if (rejection) logWarn("Rejected MCP request body", err.message);
    else logError("MCP request error", err);
    res.status(rejection ? status : 500).json({
      jsonrpc: "2.0",
      error: rejection ?? { code: -32603, message: "Internal server error" },
      id: null,
    });
  });

  // ── Start ──────────────────────────────────────────────────────

  const listenAddress = () => {
    const a = httpServer?.address();
    return typeof a === "object" && a ? a.address : bindHost;
  };
  const onListening = () => {
    // scripts/tests/_server.mjs waits on the raw substring "listening on
    // http://" in stderr — keep it intact and on one line.
    logInfo(`${SERVER_NAME} v${SERVER_VERSION} listening on http://localhost:${port}`, {
      mcp: "POST /mcp",
      health: "GET /health",
      memory: "GET /debug/memory",
      stats: "GET /debug/stats",
      bindHost: listenAddress(),
    });
  };
  // Node answers 408 to a request that hasn't arrived whole in time; its default is 5 minutes.
  httpServer = createHttpServer({ requestTimeout: REQUEST_TIMEOUT_MS, connectionsCheckingInterval: 5_000 }, app);
  if (bindHost === undefined) httpServer.listen(port, onListening);
  else httpServer.listen(port, bindHost, onListening);

  // Warm AFTER listen() so /health + the DB-free MCP `initialize` handshake
  // answer within ~node-boot time on a cold scale-to-zero wake, instead of
  // waiting on the e5-base model load + mmap warm. The model load was already
  // kicked off (non-blocking) in initDatabase(); this pages in the DB and logs
  // a post-warm memory snapshot.
  if (!SKIP_STARTUP_WARM) void warmInBackground();
}

// ─── Graceful shutdown ──────────────────────────────────────────────

function shutdown() {
  logInfo("Shutting down...");
  // Flush at exit, not here: calls still in flight finish during the drain (#326).
  const exit: () => never = () => {
    usageStats?.flush();
    process.exit(0);
  };
  if (!httpServer) exit();

  // Backstop: force exit before SIGKILL if a connection never closes. Exit 0 —
  // Railway reports any non-zero exit on redeploy as "Deploy Crashed".
  const forceExit = setTimeout(() => {
    logWarn("Drain timed out; forcing exit.");
    exit();
  }, 5000);
  forceExit.unref();

  httpServer.closeIdleConnections(); // release idle keep-alive sockets
  httpServer.close(() => {
    // wait only on in-flight requests
    clearTimeout(forceExit);
    logInfo("All connections closed.");
    exit();
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// ─── Entry point ────────────────────────────────────────────────────

if (shouldUseHttp()) {
  runHttp().catch((err) => {
    logError("Failed to start HTTP server", err);
    process.exit(1);
  });
} else {
  runStdio().catch((err) => {
    logError("Failed to start stdio server", err);
    process.exit(1);
  });
}
