import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["relay/test/**/*.test.ts", "web/test/**/*.test.ts"], testTimeout: 15000 } });
