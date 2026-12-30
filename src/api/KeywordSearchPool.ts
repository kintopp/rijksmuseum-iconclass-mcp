import { Worker } from "node:worker_threads";
import type { IconclassDb } from "./IconclassDb.js";
import { logWarn } from "../utils/log.js";

export type SearchArgs = Parameters<IconclassDb["search"]>;
type SearchResult = ReturnType<IconclassDb["search"]>;
export interface SearchRequest { args: SearchArgs; broadAllowed: boolean }
/** `broad`: not run, because the request didn't allow a search this broad. */
export type SearchReply = { result: SearchResult } | { error: string } | { broad: true };

/** The queue is full, or a search waited too long for a free worker. */
export class SearchBusyError extends Error {}

interface Job {
  args: SearchArgs;
  resolve: (result: SearchResult) => void;
  reject: (err: Error) => void;
  /** Set once a worker has found that the search is broad. */
  broad: boolean;
  /** When it gives up waiting for a worker (performance.now()). */
  deadline: number;
  signal?: AbortSignal;
  /** Ends the job's stay in the queue: no more waiting timer or abort listener. */
  release: () => void;
}

/**
 * Runs keyword searches off the event loop: a broad one takes seconds of synchronous
 * SQLite, during which nothing else, /health included, would be answered. Every other
 * query is fast enough for the main thread. Only one broad search runs at a time, so
 * that they can't take every worker and hold up the ordinary ones. Never terminate() a worker to stop a search:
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
      const job: Job = { args, resolve, reject, broad: false, deadline: performance.now() + this.maxWaitMs, signal, release: () => {} };
      this.enqueue(job);
      this.dispatch();
    });
  }

  private enqueue(job: Job): void {
    const leave = (err: Error) => {
      this.queue = this.queue.filter((j) => j !== job);
      job.release();
      job.reject(err);
    };
    const onAbort = () => leave(new Error("Search cancelled"));
    const timer = setTimeout(() => leave(new SearchBusyError()), job.deadline - performance.now());
    job.release = () => {
      clearTimeout(timer);
      job.signal?.removeEventListener("abort", onAbort);
    };
    job.signal?.addEventListener("abort", onAbort, { once: true });
    this.queue.push(job);
  }

  private dispatch(): void {
    for (;;) {
      const broadRunning = [...this.running.values()].some((j) => j.broad);
      const next = this.queue.findIndex((j) => !(j.broad && broadRunning));
      if (next === -1) return;
      const worker = this.idle.pop() ?? (this.running.size < this.size ? this.spawn() : undefined);
      if (!worker) return;
      const [job] = this.queue.splice(next, 1);
      job.release();
      this.running.set(worker, job);
      worker.ref();
      worker.postMessage({ args: job.args, broadAllowed: job.broad } satisfies SearchRequest);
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
      else if ("result" in reply) job?.resolve(reply.result);
      else if (job?.signal?.aborted) job.reject(new Error("Search cancelled"));
      else if (job) {
        job.broad = true;
        this.enqueue(job);
      }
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
