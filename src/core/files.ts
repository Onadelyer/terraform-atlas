import { allExprs, walkExpr, type Block } from "./hcl.ts";
import type { Module, Project } from "./project.ts";

export interface FileDeps {
  /** File → why it is needed, for example `var.region`. */
  direct: Map<string, string[]>;
  indirect: Set<string>;
}

/**
 * What a file depends on. A direct dependency is a file that declares a mentioned name, or the files
 * of a called module. A neighbouring file that nobody references is not a dependency.
 */
export function fileDeps(project: Project, file: string): FileDeps {
  const links = linkFiles(project);
  const direct = new Map([...(links.get(file) ?? [])].map(([f, names]) => [f, [...names]]));
  const indirect = new Set<string>();
  const queue = [...direct.keys()];
  while (queue.length) {
    for (const next of links.get(queue.pop()!)?.keys() ?? []) {
      if (next === file || direct.has(next) || indirect.has(next)) continue;
      indirect.add(next);
      queue.push(next);
    }
  }
  return { direct, indirect };
}

type Links = Map<string, Map<string, Set<string>>>;

function linkFiles(project: Project): Links {
  const links: Links = new Map();
  const add = (from: string, to: string, why: string) => {
    if (from === to) return;
    const row = links.get(from) ?? new Map<string, Set<string>>();
    links.set(from, row);
    const names = row.get(to) ?? new Set<string>();
    row.set(to, names.add(why));
  };
  for (const m of project.modules) {
    const declared = declarations(m);
    for (const b of m.blocks) {
      for (const name of namesIn(b)) {
        const at = declared.get(name);
        if (at) add(b.file, at, name);
      }
      const child = b.type === "module" && b.labels[0] ? m.children.get(b.labels[0]) : undefined;
      for (const f of child?.files ?? []) add(b.file, f, `module.${child!.name}`);
    }
  }
  return links;
}

function declarations(m: Module): Map<string, string> {
  const out = new Map<string, string>();
  for (const b of m.blocks) {
    const [a, n] = b.labels;
    if (b.type === "variable") out.set(`var.${a}`, b.file);
    else if (b.type === "module") out.set(`module.${a}`, b.file);
    else if (b.type === "resource") out.set(`${a}.${n}`, b.file);
    else if (b.type === "data") out.set(`data.${a}.${n}`, b.file);
    else if (b.type === "locals") for (const x of b.attrs) out.set(`local.${x.name}`, b.file);
  }
  return out;
}

function namesIn(block: Block): Set<string> {
  const out = new Set<string>();
  for (const e of allExprs(block)) walkExpr(e, (x) => {
    if (x.k !== "ref") return;
    const words = x.steps.filter((s) => typeof s === "string");
    out.add([x.root, ...words.slice(0, x.root === "data" ? 2 : 1)].join("."));
  });
  return out;
}
