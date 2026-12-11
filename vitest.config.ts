import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globals: false,
    environment: "node",
    // The suite boots many short-lived Express/Supertest servers. Capping
    // workers and retrying one transient socket assertion keeps the gate
    // deterministic without allowing a persistent failure to pass.
    maxWorkers: 4,
    retry: 1,
  }
});
