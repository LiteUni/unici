import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    main: "packages/action/src/main.ts",
    post: "packages/action/src/post.ts",
    status: "packages/action/src/status.ts",
  },
  outDir: "action/dist",
  format: ["esm"],
  platform: "node",
  target: "node24",
  clean: true,
  deps: {
    alwaysBundle: ["valibot", "@unici/shared"],
  },
  outExtensions: () => ({ js: ".mjs" }),
});
