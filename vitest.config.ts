import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx", "scripts/check-drift.test.mjs", "scripts/native-session.test.mjs", "scripts/release-artifact.test.mjs", "scripts/verify-nsis-upgrade.test.mjs"],
  },
});
