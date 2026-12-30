// Worker thread of KeywordSearchPool: runs keyword searches on its own DB handle.
import { parentPort } from "node:worker_threads";
import { IconclassDb } from "./IconclassDb.js";
import type { SearchReply, SearchRequest } from "./KeywordSearchPool.js";

const db = new IconclassDb();

parentPort!.on("message", ({ args, broadAllowed }: SearchRequest) => {
  let reply: SearchReply;
  try {
    reply = !broadAllowed && db.isBroadSearch(args[0]) ? { broad: true } : { result: db.search(...args) };
  } catch (err) {
    reply = { error: err instanceof Error ? err.message : String(err) };
  }
  parentPort!.postMessage(reply);
});
