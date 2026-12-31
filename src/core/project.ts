import path from "node:path/posix";
import { evaluate, type Value } from "./evaluate.ts";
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
export interface Scope {
  module: Module;
  block?: Block;
  /** Variables of the surrounding `for`: a known value, or the collection they walk over. */
  vars?: Map<string, { value: Value } | { source: Expr; scope: Scope } | undefined>;
  /** Which copy of `block` we are in: the values of `count.index` and `each.key`. */
  copy?: { index?: number; key?: string };
}

/** `trail`: the lines a reference passed through, from the place of mention to the resource itself. */
export type Target = { trail: Place[];
  /** Which copies of a repeated resource are mentioned: `aws_subnet.a[0]`. Nothing means all of them. */
  picks?: string[] } & (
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

/** Any number of nested lists: what `flatten` removes. */
const FLAT = Symbol("flat");
type Tail = (Step | typeof FLAT)[];

/** Functions that return the elements of their arguments in a different container. */
const REGROUP = new Set(["concat", "flatten", "compact", "distinct", "toset", "tolist", "setunion", "setsubtract", "setintersection", "coalescelist", "slice", "sort", "reverse", "values"]);
/** Functions that return one of their arguments unchanged. */
const PASS = new Set(["try", "coalesce", "merge", "tomap", "one", "sensitive", "nonsensitive", "defaults"]);

/** `tail` holds the steps not applied yet: for `local.net.private` we take only `private` from the object. */
function trace(expr: Expr, scope: Scope, tail: Tail, seen: Set<string>, out: Map<string, Target>, trail: Place[]): void {
  const go = (e: Expr, next: Tail) => trace(e, scope, next, seen, out, trail);
  const [head, ...rest] = tail;
  switch (expr.k) {
    case "lit": return;
    case "tpl": for (const p of expr.parts) go(p, []); return;
    case "list": {
      if (typeof head === "number" && expr.items[head]) {
        const item = expr.items[head];
        // Before Terraform 0.12, `[aws_subnet.a.*.id]` was the list itself, so the index belongs to it.
        const old = !rest.length && expr.items.length === 1 && item.k === "ref" && item.steps.includes(SPLAT);
        return go(item, old ? tail : rest);
      }
      const next = head === SPLAT || typeof head === "object" ? rest : tail;
      for (const i of expr.items) go(i, next);
      return;
    }
    case "obj": {
      if (head === FLAT) return go(expr, rest);
      if (head === undefined || head === SPLAT || typeof head === "object") { for (const e of expr.entries) go(e.value, rest); return; }
      const keyed = expr.entries.map((e) => ({ key: evaluate(e.key, scope), value: e.value }));
      const hit = keyed.findLast((e) => e.key !== undefined && String(e.key) === String(head));
      if (hit) return go(hit.value, rest);
      // Only entries with an unknown key may be the one we need. When all keys are known, the expression leads nowhere.
      for (const e of keyed) if (e.key === undefined) go(e.value, rest);
      return;
    }
    case "for": {
      const over = { source: expr.source, scope };
      const inner: Scope = { ...scope, vars: new Map([...(scope.vars ?? []), ...expr.names.map((n, i) => [n, i === expr.names.length - 1 ? over : undefined] as const)]) };
      if (expr.test && evaluate(expr.test, inner) === false) return;
      return trace(expr.body, inner, head === FLAT && !expr.key ? tail : rest, seen, out, trail);
    }
    case "call": return traceCall(expr.name, expr.args, tail, go, scope);
    case "cond": {
      const test = evaluate(expr.test, scope);
      if (test !== false) go(expr.yes, tail);
      if (test !== true) go(expr.no, tail);
      return;
    }
    case "op": for (const a of expr.args) go(a, []); return;
    case "opaque": for (const c of expr.children) go(c, []); return;
    case "access":
      traceIndexes(expr.steps, scope, seen, out, trail);
      return go(expr.base, [...settle(expr.steps, scope), ...tail]);
    case "item":
      trail = [...trail, expr.at];
      traceIndexes(expr.steps, scope, seen, out, trail);
      return trace(expr.source, scope, [SPLAT, ...settle(expr.steps, scope), ...tail], seen, out, trail);
    case "ref":
      trail = [...trail, expr.at];
      traceIndexes(expr.steps, scope, seen, out, trail);
      return traceRef(expr.root, [...settle(expr.steps, scope), ...tail], scope, seen, out, trail);
  }
}

/** Computes indexes while we still know where they were written: `count.index` means nothing in another block. */
function settle(steps: Step[], scope: Scope): Step[] {
  return steps.map((s) => {
    const v = typeof s === "object" ? evaluate(s, scope) : undefined;
    return typeof v === "string" || typeof v === "number" ? v : s;
  });
}

/** The copy that the steps after a resource or an output lead to: `[0].id`, `["a"].id` or `[*].id` with an index at the end. */
function pickOf(steps: Tail, keyed: boolean): string | undefined {
  const [first, ...rest] = steps;
  if (typeof first === "number" || (keyed && typeof first === "string")) return String(first);
  const later = first === SPLAT ? rest.find((s) => typeof s === "number") : undefined;
  return later === undefined ? undefined : String(later);
}

/** Follows only what a function returns: `lookup(map, "arn")` leads to that one field, not to the whole map. */
function traceCall(name: string, args: Expr[], tail: Tail, go: (e: Expr, tail: Tail) => void, scope: Scope): void {
  const [first, second, third] = args, [head, ...rest] = tail;
  const any: Tail = typeof head === "number" ? [SPLAT, ...rest] : tail;
  if (name === "lookup" && first && second) {
    const key = evaluate(second, scope);
    go(first, [typeof key === "string" || typeof key === "number" ? key : SPLAT, ...tail]);
    if (third) go(third, tail);
  } else if (name === "element" && first) {
    const at = second && evaluate(second, scope);
    go(first, [typeof at === "number" ? at : SPLAT, ...tail]);
  } else if (name === "zipmap" && second) go(second, [SPLAT, ...rest]);
  else if (name === "flatten" && first) go(first, any.length && any[0] !== FLAT ? [FLAT, ...(any[0] === SPLAT ? any.slice(1) : any)] : any);
  else if (name === "keys" || name === "length" || name === "contains") return;
  else if (REGROUP.has(name)) for (const a of args) go(a, any);
  else for (const a of args) go(a, PASS.has(name) ? tail : []);
}

function traceIndexes(steps: Tail, scope: Scope, seen: Set<string>, out: Map<string, Target>, trail: Place[]): void {
  for (const s of steps) if (typeof s === "object") trace(s, scope, [], seen, out, trail);
}

function traceRef(root: string, steps: Tail, scope: Scope, seen: Set<string>, out: Map<string, Target>, trail: Place[]): void {
  const { module } = scope;
  const [first, second] = steps;
  // Several paths may lead to a resource. The first one is enough, but each may mention another copy.
  const add = (key: string, t: Target, pick: string | undefined) => {
    const hit = out.get(key);
    if (!hit) out.set(key, { ...t, ...(pick !== undefined && { picks: [pick] }) });
    else if (pick === undefined) delete hit.picks;
    else if (hit.picks && !hit.picks.includes(pick)) hit.picks.push(pick);
  };
  const once = (key: string, go: () => void) => {
    const id = `${module.address}|${key}|${steps.map((s) => (typeof s === "object" ? "?" : String(s))).join(".")}`;
    if (seen.has(id)) return;
    seen.add(id);
    go();
  };

  if (scope.vars?.has(root)) {
    // A `for` variable means every element of the collection. A key is only a name.
    const at = scope.vars.get(root);
    return at && "source" in at ? trace(at.source, at.scope, [SPLAT, ...steps], seen, out, trail) : undefined;
  }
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
    const isOutput = (s: Tail[number], i: number) => i > 0 && typeof s === "string" && (child.opaque ? i === steps.length - 1 || !attr(child.call!, "for_each") : child.outputs.has(s));
    const at = steps.findIndex(isOutput);
    const output = at > 0 ? String(steps[at]) : "";
    if (child.opaque) { add(`${child.address}#${output}`, { kind: "module", module: child, output, trail }, pickOf(steps.slice(at + 1), false)); return; }
    const e = child.outputs.get(output);
    if (e) once(`module.${first}.${output}`, () => trace(e, { module: child }, steps.slice(at + 1), seen, out, trail));
    return;
  }
  if (root === "each" || root === "count" || root === "self") {
    const each = root === "each" && scope.block && attr(scope.block, "for_each");
    // A map key is only a name. It is a reference only in `toset([aws_x.y.id])`.
    if (each && first === "key" && !(each.k === "call" && each.name === "toset")) return;
    return each ? once("each", () => trace(each, scope, first === "value" ? [scope.copy?.key !== undefined && each.k !== "call" ? scope.copy.key : SPLAT, ...steps.slice(1)] : [], seen, out, trail)) : undefined;
  }
  const key = root === "data" ? `data.${String(first)}.${String(second)}` : `${root}.${String(first)}`;
  const resource = module.resources.get(key);
  // `time_sleep.this.triggers["name"]` only passes a value on after a pause.
  const relay = resource?.type === "time_sleep" && steps.indexOf("triggers");
  if (resource && relay && relay > 0) {
    const e = attr(resource.block, "triggers");
    return e && once(`${key}.triggers`, () => trace(e, { module, block: resource.block }, steps.slice(relay + 1), seen, out, trail));
  }
  if (resource) add(resource.address, { kind: "resource", resource, trail }, pickOf(steps.slice(root === "data" ? 2 : 1), !!attr(resource.block, "for_each")));
}
