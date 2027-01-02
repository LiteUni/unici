import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "tests/hygiene.test.ts",
      "tests/shared/**/*.test.ts",
      "tests/server/**/*.test.ts",
      "tests/entry/**/*.test.ts",
      "tests/cli/**/*.test.ts",
      "tests/action/**/*.test.ts",
      "tests/web/**/*.test.ts",
    ],
  },
});
