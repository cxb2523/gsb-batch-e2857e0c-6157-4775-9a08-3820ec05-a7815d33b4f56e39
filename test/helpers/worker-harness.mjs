/* Stable Worker `self` harness for loading real worker modules in Node.
 *
 * Worker modules assign self.onmessage at import time and ESM imports are
 * cached, so the same self object must live across tests within a process.
 * Tests call reset() to clear captured postMessage output.
 */
export function getWorkerHarness() {
  if (!globalThis.__workerHarness) {
    globalThis.__workerHarness = {
      posted: [],
      onmessage: null,
      postMessage(message) {
        this.posted.push(message);
      },
      reset() {
        this.posted.length = 0;
      },
      handle(data) {
        if (!this.onmessage) throw new Error('worker module has not registered onmessage yet');
        return this.onmessage({ data });
      },
    };
  }
  globalThis.self = globalThis.__workerHarness;
  return globalThis.__workerHarness;
}
