import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

// Tauri は固定ポートを前提にするため strictPort。
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  server: {
    port: 5173,
    strictPort: true,
    // Rust のビルド成果物は監視しない。
    // cargo が書き換えている最中の exe を掴むと EBUSY で dev server ごと落ちる。
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "chrome110",
    sourcemap: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "vendor-react",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
            },
            {
              name: "codemirror-core",
              test: /node_modules[\\/](@codemirror[\\/](view|state|language|commands|search|autocomplete)|@lezer[\\/](common|lr|highlight)|style-mod|w3c-keyname|@marijn[\\/]find-cluster-break|crelt)[\\/]/,
            },
            {
              name: "codemirror-markdown",
              test: /node_modules[\\/](@codemirror[\\/](lang-markdown|lang-html|lang-javascript|lang-css|language-data)|@lezer[\\/](markdown|html|javascript|css))[\\/]/,
            },
            {
              name: "vendor-yaml",
              test: /node_modules[\\/]yaml[\\/]/,
            },
            {
              name: "vendor-highlight",
              priority: 20,
              test: /node_modules[\\/](highlight\.js|lowlight|rehype-highlight)[\\/]/,
            },
            {
              name: "vendor-markdown",
              priority: 10,
              test: /node_modules[\\/](unified|remark-[^\\/]*|rehype-[^\\/]*|micromark[^\\/]*|mdast-[^\\/]*|hast-[^\\/]*|unist-[^\\/]*|vfile[^\\/]*|property-information|comma-separated-tokens|space-separated-tokens|html-void-elements|stringify-entities|character-entities[^\\/]*|decode-named-character-reference|zwitch|trough|bail|is-plain-obj|ccount|markdown-table|longest-streak|devlop|trim-lines|extend|@ungap)[\\/]/,
            },
          ],
        },
      },
    },
  },
});
