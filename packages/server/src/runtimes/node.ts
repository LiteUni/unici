import { pathToFileURL } from "node:url";
import { startNodeServer } from "./node/server.ts";

export { createSafeDidLookup, type SafeDidLookupEntry } from "./node/safe-fetch.ts";
export {
  createNodeStaticAssetLoader,
  defaultStaticDir,
  isStaticAssetPath,
  resolveSafeStaticPath,
  type NodeStaticAssetLoader,
} from "./node/static-files.ts";
export { startNodeServer, type NodeServerHandle, type NodeServerOptions } from "./node/server.ts";

const isEntryPoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  startNodeServer({
    onListening: ({ host, port }) => {
      console.log(`unici listening on http://${host}:${port}`);
    },
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
