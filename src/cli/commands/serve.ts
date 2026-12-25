import { normalizeHttpUrl } from "../client/reporter.ts";

export interface ServeOptions {
  host: string;
  port: number;
  dbPath?: string;
  libsqlUrl?: string;
  publicUrl?: string;
  signal?: AbortSignal;
}

export type StartServerFn = (options: ServeOptions) => Promise<void>;

export async function runServeCommand(
  options: ServeOptions,
  startServer?: StartServerFn,
): Promise<void> {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error(`Invalid port number: ${options.port}`);
  }
  const normalizedOptions: ServeOptions = {
    ...options,
    publicUrl: options.publicUrl ? normalizeHttpUrl(options.publicUrl, "public URL") : undefined,
  };
  if (startServer) {
    await startServer(normalizedOptions);
    return;
  }
  const { startNodeServer } = await import("../../entry/node.ts");
  const handle = await startNodeServer({
    host: normalizedOptions.host,
    port: normalizedOptions.port,
    dbPath: normalizedOptions.dbPath,
    libsqlUrl: normalizedOptions.libsqlUrl,
    publicUrl: normalizedOptions.publicUrl,
    signal: normalizedOptions.signal,
  });
  await handle.closed;
}
