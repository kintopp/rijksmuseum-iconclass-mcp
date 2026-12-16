/**
 * Coverage for the 2026-07-28 ("modern") MCP wire.
 *
 * The v1 client pinned in devDependencies caps at 2025-11-25, so test-tools.mjs
 * and warm-cache can only ever exercise the legacy handshake. claude.ai has
 * begun probing 2026-07-28 in production (a sibling server still on the v1 SDK
 * answers those probes with HTTP 400), so the modern path needs its own gate.
 * Everything here is raw fetch on purpose — do not "simplify" it by importing
 * the SDK client, which is exactly what cannot reach this wire.
 *
 * The modern wire has no initialize handshake. Each request carries:
 *   - MCP-Protocol-Version + Mcp-Method headers (Mcp-Name too, for tools/call)
 *   - a params._meta envelope with protocolVersion, clientInfo, clientCapabilities
 * Header and body must agree; the server rejects any disagreement.
 *
 * stdio has no header layer, so there the opening message alone picks the
 * era for the whole connection (section 8). A legacy `initialize` pins
 * 2025-11-25; a modern-enveloped request pins 2026-07-28.
 *
 * Client logging (HTTP): a modern tool call names its client from the envelope
 * on its own log line; a legacy client is named once, on an `initialize` line.
 * Failure modes: fields missing, the envelope's capability values leaking into
 * the log, a modern request also emitting an `initialize` line, or a legacy
 * initialize logged twice or not at all.
 *
 * Cache hints (SEP-2549, read only by the 2026-07-28 codec): server/discover and
 * tools/list carry a one-hour public hint on a healthy boot (section 9: the
 * fixture plus an empty embeddings table, so semantic search registers). Failure
 * modes: no hint (SDK default ttlMs 0 / private) on a healthy boot, a hint on a
 * degraded boot (sections 1, 7: the plain fixture has no embeddings), a hint
 * longer than an hour, cache fields leaking into tools/call results or onto the
 * 2025-11-25 wire, and capabilities.tools.listChanged left to the SDK's `true`.
 *
 * Run:  node scripts/tests/test-modern-wire.mjs
 * Requires: npm run build (runs on the fixture DB, so semantic search is off; the
 * embedding path over HTTP is covered in test-tools.mjs)
 */
import Database from "better-sqlite3";
import { assert, assertEq, section, atest, report } from "./_assert.mjs";
import { bootHttpServer, bootStdioServer } from "./_server.mjs";
import { fixtureEnv } from "./fixture-client.mjs";

const PORT = process.env.TEST_PORT ?? "31338";

const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";

/** The per-request envelope every modern-wire request must carry. */
const envelope = (version = MODERN) => ({
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientInfo": { name: "modern-wire-test", version: "0.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
});

const server = await bootHttpServer({ port: PORT, env: fixtureEnv("modern-http") });
const MCP_URL = server.url;

console.log(`\nServer up on ${MCP_URL}`);

// ── Wire helpers ────────────────────────────────────────────────

/** Both wires are accepted here: modern answers as JSON, legacy as an SSE frame. */
function parseBody(text) {
  try {
    return JSON.parse(text.replace(/^event:.*\ndata: /m, ""));
  } catch {
    return null;
  }
}

function post(headers, body) {
  return postTo(MCP_URL, headers, body);
}

async function postTo(url, headers, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, contentType: res.headers.get("content-type"), body: parseBody(await res.text()) };
}

// Well-formed modern requests: headers and envelope consistent with the body.
// The malformed variants in sections 4-5 build their own bodies inline, since
// the malformation is the thing under test.

const modernList = (version = MODERN) =>
  post(
    { "mcp-protocol-version": version, "mcp-method": "tools/list" },
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: envelope(version) } }
  );

const modernCall = (name, args) =>
  post(
    { "mcp-protocol-version": MODERN, "mcp-method": "tools/call", "mcp-name": name },
    {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: args, _meta: envelope() },
    }
  );

const modernDiscover = (send = post) =>
  send(
    { "mcp-protocol-version": MODERN, "mcp-method": "server/discover" },
    { jsonrpc: "2.0", id: 1, method: "server/discover", params: { supportedVersions: [MODERN], _meta: envelope() } }
  );

/** The SDK's never-cache default: what a result carries when no hint is set. */
const uncached = (r) => r != null && r.ttlMs === 0 && r.cacheScope === "private";
const noCacheFields = (r) => r != null && !("ttlMs" in r) && !("cacheScope" in r);
const toolOrder = (r) => (r.body?.result?.tools ?? []).map((t) => t.name).join(",");

const initialize = (version, headers = {}) =>
  post(headers, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "t", version: "0" } },
  });

/** The server's JSON log lines so far. */
const logLines = () =>
  server.stderr().split("\n").flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });

/** Log lines matching `pred`, polled: a line may land just after the response. */
async function waitForLines(pred, ms = 2_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = logLines().filter(pred);
    if (found.length || Date.now() > deadline) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ── Tests ───────────────────────────────────────────────────────

try {
  section("1. Modern wire — tools/list");

  const list = await modernList();
  assertEq(list.status, 200, "tools/list over the 2026-07-28 wire returns HTTP 200");
  assertEq(list.contentType, "application/json", "modern wire answers as application/json (not SSE)");
  assertEq(list.body?.result?.tools?.length, 6, "all 6 tools are listed");
  assertEq(
    list.body?.result?.tools?.map((t) => t.name).sort().join(","),
    "iconclass_browse_hierarchy,iconclass_count_artworks,iconclass_list_key_variants,iconclass_list_subtree,iconclass_lookup_notations,iconclass_search",
    "tool names match the registered set"
  );
  assertEq(
    list.body?.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.name,
    "rijksmuseum-iconclass-mcp",
    "result _meta carries serverInfo (modern replacement for the handshake's serverInfo)"
  );
  assert(
    !JSON.stringify(list.body.result).includes("$ref"),
    "emitted schemas stay $ref-free on the modern wire (Claude Desktop constraint)"
  );
  assert(
    list.body.result.tools.every((t) => t.inputSchema && t.outputSchema),
    "every tool still emits both inputSchema and outputSchema"
  );
  assert(uncached(list.body?.result), "degraded boot (no embeddings): tools/list carries the never-cache default");

  const lists = await Promise.all(Array.from({ length: 5 }, () => modernList()));
  assert(lists.every((r) => toolOrder(r) === toolOrder(list)), "tools/list order is the same on every request");

  const discover = await modernDiscover();
  assertEq(discover.status, 200, "server/discover returns HTTP 200");
  assert(uncached(discover.body?.result), "degraded boot: server/discover carries the never-cache default");
  assertEq(discover.body?.result?.capabilities?.tools?.listChanged, false,
    "server/discover advertises tools.listChanged: false (stateless, never sent)");

  section("2. Modern wire — tools/call");

  await atest("resolve returns content + structuredContent", async () => {
    const r = await modernCall("iconclass_lookup_notations", { notation: ["73D6"], lang: "en" });
    assertEq(r.status, 200, "resolve returns HTTP 200");
    assert(!r.body?.result?.isError, "resolve is not an error result");
    assertEq(r.body?.result?.content?.[0]?.type, "text", "resolve returns a text content block");
    assert(
      String(r.body?.result?.content?.[0]?.text ?? "").includes("73D6"),
      "resolve text mentions the requested notation"
    );
    assertEq(
      r.body?.result?.structuredContent?.notations?.[0]?.notation,
      "73D6",
      "structuredContent survives the modern encode seam"
    );
  });

  await atest("a tools/call result carries no cache fields", async () => {
    const r = await modernCall("iconclass_lookup_notations", { notation: ["73D6"], lang: "en" });
    assert(noCacheFields(r.body?.result), "tools/call result has neither ttlMs nor cacheScope");
  });

  await atest("browse returns the hierarchy payload", async () => {
    const r = await modernCall("iconclass_browse_hierarchy", { notation: "73D6", lang: "en" });
    assert(!r.body?.result?.isError, "browse is not an error result");
    assertEq(r.body?.result?.structuredContent?.notation, "73D6", "browse structuredContent.notation is correct");
    assert(
      Array.isArray(r.body?.result?.structuredContent?.entry?.path),
      "browse returns the ancestor path array"
    );
  });

  await atest("search (FTS) returns results", async () => {
    const r = await modernCall("iconclass_search", { query: "crucifixion", maxResults: 3, lang: "en" });
    assert(!r.body?.result?.isError, "FTS search is not an error result");
    assert(r.body?.result?.structuredContent?.results?.length > 0, "FTS search returns at least one result");
  });

  await atest("a tool error comes back as an isError result, not a JSON-RPC error", async () => {
    const r = await modernCall("iconclass_search", { semanticQuery: "ships on a stormy sea", maxResults: 3 });
    assertEq(r.body?.result?.isError, true, "semantic search without embeddings is an isError result");
    assertEq(
      r.body?.result?.content?.[0]?.text,
      "Semantic search requires embeddings and an embedding model (not available). Use query (keyword search) instead.",
      "the tool's error text is carried intact"
    );
  });

  await atest("strict Zod rejection still applies", async () => {
    const r = await modernCall("iconclass_lookup_notations", { notation: ["73D6"], bogusParam: true });
    assert(r.body?.result?.isError, "an unknown argument is rejected on the modern wire too");
    assert(
      String(r.body?.result?.content?.[0]?.text ?? "").includes("bogusParam"),
      "the rejection names the offending key"
    );
  });

  section("3. Modern wire — envelope validation");

  await atest("missing _meta is rejected", async () => {
    const r = await post(
      { "mcp-protocol-version": MODERN, "mcp-method": "tools/list" },
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }
    );
    assertEq(r.status, 400, "missing _meta returns HTTP 400");
    assertEq(r.body?.error?.code, -32602, "missing _meta is -32602 (invalid params)");
    assert(
      r.body?.error?.data?.envelope?.missing?.includes("_meta"),
      "the error names _meta as the missing envelope key"
    );
  });

  await atest("missing protocolVersion inside _meta is rejected", async () => {
    const { "io.modelcontextprotocol/protocolVersion": _drop, ...partial } = envelope();
    const r = await post(
      { "mcp-protocol-version": MODERN, "mcp-method": "tools/list" },
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: partial } }
    );
    assertEq(r.status, 400, "incomplete envelope returns HTTP 400");
    assert(
      r.body?.error?.data?.envelope?.missing?.includes("io.modelcontextprotocol/protocolVersion"),
      "the error names the missing protocolVersion envelope key"
    );
  });

  section("4. Modern wire — header/body agreement");

  await atest("absent Mcp-Method header is rejected", async () => {
    const r = await post(
      { "mcp-protocol-version": MODERN },
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: envelope() } }
    );
    assertEq(r.status, 400, "absent Mcp-Method returns HTTP 400");
    assertEq(r.body?.error?.code, -32020, "absent Mcp-Method is -32020 (header/body disagreement)");
  });

  await atest("Mcp-Method disagreeing with the body is rejected", async () => {
    const r = await post(
      { "mcp-protocol-version": MODERN, "mcp-method": "tools/call" },
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: envelope() } }
    );
    assertEq(r.status, 400, "mismatched Mcp-Method returns HTTP 400");
    assertEq(r.body?.error?.code, -32020, "mismatched Mcp-Method is -32020");
    assertEq(r.body?.error?.data?.mismatch?.header, "tools/call", "the error reports the header's claim");
  });

  await atest("absent Mcp-Name on tools/call is rejected", async () => {
    const r = await post(
      { "mcp-protocol-version": MODERN, "mcp-method": "tools/call" },
      {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "iconclass_lookup_notations", arguments: { notation: ["73D6"] }, _meta: envelope() },
      }
    );
    assertEq(r.status, 400, "absent Mcp-Name returns HTTP 400");
    assertEq(r.body?.error?.code, -32020, "absent Mcp-Name is -32020");
  });

  await atest("a legacy initialize carrying a modern header is rejected", async () => {
    const r = await initialize(MODERN, { "mcp-protocol-version": MODERN });
    assertEq(r.status, 400, "mixing the legacy handshake with a modern header returns HTTP 400");
    assertEq(r.body?.error?.code, -32020, "the wire mix-up is -32020");
  });

  section("5. Modern wire — version negotiation");

  await atest("an unsupported future revision is refused with the supported list", async () => {
    const r = await modernList("2099-01-01");
    assertEq(r.status, 400, "an unknown revision returns HTTP 400");
    assertEq(r.body?.error?.code, -32022, "an unknown revision is -32022 (unsupported protocol version)");
    assert(
      r.body?.error?.data?.supported?.includes(MODERN),
      `the server advertises ${MODERN} as supported — the assertion that would fail on a v1 SDK`
    );
  });

  section("6. Modern wire — subscriptions/listen after a client disconnect");

  // A listen stream the client abandons must be torn down. If the disconnect
  // never reaches the SDK, the stream stays registered and its keep-alive
  // queues chunks forever (#427's heap leak); the observable symptom is the
  // SDK's per-handler cap (1024 open streams) refusing new subscriptions.
  const LISTEN_CAP = 1024;
  const listenAndDrop = async (id) => {
    const ac = new AbortController();
    const res = await fetch(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MODERN,
        "mcp-method": "subscriptions/listen",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id, method: "subscriptions/listen",
        params: { notifications: { toolsListChanged: true }, _meta: envelope() },
      }),
      signal: ac.signal,
    });
    const { value } = await res.body.getReader().read();
    ac.abort();
    return new TextDecoder().decode(value);
  };

  await atest(`a listen stream is still accepted after ${LISTEN_CAP} dropped ones`, async () => {
    const first = await listenAndDrop(1);
    if (!assert(first.includes("notifications/subscriptions/acknowledged"), "a listen stream is acknowledged")) return;
    for (let i = 2; i <= LISTEN_CAP; i++) await listenAndDrop(i);
    await new Promise((r) => setTimeout(r, 200));
    const next = await listenAndDrop(LISTEN_CAP + 1);
    assert(!next.includes("Subscription limit reached"), "dropped streams were released, so the cap is not hit");
    assert(next.includes("notifications/subscriptions/acknowledged"), "the next listen stream is acknowledged");
  });

  section("6b. Client logging");

  await atest("a modern tool call logs its client from the envelope", async () => {
    const CAP_VALUE = "cap-value-must-not-be-logged";
    const meta = {
      ...envelope(),
      "io.modelcontextprotocol/clientInfo": { name: "log-test-modern", version: "1.2.3" },
      "io.modelcontextprotocol/clientCapabilities": {
        sampling: { marker: CAP_VALUE },
        extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [CAP_VALUE] } },
      },
    };
    const r = await post(
      { "mcp-protocol-version": MODERN, "mcp-method": "tools/call", "mcp-name": "iconclass_lookup_notations" },
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "iconclass_lookup_notations", arguments: { notation: ["73D6"] }, _meta: meta } }
    );
    assert(!r.body?.result?.isError, "the call succeeds");
    const [line] = await waitForLines((l) => l.tool === "iconclass_lookup_notations" && l.client === "log-test-modern");
    if (assert(line !== undefined, "the tool-call line names the client")) {
      assertEq(line.client_version, "1.2.3", "it carries the client version");
      assertEq(line.protocol, MODERN, "it carries the protocol revision");
      assertEq(JSON.stringify(line.capabilities), JSON.stringify(["sampling", "extensions"]), "it lists capability names");
      assertEq(JSON.stringify(line.extensions), JSON.stringify(["io.modelcontextprotocol/ui"]), "it lists extension names");
    }
    assert(!server.stderr().includes(CAP_VALUE), "capability values never reach the log");
  });

  await atest("modern requests log no initialize line", async () => {
    assertEq(logLines().filter((l) => l.message === "initialize").length, 0, "no initialize line so far");
  });

  section("7. Legacy wire regression (the claude.ai path today)");

  await atest("a legacy initialize logs one line naming its client", async () => {
    const r = await post({}, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: LEGACY, capabilities: { roots: { listChanged: true } }, clientInfo: { name: "log-test-legacy", version: "4.5" } },
    });
    assertEq(r.body?.result?.protocolVersion, LEGACY, "the handshake succeeds");
    const lines = await waitForLines((l) => l.message === "initialize" && l.client === "log-test-legacy");
    await new Promise((res) => setTimeout(res, 200));
    const all = logLines().filter((l) => l.message === "initialize" && l.client === "log-test-legacy");
    assertEq(all.length, 1, "exactly one initialize line");
    if (assert(lines.length > 0, "the initialize line was logged")) {
      assertEq(lines[0].level, "info", "at info");
      assertEq(lines[0].client_version, "4.5", "it carries the client version");
      assertEq(lines[0].protocol, LEGACY, "it carries the negotiated revision");
      assertEq(JSON.stringify(lines[0].capabilities), JSON.stringify(["roots"]), "it lists capability names");
    }
  });

  await atest("the legacy handshake still negotiates 2025-11-25", async () => {
    const r = await initialize(LEGACY);
    assertEq(r.status, 200, "legacy initialize returns HTTP 200");
    assertEq(r.body?.result?.protocolVersion, LEGACY, "legacy initialize negotiates 2025-11-25");
    assert(noCacheFields(r.body?.result), "legacy initialize result has no cache fields");
    assertEq(r.body?.result?.capabilities?.tools?.listChanged, false, "legacy initialize advertises tools.listChanged: false");
    assert(
      String(r.contentType).includes("text/event-stream"),
      "legacy wire still answers as SSE (unchanged transport behaviour)"
    );
  });

  await atest("an older revision is still honoured", async () => {
    const r = await initialize("2025-06-18");
    assertEq(r.body?.result?.protocolVersion, "2025-06-18", "legacy initialize honours 2025-06-18");
  });

  await atest("legacy tools/list still works", async () => {
    const r = await post(
      { "mcp-protocol-version": LEGACY },
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }
    );
    assertEq(r.body?.result?.tools?.length, 6, "legacy tools/list still returns 6 tools");
  });
} finally {
  await server.stop();
}

// ── stdio ───────────────────────────────────────────────────────

section("8. Modern wire over stdio (body-only era selection)");

const modern = await bootStdioServer({ env: fixtureEnv("modern-stdio") });
try {
  await atest("a modern server/discover pins the connection to 2026-07-28", async () => {
    const r = await modern.request({
      jsonrpc: "2.0", id: 1, method: "server/discover",
      params: { supportedVersions: [MODERN], _meta: envelope() },
    });
    assert(r.result?.supportedVersions?.includes(MODERN), `discover advertises ${MODERN}`);
    assertEq(r.result?.resultType, "complete", "discover carries the modern resultType");
    assertEq(
      r.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.name,
      "rijksmuseum-iconclass-mcp",
      "serverInfo is relocated into _meta on the modern wire"
    );
  });

  await atest("tools/list over modern stdio returns the tool list", async () => {
    const r = await modern.request({
      jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: envelope() },
    });
    assertEq(r.result?.tools?.length, 6, "modern stdio tools/list returns 6 tools");
  });

  await atest("tools/call over modern stdio returns structuredContent", async () => {
    const r = await modern.request({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "iconclass_lookup_notations", arguments: { notation: ["73D6"], lang: "en" }, _meta: envelope() },
    });
    assert(!r.result?.isError, "resolve is not an error result");
    assertEq(
      r.result?.structuredContent?.notations?.[0]?.notation,
      "73D6",
      "structuredContent survives the modern stdio encode seam"
    );
  });

  await atest("a legacy initialize on a modern-pinned connection is refused", async () => {
    const r = await modern.request({
      jsonrpc: "2.0", id: 4, method: "initialize",
      params: { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: "t", version: "0" } },
    });
    assertEq(r.error?.code, -32022, "era is pinned per connection: legacy request is -32022");
    assert(r.error?.data?.supported?.includes(MODERN), "the refusal names the pinned revision");
  });
} finally {
  await modern.stop();
}

const legacy = await bootStdioServer({ env: fixtureEnv("legacy-stdio") });
try {
  await atest("a legacy initialize still pins the connection to 2025-11-25", async () => {
    const r = await legacy.request({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: "t", version: "0" } },
    });
    assertEq(r.result?.protocolVersion, LEGACY, "legacy stdio initialize negotiates 2025-11-25");
    legacy.notify({ jsonrpc: "2.0", method: "notifications/initialized" });
  });

  await atest("legacy stdio tools/list still works", async () => {
    const r = await legacy.request({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    assertEq(r.result?.tools?.length, 6, "legacy stdio tools/list still returns 6 tools");
  });
} finally {
  await legacy.stop();
}

// ── healthy boot: cache hints ───────────────────────────────────

section("9. Cache hints on a healthy boot (HTTP)");

// The fixture leaves the embeddings out; an empty table plus the model metadata is
// enough for the server to register semantic search. tools/list never reads the
// vectors, and MCP_SKIP_STARTUP_WARM keeps the model from loading.
const healthyEnv = fixtureEnv("modern-healthy");
{
  const db = new Database(healthyEnv.ICONCLASS_DB_PATH);
  db.exec("CREATE TABLE iconclass_embeddings (notation TEXT PRIMARY KEY, embedding BLOB NOT NULL)");
  const meta = db.prepare("INSERT INTO version_info (key, value) VALUES (?, ?)");
  meta.run("embedding_dimensions", "768");
  meta.run("embedding_query_model", "onnx-community/embeddinggemma-2-ONNX");
  meta.run("embedding_query_model_revision", "daa72c51243991dfcaf9f9137d2c573d8f7790c0");
  db.close();
}
const healthy = await bootHttpServer({
  port: String(Number(PORT) + 1),
  env: { ...healthyEnv, MCP_SKIP_STARTUP_WARM: "1" },
  echoStderr: false,
});
const postHealthy = (headers, body) => postTo(healthy.url, headers, body);
const ONE_HOUR = { ttlMs: 3_600_000, cacheScope: "public" };
try {
  await atest("the boot is healthy (semantic mode offered)", async () => {
    const r = await postHealthy(
      { "mcp-protocol-version": MODERN, "mcp-method": "tools/list" },
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: envelope() } }
    );
    const search = r.body?.result?.tools?.find((t) => t.name === "iconclass_search");
    if (assert(search != null, "iconclass_search is listed")) {
      assert(!search.description.includes("[currently unavailable"), "search does not mark semantic mode unavailable");
    }
    assertEq(r.body?.result?.ttlMs, ONE_HOUR.ttlMs, "tools/list ttlMs is one hour");
    assertEq(r.body?.result?.cacheScope, ONE_HOUR.cacheScope, "tools/list cacheScope is public");
  });

  await atest("server/discover carries the one-hour public hint", async () => {
    const r = await modernDiscover(postHealthy);
    assertEq(r.body?.result?.ttlMs, ONE_HOUR.ttlMs, "server/discover ttlMs is one hour");
    assertEq(r.body?.result?.cacheScope, ONE_HOUR.cacheScope, "server/discover cacheScope is public");
    assertEq(r.body?.result?.capabilities?.tools?.listChanged, false, "server/discover advertises tools.listChanged: false");
  });

  await atest("a tools/call result carries no cache fields", async () => {
    const r = await postHealthy(
      { "mcp-protocol-version": MODERN, "mcp-method": "tools/call", "mcp-name": "iconclass_lookup_notations" },
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "iconclass_lookup_notations", arguments: { notation: ["73D6"] }, _meta: envelope() } }
    );
    if (assert(!r.body?.result?.isError, "resolve is not an error result")) {
      assert(noCacheFields(r.body.result), "tools/call result has neither ttlMs nor cacheScope");
    }
  });

  await atest("the 2025-11-25 wire carries no cache fields", async () => {
    const init = await postHealthy({}, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: "t", version: "0" } },
    });
    assertEq(init.body?.result?.protocolVersion, LEGACY, "legacy initialize negotiates 2025-11-25");
    assert(noCacheFields(init.body?.result), "legacy initialize result has no cache fields");
    const ll = await postHealthy({ "mcp-protocol-version": LEGACY }, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    assertEq(ll.body?.result?.tools?.length, 6, "legacy tools/list returns 6 tools");
    assert(noCacheFields(ll.body?.result), "legacy tools/list has no cache fields");
  });
} finally {
  await healthy.stop();
}

report();
