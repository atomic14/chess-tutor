import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Bundle the board into one self-contained HTML file: MCP App hosts render it
// in a sandboxed iframe with no external assets.
export default defineConfig({
  root: "ui",
  plugins: [viteSingleFile()],
  build: { outDir: "../dist", emptyOutDir: true, rollupOptions: { input: "ui/board.html" } },
});
