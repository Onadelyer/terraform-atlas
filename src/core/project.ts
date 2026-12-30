import path from "node:path/posix";
import { allExprs, attr, parseHcl, parseTfvars, SPLAT, type Block, type Expr, type Place, type Step } from "./hcl.ts";

/** Where to read files from: disk, a git commit, or memory in tests. Paths always use `/`. */
export interface FileSource {
  list(dir: string): Promise<string[]>;
  read(file: string): Promise<string | undefined>;
}

export interface Resource {
  address: string;
  type: string;
  name: string;
  mode: "managed" | "data";
  module: Module;
  block: Block;
}

export interface Module {
  address: string;
  name: string;
  dir: string;
  parent?: Module;
  call?: Block;
  source?: string;
  /** The module's code is unavailable: it is external and `terraform init` has not been run. */
  opaque: boolean;
  files: string[];
  blocks: Block[];
  variables: Map<string, Expr | undefined>;
  assigned: Map<string, Expr>;
  /** Where a value from `assigned` is set: in the module call or in `.tfvars`. */
  origins: Map<string, Place>;
  locals: Map<string, Expr>;
  outputs: Map<string, Expr>;
  resources: Map<string, Resource>;
  providers: Block[];
  children: Map<string, Module>;
}

export interface Project {
  root: Module;
  modules: Module[];
  resources: Map<string, Resource>;
  moved: { from: string; to: string }[];
  /** File texts. For an old commit they are no longer on disk. */
  texts: Map<string, string>;
}

/** Where an expression is read. `block` is needed to expand `each.value`. */
export interface Scope { module: Module; block?: Block }

/** `trail`: the lines a reference passed through, from the place of mention to the resource itself. */
export type Target = { trail: Place[] } & (
  | { kind: "resource"; resource: Resource }
  | { kind: "module"; module: Module; output: string });

const MAX_DEPTH = 12;

export async function loadProject(source: FileSource, rootDir: string): Promise<Project> {
  const installed = await readInstalled(source, rootDir);
  const parsed = new Map<string, Promise<{ files: string[]; blocks: Block[] }>>();
  const project: Project = { root: undefined!, modules: [], resources: new Map(), moved: [], texts: new Map() };

  const readDir = (dir: string) => {
    let hit = parsed.get(dir);
    if (!hit) {
      hit = (async () => {
        const files = (await source.list(dir)).filter((f) => f.endsWith(".tf")).sort().map((f) => path.join(dir, f));
        const blocks = await Promise.all(files.map(async (f) => {
          const text = (await source.read(f)) ?? "";
          project.texts.set(f, text);
          return parseHcl(text, f);
        }));
        return { files, blocks: blocks.flat() };
      })();
      parsed.set(dir, hit);
    }
    return hit;
  };

  const build = async (dir: string, name: string, parent: Module | undefined, call: Block | undefined, depth: number): Promise<Module> => {
    const src = call && attr(call, "source");
    const mod: Module = {
      address: parent ? join(parent.address, `module.${name}`) : "", name, dir, opaque: false, files: [], blocks: [],
      variables: new Map(), assigned: new Map(), origins: new Map(), locals: new Map(), outputs: new Map(),
      resources: new Map(), providers: [], children: new Map(),
      ...(parent && { parent }), ...(call && { call }),
      ...(src?.k === "lit" && { source: String(src.v) }),
    };
    project.modules.push(mod);
    if (call) for (const a of call.attrs) { mod.assigned.set(a.name, a.expr); mod.origins.set(a.name, { file: call.file, line: a.line }); }

    const { files, blocks } = await readDir(dir);
    mod.files = files;
    mod.blocks = blocks;
    mod.opaque = !!parent && !files.length;
    for (const b of blocks) register(project, mod, b);

    for (const b of blocks) {
      if (b.type !== "module" || !b.labels[0] || depth >= MAX_DEPTH) continue;
      const child = await build(moduleDir(b, b.labels[0], mod, rootDir, installed), b.labels[0], mod, b, depth + 1);
      mod.children.set(child.name, child);
    }
    return mod;
  };

  project.root = await build(rootDir, "", undefined, undefined, 0);
  for (const f of (await source.list(rootDir)).sort()) {
    if (f !== "terraform.tfvars" && !f.endsWith(".auto.tfvars")) continue;
    const file = path.join(rootDir, f);
    for (const a of parseTfvars((await source.read(file)) ?? "", file)) {
      project.root.assigned.set(a.name, a.expr);
      project.root.origins.set(a.name, { file, line: a.line });
    }
  }
  return project;
}

/** `terraform init` records where it put the code of external modules. */
async function readInstalled(source: FileSource, rootDir: string): Promise<Map<string, string>> {
  const text = await source.read(path.join(rootDir, ".terraform/modules/modules.json"));
  if (!text) return new Map();
  try {
    const list = (JSON.parse(text) as { Modules?: { Key: string; Dir: string }[] }).Modules ?? [];
    return new Map(list.map((m) => [m.Key, path.resolve(rootDir, m.Dir)]));
  } catch {
    return new Map();
  }
}

function moduleDir(call: Block, name: string, parent: Module, rootDir: string, installed: Map<string, string>): string {
  const src = attr(call, "source");
  const text = src?.k === "lit" ? String(src.v) : "";
  if (text.startsWith("./") || text.startsWith("../")) return path.join(parent.dir, text);
  const key = join(parent.address, `module.${name}`).split(".").filter((_, i) => i % 2 === 1).join(".");
  return installed.get(key) ?? path.join(rootDir, ".terraform/modules", key);
}

function register(project: Project, mod: Module, b: Block): void {
  const [first, second] = b.labels;
  switch (b.type) {
    case "resource":
    case "data": {
      if (!first || !second) return;
      const mode = b.type === "data" ? "data" : "managed";
      const key = mode === "data" ? `data.${first}.${second}` : `${first}.${second}`;
      const r: Resource = { address: join(mod.address, key), type: first, name: second, mode, module: mod, block: b };
      mod.resources.set(key, r);
      project.resources.set(r.address, r);
      return;
    }
    case "variable": if (first) mod.variables.set(first, attr(b, "default")); return;
    case "output": { const v = attr(b, "value"); if (first && v) mod.outputs.set(first, v); return; }
    case "locals": for (const a of b.attrs) mod.locals.set(a.name, a.expr); return;
    case "provider": mod.providers.push(b); return;
    case "moved": {
      const from = attr(b, "from"), to = attr(b, "to");
      if (from?.k === "ref" && to?.k === "ref") project.moved.push({ from: join(mod.address, refText(from)), to: join(mod.address, refText(to)) });
      return;
    }
  }
}

function refText(e: Extract<Expr, { k: "ref" }>): string {
  return [e.root, ...e.steps.filter((s) => typeof s === "string")].join(".");
}

export function join(prefix: string, rest: string): string {
  return prefix ? `${prefix}.${rest}` : rest;
}

/** Which resources an expression leads to, through `var`, `local`, `output` and `each`. */
export function targets(expr: Expr, scope: Scope): Target[] {
  const out = new Map<string, Target>();
  trace(expr, scope, [], new Set(), out, []);
  return [...out.values()];
}

export function blockTargets(block: Block, module: Module): Target[] {
  const out = new Map<string, Target>();
  // depends_on sets the creation order, for_each and count set the quantity. What matters from for_each arrives through each.value.
  const body = { ...block, attrs: block.attrs.filter((a) => !["depends_on", "for_each", "count"].includes(a.name)) };
  for (const e of allExprs(body)) trace(e, { module, block }, [], new Set(), out, []);
  return [...out.values()];
}

/** `tail` holds the steps not applied yet: for `local.net.private` we take only `private` from the object. */
function trace(expr: Expr, scope: Scope, tail: Step[], seen: Set<string>, out: Map<string, Target>, trail: Place[]): void {
  switch (expr.k) {
    case "lit": return;
    case "tpl": for (const p of expr.parts) trace(p, scope, [], seen, out, trail); return;
    case "list": {
      const at = tail[0];
      if (typeof at === "number" && expr.items[at]) return trace(expr.items[at], scope, tail.slice(1), seen, out, trail);
      const next = at === SPLAT || typeof at === "object" ? tail.slice(1) : tail;
      for (const i of expr.items) trace(i, scope, next, seen, out, trail);
      return;
    }
    case "obj": {
      const hit = typeof tail[0] === "string" ? expr.entries.find((e) => e.key.k === "lit" && String(e.key.v) === tail[0]) : undefined;
      if (hit) return trace(hit.value, scope, tail.slice(1), seen, out, trail);
      // All keys are known and the needed one is missing: the expression leads nowhere.
      if (typeof tail[0] === "string" && expr.entries.length && expr.entries.every((e) => e.key.k === "lit")) return;
      // A dynamic key `m[each.key]` may point to any entry.
      const rest = typeof tail[0] === "object" || tail[0] === SPLAT ? tail.slice(1) : tail;
      for (const e of expr.entries) trace(e.value, scope, rest, seen, out, trail);
      return;
    }
    case "call": for (const a of expr.args) trace(a, scope, tail, seen, out, trail); return;
    case "cond": trace(expr.yes, scope, tail, seen, out, trail); trace(expr.no, scope, tail, seen, out, trail); return;
    case "op": for (const a of expr.args) trace(a, scope, [], seen, out, trail); return;
    case "opaque": for (const c of expr.children) trace(c, scope, [], seen, out, trail); return;
    case "access":
      traceIndexes(expr.steps, scope, seen, out, trail);
      return trace(expr.base, scope, [...expr.steps, ...tail], seen, out, trail);
    case "item":
      trail = [...trail, expr.at];
      traceIndexes(expr.steps, scope, seen, out, trail);
      return trace(expr.source, scope, [SPLAT, ...expr.steps, ...tail], seen, out, trail);
    case "ref":
      trail = [...trail, expr.at];
      traceIndexes(expr.steps, scope, seen, out, trail);
      return traceRef(expr.root, [...expr.steps, ...tail], scope, seen, out, trail);
  }
}

function traceIndexes(steps: Step[], scope: Scope, seen: Set<string>, out: Map<string, Target>, trail: Place[]): void {
  for (const s of steps) if (typeof s === "object") trace(s, scope, [], seen, out, trail);
}

function traceRef(root: string, steps: Step[], scope: Scope, seen: Set<string>, out: Map<string, Target>, trail: Place[]): void {
  const { module } = scope;
  const [first, second] = steps;
  // Several paths may lead to a resource. The first one is enough.
  const add = (key: string, t: Target) => { if (!out.has(key)) out.set(key, t); };
  const once = (key: string, go: () => void) => {
    const id = `${module.address}|${key}|${steps.map((s) => (typeof s === "object" ? "?" : String(s))).join(".")}`;
    if (seen.has(id)) return;
    seen.add(id);
    go();
  };

  if (root === "var" && typeof first === "string") {
    return once(`var.${first}`, () => {
      const given = module.assigned.get(first);
      if (given && module.parent) trace(given, { module: module.parent, ...(module.call && { block: module.call }) }, steps.slice(1), seen, out, trail);
      else if (!given) { const def = module.variables.get(first); if (def) trace(def, { module }, steps.slice(1), seen, out, trail); }
    });
  }
  if (root === "local" && typeof first === "string") {
    const e = module.locals.get(first);
    return e && once(`local.${first}`, () => trace(e, { module }, steps.slice(1), seen, out, trail));
  }
  if (root === "module" && typeof first === "string") {
    const child = module.children.get(first);
    if (!child) return;
    // `module.a["x"].out` and `module.a.out` have the same shape of steps, so we check against the output names.
    const isOutput = (s: Step, i: number) => i > 0 && typeof s === "string" && (child.opaque ? i === steps.length - 1 || !attr(child.call!, "for_each") : child.outputs.has(s));
    const at = steps.findIndex(isOutput);
    const output = at > 0 ? String(steps[at]) : "";
    if (child.opaque) { add(`${child.address}#${output}`, { kind: "module", module: child, output, trail }); return; }
    const e = child.outputs.get(output);
    if (e) once(`module.${first}.${output}`, () => trace(e, { module: child }, steps.slice(at + 1), seen, out, trail));
    return;
  }
  if (root === "each" || root === "count" || root === "self") {
    const each = root === "each" && scope.block && attr(scope.block, "for_each");
    // A map key is only a name. It is a reference only in `toset([aws_x.y.id])`.
    if (each && first === "key" && !(each.k === "call" && each.name === "toset")) return;
    return each ? once("each", () => trace(each, scope, first === "value" ? [SPLAT, ...steps.slice(1)] : [], seen, out, trail)) : undefined;
  }
  const key = root === "data" ? `data.${String(first)}.${String(second)}` : `${root}.${String(first)}`;
  const resource = module.resources.get(key);
  if (resource) add(resource.address, { kind: "resource", resource, trail });
}
