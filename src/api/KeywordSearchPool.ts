import { Worker } from "node:worker_threads";
import type { IconclassDb } from "./IconclassDb.js";
import { logWarn } from "../utils/log.js";

export type SearchArgs = Parameters<IconclassDb["search"]>;
type SearchResult = ReturnType<IconclassDb["search"]>;
export type SearchReply = { result: SearchResult } | { error: string };

/** The queue is full, or a search waited too long for a free worker. */
export class SearchBusyError extends Error {}

interface Job {
  args: SearchArgs;
  resolve: (result: SearchResult) => void;
  reject: (err: Error) => void;
  /** Takes the job out of the queue's care: no more waiting timer or abort listener. */
  release: () => void;
}

/**
 * Runs keyword searches off the event loop: a broad one takes seconds of synchronous
 * SQLite, during which nothing else, /health included, would be answered. Every other
 * query is fast enough for the main thread. Never terminate() a worker to stop a search:
 * that crashes the process inside SQLite. What bounds a search's cost is the input caps.
 */
export class KeywordSearchPool {
  private idle: Worker[] = [];
  private running = new Map<Worker, Job>();
  private queue: Job[] = [];

  /** `maxWaitMs` stays under the 30 s after which /mcp answers 504. */
  constructor(
    private readonly size = 2,
    private readonly maxQueue = 16,
    private readonly maxWaitMs = 15_000,
    private readonly workerUrl = new URL("./searchWorker.js", import.meta.url),
  ) {}

  search(args: SearchArgs, signal?: AbortSignal): Promise<SearchResult> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("Search cancelled"));
      if (this.queue.length >= this.maxQueue) return reject(new SearchBusyError());
      const leave = (err: Error) => {
        this.queue = this.queue.filter((j) => j !== job);
        job.release();
        reject(err);
      };
      const onAbort = () => leave(new Error("Search cancelled"));
      const timer = setTimeout(() => leave(new SearchBusyError()), this.maxWaitMs);
      const job: Job = {
        args, resolve, reject,
        release: () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(job);
      this.dispatch();
    });
  }

  private dispatch(): void {
    while (this.queue.length > 0) {
      const worker = this.idle.pop() ?? (this.running.size < this.size ? this.spawn() : undefined);
      if (!worker) return;
      const job = this.queue.shift()!;
      job.release();
      this.running.set(worker, job);
      worker.ref();
      worker.postMessage(job.args);
    }
  }

  private spawn(): Worker {
    // Keeps the garbage of broad searches small. Not a safety net: a worker that runs out
    // of heap inside a native call takes the whole process down, so leave it room.
    const worker = new Worker(this.workerUrl, { resourceLimits: { maxOldGenerationSizeMb: 768 } });
    worker.on("message", (reply: SearchReply) => {
      const job = this.running.get(worker);
      this.running.delete(worker);
      worker.unref();
      this.idle.push(worker);
      if ("error" in reply) job?.reject(new Error(reply.error));
      else job?.resolve(reply.result);
      this.dispatch();
    });
    worker.on("error", (err) => logWarn("Search worker failed", err));
    worker.on("exit", () => {
      const job = this.running.get(worker);
      this.running.delete(worker);
      this.idle = this.idle.filter((w) => w !== worker);
      job?.reject(new Error("The search failed unexpectedly."));
      this.dispatch();
    });
    return worker;
  }
}
