import { defineConfig } from "vitest/config";

// Firestore security-rules tests. They need the Firestore emulator: run `npm run test:rules`
// (it starts the emulator with `firebase emulators:exec`). Excluded from `npm test`.
export default defineConfig({
  test: {
    include: ["rules-test/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
