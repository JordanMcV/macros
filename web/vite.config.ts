import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist",
    assetsDir: "assets",
    sourcemap: false,
    rolldownOptions: {
      // shared/src is pure domain code. Without this, its MCP tool schemas would pull zod into the
      // bundle through the package index, although the SPA uses only their types.
      treeshake: { moduleSideEffects: (id: string) => !/[\\/]shared[\\/]src[\\/]/.test(id) },
    },
  },
  server: {
    // Point the dev server at a local macros server, for example MACROS_API=http://localhost:3001.
    proxy: process.env.MACROS_API
      ? Object.fromEntries(
          ["/api", "/passkey", "/get-session", "/sign-out", "/oauth2"].map((path) => [
            path,
            { target: process.env.MACROS_API, changeOrigin: false },
          ]),
        )
      : undefined,
  },
});
