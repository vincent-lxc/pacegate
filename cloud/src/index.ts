import { createPaceHelmCloudWorker, PaceHelmStateDO } from "./worker.ts";

export { createPaceHelmCloudWorker, PaceHelmStateDO };
export { PaceHelmStateDO as PaceGateStateDO };

export function createHarnessCloudWorker(upstreamFetch: typeof fetch = fetch) {
  return createPaceHelmCloudWorker({ upstreamFetch });
}

export default createPaceHelmCloudWorker();
