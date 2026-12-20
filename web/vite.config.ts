import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const GATEWAY_TARGET = "http://127.0.0.1:3081";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  test: {
    environment: "jsdom",
    include: ["src/__tests__/**/*.test.ts"],
  },
  server: {
    proxy: {
      "/api": { target: GATEWAY_TARGET, changeOrigin: true, ws: true },
      "/mcp": { target: GATEWAY_TARGET, changeOrigin: true },
      "/ws": { target: GATEWAY_TARGET, changeOrigin: true, ws: true },
    },
  },
});
