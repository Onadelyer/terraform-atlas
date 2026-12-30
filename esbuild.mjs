import { copyFile, mkdir } from "node:fs/promises";
import esbuild from "esbuild";

await mkdir("dist", { recursive: true });
await copyFile("node_modules/web-tree-sitter/web-tree-sitter.wasm", "dist/web-tree-sitter.wasm");
await copyFile("node_modules/@tree-sitter-grammars/tree-sitter-hcl/tree-sitter-terraform.wasm", "dist/terraform.wasm");

const common = { bundle: true, minify: true, sourcemap: true, logLevel: "info" };
const builds = [
  {
    ...common, entryPoints: ["src/vscode/extension.ts"], outfile: "dist/extension.cjs", platform: "node", format: "cjs", target: "node20", external: ["vscode"],
    // The ESM build of web-tree-sitter relies on import.meta.url, which CommonJS does not have.
    alias: { "web-tree-sitter": "./node_modules/web-tree-sitter/web-tree-sitter.cjs" },
  },
  { ...common, entryPoints: { webview: "src/webview/main.ts" }, outdir: "dist", platform: "browser", format: "iife", target: "es2022" },
];

if (process.argv.includes("--watch")) for (const b of builds) await (await esbuild.context(b)).watch();
else await Promise.all(builds.map((b) => esbuild.build(b)));
