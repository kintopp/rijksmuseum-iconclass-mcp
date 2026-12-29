// Worker thread of KeywordSearchPool: runs keyword searches on its own DB handle.
import { parentPort } from "node:worker_threads";
import { IconclassDb } from "./IconclassDb.js";
import type { SearchArgs, SearchReply } from "./KeywordSearchPool.js";

const db = new IconclassDb();

parentPort!.on("message", (args: SearchArgs) => {
  let reply: SearchReply;
  try {
    reply = { result: db.search(...args) };
  } catch (err) {
    reply = { error: err instanceof Error ? err.message : String(err) };
  }
  parentPort!.postMessage(reply);
});
