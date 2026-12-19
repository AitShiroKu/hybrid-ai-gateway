import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      "/api": {
        target: process.env.VITE_CONTROL_PLANE_PROXY ?? "http://localhost:3001",
        changeOrigin: true,
      },
      "/health": {
        target: process.env.VITE_CONTROL_PLANE_PROXY ?? "http://localhost:3001",
        changeOrigin: true,
      },
      "/v1": {
        target: process.env.VITE_GATEWAY_PROXY ?? "http://localhost:8080",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
});
