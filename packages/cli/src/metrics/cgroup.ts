import { readFile, statfs } from "node:fs/promises";
import { posix } from "node:path";

export interface DiskMetrics {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
}

export interface CgroupMetrics {
  memoryPeakBytes?: number;
  memoryPeakMb?: number;
  oomKillCount?: number;
  oomKilled?: boolean;
  diskTotalBytes?: number;
  diskUsedBytes?: number;
  diskAvailableBytes?: number;
  diskUsedGb?: number;
}

export interface ReadCgroupMetricsOptions {
  platform?: string;
  cgroupRoot?: string;
  procSelfCgroupPath?: string;
  diskPath?: string;
  readFileText?: (path: string) => Promise<string | null>;
  readDiskMetrics?: (path: string) => Promise<DiskMetrics | undefined>;
}

const bytesPerMib = 1024 * 1024;
const bytesPerGib = 1024 * 1024 * 1024;

async function defaultReadFileText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function defaultReadDiskMetrics(path: string): Promise<DiskMetrics | undefined> {
  try {
    const stats = await statfs(path);
    const totalBytes = stats.bsize * stats.blocks;
    const availableBytes = stats.bsize * stats.bavail;
    const usedBytes = Math.max(0, totalBytes - stats.bsize * stats.bfree);
    return { totalBytes, usedBytes, availableBytes };
  } catch {
    return undefined;
  }
}

function parseNonNegativeInteger(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "max") {
    return undefined;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}

function parseOomKillCount(content: string): number | undefined {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("oom_kill ")) {
      continue;
    }
    return parseNonNegativeInteger(trimmed.slice("oom_kill ".length));
  }
  return undefined;
}

function resolveCgroupDir(cgroupRoot: string, procSelfCgroup: string | null): string[] {
  const dirs: string[] = [];
  if (procSelfCgroup !== null) {
    for (const line of procSelfCgroup.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("0::")) {
        continue;
      }
      const relative = trimmed.slice(3).trim();
      if (relative.startsWith("/")) {
        const normalized = posix.normalize(relative);
        const candidate = posix.join(cgroupRoot, normalized);
        if (candidate.startsWith(`${cgroupRoot}/`)) {
          dirs.push(candidate);
        }
      }
      break;
    }
  }
  dirs.push(cgroupRoot);
  return dirs;
}

async function readFirstAvailable(
  dirs: readonly string[],
  fileName: string,
  readFileText: (path: string) => Promise<string | null>,
): Promise<string | null> {
  for (const dir of dirs) {
    const content = await readFileText(posix.join(dir, fileName));
    if (content !== null) {
      return content;
    }
  }
  return null;
}

export async function readCgroupMetrics(
  options: ReadCgroupMetricsOptions = {},
): Promise<CgroupMetrics | undefined> {
  const platform = options.platform ?? process.platform;
  const readDiskMetrics = options.readDiskMetrics ?? defaultReadDiskMetrics;
  const diskPath = options.diskPath ?? "/nix/store";
  const metrics: CgroupMetrics = {};

  if (platform === "linux") {
    const readFileText = options.readFileText ?? defaultReadFileText;
    const cgroupRoot = options.cgroupRoot ?? "/sys/fs/cgroup";
    const procSelfCgroupPath = options.procSelfCgroupPath ?? "/proc/self/cgroup";
    const procSelfCgroup = await readFileText(procSelfCgroupPath);
    const dirs = resolveCgroupDir(cgroupRoot, procSelfCgroup);

    const memoryPeakRaw = await readFirstAvailable(dirs, "memory.peak", readFileText);
    if (memoryPeakRaw !== null) {
      const bytes = parseNonNegativeInteger(memoryPeakRaw);
      if (bytes !== undefined) {
        metrics.memoryPeakBytes = bytes;
        metrics.memoryPeakMb = Math.ceil(bytes / bytesPerMib);
      }
    }

    const memoryEventsRaw = await readFirstAvailable(dirs, "memory.events", readFileText);
    if (memoryEventsRaw !== null) {
      const oomKillCount = parseOomKillCount(memoryEventsRaw);
      if (oomKillCount !== undefined) {
        metrics.oomKillCount = oomKillCount;
        metrics.oomKilled = oomKillCount > 0;
      }
    }
  }

  const disk = await readDiskMetrics(diskPath);
  if (disk !== undefined) {
    metrics.diskTotalBytes = disk.totalBytes;
    metrics.diskUsedBytes = disk.usedBytes;
    metrics.diskAvailableBytes = disk.availableBytes;
    metrics.diskUsedGb = Math.ceil(disk.usedBytes / bytesPerGib);
  }

  if (Object.keys(metrics).length === 0) {
    return undefined;
  }
  return metrics;
}
