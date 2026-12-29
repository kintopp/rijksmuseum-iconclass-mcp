/**
 * Smoke test: HTTP mode handles concurrent /mcp POSTs without
 * "Already connected to a transport" or cross-request interference — each
 * request must get its own server instance. Also covers /debug/memory's
 * leak-tracking fields (#427): `heapAfterMajorGc` stays null if the GC
 * observer never fires or filters the wrong GC kind; `cgroup` is null on Linux
 * if memory.stat parsing breaks, or garbage off Linux.
 *
 * Response framing and body limits around the /mcp bridge, failure modes: a
 * Content-Length forwarded beside a gzipped body truncates it; SSE compressed or
 * buffered, so a listen stream's first frame never arrives; a body-less 202 that
 * won't decode; a non-JSON body read before it is refused, so a slow upload holds
 * the request; compressed request bodies accepted again (they must stay off zlib);
 * a batch over the limit run, or refused without naming the limit;
 * a body express.json rejects answered in HTML, or its stack written to bare
 * stderr, which Railway tags level=error; a client hanging up mid-body logged at
 * error; a request the SDK refuses logged nowhere, or at error.
 *
 * Browser landing page and headers: a browser GET /mcp gets the 405, or a
 * non-GET method accepting text/html gets the page; the page loses its CSP;
 * one URL answers HTML or 405 by Accept without Vary naming Accept
 * (Accept-Encoding alone doesn't count), so a cache could hand one to the
 * other; nosniff or HSTS missing, HSTS widened to includeSubDomains (other
 * apps share up.railway.app), or X-Powered-By advertising Express.
 *
 * Origin and Host checks: a foreign Origin answered on /mcp, or an allowed one
 * refused; a browser preflight refused, so a web client never gets to send; a
 * foreign Host answered by a local run (DNS rebinding); the Host check reaching
 * /health, which Railway probes with its own Host; a local run listening on all
 * interfaces; Origin null, which a sandboxed iframe sends, answered by a local run; a
 * request whose body never arrives kept open; MCP_ALLOWED_ORIGINS=* not disabling the Origin check, or doing so
 * silently; a hosted run refusing its Railway domain.
 *
 * Glama claim: /.well-known/glama.json answers without GLAMA_CLAIM, or serves
 * anything but the claim document with it, or answers a POST; a malformed token
 * starts the server.
 *
 * Run:  node scripts/tests/test-http-concurrency.mjs
 * Requires: npm run build (runs on the fixture DB)
 */
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { assert, assertEq, atest, section, report } from "./_assert.mjs";
import { bootHttpServer } from "./_server.mjs";
import { fixtureEnv } from "./fixture-client.mjs";

const PORT = process.env.TEST_PORT ?? "31337";

// ── Boot HTTP server ────────────────────────────────────────────

const server = await bootHttpServer({ port: PORT, env: fixtureEnv("http") });
const MCP_URL = server.url;

console.log(`\nServer up on ${MCP_URL}\n`);

// ── Run concurrent client sessions ──────────────────────────────

async function runSession(i) {
  return runSessionAt(MCP_URL, i);
}

async function runSessionAt(url, i) {
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const client = new Client({ name: `concurrent-${i}`, version: "0.1" });
  await client.connect(transport);
  const r = await client.callTool({
    name: "iconclass_lookup_notations",
    arguments: { notation: ["73D6"], lang: "en" },
  });
  await client.close();
  return r;
}

try {
  // Fire N sessions in parallel — each does its own initialize + tool call, so
  // overlapping requests would race a shared server's connect()/close().
  const N = 8;
  const results = await Promise.allSettled(
    Array.from({ length: N }, (_, i) => runSession(i))
  );

  const ok = results.filter(r => r.status === "fulfilled" && !r.value.isError);
  const rejected = results.filter(r => r.status === "rejected");
  const toolErr = results.filter(r => r.status === "fulfilled" && r.value.isError);

  if (rejected.length) {
    for (const e of rejected) console.error("  rejected:", e.reason?.message ?? e.reason);
  }
  if (toolErr.length) {
    for (const e of toolErr) console.error("  tool error:", JSON.stringify(e.value));
  }

  assert(ok.length === N, `${N} concurrent sessions all succeeded (got ${ok.length}/${N})`);
  assert(
    !server.stderr().includes("Already connected to a transport"),
    "no 'Already connected to a transport' errors in server logs"
  );
} finally {
  await server.stop();
}

// ── /debug/memory leak-tracking fields ─────────────────────────
// --gc-global makes every GC a major one, so a few requests guarantee one.

const memServer = await bootHttpServer({
  port: String(Number(PORT) + 1),
  env: fixtureEnv("http-memory"),
  nodeArgs: ["--gc-global"],
});
try {
  for (let i = 0; i < 3; i++) await runSessionAt(memServer.url, i);
  const m = await (await fetch(memServer.url.replace(/\/mcp$/, "/debug/memory"))).json();

  const gc = m.heapAfterMajorGc;
  if (assert(gc !== null && typeof gc === "object", "heapAfterMajorGc is recorded after a major GC")) {
    assert(gc.usedBytes > 0, `heapAfterMajorGc.usedBytes > 0 (got ${gc.usedBytes})`);
    assert(!Number.isNaN(Date.parse(gc.at)), `heapAfterMajorGc.at is a timestamp (got ${gc.at})`);
  }

  assertEq(m.databases?.length, 2, "/debug/memory lists both databases");
  assert(!JSON.stringify(m).includes(".db"), "/debug/memory names no file path");

  // Reading smaps blocks the event loop, so a burst of requests must not repeat it.
  const again = await (await fetch(memServer.url.replace(/\/mcp$/, "/debug/memory"))).json();
  assertEq(again.timestamp, m.timestamp, "/debug/memory: a second request within the TTL reuses the snapshot");

  if (process.platform === "linux" && fs.existsSync("/sys/fs/cgroup/memory.stat")) {
    const c = m.cgroup;
    if (assert(c !== null, "cgroup stats present on a cgroup-v2 Linux host")) {
      assert(c.anonBytes > 0, `cgroup.anonBytes > 0 (got ${c.anonBytes})`);
      assert(c.currentBytes === null || c.currentBytes >= c.anonBytes, `cgroup.currentBytes is null or >= anonBytes (${c.currentBytes} vs ${c.anonBytes})`);
    }
  } else {
    assert(m.cgroup === null, `cgroup is null without cgroup v2 (got ${JSON.stringify(m.cgroup)})`);
  }
} finally {
  await memServer.stop();
}

// ── Framing and limits ──────────────────────────────────────────

/** Raw node:http, because fetch hides the wire: it decodes gzip and has no way to send a chosen Content-Length. */
/** Vary's field names, lower-cased: a regex on the raw header would let Accept-Encoding pass for Accept. */
const varyNames = (r) => String(r.headers.vary ?? "").split(",").map((v) => v.trim().toLowerCase());

function raw(url, { method = "POST", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const wire = Buffer.concat(chunks);
        const gzipped = res.headers["content-encoding"] === "gzip";
        resolve({ status: res.statusCode, headers: res.headers, wire, text: (gzipped ? zlib.gunzipSync(wire) : wire).toString() });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

const JSON_POST = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const MODERN = "2026-07-28";
const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientInfo": { name: "framing-test", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};
const modernHeaders = (method) => ({ ...JSON_POST, "mcp-protocol-version": MODERN, "mcp-method": method });
const modernBody = (method, params = {}) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: MODERN_META } });
const LIMIT = 100 * 1024;

const frameServer = await bootHttpServer({ port: String(Number(PORT) + 2), env: fixtureEnv("http-framing") });
try {
  const url = frameServer.url;

  section("Response framing behind compression");

  await atest("a large JSON response is gzipped whole", async () => {
    const r = await raw(url, {
      headers: { ...modernHeaders("tools/list"), "accept-encoding": "gzip" },
      body: modernBody("tools/list"),
    });
    assertEq(r.status, 200, "tools/list returns 200");
    assertEq(r.headers["content-encoding"], "gzip", "a response over the 1 KB threshold is compressed");
    assertEq(r.headers["content-length"], undefined, "no Content-Length describes the uncompressed size");
    assertEq(JSON.parse(r.text).result?.tools?.length, 6, "the gunzipped body is the complete tool list");
  });

  await atest("without Accept-Encoding the same response is plain and correctly framed", async () => {
    const r = await raw(url, { headers: modernHeaders("tools/list"), body: modernBody("tools/list") });
    assertEq(r.headers["content-encoding"], undefined, "not compressed");
    assertEq(JSON.parse(r.text).result?.tools?.length, 6, "the body is the complete tool list");
    if (r.headers["content-length"] !== undefined) {
      assertEq(Number(r.headers["content-length"]), r.wire.length, "a Content-Length matches the bytes sent");
    }
  });

  await atest("a small JSON response decodes with gzip accepted", async () => {
    const r = await raw(url, {
      headers: { ...modernHeaders("tools/list"), "mcp-protocol-version": "2099-01-01", "accept-encoding": "gzip" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { ...MODERN_META, "io.modelcontextprotocol/protocolVersion": "2099-01-01" } } }),
    });
    assertEq(r.status, 400, "an unsupported revision returns 400");
    assertEq(JSON.parse(r.text).error?.code, -32022, "the error body survives framing");
  });

  await atest("a legacy SSE response is not compressed", async () => {
    const r = await raw(url, {
      headers: { ...JSON_POST, "accept-encoding": "gzip" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
    });
    assertEq(r.status, 200, "legacy initialize returns 200");
    assert(String(r.headers["content-type"]).includes("text/event-stream"), "legacy initialize answers as SSE");
    assertEq(r.headers["content-encoding"], undefined, "SSE stays uncompressed");
    assert(r.text.includes('"protocolVersion":"2025-11-25"'), "the SSE frame carries the result");
  });

  await atest("a body-less 202 still decodes with gzip accepted", async () => {
    const r = await raw(url, {
      headers: { ...JSON_POST, "accept-encoding": "gzip", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assertEq(r.status, 202, "a legacy notification returns 202");
    assertEq(r.text, "", "the decoded body is empty");
  });

  await atest("a listen stream's first frame arrives unbuffered with gzip accepted", async () => {
    const first = await new Promise((resolve, reject) => {
      const req = http.request(url, { method: "POST", headers: { ...modernHeaders("subscriptions/listen"), "accept-encoding": "gzip" } }, (res) => {
        res.once("data", (chunk) => {
          resolve({ encoding: res.headers["content-encoding"], frame: chunk.toString() });
          req.destroy();
        });
      });
      req.on("error", reject);
      req.end(modernBody("subscriptions/listen", { notifications: { toolsListChanged: true } }));
    });
    assertEq(first.encoding, undefined, "the stream is not compressed");
    assert(first.frame.includes("notifications/subscriptions/acknowledged"), "the acknowledgement arrives while the stream is open");
  });

  section("Request body limits");

  const paddedJson = (size) => {
    const empty = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { pad: "" } } });
    return JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { pad: "x".repeat(size - empty.length) } } });
  };
  const legacyJson = { ...JSON_POST, "mcp-protocol-version": "2025-11-25" };

  await atest("a JSON body at the limit is served, one byte over is 413", async () => {
    const at = await raw(url, { headers: legacyJson, body: paddedJson(LIMIT) });
    assertEq(at.status, 200, "a JSON body of exactly 100 KiB is served");
    const over = await raw(url, { headers: legacyJson, body: paddedJson(LIMIT + 1) });
    assertEq(over.status, 413, "a JSON body one byte over is refused");
    const err = JSON.parse(over.text);
    assertEq(err.error?.code, -32000, "the JSON 413 is a JSON-RPC error");
    assertEq(err.error?.message, `Payload Too Large: Request body must not exceed ${LIMIT} bytes`, "the JSON 413 names the limit, as the adapter's does");
  });

  await atest("a non-JSON body is refused whatever its size", async () => {
    for (const size of [LIMIT, LIMIT + 1]) {
      const r = await raw(url, { headers: { "content-type": "text/plain" }, body: "x".repeat(size) });
      assertEq(r.status, 415, `a text/plain body of ${size} bytes is refused`);
      assertEq(
        JSON.parse(r.text).error?.message,
        "Unsupported Media Type: Content-Type must be application/json",
        "the 415 says what's wrong"
      );
    }
  });

  await atest("a request the SDK refuses is logged at warn", async () => {
    const handlerLines = () => frameServer.stderr().split("\n").filter((l) => l.includes('"message":"MCP handler error"'));
    const before = handlerLines().length;
    const r = await raw(url, { headers: { "content-type": "text/plain" }, body: "x" });
    assertEq(r.status, 415, "text/plain is refused");
    let lines = handlerLines();
    for (let i = 0; i < 100 && lines.length === before; i++) {
      await new Promise((res) => setTimeout(res, 20));
      lines = handlerLines();
    }
    if (assert(lines.length > before, "the refusal leaves a log line")) {
      assertEq(JSON.parse(lines.at(-1)).level, "warn", "at warn, not error");
    }
  });

  await atest("a non-JSON upload that never finishes is refused unread", async () => {
    const status = await new Promise((resolve, reject) => {
      const req = http.request(url, { method: "POST", headers: { "content-type": "text/plain", "content-length": "1000" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
        req.destroy();
      });
      req.on("error", reject);
      req.write("x");
      setTimeout(() => reject(new Error("no answer until the body finishes")), 3_000).unref();
    });
    assertEq(status, 415, "the answer doesn't wait for the body");
  });

  await atest("a compressed request body is refused without inflating", async () => {
    const body = zlib.gzipSync(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
    const r = await raw(url, { headers: { ...legacyJson, "content-encoding": "gzip" }, body });
    assertEq(r.status, 415, "Content-Encoding on a JSON request returns 415");
    assertEq(
      JSON.parse(r.text).error?.message,
      "Unsupported Media Type: compressed or non-UTF-8 request bodies are not accepted",
      "the 415 says what's wrong"
    );
  });

  await atest("malformed JSON is a JSON-RPC parse error", async () => {
    const r = await raw(url, { headers: legacyJson, body: '{"leak-canary":nope}' });
    assertEq(r.status, 400, "malformed JSON returns 400");
    const err = JSON.parse(r.text);
    assertEq(err.error?.code, -32700, "the code is -32700 (parse error)");
    assertEq(err.error?.message, "Parse error: the request body is not valid JSON", "the message names the parse failure");
    assertEq(err.id, null, "the id is null, since the body couldn't be read");
  });

  await atest("a batch is limited to 8 messages", async () => {
    const batch = (n) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/list", params: {} })));
    const headers = { ...legacyJson, "mcp-protocol-version": "2025-03-26" };
    const fits = await raw(url, { headers, body: batch(8) });
    assertEq(fits.status, 200, "a batch of 8 is answered");
    const over = await raw(url, { headers, body: batch(9) });
    assertEq(over.status, 400, "a batch of 9 returns 400");
    const err = JSON.parse(over.text);
    assertEq(err.error?.code, -32600, "the code is -32600 (invalid request)");
    assertEq(err.error?.message, "Batch must not exceed 8 messages; send the rest in further requests.", "the message names the limit");
  });

  await atest("rejected bodies log structured warnings, nothing bare", async () => {
    const lines = frameServer.stderr().split("\n").filter(Boolean);
    const bare = lines.filter((l) => {
      try { return typeof JSON.parse(l).level !== "string"; } catch { return true; }
    });
    assertEq(bare.join("\n").slice(0, 200), "", "every stderr line is JSON with a level");
    const warns = lines.filter((l) => l.includes('"message":"Rejected MCP request body"'));
    assertEq(warns.length, 3, "the 413, the 415 and the parse error each log one line");
    assert(warns.every((l) => JSON.parse(l).level === "warn"), "rejected input is logged at warn, not error");
    assert(warns.every((l) => !l.includes('"stack"')), "a rejected body logs no stack");
  });

  await atest("a client hanging up mid-body is logged as a rejection, not an error", async () => {
    await new Promise((resolve) => {
      const req = http.request(url, { method: "POST", headers: { ...legacyJson, "content-length": "1000" } });
      req.on("error", () => {});
      req.write("{", () => { req.destroy(); resolve(); });
    });
    const logged = await (async () => {
      for (let i = 0; i < 100; i++) {
        const line = frameServer.stderr().split("\n").find((l) => l.includes("aborted"));
        if (line) return line;
        await new Promise((r) => setTimeout(r, 20));
      }
      return null;
    })();
    if (assert(logged !== null, "the abort is logged")) {
      assertEq(JSON.parse(logged).level, "warn", "at warn");
    }
  });

  await atest("GET /mcp is 405 with Allow: POST", async () => {
    const r = await raw(url, { method: "GET", headers: { accept: "text/event-stream" } });
    assertEq(r.status, 405, "GET returns 405");
    assertEq(r.headers.allow, "POST", "Allow names POST");
    assert(varyNames(r).includes("accept"), `the 405 varies on Accept (got: ${r.headers.vary})`);
  });

  await atest("a browser GET /mcp gets the static landing page", async () => {
    const r = await raw(url, { method: "GET", headers: { accept: "text/html,application/xhtml+xml" } });
    assertEq(r.status, 200, "a browser GET returns 200");
    assert(r.text.includes("<title>Rijksmuseum Iconclass MCP</title>"), "the body is the landing page");
    assert(r.text.includes("https://github.com/kintopp/rijksmuseum-iconclass-mcp#installation"), "it links the installation instructions");
    assert(/default-src 'none'/.test(r.headers["content-security-policy"] ?? ""), "the landing page carries a CSP");
    assert(varyNames(r).includes("accept"), `the landing page varies on Accept (got: ${r.headers.vary})`);
  });

  await atest("only a GET gets the landing page", async () => {
    const r = await raw(url, { method: "DELETE", headers: { accept: "text/html" } });
    assertEq(r.status, 405, "a DELETE accepting text/html is still 405");
    assert(!r.text.includes("<title>"), "it carries no landing page");
  });

  for (const path of ["/mcp", "/health"]) {
    await atest(`GET ${path} sends nosniff and HSTS, no X-Powered-By`, async () => {
      const r = await raw(url.replace("/mcp", path), { method: "GET", headers: { accept: "application/json" } });
      assertEq(r.headers["x-content-type-options"], "nosniff", "nosniff is sent");
      assertEq(r.headers["strict-transport-security"], "max-age=31536000", "HSTS is sent without includeSubDomains");
      assertEq(r.headers["x-powered-by"], undefined, "Express is not advertised");
    });
  }
} finally {
  await frameServer.stop();
}

// ── Origin and Host checks ──────────────────────────────────────

const INIT_BODY = JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "origin-test", version: "0" } },
});
const INIT_HEADERS = { ...JSON_POST, "mcp-protocol-version": "2025-11-25" };
const FOREIGN = "http://evil.example.com";

// Blank, so a shell under `railway run` or with these set can't turn the local run into another one.
const NO_POLICY_ENV = { RAILWAY_PUBLIC_DOMAIN: "", MCP_ALLOWED_ORIGINS: "", MCP_ALLOWED_HOSTS: "", MCP_BIND_HOST: "" };
const localServer = await bootHttpServer({ port: String(Number(PORT) + 6), env: { ...fixtureEnv("http-origin-local"), ...NO_POLICY_ENV }, echoStderr: false });
try {
  const url = localServer.url;
  section("Origin and Host checks, local run");

  await atest("a local run listens on loopback only", async () => {
    assert(/"bindHost":"127\.0\.0\.1"/.test(localServer.stderr()), "the startup line names bindHost 127.0.0.1");
  });

  await atest("a foreign Origin is refused with a JSON-RPC 403", async () => {
    const r = await raw(url, { headers: { ...INIT_HEADERS, origin: FOREIGN }, body: INIT_BODY });
    assertEq(r.status, 403, "status 403");
    assertEq(JSON.parse(r.text).error?.message, "Origin not allowed", "names the Origin");
  });

  await atest("Origin null, which any web page can send, is refused", async () => {
    const r = await raw(url, { headers: { ...INIT_HEADERS, origin: "null" }, body: INIT_BODY });
    assertEq(r.status, 403, "status 403");
  });

  await atest("a body that never arrives is cut with a 408", async () => {
    const answer = await new Promise((resolve, reject) => {
      const socket = net.connect(Number(new URL(url).port), "127.0.0.1", () => socket.write(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"));
      let text = "";
      socket.on("data", (d) => { text += d; });
      socket.on("close", () => resolve(text));
      socket.on("error", reject);
      setTimeout(() => { socket.destroy(); reject(new Error("still open after 20 s")); }, 20_000).unref();
    });
    assert(answer.startsWith("HTTP/1.1 408 "), `status 408 (got: ${answer.slice(0, 40)})`);
  });

  for (const origin of ["https://claude.ai", "https://www.chatgpt.com", "http://localhost:6274", undefined]) {
    await atest(`Origin ${origin ?? "(none)"} is served`, async () => {
      const headers = origin ? { ...INIT_HEADERS, origin } : INIT_HEADERS;
      const r = await raw(url, { headers, body: INIT_BODY });
      assertEq(r.status, 200, "status 200");
    });
  }

  await atest("a browser preflight from a foreign Origin passes", async () => {
    const r = await raw(url, {
      method: "OPTIONS",
      headers: {
        origin: FOREIGN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type, accept, mcp-protocol-version",
      },
    });
    assertEq(r.status, 204, "status 204");
    assertEq(r.headers["access-control-allow-origin"], "*", "allows the origin");
  });

  await atest("a foreign Host is refused on /mcp", async () => {
    const r = await raw(url, { headers: { ...INIT_HEADERS, host: "evil.example.com" }, body: INIT_BODY });
    assertEq(r.status, 403, "status 403");
    assertEq(JSON.parse(r.text).error?.message, "Host not allowed", "names the Host");
  });

  await atest("a foreign Host still gets /health", async () => {
    const r = await raw(url.replace("/mcp", "/health"), { method: "GET", headers: { host: "evil.example.com" } });
    assertEq(r.status, 200, "status 200");
  });

  await atest("a refusal is logged at warn with its reason, Host and Origin", async () => {
    const rows = localServer.stderr().split("\n").filter((l) => l.includes("MCP request rejected")).map((l) => JSON.parse(l));
    const byOrigin = rows.find((r) => r.reason === "Origin not allowed");
    if (assert(byOrigin !== undefined, "an Origin refusal is logged with its reason")) {
      assertEq(byOrigin.level, "warn", "at warn");
      assertEq(byOrigin.origin, FOREIGN, "naming the Origin");
      assertEq(byOrigin.error, undefined, "with no error field");
    }
    assert(rows.some((r) => r.reason === "Host not allowed" && r.host === "evil.example.com"), "a Host refusal names the Host");
  });
} finally {
  await localServer.stop();
}

const hostedServer = await bootHttpServer({
  port: String(Number(PORT) + 7),
  env: { ...fixtureEnv("http-origin-hosted"), ...NO_POLICY_ENV, MCP_ALLOWED_ORIGINS: "*", RAILWAY_PUBLIC_DOMAIN: "iconclass.example.test" },
  echoStderr: false,
});
try {
  const url = hostedServer.url;
  section("Origin and Host checks, hosted run with MCP_ALLOWED_ORIGINS=*");

  await atest("the disabled Origin check is logged at startup", async () => {
    assert(hostedServer.stderr().includes("MCP origin validation disabled"), "logged");
  });

  await atest("a hosted run listens on all interfaces", async () => {
    assert(/"bindHost":"(::|0\.0\.0\.0)"/.test(hostedServer.stderr()), "the startup line names the wildcard address");
  });

  await atest("a foreign Origin is served", async () => {
    const r = await raw(url, { headers: { ...INIT_HEADERS, origin: FOREIGN }, body: INIT_BODY });
    assertEq(r.status, 200, "status 200");
  });

  await atest("the Railway domain is an allowed Host, a foreign one is not", async () => {
    const ok = await raw(url, { headers: { ...INIT_HEADERS, host: "iconclass.example.test" }, body: INIT_BODY });
    assertEq(ok.status, 200, "Railway domain: 200");
    const bad = await raw(url, { headers: { ...INIT_HEADERS, host: "evil.example.com" }, body: INIT_BODY });
    assertEq(bad.status, 403, "foreign Host: 403");
  });
} finally {
  await hostedServer.stop();
}

// ── Glama connector claim ───────────────────────────────────────

const GLAMA_PATH = "/.well-known/glama.json";
const claimServer = await bootHttpServer({
  port: String(Number(PORT) + 3),
  env: { ...fixtureEnv("http-glama"), GLAMA_CLAIM: " glama_claim_abc-123 " },
});
try {
  const base = claimServer.url.replace(/\/mcp$/, "");
  await atest("GLAMA_CLAIM set: /.well-known/glama.json serves the claim document", async () => {
    const r = await fetch(`${base}${GLAMA_PATH}`);
    assertEq(r.status, 200, "status 200");
    assert(/^application\/json/.test(r.headers.get("content-type") ?? ""), "served as JSON");
    assertEq(
      JSON.stringify(await r.json()),
      JSON.stringify({ $schema: "https://glama.ai/mcp/schemas/connector.json", claim: "glama_claim_abc-123" }),
      "body is the trimmed claim document"
    );
    assertEq((await fetch(`${base}${GLAMA_PATH}`, { method: "POST" })).status, 404, "POST is 404");
  });
} finally {
  await claimServer.stop();
}

const noClaimServer = await bootHttpServer({ port: String(Number(PORT) + 4), env: fixtureEnv("http-noglama"), echoStderr: false });
try {
  await atest("GLAMA_CLAIM unset: /.well-known/glama.json is 404", async () => {
    const r = await fetch(noClaimServer.url.replace(/\/mcp$/, GLAMA_PATH));
    assertEq(r.status, 404, "status 404");
  });
} finally {
  await noClaimServer.stop();
}

await atest("a malformed GLAMA_CLAIM stops the server at startup", async () => {
  let err = null;
  try {
    const s = await bootHttpServer({
      port: String(Number(PORT) + 5),
      env: { ...fixtureEnv("http-badglama"), GLAMA_CLAIM: 'glama_claim_x"}' },
      echoStderr: false,
    });
    await s.stop();
  } catch (e) {
    err = e;
  }
  if (assert(err !== null, "boot fails")) {
    assert(/GLAMA_CLAIM is not a Glama claim token/.test(String(err?.message)), `names the bad token (got: ${String(err?.message).slice(0, 200)})`);
  }
});

report();
