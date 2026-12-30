import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildGraph, type Graph } from "../src/core/graph.ts";
import { initHcl } from "../src/core/hcl.ts";
import { loadProject, type FileSource, type Project } from "../src/core/project.ts";

export const root = path.resolve(fileURLToPath(import.meta.url), "../..");

await initHcl(
  path.join(root, "node_modules/web-tree-sitter/web-tree-sitter.wasm"),
  path.join(root, "node_modules/@tree-sitter-grammars/tree-sitter-hcl/tree-sitter-terraform.wasm"),
);

export const disk: FileSource = {
  list: (dir) => readdir(dir).catch(() => []),
  read: (file) => readFile(file, "utf8").catch(() => undefined),
};

export function memory(files: Record<string, string>): FileSource {
  return {
    list: async (dir) => Object.keys(files).filter((f) => path.posix.dirname(f) === dir).map((f) => path.posix.basename(f)),
    read: async (file) => files[file],
  };
}

export const project = (files: Record<string, string>): Promise<Project> => loadProject(memory(files), "/w");
export const graphOf = async (main: string): Promise<Graph> => buildGraph(await project({ "/w/main.tf": main }));
export const shop = async (): Promise<Graph> => buildGraph(await loadProject(disk, path.join(root, "examples/shop")));

export function edgeText(g: Graph): string[] {
  return g.edges.map((e) => `${e.from.split(".").slice(-2).join(".")} ${e.kind} ${e.to.split(".").slice(-2).join(".")}`).sort();
}
