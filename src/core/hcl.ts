import { Language, Parser, type Node } from "web-tree-sitter";

/** A step after the root of a reference: `.name`, `[expr]` or `[*]`. */
export type Step = string | number | Expr | typeof SPLAT;
export const SPLAT = Symbol("splat");

/** Zero-based line. */
export interface Place { file: string; line: number }

export type Expr =
  | { k: "lit"; v: string | number | boolean | null }
  | { k: "tpl"; parts: Expr[] }
  | { k: "ref"; root: string; steps: Step[]; at: Place }
  | { k: "access"; base: Expr; steps: Step[] }
  | { k: "list"; items: Expr[] }
  | { k: "obj"; entries: { key: Expr; value: Expr }[] }
  | { k: "call"; name: string; args: Expr[] }
  | { k: "cond"; test: Expr; yes: Expr; no: Expr }
  | { k: "op"; op: string; args: Expr[] }
  /** The current `dynamic` element: the steps apply to every entry of `source`. */
  | { k: "item"; source: Expr; steps: Step[]; at: Place }
  /** `[for v in source : body]` or `{ for k, v in source : key => body }`. */
  | { k: "for"; names: string[]; source: Expr; key?: Expr; body: Expr; test?: Expr }
  /** Something we do not evaluate but still collect references from (template directives). */
  | { k: "opaque"; children: Expr[] };

export interface Attr { name: string; expr: Expr; text: string; line: number }

export interface Block {
  type: string;
  labels: string[];
  attrs: Attr[];
  blocks: Block[];
  file: string;
  line: number;
  endLine: number;
}

let parser: Parser | undefined;
/** The file being parsed right now. Parsing is synchronous, so one variable is enough. */
let parsing = "";

/** The shell passes the paths to the two wasm files: node_modules in tests, dist in the extension. */
export async function initHcl(runtimeWasm: string, grammarWasm: string): Promise<void> {
  if (parser) return;
  await Parser.init({ locateFile: () => runtimeWasm });
  const p = new Parser();
  p.setLanguage(await Language.load(grammarWasm));
  parser = p;
}

export function parseHcl(text: string, file: string): Block[] {
  if (!parser) throw new Error("initHcl must be called before parseHcl");
  parsing = file;
  const tree = parser.parse(text);
  if (!tree) return [];
  try {
    const top: Block[] = [];
    collectTopLevel(tree.rootNode, file, top);
    return top;
  } finally {
    tree.delete();
  }
}

const TOP_LEVEL = new Set(["resource", "data", "module", "variable", "output", "locals", "provider", "moved", "terraform"]);

/**
 * If the previous block has an unclosed brace, tree-sitter nests the following blocks inside it.
 * So we look for top-level blocks at any depth, but only by an unambiguous shape.
 */
function collectTopLevel(node: Node, file: string, out: Block[]): void {
  for (const child of node.namedChildren) {
    if (!child) continue;
    if (child.type === "block") {
      if (isTopLevel(child, node)) out.push(toBlock(child, file));
      if (child.hasError) collectTopLevel(child, file, out);
    } else if (child.type === "body" || child.type === "ERROR") {
      collectTopLevel(child, file, out);
    }
  }
}

function isTopLevel(block: Node, parent: Node): boolean {
  const type = block.namedChild(0)?.text ?? "";
  if (!TOP_LEVEL.has(type)) return false;
  if (parent.parent?.type !== "block") return true;
  const labels = block.namedChildren.filter((c) => c?.type === "string_lit").length;
  return (type === "resource" || type === "data") ? labels === 2 : (type === "module" || type === "variable" || type === "output") && labels === 1;
}

function toBlock(node: Node, file: string): Block {
  const block: Block = {
    type: node.namedChild(0)?.text ?? "", labels: [], attrs: [], blocks: [],
    file, line: node.startPosition.row, endLine: node.endPosition.row,
  };
  for (const child of node.namedChildren) {
    if (!child) continue;
    if (child.type === "string_lit") block.labels.push(literalText(child));
    else if (child.type === "body") fillBody(child, block, file);
  }
  return block;
}

function fillBody(body: Node, block: Block, file: string): void {
  for (const child of body.namedChildren) {
    if (!child) continue;
    if (child.type === "attribute") {
      const value = child.namedChildren.findLast((c) => c?.type === "expression");
      const name = child.namedChild(0)?.text;
      if (name && value) block.attrs.push({ name, expr: toExpr(value), text: value.text, line: child.startPosition.row });
    } else if (child.type === "block" && !(child.parent?.parent?.hasError && isTopLevel(child, body))) {
      block.blocks.push(unwrapDynamic(toBlock(child, file)));
    }
  }
}

/** For us `dynamic "ingress" { for_each = x  content {…} }` is the same as `ingress {…}`. */
function unwrapDynamic(block: Block): Block {
  if (block.type !== "dynamic" || !block.labels[0]) return block;
  const content = block.blocks.find((b) => b.type === "content");
  const source = attr(block, "for_each"), named_ = attr(block, "iterator");
  const iterator = named_?.k === "ref" ? named_.root : block.labels[0];
  const swap = (e: Expr): Expr =>
    source && e.k === "ref" && e.root === iterator && e.steps[0] === "value" ? { k: "item", source, steps: e.steps.slice(1), at: e.at } : mapChildren(e, swap);
  const bind = (b: Block): Block => ({ ...b, attrs: b.attrs.map((a) => ({ ...a, expr: swap(a.expr) })), blocks: b.blocks.map(bind) });
  return {
    ...block, type: block.labels[0], labels: [],
    attrs: [...(content ? bind(content).attrs : []), ...block.attrs.filter((a) => a.name === "for_each")],
    blocks: content ? bind(content).blocks : [],
  };
}

function mapChildren(e: Expr, f: (e: Expr) => Expr): Expr {
  const steps = (list: Step[]) => list.map((x) => (typeof x === "object" ? f(x) : x));
  switch (e.k) {
    case "lit": return e;
    case "tpl": return { ...e, parts: e.parts.map(f) };
    case "ref": return { ...e, steps: steps(e.steps) };
    case "access": return { ...e, base: f(e.base), steps: steps(e.steps) };
    case "item": return { ...e, source: f(e.source), steps: steps(e.steps) };
    case "list": return { ...e, items: e.items.map(f) };
    case "obj": return { ...e, entries: e.entries.map((x) => ({ key: f(x.key), value: f(x.value) })) };
    case "call":
    case "op": return { ...e, args: e.args.map(f) };
    case "cond": return { ...e, test: f(e.test), yes: f(e.yes), no: f(e.no) };
    case "for": return { ...e, source: f(e.source), body: f(e.body), ...(e.key && { key: f(e.key) }), ...(e.test && { test: f(e.test) }) };
    case "opaque": return { ...e, children: e.children.map(f) };
  }
}

function literalText(node: Node): string {
  const raw = node.namedChildren.filter((c) => c?.type === "template_literal").map((c) => c!.text).join("");
  return raw.replace(/\\(["\\nt])/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
}

const UNKNOWN: Expr = { k: "opaque", children: [] };

function toExpr(node: Node): Expr {
  const kids = node.children.filter((c): c is Node => !!c && c.type !== "comment" && c.type !== "(" && c.type !== ")");
  return node.type === "expression" ? toTerm(kids) : toTerm([node]);
}

/** The grammar returns `a.b[0]` as a flat list: the base, then the steps. */
function toTerm(nodes: Node[]): Expr {
  const [head, ...rest] = nodes;
  if (!head) return UNKNOWN;
  const base = toPrimary(head);
  const steps = rest.flatMap(toSteps);
  if (!steps.length) return base;
  if (base.k === "ref") return { ...base, steps: [...base.steps, ...steps] };
  return { k: "access", base, steps };
}

function toSteps(node: Node): Step[] {
  switch (node.type) {
    case "get_attr": return [node.namedChild(0)?.text ?? ""];
    case "index": return node.namedChildren.flatMap((c) => (c ? toSteps(c) : []));
    case "legacy_index": return [Number(node.text.slice(1))];
    case "new_index": {
      const inner = node.namedChild(0);
      if (!inner) return [];
      const e = toExpr(inner);
      return [e.k === "lit" && (typeof e.v === "string" || typeof e.v === "number") ? e.v : e];
    }
    case "splat": return node.namedChildren.flatMap((c) => (c ? toSteps(c) : []));
    case "full_splat":
    case "attr_splat": return [SPLAT, ...node.namedChildren.flatMap((c) => (c ? toSteps(c) : []))];
    default: return [];
  }
}

function named(node: Node): Node[] {
  return node.namedChildren.filter((c): c is Node => !!c && c.type !== "comment");
}

function toPrimary(node: Node): Expr {
  switch (node.type) {
    case "expression": return toExpr(node);
    case "literal_value": return toPrimary(node.namedChild(0)!);
    case "numeric_lit": return { k: "lit", v: Number(node.text) };
    case "bool_lit": return { k: "lit", v: node.text === "true" };
    case "null_lit": return { k: "lit", v: null };
    case "string_lit": return { k: "lit", v: literalText(node) };
    case "variable_expr": return { k: "ref", root: node.text, steps: [], at: { file: parsing, line: node.startPosition.row } };
    case "collection_value": return toPrimary(node.namedChild(0)!);
    case "tuple": return { k: "list", items: named(node).filter((c) => c.type === "expression").map(toExpr) };
    case "object": return { k: "obj", entries: named(node).filter((c) => c.type === "object_elem").map(toEntry) };
    case "function_call": {
      const args = named(node).find((c) => c.type === "function_arguments");
      return { k: "call", name: node.namedChild(0)!.text, args: args ? named(args).filter((c) => c.type === "expression").map(toExpr) : [] };
    }
    case "conditional": {
      const [test, yes, no] = named(node).map(toExpr);
      return test && yes && no ? { k: "cond", test, yes, no } : UNKNOWN;
    }
    case "operation": return toPrimary(node.namedChild(0)!);
    case "unary_operation": {
      const [op, ...term] = node.children.filter((c): c is Node => !!c);
      return { k: "op", op: op!.type, args: [toTerm(term.filter((c) => c.type !== "(" && c.type !== ")"))] };
    }
    case "binary_operation": return toBinary(node);
    case "template_expr": return toPrimary(node.namedChild(0)!);
    case "quoted_template":
    case "heredoc_template": return toTemplate(node);
    case "for_expr": return toPrimary(node.namedChild(0)!);
    case "for_tuple_expr":
    case "for_object_expr": return toFor(node);
    default: return { k: "opaque", children: expressionsIn(node) };
  }
}

function toFor(node: Node): Expr {
  const parts = named(node), intro = parts.find((c) => c.type === "for_intro"), test = parts.find((c) => c.type === "for_cond");
  const source = intro && named(intro).find((c) => c.type === "expression");
  const values = parts.filter((c) => c.type === "expression").map(toExpr), body = values.at(-1);
  if (!intro || !source || !body) return { k: "opaque", children: expressionsIn(node) };
  const filter = test && expressionsIn(test)[0];
  return {
    k: "for", names: named(intro).filter((c) => c.type === "identifier").map((c) => c.text), source: toExpr(source), body,
    ...(values.length > 1 && { key: values[0]! }), ...(filter && { test: filter }),
  };
}

function toBinary(node: Node): Expr {
  const kids = node.children.filter((c): c is Node => !!c && c.type !== "(" && c.type !== ")");
  const at = kids.findIndex((c) => !c.isNamed);
  if (at < 1) return UNKNOWN;
  return { k: "op", op: kids[at]!.type, args: [toTerm(kids.slice(0, at)), toTerm(kids.slice(at + 1))] };
}

function toEntry(node: Node): { key: Expr; value: Expr } {
  const key = toExpr(node.childForFieldName("key")!);
  const value = toExpr(node.childForFieldName("val")!);
  // An unquoted key is text, not a variable. A computed key is written in parentheses.
  const bare = key.k === "ref" && !key.steps.length && !node.childForFieldName("key")!.text.startsWith("(");
  return { key: bare ? { k: "lit", v: key.root } : key, value };
}

function toTemplate(node: Node): Expr {
  const parts = named(node).flatMap((c): Expr[] => {
    if (c.type === "template_literal") return [{ k: "lit", v: c.text }];
    if (c.type === "template_interpolation" || c.type === "template_directive") {
      const inner = expressionsIn(c);
      return inner.length === 1 && c.type === "template_interpolation" ? inner : [{ k: "opaque", children: inner }];
    }
    return [];
  });
  return parts.length === 1 ? parts[0]! : { k: "tpl", parts };
}

/** The nearest expressions inside a node, without entering nested ones. */
function expressionsIn(node: Node): Expr[] {
  return named(node).flatMap((c) => (c.type === "expression" ? [toExpr(c)] : expressionsIn(c)));
}

export function attr(block: Block, name: string): Expr | undefined {
  return block.attrs.find((a) => a.name === name)?.expr;
}

/** All expressions at a path such as `network_configuration.subnets`, through blocks and objects. */
export function pick(block: Block, path: string): Expr[] {
  const [head, ...rest] = path.split(".");
  const own = attr(block, head!);
  const out: Expr[] = [];
  if (own) out.push(...descend(own, rest));
  if (rest.length) for (const b of block.blocks) if (b.type === head) out.push(...pick(b, rest.join(".")));
  return out;
}

function descend(expr: Expr, path: string[]): Expr[] {
  if (!path.length) return [expr];
  if (expr.k === "list") return expr.items.flatMap((i) => descend(i, path));
  if (expr.k !== "obj") return [];
  return expr.entries.filter((e) => e.key.k === "lit" && e.key.v === path[0]).flatMap((e) => descend(e.value, path.slice(1)));
}

export function allExprs(block: Block): Expr[] {
  return [...block.attrs.map((a) => a.expr), ...block.blocks.flatMap(allExprs)];
}

/** Walks an expression with everything nested in it, including reference indexes. */
export function walkExpr(e: Expr, visit: (e: Expr) => void): void {
  visit(e);
  mapChildren(e, (child) => { walkExpr(child, visit); return child; });
}

/** A `.tfvars` file: only assignments, no blocks. */
export function parseTfvars(text: string, file: string): Attr[] {
  if (!parser) throw new Error("initHcl must be called before parseTfvars");
  parsing = file;
  const tree = parser.parse(text);
  if (!tree) return [];
  try {
    const holder: Block = { type: "", labels: [], attrs: [], blocks: [], file, line: 0, endLine: 0 };
    for (const c of tree.rootNode.namedChildren) if (c?.type === "body") fillBody(c, holder, file);
    return holder.attrs;
  } finally {
    tree.delete();
  }
}
