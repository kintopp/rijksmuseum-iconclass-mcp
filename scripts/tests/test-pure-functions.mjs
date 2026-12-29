/**
 * Unit tests for exported pure functions.
 *
 * Run:  node scripts/tests/test-pure-functions.mjs
 * Requires: npm run build (imports from dist/)
 *
 * FTS escaping failure modes (what the escapers exist to prevent):
 *   - user text reaches FTS5 as query syntax and throws (operators, quotes,
 *     parens, control characters such as NUL)
 *   - stripping removes so much that a real phrase no longer matches
 *   - the phrase form matches scattered words (phrase semantics lost)
 *   - the terms form drops a word, so the AND-fallback over-matches
 *   - nothing searchable is left, but the caller still gets a query (must be null)
 * Checked against a real in-memory FTS5 table rather than by output string.
 *
 * Origin/Host failure modes: a lookalike host (claude.ai.evil.com, evilclaude.ai)
 * passing the default list; a custom list adding to the defaults instead of
 * replacing them; "*" not disabling the check; an unparseable http(s) Origin
 * allowed; a desktop client's missing or non-web Origin refused; a hosted run
 * bound to loopback (Railway reaches it over IPv6), or a local run bound to all
 * interfaces; MCP_BIND_HOST ignored; the Host check off for a local run, or on
 * with no host a self-hosted public bind could answer to.
 */
import Database from "better-sqlite3";
import { escapeFts5, escapeFts5Terms, artResearchUrl } from "../../dist/utils/db.js";
import {
  parseMcpAllowedOrigins, isAllowedOrigin, isAllowedHost, resolveBindHost, resolveAllowedHosts,
} from "../../dist/utils/origin.js";
import { assert, assertEq, section, report } from "./_assert.mjs";

const fts = new Database(":memory:");
fts.exec("CREATE VIRTUAL TABLE f USING fts5(t)");
const DOCS = [
  "the crucifixion of Christ",
  "beasts of prey sleeping",
  "prey of beasts",
  "angel blowing a trumpet",
  "say hello world",
  "mother-child relationship",
];
const ins = fts.prepare("INSERT INTO f(rowid, t) VALUES (?, ?)");
DOCS.forEach((t, i) => ins.run(i + 1, t));
const matchStmt = fts.prepare("SELECT t FROM f WHERE f MATCH ? ORDER BY rowid");

/** Run an FTS5 MATCH; returns the matched docs joined by "|", or the FTS5 error. */
function hits(q) {
  try {
    return matchStmt.all(q).map(r => r.t).join("|");
  } catch (err) {
    return `FTS5 error: ${err.message}`;
  }
}

const ADVERSARIAL = [
  'say "hello"', '"', '""', "dog*", "AND OR NOT", "NEAR(a b)", "a - b", "- -", "+ +",
  "x + y", "col:val", "^start", "a/b c", "{a} [b]", "a\\b", "sleeping animal(s)",
  "angel\u0000trumpet", "crucifixion\u0000", "tab\there", "line\nbreak", "😀 angel",
];

section("adversarial input");

for (const [label, escape] of [["phrase", escapeFts5], ["terms", escapeFts5Terms]]) {
  for (const input of ADVERSARIAL) {
    const q = escape(input);
    const r = q === null ? "" : hits(q);
    const bad = r.startsWith("FTS5 error");
    assert(!bad, `${label}: ${JSON.stringify(input)} never reaches FTS5 as invalid syntax${bad ? ` (${r})` : ""}`);
  }
}

// ── escapeFts5 ──────────────────────────────────────────────────

section("escapeFts5");

assertEq(hits(escapeFts5("crucifixion")), "the crucifixion of Christ", "single word matches");
assertEq(hits(escapeFts5("dog*")), "", "wildcard stripped, not honoured (dog* does not prefix-match)");
assertEq(hits(escapeFts5("crucifixion*")), "the crucifixion of Christ", "stripping an operator keeps the word searchable");
assertEq(hits(escapeFts5("beasts of prey")), "beasts of prey sleeping", "multi-word input is a phrase: word order matters");
assertEq(hits(escapeFts5("mother-child")), "mother-child relationship", "hyphenated term still matches");
assertEq(hits(escapeFts5('say "hello"')), "say hello world", "embedded quotes do not break the phrase");
assertEq(hits(escapeFts5("angel\u0000blowing")), "angel blowing a trumpet", "a NUL separates words like whitespace");
assertEq(escapeFts5(""), null, "empty string → null");
assertEq(escapeFts5("***"), null, "only operators → null");
assertEq(escapeFts5("\u0000"), null, "only a control character → null");

// ── escapeFts5Terms ─────────────────────────────────────────────

section("escapeFts5Terms");

assertEq(hits(escapeFts5Terms("trumpet angel")), "angel blowing a trumpet", "words AND-ed in any order");
assertEq(hits(escapeFts5Terms("prey beasts")), "beasts of prey sleeping|prey of beasts", "terms ignore word order");
assertEq(hits(escapeFts5Terms("angel crucifixion")), "", "every word must match (AND, not OR)");
assertEq(hits(escapeFts5Terms("angel\u0000trumpet")), "angel blowing a trumpet", "a NUL separates terms");
assertEq(hits(escapeFts5Terms("angel Angel ANGEL, ángel trumpet angel")), "angel blowing a trumpet", "repeats don't change the matches");
{
  // FTS5 ranks each row once per term, so a repeated word must not become a term each time.
  const terms = (q) => escapeFts5Terms(q).split(" AND ").length;
  assertEq(terms("of ".repeat(166)), 1, "a word repeated 166 times is one term");
  assertEq(terms("of Of OF óf of, (of) of; ‘of’"), 1, "variants FTS5 reads as the same word are one term");
  assertEq(terms("angel trumpet angel"), 2, "distinct words are all kept");
  assertEq(terms("聖母 天使 聖母"), 2, "words in other scripts are told apart");
}
assertEq(escapeFts5Terms("crucifixion"), null, "single word → null (phrase search already covered it)");
assertEq(escapeFts5Terms(""), null, "empty string → null");
assertEq(escapeFts5Terms("***"), null, "only operators → null");

// ── artResearchUrl ──────────────────────────────────────────────

section("artResearchUrl");
const AR = "https://artresearch.net/resource/?uri=http%3A%2F%2Ficonclass.org%2F";
assertEq(artResearchUrl("25F23"), AR + "25F23", "plain notation, no special chars");
assertEq(artResearchUrl("25F23(LION)"), AR + "25F23%2528LION%2529", "named key — double-encoded parens");
assertEq(artResearchUrl("73D82:11H(JOHN)"), AR + "73D82%253A11H%2528JOHN%2529", "colon + parens double-encoded");
assertEq(artResearchUrl("25F23(+46)"), AR + "25F23%2528%252B46%2529", "plus + parens double-encoded");

// ── Origin and Host validation ──────────────────────────────────

section("isAllowedOrigin");
const defaults = parseMcpAllowedOrigins(undefined);
for (const o of ["https://claude.ai", "https://www.claude.com", "https://chatgpt.com", "https://openai.com",
  "https://x.openai.com", "https://chat.mistral.ai", "http://localhost:6274", "http://127.0.0.1", "http://[::1]:3000"]) {
  assert(isAllowedOrigin(o, defaults), `default list allows ${o}`);
}
for (const o of ["https://claude.ai.evil.com", "https://evilclaude.ai", "http://evil.example.com", "https://unibas.ch"]) {
  assert(!isAllowedOrigin(o, defaults), `default list refuses ${o}`);
}
assert(isAllowedOrigin(undefined, defaults), "a missing Origin passes");
assert(isAllowedOrigin("null", defaults, true), "the literal null passes on a hosted server");
assert(!isAllowedOrigin("null", defaults, false), "the literal null is refused on a loopback bind");
assert(isAllowedOrigin("null", "*", false), "unless the check is off");
assert(isAllowedOrigin("app://desktop", defaults), "a non-web scheme passes");
assert(!isAllowedOrigin("http://", defaults), "an unparseable http Origin is refused");
const custom = parseMcpAllowedOrigins("https://foo.example, *.bar.example");
assert(isAllowedOrigin("https://foo.example", custom), "custom exact origin");
assert(isAllowedOrigin("https://a.bar.example", custom), "custom glob");
assert(!isAllowedOrigin("https://bar.example", custom), "a glob needs a subdomain");
assert(!isAllowedOrigin("https://claude.ai", custom), "a custom list replaces the defaults");
assertEq(parseMcpAllowedOrigins(" * "), "*", "* disables");
assert(isAllowedOrigin("http://evil.example.com", "*"), "* allows any Origin");
assertEq(parseMcpAllowedOrigins("  ").length, defaults.length, "blank → defaults");

section("isAllowedHost");
const loop = ["localhost", "127.0.0.1", "[::1]"];
assert(isAllowedHost("localhost:3000", loop), "localhost with a port");
assert(isAllowedHost("[::1]:3000", loop), "IPv6 loopback");
assert(isAllowedHost("LOCALHOST", loop), "case-insensitive");
assert(!isAllowedHost("evil.example.com", loop), "a foreign Host is refused");
assert(!isAllowedHost(undefined, loop), "a missing Host is refused while the check is on");
assert(isAllowedHost("evil.example.com", []), "an empty list turns the check off");

section("resolveBindHost / resolveAllowedHosts");
assertEq(resolveBindHost({}), "127.0.0.1", "local run binds loopback");
assertEq(resolveBindHost({ RAILWAY_PUBLIC_DOMAIN: "x.up.railway.app" }), undefined, "hosted run keeps the default bind");
assertEq(resolveBindHost({ MCP_BIND_HOST: "0.0.0.0" }), "0.0.0.0", "MCP_BIND_HOST overrides a local run");
assertEq(resolveBindHost({ MCP_BIND_HOST: "::", RAILWAY_PUBLIC_DOMAIN: "x" }), "::", "MCP_BIND_HOST overrides a hosted run");
assertEq(resolveAllowedHosts({}, "127.0.0.1").join(","), loop.join(","), "local default: loopback names, check on");
assertEq(resolveAllowedHosts({}, "0.0.0.0").length, 0, "public bind, nothing configured: check off");
assertEq(resolveAllowedHosts({ RAILWAY_PUBLIC_DOMAIN: "x.up.railway.app" }, undefined).join(","),
  ["x.up.railway.app", ...loop].join(","), "hosted: Railway domain plus loopback");
assertEq(resolveAllowedHosts({ MCP_ALLOWED_HOSTS: "a.example, b.example" }, "0.0.0.0").join(","),
  ["a.example", "b.example", ...loop].join(","), "MCP_ALLOWED_HOSTS plus loopback");

// ── Summary ─────────────────────────────────────────────────────

report();
