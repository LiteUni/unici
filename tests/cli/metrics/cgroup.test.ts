import { describe, expect, it } from "vitest";
import { readCgroupMetrics } from "../../../packages/cli/src/metrics/cgroup.ts";

describe("readCgroupMetrics", () => {
  it("reads nested cgroup v2 memory.peak, oom_kill events, and disk usage on Linux", async () => {
    const files = new Map<string, string>([
      ["/proc/self/cgroup", "0::/system.slice/unici-worker.service\n"],
      ["/sys/fs/cgroup/system.slice/unici-worker.service/memory.peak", "536870912\n"],
      ["/sys/fs/cgroup/system.slice/unici-worker.service/memory.events", "low 0\noom_kill 2\n"],
    ]);

    const metrics = await readCgroupMetrics({
      platform: "linux",
      readFileText: async (path) => files.get(path) ?? null,
      readDiskMetrics: async () => ({
        totalBytes: 100 * 1024 ** 3,
        usedBytes: 40 * 1024 ** 3,
        availableBytes: 60 * 1024 ** 3,
      }),
    });

    expect(metrics).toEqual({
      memoryPeakBytes: 536870912,
      memoryPeakMb: 512,
      oomKillCount: 2,
      oomKilled: true,
      diskTotalBytes: 100 * 1024 ** 3,
      diskUsedBytes: 40 * 1024 ** 3,
      diskAvailableBytes: 60 * 1024 ** 3,
      diskUsedGb: 40,
    });
  });

  it("falls back to root cgroup files and ignores max values", async () => {
    const files = new Map<string, string>([
      ["/proc/self/cgroup", "0::/job-42\n"],
      ["/sys/fs/cgroup/memory.peak", "max\n"],
      ["/sys/fs/cgroup/memory.events", "oom_kill 0\n"],
    ]);

    const metrics = await readCgroupMetrics({
      platform: "linux",
      readFileText: async (path) => files.get(path) ?? null,
      readDiskMetrics: async () => undefined,
    });

    expect(metrics).toEqual({
      oomKillCount: 0,
      oomKilled: false,
    });
  });

  it("returns undefined on non-Linux hosts when disk stats are unavailable", async () => {
    let readCalled = false;
    const metrics = await readCgroupMetrics({
      platform: "darwin",
      readFileText: async () => {
        readCalled = true;
        return null;
      },
      readDiskMetrics: async () => undefined,
    });

    expect(readCalled).toBe(false);
    expect(metrics).toBeUndefined();
  });
});
