import { createPaceGateCloudWorker } from "./worker.ts";

export { createPaceGateCloudWorker };

export function createHarnessCloudWorker(upstreamFetch: typeof fetch = fetch) {
  return createPaceGateCloudWorker({ upstreamFetch });
}

export default createPaceGateCloudWorker();
