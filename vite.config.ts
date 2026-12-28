import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

// Normal build: dist/ with hashed assets.
// Single-file build (`npm run build:single`, mode "single"): dist-single/index.html
// with all JS/CSS inlined and no external asset references, suitable for
// temporary static hosting and mobile wallet in-app browsers.
export default defineConfig(({ mode }) => {
  const single = mode === "single";
  return {
    // Relative base so the normal build works under a GitHub Pages project
    // subpath (/<repo>/) as well as at a custom-domain root.
    base: "./",
    plugins: [react(), ...(single ? [viteSingleFile()] : [])],
    server: { host: "127.0.0.1", port: 5173 },
    preview: { host: "127.0.0.1", port: 4173 },
    build: single
      ? {
          outDir: "dist-single",
          assetsInlineLimit: 100_000_000,
          chunkSizeWarningLimit: 100_000,
          cssCodeSplit: false,
        }
      : {},
  };
});
