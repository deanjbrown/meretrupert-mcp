import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node20",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  // Keep deps external — we're a Node server, not shipping a library bundle.
  // tsup will still resolve and bundle our own src/ tree into a single file.
  skipNodeModulesBundle: true,
});
