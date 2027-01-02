import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// A validated host base is injected when serving the authenticated document.
// Dynamic chunks and fonts are then loaded relative to the served assets path.
export default defineConfig({
  plugins: [react()],
  base: "./",
  build: { outDir: "dist", emptyOutDir: true, assetsDir: "assets" },
});
