import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    main: "action/main.ts",
    post: "action/post.ts",
    status: "action/status.ts",
  },
  outDir: "action/dist",
  format: ["esm"],
  platform: "node",
  target: "node24",
  clean: true,
  deps: {
    alwaysBundle: ["valibot"],
  },
  outExtensions: () => ({ js: ".mjs" }),
});
