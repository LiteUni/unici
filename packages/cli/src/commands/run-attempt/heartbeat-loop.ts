import { postJsonWithRetry } from "@unici/shared";
import type { CgroupMetrics } from "../../metrics/cgroup.ts";

const bytesPerGib = 1024 * 1024 * 1024;

export interface HeartbeatLoopHandle {
  stop: () => void;
}

export function computeDiskGrowthGb(
  initialDiskUsedBytes: number | undefined,
  current: CgroupMetrics | undefined,
): number | undefined {
  if (initialDiskUsedBytes === undefined || current?.diskUsedBytes === undefined) {
    return undefined;
  }
  const deltaBytes = current.diskUsedBytes - initialDiskUsedBytes;
  return deltaBytes > 0 ? Math.ceil(deltaBytes / bytesPerGib) : undefined;
}

export function startHeartbeatLoop(params: {
  serverUrl: string;
  token: string;
  intervalSec: number;
  initialDiskUsedBytes: number | undefined;
  readMetrics: () => Promise<CgroupMetrics | undefined>;
  fetchImpl: typeof fetch;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  writeStderr: (text: string) => void;
}): HeartbeatLoopHandle {
  const intervalMs = params.intervalSec > 0 ? params.intervalSec * 1000 : 0;
  if (intervalMs === 0) {
    return { stop: () => {} };
  }

  let inFlight = false;
  const timer = setInterval(() => {
    if (inFlight) {
      return;
    }
    inFlight = true;
    void (async () => {
      const currentMetrics = await params.readMetrics();
      await postJsonWithRetry({
        url: `${params.serverUrl}/api/v1/attempts/heartbeat`,
        body: {
          token: params.token,
          timestamp: params.now(),
          memoryMbUsed: currentMetrics?.memoryPeakMb,
          // Report disk growth relative to attempt start instead of total filesystem usage
          diskGbUsed: computeDiskGrowthGb(params.initialDiskUsedBytes, currentMetrics),
        },
        fetchImpl: params.fetchImpl,
        maxRetries: 1,
        sleep: params.sleep,
      });
    })()
      .catch((error) => {
        params.writeStderr(
          `unici heartbeat warning: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      })
      .finally(() => {
        inFlight = false;
      });
  }, intervalMs);
  timer.unref?.();

  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}
