import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Hermetic: a test that reaches for a worker on 127.0.0.1 must never start a real one.
    env: { WORKER_AUTOSTART: "false" },
  },
});
