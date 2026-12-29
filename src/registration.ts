import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { IconclassDb } from "./api/IconclassDb.js";
import { KeywordSearchPool, SearchBusyError } from "./api/KeywordSearchPool.js";
import { EmbeddingModel } from "./api/EmbeddingModel.js";
import { UsageStats } from "./utils/UsageStats.js";
import { log } from "./utils/log.js";
import { envelopeClientFields } from "./utils/clientFields.js";

// ─── Structured per-call logging ────────────────────────────────────
//
// Emits one JSON line to stderr per tool invocation: { tool, ms, ok, input }.
// On Railway this is consumed by `railway logs --json` and analysed by
// scripts/analyse-railway-logs.{sh,py}. Shape mirrors rijksmuseum-mcp-plus
// (registration.ts createLogger) so the analyser's data-shape contract holds.
//
// createLogger(stats) optionally also records the call into a persistent
// UsageStats instance (#326), mirroring the rijksmuseum-mcp-plus shape.

const MAX_INPUT_ARRAY = 5;

function truncateInput(input: Record<string, unknown>): Record<string, unknown> {
  const needsTruncation = Object.values(input).some(
    v => Array.isArray(v) && v.length > MAX_INPUT_ARRAY,
  );
  if (!needsTruncation) return input;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (Array.isArray(v) && v.length > MAX_INPUT_ARRAY) {
      out[k] = [...v.slice(0, MAX_INPUT_ARRAY), `+${v.length - MAX_INPUT_ARRAY} more`];
    } else {
      out[k] = v;
    }
  }
  return out;
}

function createLogger(stats?: UsageStats) {
  return function withLogging<A extends unknown[], R>(
    toolName: string,
    fn: (...args: A) => Promise<R>,
  ): (...args: A) => Promise<R> {
    return async (...args: A): Promise<R> => {
      const rawInput = args[0] && typeof args[0] === "object" ? args[0] as Record<string, unknown> : undefined;
      const input = rawInput ? truncateInput(rawInput) : undefined;
      // args[1] is the request context, whose envelope names a 2026-07-28 client.
      const client = envelopeClientFields(args[1]);
      const start = performance.now();
      let ok = true;
      // Kept whole, not stringified, so the stack can be logged too.
      let caught: unknown;
      try {
        const result = await fn(...args);
        ok = !(result && typeof result === "object" && "isError" in result && result.isError);
        return result;
      } catch (err) {
        ok = false;
        caught = err;
        throw err;
      } finally {
        const ms = Math.round(performance.now() - start);
        const fields = { tool: toolName, ms, ok, ...client, ...(input && { input }) };
        // Only a thrown exception is an operator problem. An isError result is a
        // rejected input (bad params, notation not found) — normal for an LLM
        // exploring the taxonomy, and logging it at error would refill
        // `@level:error` with client typos instead of startup noise.
        log(caught !== undefined ? "error" : ok ? "info" : "warn", toolName, caught, fields);
        stats?.record(toolName, ms, ok);
      }
    };
  };
}

// ─── Shared helpers ─────────────────────────────────────────────────

/** Preprocess: strip JSON null / "null" string / "" → undefined BEFORE Zod validates.
 *  Using factory functions so each field gets a unique Zod instance — avoids $ref. */
const stripNull = (v: unknown) =>
  (v === null || v === undefined || v === "null" || v === "") ? undefined : v;
const optStr = (max: number = TOOL_LIMITS.idChars) => z.preprocess(stripNull, z.string().max(max).optional());
/** As optStr, trimmed first: a padded prefix would otherwise match nothing. */
const optTrimmedStr = () => z.preprocess(v => stripNull(typeof v === "string" ? v.trim() : v), z.string().max(TOOL_LIMITS.idChars).optional());
/** Trimmed: notations match byte-for-byte, so a padded code would read as absent. */
const notationStr = () => z.string().trim().min(1).max(TOOL_LIMITS.idChars);

type ToolResponse = { content: [{ type: "text"; text: string }] };
type StructuredToolResponse = ToolResponse & { structuredContent: Record<string, unknown> };

function errorResponse(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true as const };
}

/** An unknown collectionId would filter to nothing and read as "no such notations".
 *  Returns the error to send, or undefined when the ID is loaded (or absent). */
function unknownCollectionError(db: IconclassDb, collectionId: string | undefined) {
  if (collectionId === undefined || db.collections.some(c => c.collectionId === collectionId)) return undefined;
  const ids = db.collections.map(c => c.collectionId);
  return errorResponse(
    ids.length > 0
      ? `Unknown collectionId "${collectionId}". Loaded collections: ${ids.join(", ")}.`
      : `Unknown collectionId "${collectionId}": no collection data is loaded, so results cannot be filtered by collection. Omit collectionId.`
  );
}

/** "More results" line for a paged list, or "" on the last page. */
function moreResultsHint(nextOffset: number, total: number): string {
  return nextOffset < total ? `\nMore results: pass offset ${nextOffset}.` : "";
}

const EMIT_STRUCTURED = process.env.STRUCTURED_CONTENT !== "false";

function structuredResponse(data: object, textContent?: string): ToolResponse | StructuredToolResponse {
  const text = textContent ?? JSON.stringify(data, null, 2);
  if (!EMIT_STRUCTURED) {
    return { content: [{ type: "text", text }] };
  }
  return {
    content: [{ type: "text", text }],
    structuredContent: data as Record<string, unknown>,
  };
}

function withOutputSchema<T>(schema: T): { outputSchema: T } | Record<never, never> {
  return EMIT_STRUCTURED ? { outputSchema: schema } : {};
}

// ─── Output schemas ─────────────────────────────────────────────────

/** Factory — unique Zod instances per call to prevent $ref deduplication. */
const CollectionInfoShape = () => z.object({
  collectionId: z.string(),
  label: z.string(),
  countsAsOf: z.string().nullable(),
  totalNotations: z.number().int(),
  searchUrlTemplate: z.string().nullable(),
});

const IconclassEntryShape = () => z.object({
  notation: z.string(),
  text: z.string(),
  path: z.array(z.object({ notation: z.string(), text: z.string() })),
  children: z.array(z.string()),
  refs: z.array(z.string()),
  keywords: z.array(z.string()),
  isKeyExpanded: z.boolean(),
  baseNotation: z.string().nullable(),
  keyId: z.string().nullable(),
  collections: z.array(z.string()),
});

const SearchOutput = z.object({
  query: z.string(),
  totalResults: z.number().int(),
  totalBaseNotations: z.number().int(),
  results: z.array(IconclassEntryShape().extend({ similarity: z.number().optional() })),
  collections: z.array(CollectionInfoShape()),
  error: z.string().optional(),
});

const SubtreeEntryShape = () => IconclassEntryShape().extend({
  depth: z.number().int(),
  totalChildren: z.number().int(),
  truncated: z.boolean(),
});

const BrowseOutput = z.object({
  notation: z.string(),
  entry: IconclassEntryShape(),
  subtree: z.array(SubtreeEntryShape()),
  keyVariants: z.array(IconclassEntryShape()),
  totalKeyVariants: z.number().int().optional(),
  subtreeCapped: z.boolean(),
  collections: z.array(CollectionInfoShape()),
  error: z.string().optional(),
});

const ResolveOutput = z.object({
  notations: z.array(IconclassEntryShape()),
  // Always present, so callers need not infer misses from a short array.
  notFound: z.array(z.string()),
  collections: z.array(CollectionInfoShape()),
  error: z.string().optional(),
});

const ExpandKeysOutput = z.object({
  notation: z.string(),
  baseEntry: IconclassEntryShape(),
  totalKeyVariants: z.number().int(),
  keyVariants: z.array(IconclassEntryShape()),
  collections: z.array(CollectionInfoShape()),
  error: z.string().optional(),
});

const PrefixSearchOutput = z.object({
  prefix: z.string(),
  totalResults: z.number().int(),
  results: z.array(IconclassEntryShape()),
  collections: z.array(CollectionInfoShape()),
  error: z.string().optional(),
});

const ArtworkCollectionShape = () => z.object({
  collectionId: z.string(),
  label: z.string(),
  count: z.number().int(),
  url: z.string().nullable(),
});

const FindArtworksOutput = z.object({
  notations: z.array(z.object({
    notation: z.string(),
    text: z.string(),
    collections: z.array(ArtworkCollectionShape()),
    artResearchUrl: z.string(),
  })),
  collections: z.array(CollectionInfoShape()),
  error: z.string().optional(),
});

// ─── Tool limits ────────────────────────────────────────────────────

const TOOL_LIMITS = {
  search:         { max: 50, default: 25 },
  resolve:        { max: 25 },
  search_prefix:  { max: 50, default: 25 },
  keyVariants:    { max: 100, default: 25 },
  find_artworks:  { max: 25 },
  // Semantic offset + maxResults. Ranks deeper than this are weak matches, and
  // each extra neighbour widens the coarse KNN pool on the event loop.
  semanticDepth:  500,
  semanticQueryChars: 1000,
  // Keyword search blocks the event loop. The longest label has 494 characters, and
  // pasting one whole must work.
  queryChars: 500,
  // Notations, prefixes and collection IDs; the longest notation has 51.
  idChars: 200,
} as const;

// ─── Language codes ─────────────────────────────────────────────────

const LANG_CODES = ["en", "nl", "de", "fr", "it", "es", "pt", "fi", "cz", "hu", "pl", "jp", "zh"] as const;
const LANG_DESC = `Preferred language for labels (default: 'en'). Available: ${LANG_CODES.join(", ")}.`;
/** Factory — fresh enum per call to avoid JSON-Schema $ref dedup. Accepts only
 *  the 13 supported codes; defaults to 'en'. */
const LangField = () => z.enum(LANG_CODES).default("en").describe(LANG_DESC);

// ─── Tool annotations ───────────────────────────────────────────────
// All Iconclass tools are pure SQLite reads (semantic search uses local
// embeddings). No mutation, no network — same hint profile for all six.
// Note: omitting destructiveHint defaults it to true per MCP spec, so we
// must set it explicitly to false to avoid mislabeling read-only tools.
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

// ─── Registration ───────────────────────────────────────────────────

export function registerTools(
  server: McpServer,
  db: IconclassDb,
  embeddingModel: EmbeddingModel | null,
  keywordSearch: KeywordSearchPool,
  stats?: UsageStats,
): void {
  const withLogging = createLogger(stats);
  // Gate on the model being CONFIGURED (instance exists), not yet loaded: the
  // model load runs in the background after a wake, so `.available` can be
  // briefly false. The handler lazily awaits readiness, so semantic is offered
  // as soon as the DB has embeddings — it just waits for the load on first use.
  const semanticAvailable = db.embeddingsAvailable && embeddingModel != null;
  const keysAvailable = db.hasKeyExpansion;

  // ── iconclass_search ───────────────────────────────────────────

  server.registerTool(
    "iconclass_search",
    {
      title: "Search Iconclass",
      description:
        "Search Iconclass notations by keyword or concept. " +
        "Two modes (provide exactly one of query or semanticQuery):\n" +
        "• query — FTS keyword search across labels and keywords in all 13 languages. " +
        "Multi-word queries try phrase match first, then individual terms (AND). " +
        "Inflected forms often work, but spelling variants (odour/odor) do not. " +
        "Use parentNotation to restrict results to a subtree.\n" +
        "• semanticQuery — find notations by meaning, across branches (e.g. 'grief and mourning' finds scenes in the Bible, burial-rite and mythology branches). " +
        "Covers base notations only; key-expanded variants are reachable via query" +
        (semanticAvailable ? "" : " [currently unavailable — embeddings not loaded]") + "\n\n" +
        "Keyword results are ranked by collection coverage, then base notations before key variants of matching bases, then FTS relevance; semantic results by similarity. " +
        "totalResults counts rows (each key variant is one); totalBaseNotations counts distinct base notations, a variant counting as its base. " +
        "In semantic mode both count the neighbours ranked (offset + maxResults, fewer if filters leave fewer), not a corpus total.\n\n" +
        "For enumerating all notations under a prefix, use iconclass_list_subtree instead.",
      inputSchema: z.object({
        query: optStr(TOOL_LIMITS.queryChars)
          .describe(
            "Text search across Iconclass labels and keywords. " +
            "Exact word matching — inflected forms may work ('crucified' finds 'crucifixion') " +
            "but spelling variants do not ('odour' won't match 'odor'). Try semanticQuery for fuzzy matching. " +
            `Max ${TOOL_LIMITS.queryChars} characters.`
          ),
        semanticQuery: z.preprocess(stripNull, z.string().max(TOOL_LIMITS.semanticQueryChars).optional())
          .describe(
            "Semantic concept search — finds notations by meaning rather than exact words. " +
            `Use when keyword search fails or for broad conceptual queries. Max ${TOOL_LIMITS.semanticQueryChars} characters.`
          ),
        onlyWithArtworks: z
          .boolean()
          .default(false)
          .optional()
          .describe("Only return notations that have artworks in any loaded collection."),
        collectionId: optStr()
          .describe("Filter to notations with artworks in this specific collection (e.g. 'rijksmuseum'). An unknown ID is an error that lists the loaded ones."),
        parentNotation: optTrimmedStr()
          .describe("Restrict results to a subtree — only notations starting with this prefix (e.g. '11F' for Virgin Mary, '73D' for life of Christ)."),
        lang: LangField(),
        maxResults: z
          .number().int()
          .min(1).max(TOOL_LIMITS.search.max)
          .default(TOOL_LIMITS.search.default)
          .describe(`Maximum results (1-${TOOL_LIMITS.search.max}, default ${TOOL_LIMITS.search.default}).`),
        offset: z.number().int().min(0).default(0).optional()
          .describe(`Skip this many results (for pagination). Semantic mode: offset + maxResults at most ${TOOL_LIMITS.semanticDepth}.`),
      }).strict(),
      ...withOutputSchema(SearchOutput),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withLogging("iconclass_search", async (args, ctx) => {
      const modes = [args.query, args.semanticQuery].filter(v => v !== undefined);
      if (modes.length === 0) {
        return errorResponse("Provide exactly one of: query or semanticQuery.");
      }
      if (modes.length > 1) {
        return errorResponse("Provide exactly one of: query or semanticQuery — not both.");
      }
      const badCollection = unknownCollectionError(db, args.collectionId);
      if (badCollection) return badCollection;

      // Semantic search mode
      if (args.semanticQuery !== undefined) {
        const offset = args.offset ?? 0;
        const needed = offset + args.maxResults;
        if (needed > TOOL_LIMITS.semanticDepth) {
          return errorResponse(
            `Semantic search ranks at most ${TOOL_LIMITS.semanticDepth} neighbours, but offset + maxResults is ${needed}. ` +
            "Matches that deep are weak; refine semanticQuery or add parentNotation instead."
          );
        }
        if (!db.embeddingsAvailable || !embeddingModel) {
          return errorResponse(
            "Semantic search requires embeddings and an embedding model (not available). " +
            "Use query (keyword search) instead."
          );
        }
        // The model loads in the background after a wake; wait for it (within the
        // /mcp 30s net) rather than failing fast on an otherwise-ready server.
        await embeddingModel.whenReady();
        if (!embeddingModel.available) {
          return errorResponse(
            "Semantic search is temporarily unavailable — the embedding model failed to load. " +
            "Use query (keyword search) instead."
          );
        }

        const queryVec = await embeddingModel.embed(args.semanticQuery);
        if (queryVec.length !== db.embeddingDimensions) {
          return errorResponse(
            `Semantic search requires ${db.embeddingDimensions}d query vectors, but model produced ${queryVec.length}d.`
          );
        }

        // One neighbour past the page (within the depth cap) tells whether another page exists.
        const probe = Math.min(needed + 1, TOOL_LIMITS.semanticDepth);
        const result = db.semanticSearch(args.semanticQuery, queryVec, probe, {
          lang: args.lang,
          onlyWithArtworks: args.onlyWithArtworks,
          collectionId: args.collectionId,
          parentNotation: args.parentNotation,
        });
        if (!result) {
          return errorResponse("Semantic search failed — embeddings may be corrupted.");
        }
        const hasMore = result.results.length > needed;
        // Counts keep their documented meaning: neighbours ranked up to offset + maxResults.
        result.totalResults = result.totalBaseNotations = Math.min(result.results.length, needed);
        result.results = result.results.slice(offset, offset + args.maxResults);

        const header = `${result.results.length} semantic matches for "${args.semanticQuery}"`;
        const lines = result.results.map((e, i) =>
          formatEntryLine(e, `${i + 1}. [${e.similarity}] `)
        );
        const next = offset + result.results.length;
        const room = TOOL_LIMITS.semanticDepth - next;
        const hint = !hasMore ? ""
          : room >= args.maxResults ? `\nMore results: pass offset ${next}.`
          : `\nMore results: pass offset ${next} with maxResults ${room} or less (semantic ranking stops at ${TOOL_LIMITS.semanticDepth}).`;
        return structuredResponse(result, [header, ...lines].join("\n") + hint);
      }

      // FTS search mode
      let result;
      try {
        result = await keywordSearch.search(
          [args.query!, args.maxResults, args.lang, args.offset ?? 0, args.collectionId, args.onlyWithArtworks, args.parentNotation],
          ctx.mcpReq.signal,
        );
      } catch (err) {
        if (!(err instanceof SearchBusyError)) throw err;
        return errorResponse("The server is busy with other keyword searches. Try again in a few seconds.");
      }

      const bases = result.totalBaseNotations;
      const header = `${result.results.length} of ${result.totalResults} matches (${bases} base notation${bases === 1 ? "" : "s"}) for "${args.query}"`;
      const lines = result.results.map((e, i) =>
        formatEntryLine(e, `${i + 1}. `)
      );
      const hint = moreResultsHint((args.offset ?? 0) + result.results.length, result.totalResults);
      return structuredResponse(result, [header, ...lines].join("\n") + hint);
    })
  );

  // ── iconclass_browse_hierarchy ─────────────────────────────────

  server.registerTool(
    "iconclass_browse_hierarchy",
    {
      title: "Browse Iconclass Hierarchy",
      description:
        "Browse an Iconclass notation's hierarchy: its entry, path, children, cross-references, and key variants. " +
        `Children expand to depth 1-3 (use depth=2 for narrative exploration); wide branches are capped at ${IconclassDb.MAX_CHILDREN_PER_PARENT} children per parent and ${IconclassDb.MAX_SUBTREE_ENTRIES} entries in total; page the top-level children with childOffset. ` +
        "To list all key variants of a notation, use iconclass_list_key_variants instead of includeKeys.",
      inputSchema: z.object({
        notation: notationStr().describe("Iconclass notation to browse (e.g. '31A33', '73D82')."),
        lang: LangField(),
        depth: z.number().int().min(1).max(3).default(1).optional()
          .describe("How many levels deep to expand children (1-3, default 1). Use 2 for narrative exploration; 3 only for narrow branches."),
        includeKeys: z.boolean().default(false).optional()
          .describe("Include key-expanded variants (e.g. 25F23(+46)). Only applies to base notations."),
        maxKeyVariants: z.number().int().min(1).max(TOOL_LIMITS.keyVariants.max).default(TOOL_LIMITS.keyVariants.default).optional()
          .describe(`Maximum key variants to return when includeKeys is true (1-${TOOL_LIMITS.keyVariants.max}, default ${TOOL_LIMITS.keyVariants.default}).`),
        keyOffset: z.number().int().min(0).default(0).optional()
          .describe("Skip this many key variants (for pagination)."),
        childOffset: z.number().int().min(0).default(0).optional()
          .describe(`Skip this many top-level children (for paging a branch wider than ${IconclassDb.MAX_CHILDREN_PER_PARENT}).`),
      }).strict(),
      ...withOutputSchema(BrowseOutput),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withLogging("iconclass_browse_hierarchy", async (args) => {
      const result = db.browse(
        args.notation, args.lang, args.includeKeys ?? false,
        args.maxKeyVariants ?? 25, args.keyOffset ?? 0, args.depth ?? 1, args.childOffset ?? 0,
      );
      if (!result) {
        return errorResponse(`Notation "${args.notation}" not found in Iconclass.`);
      }

      const { entry, subtree, keyVariants, totalKeyVariants } = result;
      const pathStr = entry.path.length > 0
        ? entry.path.map(p => `${p.notation} "${p.text}"`).join(" > ") + " > "
        : "";
      const colStr = formatCollections(entry.collections);
      const sections = [`${pathStr}${entry.notation} "${entry.text}"${colStr}`];

      if (entry.keywords.length > 0) {
        sections.push(`Keywords: ${entry.keywords.join(", ")}`);
      }
      if (entry.refs.length > 0) {
        const resolvedRefs = db.resolve(entry.refs, args.lang);
        const refLines = resolvedRefs.map(r => {
          const rc = formatCollections(r.collections);
          return `  ${r.notation}${rc} "${r.text}"`;
        });
        const unresolvedRefs = entry.refs.filter(n => !resolvedRefs.some(r => r.notation === n));
        if (unresolvedRefs.length > 0) refLines.push(...unresolvedRefs.map(n => `  ${n}`));
        sections.push(`Cross-references (${entry.refs.length}):`, ...refLines);
      }
      const totalChildren = entry.children.length;
      const childOffset = args.childOffset ?? 0;
      // Advance by child-list positions, not entries shown: dangling child links resolve to nothing.
      const topShown = subtree.filter(c => c.depth === 1);
      const nextChildOffset = result.subtreeCapped
        ? entry.children.indexOf(topShown[topShown.length - 1].notation, childOffset) + 1
        : Math.min(totalChildren, childOffset + IconclassDb.MAX_CHILDREN_PER_PARENT);
      if (subtree.length > 0) {
        const childLines = subtree.map((c, i) => {
          const indent = "  ".repeat(c.depth);
          const cc = formatCollections(c.collections);
          const trunc = c.truncated ? ` [${c.totalChildren} children, showing ${shownChildren(subtree, i)}]` : "";
          return `${indent}${c.notation}${cc} "${c.text}"${trunc}`;
        });
        const childHeader = childOffset > 0 || nextChildOffset < totalChildren
          ? `Children (${childOffset + 1}–${nextChildOffset} of ${totalChildren}, ${subtree.length} total entries):`
          : `Children (${subtree.length}):`;
        sections.push(childHeader, ...childLines);
      } else if (totalChildren > 0) {
        sections.push(`Children: none at childOffset ${childOffset} (${totalChildren} in total).`);
      }
      if (nextChildOffset < totalChildren) {
        sections.push(`More children: pass childOffset ${nextChildOffset}.`);
      }
      if (result.subtreeCapped) {
        sections.push(`Subtree capped at ${IconclassDb.MAX_SUBTREE_ENTRIES} entries — browse a child notation or lower depth to see the rest.`);
      }
      if (keyVariants.length > 0) {
        const keyLines = keyVariants.map(k => {
          const kc = formatCollections(k.collections);
          return `  ${k.notation}${kc} "${k.text}"`;
        });
        const kvOff = args.keyOffset ?? 0;
        const keyHeader = totalKeyVariants > keyVariants.length
          ? `Key variants (${kvOff + 1}–${kvOff + keyVariants.length} of ${totalKeyVariants}):`
          : `Key variants (${keyVariants.length}):`;
        sections.push(keyHeader, ...keyLines);
      } else if (args.includeKeys) {
        sections.push(
          entry.isKeyExpanded ? "Key variants: none, because this notation is itself key-expanded."
          : totalKeyVariants > 0 ? `Key variants: none at keyOffset ${args.keyOffset ?? 0} (${totalKeyVariants} in total).`
          : "Key variants: none."
        );
      }

      return structuredResponse(result, sections.join("\n"));
    })
  );

  // ── iconclass_lookup_notations ─────────────────────────────────

  server.registerTool(
    "iconclass_lookup_notations",
    {
      title: "Look Up Iconclass Notations",
      description:
        "Look up one or more Iconclass notations by code. Returns full metadata: " +
        "text, keywords, hierarchy path, children, cross-references, key info, and collection presence. " +
        "Accepts up to 25 notations in a single call. " +
        "Codes absent from the database are reported in notFound rather than silently omitted, " +
        "so this is a reliable way to verify uncertain notations.",
      inputSchema: z.object({
        notation: z.union([
          notationStr(),
          z.array(notationStr()).min(1).max(TOOL_LIMITS.resolve.max),
        ]).describe("One notation or array of notations to look up (max 25)."),
        lang: LangField(),
      }).strict(),
      ...withOutputSchema(ResolveOutput),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withLogging("iconclass_lookup_notations", async (args) => {
      const notations = Array.isArray(args.notation) ? args.notation : [args.notation];
      const entries = db.resolve(notations, args.lang);

      // resolveEntry() matches the primary key exactly, so a returned notation is
      // byte-identical to its input and set difference is safe.
      const found = new Set(entries.map(e => e.notation));
      const notFound = notations.filter(n => !found.has(n));

      const lines = entries.map(e => {
        const colStr = formatCollections(e.collections);
        let line = `${e.notation}${colStr} "${e.text}"`;
        if (e.path.length > 0) line += ` [${e.path.map(p => p.notation).join(" > ")}]`;
        if (e.keywords.length > 0) line += ` kw: ${e.keywords.join(", ")}`;
        return line;
      });
      // A silently short list reads as "verified" to a caller checking codes.
      if (notFound.length > 0) {
        lines.push(`${lines.length > 0 ? "\n" : ""}not found (${notFound.length}): ${notFound.join(", ")}`);
      }
      const data = { notations: entries, notFound, collections: db.collections };
      return structuredResponse(data, lines.join("\n"));
    })
  );

  // ── iconclass_list_key_variants ────────────────────────────────

  server.registerTool(
    "iconclass_list_key_variants",
    {
      title: "List Iconclass Key Variants",
      description:
        "List all key-expanded variants of a base notation with pagination. " +
        "Key expansions add specificity — e.g. 25F23 (beasts of prey) → 25F23(+46) 'sleeping animal(s)'. " +
        "Key meanings are branch-specific: the same (+N) suffix means different things under different bases " +
        "(25F23(+1) 'animals used symbolically' vs 48C7323(+1) 'artist at work'), so read the returned label " +
        "rather than assuming a key's meaning. " +
        "Use this when you need the full list of variants; " +
        "use iconclass_browse_hierarchy with includeKeys for a quick preview alongside children." +
        (keysAvailable ? "" : " [currently unavailable — DB does not include key-expanded notations]"),
      inputSchema: z.object({
        notation: notationStr().describe("Base notation to expand (e.g. '25F23'). Must not be a key-expanded notation like '25F23(+46)'."),
        lang: LangField(),
        maxResults: z.number().int().min(1).max(TOOL_LIMITS.keyVariants.max).default(TOOL_LIMITS.keyVariants.default)
          .describe(`Maximum key variants to return (1-${TOOL_LIMITS.keyVariants.max}, default ${TOOL_LIMITS.keyVariants.default}).`),
        offset: z.number().int().min(0).default(0).optional()
          .describe("Skip this many key variants (for pagination)."),
      }).strict(),
      ...withOutputSchema(ExpandKeysOutput),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withLogging("iconclass_list_key_variants", async (args) => {
      if (!keysAvailable) {
        return errorResponse("Key expansion is not available — the loaded DB does not include key-expanded notations.");
      }
      if (/\(\+/.test(args.notation)) {
        return errorResponse(
          `"${args.notation}" is a key-expanded notation — iconclass_list_key_variants requires a base notation (e.g. "${args.notation.replace(/\(\+[^)]*\)$/, "")}").`
        );
      }
      const result = db.expandKeys(args.notation, args.lang, args.maxResults, args.offset ?? 0);
      if (!result) {
        return errorResponse(`Notation "${args.notation}" not found in Iconclass.`);
      }

      const { baseEntry, keyVariants, totalKeyVariants } = result;
      const colStr = formatCollections(baseEntry.collections);
      const offset = args.offset ?? 0;
      const rangeStr = keyVariants.length === 0 && totalKeyVariants > 0 ? ` (none at offset ${offset})`
        : totalKeyVariants > keyVariants.length ? ` (${offset + 1}–${offset + keyVariants.length} of ${totalKeyVariants})`
        : "";
      const header = `${baseEntry.notation} "${baseEntry.text}"${colStr} — ${totalKeyVariants} key variants${rangeStr}`;
      const lines = keyVariants.map(k => {
        const kc = formatCollections(k.collections);
        return `  ${k.notation} (${k.keyId})${kc} "${k.text}"`;
      });
      return structuredResponse(result, [header, ...lines].join("\n"));
    })
  );

  // ── iconclass_list_subtree ─────────────────────────────────────

  server.registerTool(
    "iconclass_list_subtree",
    {
      title: "List Iconclass Subtree",
      description:
        "Search all notations under a hierarchy subtree by notation prefix. " +
        "Leverages Iconclass's left-to-right hierarchical encoding — " +
        "e.g. '73D' finds everything under 'Passion of Christ'. " +
        "Results are ordered alphabetically by notation. " +
        "Broad prefixes (1–2 chars) match thousands of notations; results are paged with maxResults/offset, and a longer prefix narrows the set.",
      inputSchema: z.object({
        notation: notationStr().describe("Notation prefix (e.g. '73D8', '25F'). Matches all notations starting with this prefix."),
        lang: LangField(),
        collectionId: optStr()
          .describe("Filter to notations with artworks in this collection. An unknown ID is an error that lists the loaded ones."),
        baseOnly: z.boolean().default(false).optional()
          .describe("Skip key-expanded variants (e.g. 25F23(+46)), listing base and named notations only."),
        maxResults: z
          .number().int()
          .min(1).max(TOOL_LIMITS.search_prefix.max)
          .default(TOOL_LIMITS.search_prefix.default)
          .describe(`Maximum results (1-${TOOL_LIMITS.search_prefix.max}, default ${TOOL_LIMITS.search_prefix.default}).`),
        offset: z.number().int().min(0).default(0).optional()
          .describe("Skip this many results (for pagination)."),
      }).strict(),
      ...withOutputSchema(PrefixSearchOutput),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withLogging("iconclass_list_subtree", async (args) => {
      const badCollection = unknownCollectionError(db, args.collectionId);
      if (badCollection) return badCollection;
      const result = db.searchPrefix(
        args.notation, args.maxResults, args.lang,
        args.offset ?? 0, args.collectionId, args.baseOnly ?? false,
      );

      const header = `${result.results.length} of ${result.totalResults} notations under "${args.notation}"`;
      const lines = result.results.map(e => {
        const colStr = formatCollections(e.collections);
        return `  ${e.notation}${colStr} "${e.text}"`;
      });
      const more = moreResultsHint((args.offset ?? 0) + result.results.length, result.totalResults);
      const hint = result.totalResults <= 200 ? ""
        : args.baseOnly ? "\n(Large subtree — narrow the prefix)"
        : "\n(Large subtree — pass baseOnly: true to skip key variants, or narrow the prefix)";
      return structuredResponse(result, [header, ...lines].join("\n") + more + hint);
    })
  );

  // ─── iconclass_count_artworks ──────────────────────────────────

  server.registerTool(
    "iconclass_count_artworks",
    {
      title: "Count Artworks by Notation",
      description:
        "Given one or more Iconclass notations, find artworks across collections " +
        "tagged with those subjects. Returns per-collection artwork counts " +
        "and link-out URLs where available. " +
        "Each count is that collection's own dated snapshot (countsAsOf), never a total across Iconclass or across collections. " +
        "An empty collections array means no loaded collection has artworks for that notation — " +
        "the top-level 'collections' field lists all loaded collections. " +
        "Notations are not validated against the local database: unknown codes are echoed back " +
        "(with the code as their own label) rather than rejected — use iconclass_lookup_notations to verify existence. " +
        "Use after iconclass_search or iconclass_browse_hierarchy to discover where a subject appears across collections. " +
        "Each notation also returns an `artResearchUrl` — a link to ArtResearch.net " +
        "(the PHAROS consortium aggregator, ~601K works) covering that notation and all its " +
        "narrower/key-expanded descendants, including codes absent from the local database.",
      inputSchema: z.object({
        notation: z.union([
          notationStr(),
          z.array(notationStr()).min(1).max(TOOL_LIMITS.find_artworks.max),
        ]).describe(`One notation or array of notations (max ${TOOL_LIMITS.find_artworks.max}).`),
        lang: LangField(),
      }).strict(),
      ...withOutputSchema(FindArtworksOutput),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withLogging("iconclass_count_artworks", async (args) => {
      const notations = Array.isArray(args.notation) ? args.notation : [args.notation];
      const result = db.findArtworks(notations, args.lang);

      // No "not found" guard by design: iconclass_count_artworks returns one row per input
      // notation regardless of whether it exists in the local CC0 dump. A code
      // absent from the dump (e.g. a synthesized/named-key notation) still gets a
      // useful artResearchUrl covering it and its descendants, so filtering such
      // notations out would drop legitimate results. Unlike iconclass_lookup_notations (which reports
      // unknown codes in notFound), an empty collections array here means "no loaded
      // collection has artworks", not "invalid notation".

      const countsAsOf = new Map(result.collections.map(c => [c.collectionId, c.countsAsOf]));
      const lines = result.notations.map(entry => {
        const artResearch = `\n  ArtResearch (all collections + descendants): ${entry.artResearchUrl}`;
        if (entry.collections.length === 0) {
          return `${entry.notation} "${entry.text}" — no loaded collection has artworks${artResearch}`;
        }
        const cols = entry.collections.map(a => {
          const asOf = countsAsOf.get(a.collectionId);
          const datePart = asOf ? ` (as of ${asOf})` : "";
          const urlPart = a.url ? ` → ${a.url}` : "";
          return `  ${a.label}: ${a.count.toLocaleString()} artworks${datePart}${urlPart}`;
        });
        return `${entry.notation} "${entry.text}"\n${cols.join("\n")}${artResearch}`;
      });

      return structuredResponse(result, lines.join("\n\n"));
    })
  );
}

// ─── Format helpers ─────────────────────────────────────────────────

function formatCollections(collections: string[]): string {
  if (collections.length === 0) return "";
  return ` (${collections.join(", ")})`;
}

/** Direct children of subtree[i] actually listed: the entry cap can stop short of the per-parent cap. */
function shownChildren(subtree: { depth: number }[], i: number): number {
  let shown = 0;
  for (let j = i + 1; j < subtree.length && subtree[j].depth > subtree[i].depth; j++) {
    if (subtree[j].depth === subtree[i].depth + 1) shown++;
  }
  return shown;
}

/** Format an entry as a compact one-liner for LLM content. */
function formatEntryLine(e: { notation: string; text: string; collections: string[]; path: { notation: string }[] }, prefix?: string): string {
  const colStr = formatCollections(e.collections);
  let line = prefix ? `${prefix}${e.notation}${colStr} "${e.text}"` : `${e.notation}${colStr} "${e.text}"`;
  if (e.path.length > 0) line += ` [${e.path.map(p => p.notation).join(" > ")}]`;
  return line;
}
