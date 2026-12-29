/**
 * Integration tests for all 6 Iconclass MCP tools via stdio transport.
 *
 * Run:  node scripts/tests/test-tools.mjs
 * Requires: npm run build, data/iconclass.db present, and the embedding model
 * (semantic sections FAIL, not skip, when it is unavailable).
 *
 * Not covered: browse paging past a dangling child link (it advances by list
 * position, not entries shown). The build drops dangling links, and the
 * fixture can't seed one.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { assert, assertEq, eqList, section, report } from "./_assert.mjs";
import { bootHttpServer, runCli, jsonlRows } from "./_server.mjs";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// ── Test helpers ─────────────────────────────────────────────────

/** Extract structured content from tool result. */
function sc(result) {
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}

/** Extract text content from tool result. */
function txt(result) {
  return result.content?.[0]?.text ?? "";
}

// ── Connect ──────────────────────────────────────────────────────

const transport = new StdioClientTransport({
  command: "node",
  args: ["dist/index.js"],
  cwd: PROJECT_DIR,
  env: { ...process.env, STRUCTURED_CONTENT: "true", PORT: "" },
});

const client = new Client({ name: "test-tools", version: "0.1" });
await client.connect(transport);
console.log("Connected to Iconclass MCP server via stdio\n");

// ══════════════════════════════════════════════════════════════════
//  1. Tool listing
// ══════════════════════════════════════════════════════════════════

section("1. Tool listing");

const tools = await client.listTools();
const toolNames = tools.tools.map(t => t.name).sort();

assertEq(toolNames.length, 6, `6 tools registered`);
assert(toolNames.includes("iconclass_search"), "iconclass_search tool present");
assert(toolNames.includes("iconclass_browse_hierarchy"), "iconclass_browse_hierarchy tool present");
assert(toolNames.includes("iconclass_lookup_notations"), "iconclass_lookup_notations tool present");
assert(toolNames.includes("iconclass_list_key_variants"), "iconclass_list_key_variants tool present");
assert(toolNames.includes("iconclass_list_subtree"), "iconclass_list_subtree tool present");
assert(toolNames.includes("iconclass_count_artworks"), "iconclass_count_artworks tool present");

// Verify all tools have outputSchema (structuredContent enabled)
for (const tool of tools.tools) {
  assert(tool.outputSchema != null, `${tool.name} has outputSchema`);
  // Verify no $ref pointers (claude.ai can't resolve them)
  const schema = JSON.stringify(tool.outputSchema);
  assert(!schema.includes('"$ref"'), `${tool.name} outputSchema has no $ref`);
}


// ══════════════════════════════════════════════════════════════════
//  2. search — FTS mode
// ══════════════════════════════════════════════════════════════════

section("2. search — FTS mode");

const r2 = await client.callTool({
  name: "iconclass_search",
  arguments: { query: "crucifixion", maxResults: 5 },
});

assert(!r2.isError, "no error");
const s2 = sc(r2);
assertEq(s2.query, "crucifixion", "query echoed back");
assert(s2.totalResults > 50, `totalResults > 50 (got ${s2.totalResults})`);
assertEq(s2.results.length, 5, "5 results returned");
assert(s2.results[0].collections.length > 0, "top result has collection presence");
assert(s2.results[0].path.length > 0, "has path");
assert(s2.results[0].keywords.length > 0, "has keywords");
assert(Array.isArray(s2.collections), "collections array present");

// Pagination
const r2b = await client.callTool({
  name: "iconclass_search",
  arguments: { query: "crucifixion", maxResults: 3, offset: 3 },
});
const s2b = sc(r2b);
assertEq(s2b.results.length, 3, "pagination: 3 results at offset 3");
assert(s2b.results[0].notation !== s2.results[0].notation, "pagination: different first result");

// Collection filter
const r2c = await client.callTool({
  name: "iconclass_search",
  arguments: { query: "crucifixion", collectionId: "rijksmuseum", maxResults: 5 },
});
const s2c = sc(r2c);
assert(s2c.results.length > 0, `collectionId filter returns results (got ${s2c.results.length})`);
for (const entry of s2c.results) {
  assert(entry.collections.includes("rijksmuseum"), `collectionId filter: ${entry.notation} has rijksmuseum presence`);
}

// parentNotation scope should be pushed into the FTS statements, while still
// returning only subtree results through the public tool contract.
const r2scope = await client.callTool({
  name: "iconclass_search",
  arguments: { query: "Jerome", parentNotation: "11H", maxResults: 25 },
});
const s2scope = sc(r2scope);
assert(s2scope.results.length > 0, `parentNotation FTS returns results (got ${s2scope.results.length})`);
assert(s2scope.results.every(r => r.notation.startsWith("11H")), "parentNotation FTS results stay in subtree");

// No match
const r2d = await client.callTool({
  name: "iconclass_search",
  arguments: { query: "xyznonexistent12345" },
});
const s2d = sc(r2d);
assertEq(s2d.totalResults, 0, "nonexistent query returns 0");

// Real-volume variant flooding: all 418 variants of 25FF412 share its label, so on
// BM25 alone they outrank 11I62(ANANIAS), whose label lists salamander as an attribute.
const r2sal = await client.callTool({ name: "iconclass_search", arguments: { query: "salamander", maxResults: 10 } });
if (assert(!r2sal.isError, "salamander: no error")) {
  const s = sc(r2sal);
  assertEq(s.totalResults, 426, "salamander: 426 rows");
  assertEq(s.totalBaseNotations, 8, "salamander: 8 base notations (25FF412 and 7 under 11I62(ANANIAS))");
  assertEq(s.results.slice(0, 8).filter(r => !r.isKeyExpanded).length, 8, "salamander: all 8 base notations come before any variant");
  assertEq(s.results[1]?.notation, "11I62(ANANIAS)", "salamander: Ananias (salamander attribute) ranks 2nd");
}
// A variant that matched on its key, not via its base, keeps its BM25 place:
// 25F(+46) "animals (+ sleeping animal(s))" ranked 57th when every variant was demoted.
const r2slp = await client.callTool({ name: "iconclass_search", arguments: { query: "sleeping", maxResults: 10 } });
if (assert(!r2slp.isError, "sleeping: no error")) {
  const top = sc(r2slp).results.map(r => r.notation);
  assert(top.includes("25F(+46)"), `sleeping: 25F(+46) in the top 10 (got ${top.join(" ")})`);
}

// A control character must never reach FTS5 as syntax; NUL acts as a word break.
const r2nul = await client.callTool({ name: "iconclass_search", arguments: { query: "angel\u0000trumpet", maxResults: 50 } });
const r2sp = await client.callTool({ name: "iconclass_search", arguments: { query: "angel trumpet", maxResults: 50 } });
if (assert(!r2nul.isError, `NUL in query is not an error (got: ${txt(r2nul).slice(0, 80)})`))
  assertEq(sc(r2nul).totalResults, sc(r2sp).totalResults, "NUL-separated query finds what the space-separated one does");

// ══════════════════════════════════════════════════════════════════
//  3. search — semantic mode
// ══════════════════════════════════════════════════════════════════

section("3. search — semantic mode");

const r3 = await client.callTool({
  name: "iconclass_search",
  arguments: { semanticQuery: "domestic animals", maxResults: 5 },
});

if (assert(!r3.isError, `semantic search available (got: ${txt(r3).slice(0, 80)})`)) {
  const s3 = sc(r3);
  assertEq(s3.query, "domestic animals", "query echoed back");
  assertEq(s3.results.length, 5, "5 results returned");
  assert(s3.results[0].similarity > 0.7, `top similarity > 0.7 (got ${s3.results[0].similarity})`);
  assert(s3.results.every(r => typeof r.similarity === "number"), "all results have similarity");
  // Only base notations are embedded, so every row is its own base notation.
  assertEq(s3.totalBaseNotations, s3.totalResults, "semantic: totalBaseNotations equals totalResults");

  // onlyWithArtworks filter
  const r3b = await client.callTool({
    name: "iconclass_search",
    arguments: { semanticQuery: "domestic animals", maxResults: 5, onlyWithArtworks: true },
  });
  if (assert(!r3b.isError, "onlyWithArtworks: no error")) {
    const s3b = sc(r3b);
    assert(s3b.results.length > 0, `onlyWithArtworks returns results (got ${s3b.results.length})`);
    for (const entry of s3b.results) {
      assert(entry.collections.length > 0, `onlyWithArtworks: ${entry.notation} has artworks (${entry.collections.length})`);
    }
  }

  // Pagination: offset should return different results
  const r3p = await client.callTool({
    name: "iconclass_search",
    arguments: { semanticQuery: "domestic animals", maxResults: 3, offset: 3 },
  });
  if (assert(!r3p.isError, "semantic pagination: no error")) {
    const s3p = sc(r3p);
    assertEq(s3p.results.length, 3, "semantic pagination: 3 results at offset 3");
    assert(s3p.results[0].notation !== s3.results[0].notation,
      `semantic pagination: offset 3 differs from offset 0 (${s3p.results[0].notation} vs ${s3.results[0].notation})`);
  }
}


// ══════════════════════════════════════════════════════════════════
//  4. browse
// ══════════════════════════════════════════════════════════════════

section("4. browse");

const r4 = await client.callTool({
  name: "iconclass_browse_hierarchy",
  arguments: { notation: "73D" },
});

assert(!r4.isError, "no error");
const s4 = sc(r4);
assertEq(s4.notation, "73D", "notation echoed");
assertEq(s4.entry.notation, "73D", "entry.notation is 73D");
assertEq(s4.entry.text, "Passion of Christ", "correct text");
assert(s4.entry.path.length === 2, `path has 2 ancestors (got ${s4.entry.path.length})`);
assertEq(s4.entry.path[0].notation, "7", "path[0] is 7 (Bible)");
assertEq(s4.entry.path[1].notation, "73", "path[1] is 73 (New Testament)");
assertEq(s4.subtree.length, 9, "9 children (73D1–73D9)");
assertEq(s4.subtree[0].notation, "73D1", "first child is 73D1");
assertEq(s4.subtree[8].notation, "73D9", "last child is 73D9");

// Browse with includeKeys (default page size 25)
const r4b = await client.callTool({
  name: "iconclass_browse_hierarchy",
  arguments: { notation: "25F23", includeKeys: true },
});
const s4b = sc(r4b);
assertEq(s4b.keyVariants.length, 25, "key variants paginated to default 25");
assert(s4b.totalKeyVariants > 100, `totalKeyVariants > 100 (got ${s4b.totalKeyVariants})`);
assert(s4b.keyVariants[0].notation.includes("(+"), "key variants have (+) format");
assert(s4b.keyVariants[0].isKeyExpanded === true, "key variants marked as key-expanded");

// Browse with includeKeys + pagination
const r4b2 = await client.callTool({
  name: "iconclass_browse_hierarchy",
  arguments: { notation: "25F23", includeKeys: true, maxKeyVariants: 5, keyOffset: 10 },
});
const s4b2 = sc(r4b2);
assertEq(s4b2.keyVariants.length, 5, "key variants page size respected");
assert(s4b2.keyVariants[0].notation !== s4b.keyVariants[0].notation, "keyOffset produces different first variant");

// Subtree cap: 11H(...) has 182 named saints, each with children, so depth 2 overflows 120 entries.
const CAP_NOTE = "Subtree capped at 120 entries — browse a child notation or lower depth to see the rest.";
const r4cap = await client.callTool({ name: "iconclass_browse_hierarchy", arguments: { notation: "11H(...)", depth: 2 } });
if (assert(!r4cap.isError, "browse 11H(...) depth 2: no error")) {
  assertEq(sc(r4cap).subtree.length, 120, "subtree stops at 120 entries");
  assertEq(sc(r4cap).subtreeCapped, true, "subtreeCapped is set when the cap stops expansion");
  assertEq(txt(r4cap).split("\n").at(-1), CAP_NOTE, "the text ends with the cap note");
}
// childOffset pages the 182 saints 25 at a time (the fixture has no branch wider than 25).
// A parent's "showing N" must count the children actually listed under it: the
// 120-entry cap stops 11H's depth-3 expansion short of the 25-per-parent cap.
const r4shown = await client.callTool({ name: "iconclass_browse_hierarchy", arguments: { notation: "11H", depth: 3 } });
if (assert(!r4shown.isError, "browse 11H depth 3: no error")) {
  const childLines = r4shown.content[0].text.split("\n").filter((l) => /^ +\S/.test(l));
  const indent = (l) => l.length - l.trimStart().length;
  const claims = childLines.flatMap((l, i) => {
    const m = l.match(/children, showing (\d+)\]$/);
    if (!m) return [];
    let listed = 0;
    for (let j = i + 1; j < childLines.length && indent(childLines[j]) > indent(l); j++) {
      if (indent(childLines[j]) === indent(l) + 2) listed++;
    }
    return [{ line: l.trim(), claimed: Number(m[1]), listed }];
  });
  if (assert(claims.length > 0, "the expansion has a truncated parent")) {
    assert(claims.every((c) => c.claimed === c.listed), `each "showing N" matches the children listed (${JSON.stringify(claims.filter((c) => c.claimed !== c.listed).slice(0, 2))})`);
    assert(claims.some((c) => c.listed < 25), "and at least one parent shows fewer than the per-parent cap, so the count is not a constant");
  }
}

// 73D6 matches "crucifixion" in label and keyword. Ranked on the better of the two
// alone, the 368 notations tying on the exact keyword put it 12th.
const r4cru = await client.callTool({ name: "iconclass_search", arguments: { query: "crucifixion", maxResults: 5 } });
if (assert(!r4cru.isError, "search crucifixion: no error")) {
  assert(sc(r4cru).results.slice(0, 3).some((r) => r.notation === "73D6"), `73D6 ranks in the top 3 for "crucifixion" (got: ${sc(r4cru).results.map((r) => r.notation).join(" ")})`);
}

const r4page = await client.callTool({ name: "iconclass_browse_hierarchy", arguments: { notation: "11H(...)", childOffset: 25 } });
if (assert(!r4page.isError, "browse 11H(...) childOffset 25: no error")) {
  const L = txt(r4page).split("\n");
  assert(L.includes("Children (26–50 of 182, 25 total entries):"), "second page header gives the range");
  assertEq(L.at(-1), "More children: pass childOffset 50.", "the text ends with the next offset");
}
const r4last = await client.callTool({ name: "iconclass_browse_hierarchy", arguments: { notation: "11H(...)", childOffset: 175 } });
if (assert(!r4last.isError, "browse 11H(...) childOffset 175: no error")) {
  assertEq(sc(r4last).subtree.at(-1)?.notation, "11H(ZENOBIUS)", "the last page reaches the last saint");
  assert(!txt(r4last).includes("More children"), "no 'more' hint on the last page");
}
// iconclass_list_subtree baseOnly: 11H( is 90,464 rows, 6,030 of them base or named notations.
const r4bo = await client.callTool({ name: "iconclass_list_subtree", arguments: { notation: "11H(", baseOnly: true, maxResults: 1 } });
if (assert(!r4bo.isError, "iconclass_list_subtree 11H( baseOnly: no error")) {
  assertEq(sc(r4bo).totalResults, 6030, "baseOnly counts the 6,030 non-variant notations");
  assertEq(txt(r4bo).split("\n").at(-1), "(Large subtree — narrow the prefix)", "a large baseOnly result still says to narrow");
}
// 25G4(...) has 49 children: following the hints must show each exactly once.
const seen25G4 = [];
const headers25G4 = [];
let co25G4 = 0;
for (let page = 0; page < 5 && co25G4 !== null; page++) {
  const r = await client.callTool({ name: "iconclass_browse_hierarchy", arguments: { notation: "25G4(...)", childOffset: co25G4 } });
  if (!assert(!r.isError, `browse 25G4(...) childOffset ${co25G4}: no error`)) break;
  seen25G4.push(...sc(r).subtree.map((c) => c.notation));
  const L = txt(r).split("\n");
  headers25G4.push(L.find((l) => l.startsWith("Children (")));
  const more = /^More children: pass childOffset (\d+)\.$/.exec(L.at(-1));
  co25G4 = more ? Number(more[1]) : null;
}
eqList(headers25G4, [
  "Children (1–25 of 49, 25 total entries):",
  "Children (26–49 of 49, 24 total entries):",
], "pages advance 25 children at a time");
assertEq(seen25G4.length, 49, "following the hints shows all 49 children");
assertEq(new Set(seen25G4).size, seen25G4.length, "no child is shown twice across pages");
// A key-expanded notation's children are its sub-keys only, never its base's children.
const r4leaf = await client.callTool({ name: "iconclass_browse_hierarchy", arguments: { notation: "11H(+0)" } });
if (assert(!r4leaf.isError, "browse 11H(+0): no error")) {
  eqList(sc(r4leaf).entry.children, [], "a keyed leaf doesn't inherit its base's children");
}
const r4keyed = await client.callTool({ name: "iconclass_browse_hierarchy", arguments: { notation: "25F23(+1)" } });
if (assert(!r4keyed.isError, "browse 25F23(+1): no error")) {
  eqList(sc(r4keyed).entry.children, ["25F23(+11)", "25F23(+12)", "25F23(+13)", "25F23(+14)", "25F23(+15)"],
    "a keyed parent lists its sub-keys");
}
// Dump-only languages compose a named variant's label from its named base, not the stripped
// code: 11H(JOHN) has no Dutch label, so nl falls back to English.
const r4nl = await client.callTool({ name: "iconclass_lookup_notations", arguments: { notation: ["11H(JOHN)(+3)"], lang: "nl" } });
if (assert(!r4nl.isError, "resolve 11H(JOHN)(+3) nl: no error")) {
  assertEq(sc(r4nl).notations[0]?.text,
    "the apostle John the Evangelist; possible attributes: book, cauldron, chalice with snake, eagle, palm, scroll (+ angel(s))",
    "a named variant's label keeps its name");
}
// A dump-only language without the key's text has no label for the variant (the base text
// alone would read as the base), so fi falls back to English; one with it composes both.
const r4fi = await client.callTool({ name: "iconclass_lookup_notations", arguments: { notation: ["25F23(+46)", "11(+1)"], lang: "fi" } });
if (assert(!r4fi.isError, "resolve 25F23(+46), 11(+1) fi: no error")) {
  eqList(sc(r4fi).notations.map((e) => e.text), [
    "beasts of prey, predatory animals (+ sleeping animal(s))",
    "kristinusko (+ Pyhä kolminaisuus)",
  ], "a keyed label names its key: English fallback without fi key text, fi with it");
}
// 25F depth 2 is 74 entries (incl. the 25F6(...) and 25F8(...) templates): under the cap, so no flag and no note.
const r4nocap = await client.callTool({ name: "iconclass_browse_hierarchy", arguments: { notation: "25F", depth: 2 } });
if (assert(!r4nocap.isError, "browse 25F depth 2: no error")) {
  assertEq(sc(r4nocap).subtree.length, 74, "25F depth 2 is complete at 74 entries");
  assertEq(sc(r4nocap).subtreeCapped, false, "subtreeCapped is false under the cap");
  assert(!txt(r4nocap).includes("Subtree capped"), "no cap note under the cap");
}
// Name templates are children: without them 11H never reaches the male saints and 83 looks like a leaf.
for (const [n, kids] of [["11H", ["11H(...)", "11HH"]], ["83", ["83(...)"]]]) {
  const r = await client.callTool({ name: "iconclass_browse_hierarchy", arguments: { notation: n } });
  if (assert(!r.isError, `browse ${n}: no error`))
    assertEq(JSON.stringify(sc(r).subtree.map((c) => c.notation)), JSON.stringify(kids), `browse ${n} lists its name template`);
}


// ══════════════════════════════════════════════════════════════════
//  5. resolve
// ══════════════════════════════════════════════════════════════════

section("5. resolve");

// Single notation
const r5 = await client.callTool({
  name: "iconclass_lookup_notations",
  arguments: { notation: "73D6" },
});
assert(!r5.isError, "no error");
const s5 = sc(r5);
assertEq(s5.notations.length, 1, "1 entry resolved");
assertEq(s5.notations[0].notation, "73D6", "notation is 73D6");
assert(s5.notations[0].keywords.length > 0, "has keywords");
assert(Array.isArray(s5.notFound), "notFound present on success");
assertEq(s5.notFound.length, 0, "notFound empty when all resolved");

// Batch resolve
const r5b = await client.callTool({
  name: "iconclass_lookup_notations",
  arguments: { notation: ["73D6", "31A33", "25F23(+46)", "NONEXISTENT"] },
});
const s5b = sc(r5b);
assertEq(s5b.notations.length, 3, "3 of 4 resolved (1 nonexistent)");
assertEq(s5b.notations[0].notation, "73D6", "first is 73D6");
assertEq(s5b.notations[2].notation, "25F23(+46)", "third is key-expanded");
assert(s5b.notations[2].isKeyExpanded === true, "key-expanded flag set");
assertEq(s5b.notations[2].baseNotation, "25F23", "base notation correct");
assertEq(s5b.notations[2].keyId, "+46", "key ID correct");
assertEq(s5b.notFound.length, 1, "partial miss reported in notFound");
assertEq(s5b.notFound[0], "NONEXISTENT", "notFound names the missing code");
assert(
  r5b.content[0].text.includes("not found"),
  "partial miss surfaced in text content, not just structured",
);


// ══════════════════════════════════════════════════════════════════
//  6. iconclass_list_key_variants
// ══════════════════════════════════════════════════════════════════

section("6. iconclass_list_key_variants");

const r6 = await client.callTool({
  name: "iconclass_list_key_variants",
  arguments: { notation: "25F23" },
});

assert(!r6.isError, "no error");
const s6 = sc(r6);
assertEq(s6.notation, "25F23", "notation echoed");
assertEq(s6.baseEntry.notation, "25F23", "base entry present");
assertEq(s6.keyVariants.length, 25, "key variants paginated to default 25");
assert(s6.totalKeyVariants > 100, `totalKeyVariants > 100 (got ${s6.totalKeyVariants})`);

// Pagination
const r6p = await client.callTool({
  name: "iconclass_list_key_variants",
  arguments: { notation: "25F23", maxResults: 5, offset: 50 },
});
const s6p = sc(r6p);
assertEq(s6p.keyVariants.length, 5, "iconclass_list_key_variants page size respected");
assert(s6p.keyVariants[0].notation !== s6.keyVariants[0].notation, "offset produces different first variant");
assertEq(s6p.totalKeyVariants, s6.totalKeyVariants, "totalKeyVariants consistent across pages");

// Verify key variants have correct structure
const first = s6.keyVariants[0];
assert(first.notation.startsWith("25F23(+"), "variant starts with 25F23(+");
assert(first.isKeyExpanded === true, "marked as key-expanded");
assertEq(first.baseNotation, "25F23", "base notation back-ref");
assert(first.keyId?.startsWith("+"), "keyId starts with +");
assert(first.text.includes("beasts of prey"), "composed text includes base text");
assert(first.text.includes("(+"), "composed text includes key portion");


// ══════════════════════════════════════════════════════════════════
//  7. iconclass_list_subtree
// ══════════════════════════════════════════════════════════════════

section("7. iconclass_list_subtree");

const r7 = await client.callTool({
  name: "iconclass_list_subtree",
  arguments: { notation: "73D8", maxResults: 10 },
});

assert(!r7.isError, "no error");
const s7 = sc(r7);
assertEq(s7.prefix, "73D8", "prefix echoed");
assert(s7.totalResults > 0, `totalResults > 0 (got ${s7.totalResults})`);
assert(s7.results.every(r => r.notation.startsWith("73D8")), "all results start with prefix");
assertEq(s7.results[0].notation, "73D8", "first is the prefix itself");

// With collection filter
const r7b = await client.callTool({
  name: "iconclass_list_subtree",
  arguments: { notation: "73D8", collectionId: "rijksmuseum", maxResults: 10 },
});
const s7b = sc(r7b);
assert(s7b.results.length > 0, `prefix+collection returns results (got ${s7b.results.length})`);
for (const entry of s7b.results) {
  assert(entry.collections.includes("rijksmuseum"), `prefix+collection: ${entry.notation} has rijksmuseum`);
}

// Broad prefix
const r7c = await client.callTool({
  name: "iconclass_list_subtree",
  arguments: { notation: "7", maxResults: 5 },
});
const s7c = sc(r7c);
assertEq(s7c.results.length, 5, "broad prefix returns maxResults");
assert(s7c.totalResults >= 5, `broad prefix totalResults >= maxResults (got ${s7c.totalResults})`);

// Notation punctuation (., :, -, spaces) is part of the prefix, not noise.
const r7d = await client.callTool({
  name: "iconclass_list_subtree",
  arguments: { notation: "12A27(Deut. 21:22-23)", maxResults: 10 },
});
const s7d = sc(r7d);
assert(
  s7d.totalResults >= 1,
  `prefix with .,:- preserves punctuation (got ${s7d.totalResults})`
);
assert(
  s7d.results.every(r => r.notation.startsWith("12A27(Deut. 21:22-23)")),
  "all results start with the punctuation-bearing prefix"
);

// ══════════════════════════════════════════════════════════════════
//  8. Language support
// ══════════════════════════════════════════════════════════════════

section("8. Language support");

const r8de = await client.callTool({
  name: "iconclass_browse_hierarchy",
  arguments: { notation: "73D6", lang: "de" },
});
const s8de = sc(r8de);
assert(s8de.entry.text !== "the crucifixion of Christ", "German text differs from English");
assert(s8de.entry.text.length > 0, `German text present: "${s8de.entry.text.slice(0, 50)}"`);

const r8fr = await client.callTool({
  name: "iconclass_browse_hierarchy",
  arguments: { notation: "73D6", lang: "fr" },
});
const s8fr = sc(r8fr);
assert(s8fr.entry.text !== s8de.entry.text, "French text differs from German");
assert(s8fr.entry.text.length > 0, `French text present: "${s8fr.entry.text.slice(0, 50)}"`);

// An unsupported lang is rejected, not silently coerced to 'en'.
const rBadLang = await client.callTool({
  name: "iconclass_lookup_notations",
  arguments: { notation: "73D6", lang: "xx" },
});
assert(rBadLang.isError === true, "invalid lang 'xx' is rejected");
assert(txt(rBadLang).startsWith("Input validation error: Invalid arguments for tool iconclass_lookup_notations: lang: Invalid option"),
  `invalid lang error names the lang parameter (got: ${txt(rBadLang).slice(0, 90)})`);

// ══════════════════════════════════════════════════════════════════
//  9. Regression: iconclass_list_subtree pagination with collection filter
// ══════════════════════════════════════════════════════════════════

section("9. iconclass_list_subtree pagination with collection filter");

// Broad prefix "7" with collectionId reports the full filtered count, not the page window.
const r9a = await client.callTool({
  name: "iconclass_list_subtree",
  arguments: { notation: "7", collectionId: "rijksmuseum", maxResults: 10 },
});
const s9a = sc(r9a);
assert(s9a.totalResults > 100, `prefix "7" + rijksmuseum: totalResults should be large (got ${s9a.totalResults})`);
assertEq(s9a.results.length, 10, "page returns maxResults items");

// Paginating beyond offset 20 should still return results
const r9b = await client.callTool({
  name: "iconclass_list_subtree",
  arguments: { notation: "7", collectionId: "rijksmuseum", maxResults: 10, offset: 20 },
});
const s9b = sc(r9b);
assert(s9b.results.length > 0, `offset 20 still returns results (got ${s9b.results.length})`);
assertEq(s9b.totalResults, s9a.totalResults, "totalResults consistent across pages");

// Results must be ascending by notation (SQL ORDER BY n.notation).
const ordered = [...s9a.results].map(r => r.notation);
const sortedCopy = [...ordered].sort();
assert(JSON.stringify(ordered) === JSON.stringify(sortedCopy),
  "prefix+collection results are ascending by notation");

// Without collectionId, totalResults should also be accurate
const r9c = await client.callTool({
  name: "iconclass_list_subtree",
  arguments: { notation: "7", maxResults: 5 },
});
const s9c = sc(r9c);
assert(s9c.totalResults > 1000, `prefix "7" unfiltered: totalResults large (got ${s9c.totalResults})`);

// ══════════════════════════════════════════════════════════════════
//  10. Regression: semantic search collection underfill (P1)
// ══════════════════════════════════════════════════════════════════

section("10. semantic search: collectionId still fills the page");

const r10 = await client.callTool({
  name: "iconclass_search",
  arguments: { semanticQuery: "religious suffering", collectionId: "rijksmuseum", maxResults: 5 },
});
assert(!r10.isError, `no error (got: ${txt(r10).slice(0, 80)})`);
const s10 = sc(r10);
assertEq(s10.results.length, 5, "collection-scoped semantic: fills the page");
for (const entry of s10.results) {
  assert(entry.collections.includes("rijksmuseum"), `semantic+collection: ${entry.notation} has rijksmuseum`);
}

// ══════════════════════════════════════════════════════════════════
//  11. Regression: semantic parentNotation subtree underfill (P1)
// ══════════════════════════════════════════════════════════════════

section("11. semantic search: parentNotation fills the page from the subtree");

// A subtree absent from the global top-k must still fill the page.

const r11sub = await client.callTool({
  name: "iconclass_search",
  arguments: { semanticQuery: "religious suffering", parentNotation: "73D", maxResults: 5 },
});
if (assert(!r11sub.isError, `parentNotation 73D: no error (got: ${txt(r11sub).slice(0, 80)})`)) {
  const s11sub = sc(r11sub);
  assertEq(s11sub.results.length, 5, "parentNotation 73D: fills the page");
  assert(s11sub.results.every(r => r.notation.startsWith("73D")), "all results in 73D subtree");
  assert(s11sub.results.every(r => typeof r.similarity === "number"), "all results have similarity scores");

  // A broader subtree should also work — "11" (Christian iconography) is large
  const r11broad = await client.callTool({
    name: "iconclass_search",
    arguments: { semanticQuery: "mother and child", parentNotation: "11F", maxResults: 5 },
  });
  if (assert(!r11broad.isError, "parentNotation 11F: no error")) {
    const s11broad = sc(r11broad);
    assertEq(s11broad.results.length, 5, "parentNotation 11F: fills the page");
    assert(s11broad.results.every(r => r.notation.startsWith("11F")), "all results in 11F subtree");
  }

  // A narrow subtree (73D64 has 7 base notations) still fills a 5-result page.
  const r11narrow = await client.callTool({
    name: "iconclass_search",
    arguments: { semanticQuery: "angels", parentNotation: "73D64", maxResults: 5 },
  });
  assert(!r11narrow.isError, "narrow parentNotation does not error");
  const s11narrow = sc(r11narrow);
  assertEq(s11narrow.results.length, 5, "narrow subtree fills the page");
  assert(s11narrow.results.every(r => r.notation.startsWith("73D64")), "narrow subtree results all match prefix");

  // parentNotation is case-insensitive, as on the FTS path (SQL LIKE).
  const r11lower = await client.callTool({
    name: "iconclass_search",
    arguments: { semanticQuery: "religious suffering", parentNotation: "73d", maxResults: 5 },
  });
  if (assert(!r11lower.isError, "lowercase parentNotation: no error")) {
    assertEq(sc(r11lower).results.map(r => r.notation).join(), s11sub.results.map(r => r.notation).join(),
      "lowercase parentNotation 73d returns the same results as 73D");
  }
}

// Cross-lingual: a German query reaches the English-described crucifixion branch.
const r11de = await client.callTool({
  name: "iconclass_search",
  arguments: { semanticQuery: "Kreuzigung Christi", maxResults: 3 },
});
if (assert(!r11de.isError, "German semantic query: no error")) {
  assert(sc(r11de).results.some(r => r.notation.startsWith("73D6")),
    `German "Kreuzigung Christi" → 73D6 (crucifixion) in top 3 (got ${sc(r11de).results.map(r => r.notation).join(", ")})`);
}

// ══════════════════════════════════════════════════════════════════
//  12. Regression: FTS search ranks by relevance, not alphabetically
// ══════════════════════════════════════════════════════════════════

section("12. FTS relevance ranking");

// Within a coverage tier, results rank by BM25 relevance, not alphabetically:
// the exact subjects must surface on the first page of a large hit set.
const r11rel = await client.callTool({
  name: "iconclass_search",
  arguments: { query: "crucifixion", maxResults: 25 },
});
const s11rel = sc(r11rel);
const notations11 = s11rel.results.map(r => r.notation);

const idx73D6 = notations11.indexOf("73D6");
assert(idx73D6 !== -1, `73D6 in top 25 for "crucifixion" (position ${idx73D6 + 1})`);

// Coverage is the primary sort key: results with collection presence precede
// those without. "unicorn" is pinned because its first page holds both groups.
const rCov = await client.callTool({ name: "iconclass_search", arguments: { query: "unicorn", maxResults: 25 } });
const covFlags = sc(rCov).results.map(r => r.collections.length > 0);
const firstWithout = covFlags.indexOf(false);
const lastWith = covFlags.lastIndexOf(true);
if (assert(firstWithout !== -1 && lastWith !== -1,
  `fixture: "unicorn" page mixes present and absent results (present=${covFlags.filter(Boolean).length}/${covFlags.length})`)) {
  assert(lastWith < firstWithout, `collection-present results precede absent ones (last-with: ${lastWith}, first-without: ${firstWithout})`);
}

// Second query: "Last Supper" should surface 73D24 in the top results
const r11b = await client.callTool({
  name: "iconclass_search",
  arguments: { query: "Last Supper", maxResults: 10 },
});
const s11b = sc(r11b);
const notations11b = s11b.results.map(r => r.notation);
assert(notations11b.includes("73D24"), `73D24 (Last Supper) in top 10 for "Last Supper"`);

// Third query: "Passion" should surface 73D (Passion of Christ) in top results
const r11c = await client.callTool({
  name: "iconclass_search",
  arguments: { query: "Passion", maxResults: 10 },
});
const s11c = sc(r11c);
const notations11c = s11c.results.map(r => r.notation);
assert(notations11c.includes("73D"), `73D (Passion of Christ) in top 10 for "Passion"`);

// ══════════════════════════════════════════════════════════════════
//  13. Regression: iconclass_list_key_variants rejects key-expanded input (P2)
// ══════════════════════════════════════════════════════════════════

section("13. iconclass_list_key_variants input validation");

// Named variants like 73D82(CROSS) are NOT key-expanded — they should be accepted
const r12b = await client.callTool({
  name: "iconclass_list_key_variants",
  arguments: { notation: "73D82(CROSS)" },
});
assert(r12b.isError !== true, `iconclass_list_key_variants accepts named variant 73D82(CROSS) (got: ${txt(r12b).slice(0, 80)})`);
assertEq(sc(r12b).baseEntry?.notation, "73D82(CROSS)", "named variant is expanded as its own base");

// ══════════════════════════════════════════════════════════════════
//  14. Regression: totalNotations is non-zero (P2)
// ══════════════════════════════════════════════════════════════════

section("14. totalNotations is non-zero");

// Every tool response includes collections[]. Check that totalNotations > 0.
const r13a = await client.callTool({
  name: "iconclass_list_subtree",
  arguments: { notation: "11H", maxResults: 1 },
});
const s13a = sc(r13a);
assert(s13a.collections.length > 0, "collections array present");
const rij13 = s13a.collections.find(c => c.collectionId === "rijksmuseum");
assert(rij13 !== undefined, "rijksmuseum collection present");
assert(rij13.totalNotations > 0, `totalNotations > 0 (got ${rij13?.totalNotations})`);

// ══════════════════════════════════════════════════════════════════
//  15. iconclass_count_artworks
// ══════════════════════════════════════════════════════════════════

section("15. iconclass_count_artworks");

// Single notation — 73D6 (crucifixion, known to be in Rijksmuseum)
const r14a = await client.callTool({
  name: "iconclass_count_artworks",
  arguments: { notation: "73D6" },
});
assert(!r14a.isError, "no error");
const s14a = sc(r14a);
assertEq(s14a.notations.length, 1, "1 notation returned");
assertEq(s14a.notations[0].notation, "73D6", "notation echoed");
assert(s14a.notations[0].text.length > 0, "text present");
assert(s14a.notations[0].collections.length > 0, `has collections (got ${s14a.notations[0].collections.length})`);

// Rijksmuseum entry present with count and no URL
const rijEntry14 = s14a.notations[0].collections.find(a => a.collectionId === "rijksmuseum");
assert(rijEntry14, "rijksmuseum collection present");
assert(rijEntry14.url === null, "rijksmuseum has no URL");
assert(typeof rijEntry14.count === "number" && rijEntry14.count > 0, `rijksmuseum has count > 0 (got ${rijEntry14?.count})`);

// Rijksmuseum is one of the collections returned (other dev-side collections
// like a local RKD harvest may also be present — we don't assert exact count
// here so the test stays robust to the loaded sidecar's exact shape).
assert(s14a.notations[0].collections.length >= 1,
  `at least 1 collection (got ${s14a.notations[0].collections.length})`);

// Collections metadata present and Rijksmuseum is loaded
assert(s14a.collections.length >= 1,
  `at least 1 collection loaded (got ${s14a.collections.length})`);
const rijCol14 = s14a.collections.find(c => c.collectionId === "rijksmuseum");
assert(rijCol14?.searchUrlTemplate === null, "rijksmuseum searchUrlTemplate is null");

assert(typeof s14a.notations[0].artResearchUrl === "string"
  && s14a.notations[0].artResearchUrl.startsWith("https://artresearch.net/resource/?uri="),
  "iconclass_count_artworks returns an artResearchUrl");
assert(s14a.notations[0].artResearchUrl.includes("73D6"),
  "artResearchUrl contains the notation");

// Batch notations — mix of found and not-found
const r14b = await client.callTool({
  name: "iconclass_count_artworks",
  arguments: { notation: ["73D6", "25F23(+46)", "NONEXISTENT_ZZZZZ"] },
});
const s14b = sc(r14b);
assertEq(s14b.notations.length, 3, "3 notations returned");
assertEq(s14b.notations[0].notation, "73D6", "first is 73D6");
assertEq(s14b.notations[2].notation, "NONEXISTENT_ZZZZZ", "third is nonexistent");
assertEq(s14b.notations[2].collections.length, 0, "nonexistent has 0 collections");
assertEq(s14b.notations[1].notation, "25F23(+46)", "key-expanded notation kept in input order");

// ══════════════════════════════════════════════════════════════════
//  16. Regression: FTS phrase→terms auto-fallback
// ══════════════════════════════════════════════════════════════════

section("16. FTS phrase→terms auto-fallback");

// Fixture pinned by the offline raw-FTS gate (run 2026-06-30):
//   texts_fts    MATCH '"angel trumpet"'  -> 0
//   keywords_fts MATCH '"angel trumpet"'  -> 0
//   texts_fts    MATCH '"trumpet angel"'  -> 0
//   keywords_fts MATCH '"trumpet angel"'  -> 0   (both orderings phrase-empty)
//   texts_fts    MATCH '"angel" AND "trumpet"' -> 38   (fallback finds these)
// If a future corpus gives either ordering a phrase hit, re-pin the fixture.
const r16a = await client.callTool({
  name: "iconclass_search", arguments: { query: "angel trumpet", maxResults: 50 },
});
const r16b = await client.callTool({
  name: "iconclass_search", arguments: { query: "trumpet angel", maxResults: 50 },
});
assert(!r16a.isError && !r16b.isError, "fallback queries: no error");
const t16a = sc(r16a).totalResults, t16b = sc(r16b).totalResults;
// Commutative AND-terms fallback: both orderings must agree AND be non-empty.
// A phrase hit on either ordering would skip the fallback and break this.
assert(t16a > 0, `phrase-empty query falls back to AND-terms hits (got ${t16a})`);
assertEq(t16b, t16a,
  "both word orders return the identical AND-terms result set (commutative fallback ran)");

// Single-word queries must NOT use the fallback (escapeFts5Terms returns null
// for <2 words) — a one-word miss stays a clean zero, not an error.
const r16c = await client.callTool({
  name: "iconclass_search", arguments: { query: "zzzqqxnonsenseword" },
});
assert(!r16c.isError, "single-word miss: no error");
assertEq(sc(r16c).totalResults, 0, "single-word miss returns 0 (no fallback)");

// ══════════════════════════════════════════════════════════════════
//  17. Regression: semantic parentNotation + collectionId combined
// ══════════════════════════════════════════════════════════════════

section("17. semantic parentNotation + collectionId combined");

const Q17 = "ships on a stormy sea";   // pinned via the control call below
const SUB = "41";

// CONTROL: a GLOBAL semantic search (no filters) must carry ZERO in-subtree
// notations in its top-25. This is what makes the fixture discriminating — it
// proves the query's global neighbourhood excludes SUB, so the only way the
// filtered calls below can fill is the prefix-filtered KNN branch actually
// searching within SUB (a global+post-filter regression would return 0).
const r17ctl = await client.callTool({
  name: "iconclass_search", arguments: { semanticQuery: Q17, maxResults: 25 },
});
if (assert(!r17ctl.isError, `control call: no error (got: ${txt(r17ctl).slice(0, 80)})`)) {
  const ctlInSub = sc(r17ctl).results.filter(e => e.notation.startsWith(SUB)).length;
  assert(ctlInSub === 0,
    `control: global top-25 carries no ${SUB} notations (got ${ctlInSub}) — fixture is discriminating`);

  // PREFIX-ONLY: parentNotation set, no collection. Takes the prefix-filtered KNN
  // branch (overfetch ×5). Because the control proved the global neighbourhood has
  // no SUB content, filling the page here can ONLY come from the prefix branch.
  const r17pre = await client.callTool({
    name: "iconclass_search", arguments: { semanticQuery: Q17, parentNotation: SUB, maxResults: 5 },
  });
  assert(!r17pre.isError, "prefix-filtered semantic: no error");
  const s17pre = sc(r17pre);
  assert(s17pre.results.length >= 3,
    `prefix-filtered branch fills the page from within ${SUB} (got ${s17pre.results.length})`);
  assert(s17pre.results.every(e => e.notation.startsWith(SUB)),
    `all prefix-filtered results are in the ${SUB} subtree`);

  // COMBINED: parentNotation + collectionId. Same prefix-filtered KNN branch (×5)
  // AND the collection post-filter. Every result must satisfy BOTH constraints.
  const r17 = await client.callTool({
    name: "iconclass_search",
    arguments: { semanticQuery: Q17, parentNotation: SUB, collectionId: "rijksmuseum", maxResults: 5 },
  });
  assert(!r17.isError, "combined semantic filters: no error");
  const s17 = sc(r17);
  // The collection post-filter may legitimately thin the page; the prefix-only call
  // above already pinned the ×5 branch's fill, so a floor of 1 is enough here.
  assert(s17.results.length >= 1,
    `combined filters still return at least one result (got ${s17.results.length})`);
  for (const e of s17.results) {
    assert(e.notation.startsWith(SUB), `combined: ${e.notation} is in the ${SUB} subtree`);
    assert(e.collections.includes("rijksmuseum"), `combined: ${e.notation} has rijksmuseum presence`);
  }
}

// ══════════════════════════════════════════════════════════════════
//  18. Semantic search over HTTP
// ══════════════════════════════════════════════════════════════════

section("18. semantic search over HTTP");

// HTTP mode loads the model in the background after it starts serving (stdio,
// above, loads before serving). Whether this call actually waits on that load
// depends on timing, so it pins only that semantic search works in HTTP mode.
await client.close();
const http = await bootHttpServer({ port: process.env.TEST_PORT ?? "31339" });
try {
  const httpClient = new Client({ name: "test-tools-http", version: "0.1" });
  await httpClient.connect(new StreamableHTTPClientTransport(new URL(http.url)));
  const r18 = await httpClient.callTool({ name: "iconclass_search", arguments: { semanticQuery: "ships on a stormy sea", maxResults: 3 } });
  if (assert(!r18.isError, `semantic search over HTTP: no error (got: ${txt(r18).slice(0, 80)})`))
    assertEq(sc(r18).results.length, 3, "semantic search over HTTP fills the page");
  // "de" matches 800K rows and takes seconds; it must not hold up anything else.
  const health = http.url.replace(/\/mcp$/, "/health");
  let broadDone = false;
  const broad = httpClient.callTool({ name: "iconclass_search", arguments: { query: "de", maxResults: 1 } }).finally(() => { broadDone = true; });
  let slowest = 0, polls = 0;
  while (!broadDone) {
    const t0 = performance.now();
    await (await fetch(health)).text();
    slowest = Math.max(slowest, performance.now() - t0);
    polls++;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert(!(await broad).isError, "a broad keyword search is answered");
  assert(polls > 5 && slowest < 1000, `/health keeps answering during it (${polls} polls, slowest ${Math.round(slowest)} ms)`);
  await httpClient.close();
} finally {
  await http.stop();
}

// MCP_SKIP_STARTUP_WARM=1 in HTTP mode (set on Railway): a wake that only
// handshakes and runs keyword calls must never load the model, and the first
// semantic query must load it on demand. Failure modes: the background warm
// still loads it after listen (the wait below outlasts a ~3 s load), or the
// semantic call errors because nothing ever starts the load.
const MODEL_LOADED = "Embedding model loaded";
const lazy = await bootHttpServer({ port: process.env.TEST_PORT_LAZY ?? "31340", env: { MCP_SKIP_STARTUP_WARM: "1" }, echoStderr: false });
try {
  const lazyClient = new Client({ name: "test-tools-http-lazy", version: "0.1" });
  await lazyClient.connect(new StreamableHTTPClientTransport(new URL(lazy.url)));
  const kw = await lazyClient.callTool({ name: "iconclass_search", arguments: { query: "ship", maxResults: 1 } });
  assert(!kw.isError, `lazy HTTP: keyword search works (got: ${txt(kw).slice(0, 80)})`);
  await new Promise((r) => setTimeout(r, 8000));
  assert(!lazy.stderr().includes(MODEL_LOADED), "lazy HTTP: no model load after handshake + keyword call");
  const sem = await lazyClient.callTool({ name: "iconclass_search", arguments: { semanticQuery: "ships on a stormy sea", maxResults: 3 } });
  if (assert(!sem.isError, `lazy HTTP: semantic search loads the model on demand (got: ${txt(sem).slice(0, 80)})`))
    assertEq(sc(sem).results.length, 3, "lazy HTTP: semantic search fills the page");
  assert(lazy.stderr().includes(MODEL_LOADED), "lazy HTTP: the semantic call loaded the model");
  await lazyClient.close();
} finally {
  await lazy.stop();
}

// ══════════════════════════════════════════════════════════════════
//  19. Semantic search through the CLI
// ══════════════════════════════════════════════════════════════════

section("19. semantic search through the icmcp CLI");

// The CLI starts the server with MCP_SKIP_STARTUP_WARM=1, which never kicks off
// the model load: the first semantic query has to start it.
const cli = await runCli(["semantic", "ships on a stormy sea", "-n", "3", "--fields", "notation,similarity"]);
if (assertEq(cli.code, 0, `CLI semantic: exit 0 (${cli.stderr.trim().slice(0, 120)})`)) {
  const cliRows = jsonlRows(cli);
  assertEq(cliRows.length, 3, "CLI semantic fills the page");
  assert(cliRows.length > 0 && cliRows.every((r) => typeof r.similarity === "number"), "CLI semantic rows carry similarity");
}
// The CLI's "for more" hint must stay inside the server's semantic depth cap: following it must not error.
const stderrLines = (r) => r.stderr.split("\n").filter((l) => l && !l.startsWith("{"));
const deep = await runCli(["semantic", "ships on a stormy sea", "--offset", "485", "-n", "10", "--fields", "notation"]);
if (assertEq(deep.code, 0, `CLI semantic offset 485: exit 0 (${deep.stderr.trim().slice(0, 120)})`)) {
  eqList(stderrLines(deep), ["10 shown (offset 485); pass --offset 495 --max 5 for more"], "near the cap the hint shrinks --max");
}
const deeper = await runCli(["semantic", "ships on a stormy sea", "--offset", "495", "--max", "5", "--fields", "notation"]);
if (assertEq(deeper.code, 0, `CLI semantic, following the hint: exit 0 (${deeper.stderr.trim().slice(0, 120)})`)) {
  assertEq(jsonlRows(deeper).length, 5, "the hinted page is served");
  eqList(stderrLines(deeper), ["5 shown (offset 495)"], "no 'more' hint at the cap");
}

// A default page has as much behind it as an explicit --max page; without the hint it reads as complete.
const defaultPage = await runCli(["semantic", "ships on a stormy sea", "--fields", "notation"]);
if (assertEq(defaultPage.code, 0, `CLI semantic, no --max: exit 0 (${defaultPage.stderr.trim().slice(0, 120)})`)) {
  assertEq(jsonlRows(defaultPage).length, 25, "no --max: the tool's default page of 25");
  eqList(stderrLines(defaultPage), ["25 shown (offset 0); pass --offset 25 for more"], "no --max: the hint still appears");
}

// Text-only caveats the CLI must restate as notes (the fixture has no branch this wide).
const cliBrowse = await runCli(["browse", "25G4(...)", "--fields", "notation"]);
if (assertEq(cliBrowse.code, 0, "CLI browse 25G4(...): exit 0")) {
  eqList(stderrLines(cliBrowse), ["note: showing 25 direct children from positions 1–25 of 49; pass --childOffset 25 for more"],
    "the CLI names the next --childOffset");
}
const cliPrefix = await runCli(["prefix", "11H(", "-n", "1", "--fields", "notation"]);
const cliPrefixBase = await runCli(["prefix", "11H(", "-n", "1", "--baseOnly", "--fields", "notation"]);
if (assertEq(cliPrefix.code, 0, "CLI prefix 11H(: exit 0") && assertEq(cliPrefixBase.code, 0, "CLI prefix 11H( --baseOnly: exit 0")) {
  assert(stderrLines(cliPrefix).includes("note: large subtree (90464 notations) — --baseOnly skips key variants; a longer prefix narrows it faster than paging"),
    "the large-subtree note offers --baseOnly");
  assert(stderrLines(cliPrefixBase).includes("note: large subtree (6030 notations) — a longer prefix narrows it faster than paging"),
    "with --baseOnly set, the note only says to narrow");
}

report();
