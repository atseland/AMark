import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // The property tests and the hostile-input tests need seconds of CPU; on a shared CI runner
    // that is several times what it is on a developer's machine, past vitest's 5 s default.
    testTimeout: 30_000,
  },
});
