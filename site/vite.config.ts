import mdx from "@mdx-js/rollup";
import rehypeShiki from "@shikijs/rehype";
import react from "@vitejs/plugin-react";
import remarkGfm from "remark-gfm";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import chalk from "./chalk-theme.json";
import { rehypeCodeFileName } from "./src/codeFileName";

// The docs site. Its diagrams are the real viewer, imported from ../viewer's
// source, so React and Convex are pinned to this folder's copies (one React).
let origin = "";

export default defineConfig({
  plugins: [
    {
      name: "docs-origin",
      config(_, { mode }) {
        // Static Hosting supplies the target deployment URL at build time.
        const env = loadEnv(mode, process.cwd());
        origin = env.VITE_DOCS_ORIGIN || env.VITE_CONVEX_URL?.replace(/\.convex\.cloud$/, ".convex.site") || "";
      },
      // The link previews in index.html point at the deployed site.
      transformIndexHtml: { order: "pre", handler: (html) => html.replaceAll("%VITE_DOCS_ORIGIN%", origin) },
    },
    { enforce: "pre", ...mdx({ remarkPlugins: [remarkGfm], rehypePlugins: [[rehypeShiki, { theme: chalk as never }], rehypeCodeFileName] }) },
    react({ include: /\.(mdx|tsx?)$/ }),
  ],
  resolve: {
    alias: { "@viewer": fileURLToPath(new URL("../viewer/src/viewer", import.meta.url)), "@lib": fileURLToPath(new URL("../src/client", import.meta.url)) },
    dedupe: ["react", "react-dom", "convex"],
  },
  server: { port: 5193, strictPort: true, fs: { allow: [".."] } },
});
