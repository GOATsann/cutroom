import { rm } from 'node:fs/promises';

/**
 * Deleting what a test made, without ever blocking the test worker.
 *
 * The full run hung twice at the local Cutroom.app test: the worker sat for over seven minutes, the
 * 180 s test timeout never fired, and it took kill -9. The cause was `rmSync(dir, { recursive: true,
 * maxRetries: 100, retryDelay: 100 })`. Node's synchronous remove deletes a folder's children once and
 * then only retries the final rmdir, sleeping retryDelay x 1, x 2, x 3... between tries, on the thread.
 * One file written after the children were listed (here by a tool the just-killed app had started)
 * makes every retry fail: 100 retries are 505 seconds of sleep with the event loop stopped, so not
 * even Playwright's timeout could run.
 *
 * `removeAll` is asynchronous (the event loop keeps running, so a timeout can always fire), deletes
 * the whole tree again on every try (a late file is simply deleted on the next one), and gives up
 * after a fixed time, returning what it could not delete instead of waiting longer.
 */
export async function removeAll(paths: readonly string[], budgetMs = 10_000, pauseMs = 100, remove: (path: string) => Promise<void> = (p) => rm(p, { recursive: true, force: true })): Promise<string[]> {
  const deadline = Date.now() + budgetMs;
  const left: string[] = [];
  for (const p of paths) {
    for (;;) {
      try {
        // (No maxRetries: Node's own retry is the sleep described above.)
        await remove(p);
        break;
      } catch {
        if (Date.now() + pauseMs > deadline) {
          left.push(p);
          break;
        }
        await new Promise((r) => setTimeout(r, pauseMs));
      }
    }
  }
  return left;
}
