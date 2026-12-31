import { attr, SPLAT, type Expr, type Step } from "./hcl.ts";
import type { Scope } from "./project.ts";

export type Value = string | number | boolean | null | Value[] | { [key: string]: Value };

/** `undefined` means "unknown without a plan". We never substitute a guess. */
export function evaluate(expr: Expr | undefined, scope: Scope, depth = 0): Value | undefined {
  if (!expr || depth > 40) return undefined;
  const ev = (e: Expr) => evaluate(e, scope, depth + 1);
  switch (expr.k) {
    case "lit": return expr.v;
    case "tpl": {
      const parts = expr.parts.map(ev);
      return parts.every((p) => p !== undefined && typeof p !== "object") ? parts.join("") : undefined;
    }
    case "list": {
      const items = expr.items.map(ev);
      return items.includes(undefined) ? undefined : (items as Value[]);
    }
    case "obj": {
      const out: { [key: string]: Value } = {};
      for (const e of expr.entries) {
        const k = ev(e.key), v = ev(e.value);
        if (k === undefined || v === undefined) return undefined;
        out[String(k)] = v;
      }
      return out;
    }
    case "cond": {
      const t = ev(expr.test);
      return t === undefined ? undefined : ev(truthy(t) ? expr.yes : expr.no);
    }
    case "op": return operate(expr.op, expr.args.map(ev));
    case "call": return callFn(expr.name, expr.args, ev);
    case "access": return along(expr.base, expr.steps, scope, depth);
    case "item": return common(expr.source, expr.steps, scope, depth);
    case "ref": return evalRef(expr.root, expr.steps, scope, depth);
    case "for": return loop(expr, scope, depth);
    case "opaque": return undefined;
  }
}

function loop(expr: Extract<Expr, { k: "for" }>, scope: Scope, depth: number): Value | undefined {
  const bind = (key: Value, value: Value): Scope => ({
    ...scope, vars: new Map([...(scope.vars ?? []), ...expr.names.map((n, i) => [n, { value: i === expr.names.length - 1 ? value : key }] as const)]),
  });
  // A filter such as `if var.create` gives an answer even when the collection is unknown.
  const outside = expr.test && evaluate(expr.test, scope, depth + 1);
  if (outside === false) return expr.key ? {} : [];
  const source = evaluate(expr.source, scope, depth + 1);
  if (!source || typeof source !== "object") return undefined;
  const list: Value[] = [], map: { [key: string]: Value } = {};
  for (const [k, v] of Object.entries(source)) {
    const at = bind(Array.isArray(source) ? Number(k) : k, v), keep = expr.test ? evaluate(expr.test, at, depth + 1) : true;
    if (keep === undefined) return undefined;
    if (!truthy(keep)) continue;
    const value = evaluate(expr.body, at, depth + 1), key = expr.key ? evaluate(expr.key, at, depth + 1) : "";
    if (value === undefined || key === undefined || key === null) return undefined;
    if (expr.key) map[String(key)] = value; else list.push(value);
  }
  return expr.key ? map : list;
}

/** The expression behind `var.x`, `local.x` or `module.y.x`, if it can be reached without guessing. */
export function follow(expr: Expr, scope: Scope): { expr: Expr; scope: Scope } {
  let at = { expr, scope };
  for (let i = 0; i < 40; i++) {
    const { expr: e, scope: { module } } = at;
    if (e.k !== "ref" || typeof e.steps[0] !== "string" || at.scope.vars?.has(e.root)) return at;
    const [name, ...rest] = e.steps as [string, ...Step[]];
    let next: Expr | undefined, from: Scope = { module }, steps = rest;
    if (e.root === "var") {
      const given = module.assigned.get(name);
      next = given ?? module.variables.get(name);
      if (given && module.parent) from = { module: module.parent, ...(module.call && { block: module.call }) };
    } else if (e.root === "local") next = module.locals.get(name);
    else if (e.root === "module" && typeof rest[0] === "string") {
      const child = module.children.get(name);
      next = child?.outputs.get(rest[0]);
      if (child) from = { module: child };
      steps = rest.slice(1);
    }
    while (next && steps.length) {
      const [s, ...others] = steps;
      const hit: Expr | undefined = next.k === "obj" ? next.entries.find((x) => x.key.k === "lit" && x.key.v === s)?.value : next.k === "list" && typeof s === "number" ? next.items[s] : undefined;
      if (!hit && next.k === "ref") { next = { ...next, steps: [...next.steps, ...steps] }; break; }
      [next, steps] = [hit, others];
    }
    if (!next) return at;
    at = { expr: next, scope: from };
  }
  return at;
}

/** Text for a caption: unknown parts of a template become `*`. */
export function display(expr: Expr | undefined, scope: Scope): string | undefined {
  if (!expr) return undefined;
  const v = evaluate(expr, scope);
  if (v !== undefined && v !== null) return typeof v === "object" ? JSON.stringify(v) : String(v);
  if (expr.k !== "tpl") return undefined;
  const text = expr.parts.map((p) => display(p, scope) ?? "*").join("");
  return /[a-z0-9]/i.test(text) ? text : undefined;
}

function truthy(v: Value): boolean {
  return v === true || v === "true";
}

function operate(op: string, args: (Value | undefined)[]): Value | undefined {
  const [a, b] = args;
  // Short-circuiting gives an answer even when the second part is unknown.
  if (op === "&&") return a === false || b === false ? false : a === undefined || b === undefined ? undefined : truthy(a) && truthy(b);
  if (op === "||") return a === true || b === true ? true : a === undefined || b === undefined ? undefined : truthy(a) || truthy(b);
  if (a === undefined) return undefined;
  if (args.length === 1) return op === "!" ? !truthy(a) : -Number(a);
  if (b === undefined) return undefined;
  switch (op) {
    case "==": return JSON.stringify(a) === JSON.stringify(b);
    case "!=": return JSON.stringify(a) !== JSON.stringify(b);
    case "+": return Number(a) + Number(b);
    case "-": return Number(a) - Number(b);
    case "*": return Number(a) * Number(b);
    case "/": return Number(a) / Number(b);
    case "%": return Number(a) % Number(b);
    case ">": return Number(a) > Number(b);
    case ">=": return Number(a) >= Number(b);
    case "<": return Number(a) < Number(b);
    case "<=": return Number(a) <= Number(b);
    default: return undefined;
  }
}

function walk(value: Value | undefined, steps: Step[], ev: (e: Expr) => Value | undefined): Value | undefined {
  let v = value;
  for (const [i, s] of steps.entries()) {
    if (v === undefined || v === null || typeof v !== "object") return undefined;
    if (s === SPLAT) {
      const items = (Array.isArray(v) ? v : [v]).map((x) => walk(x, steps.slice(i + 1), ev));
      return items.includes(undefined) ? undefined : (items as Value[]);
    }
    const key = typeof s === "object" ? ev(s) : s;
    if (key === undefined || key === null || typeof key === "object") return undefined;
    v = Array.isArray(v) ? v[Number(key)] : v[String(key)];
  }
  return v;
}

/**
 * Steps into an expression without evaluating its siblings: in `{ port = 80, sg = aws_x.y.id }`
 * the port is known even if the id is not.
 */
function along(expr: Expr | undefined, steps: Step[], scope: Scope, depth: number): Value | undefined {
  if (!expr || depth > 40) return undefined;
  const [first, ...rest] = steps;
  if (first === undefined) return evaluate(expr, scope, depth + 1);
  if (expr.k === "obj" && typeof first === "string") {
    const hit = expr.entries.find((e) => e.key.k === "lit" && String(e.key.v) === first);
    if (hit) return along(hit.value, rest, scope, depth + 1);
  }
  if (expr.k === "list" && typeof first === "number") return along(expr.items[first], rest, scope, depth + 1);
  if (expr.k === "ref") return evalRef(expr.root, [...expr.steps, ...steps], scope, depth + 1);
  return walk(evaluate(expr, scope, depth + 1), steps, (e) => evaluate(e, scope, depth + 1));
}

/** The value for the "current element" (`each.value`, `ingress.value`) if it is the same for all of them. */
function common(source: Expr | undefined, steps: Step[], scope: Scope, depth: number): Value | undefined {
  if (!source) return undefined;
  const parts = source.k === "list" ? source.items : source.k === "obj" ? source.entries.map((e) => e.value) : undefined;
  let found: (Value | undefined)[];
  if (parts) found = parts.map((p) => along(p, steps, scope, depth + 1));
  else {
    const all = evaluate(source, scope, depth + 1);
    if (!all || typeof all !== "object") return undefined;
    found = Object.values(all).map((x) => walk(x, steps, (e) => evaluate(e, scope, depth + 1)));
  }
  const [first, ...rest] = found;
  return rest.every((x) => JSON.stringify(x) === JSON.stringify(first)) ? first : undefined;
}

function evalRef(root: string, steps: Step[], scope: Scope, depth: number): Value | undefined {
  const { module } = scope;
  const [first, second] = steps;
  if (scope.vars?.has(root)) {
    const at = scope.vars.get(root);
    return !at ? undefined : "value" in at ? walk(at.value, steps, (e) => evaluate(e, scope, depth + 1)) : common(at.source, steps, at.scope, depth + 1);
  }
  if (typeof first !== "string") return undefined;
  if (root === "count") return first === "index" ? scope.copy?.index : undefined;
  if (root === "each" && scope.copy?.key !== undefined && scope.block) {
    const { key } = scope.copy, from = attr(scope.block, "for_each");
    if (first === "key") return key;
    const all = evaluate(from, { module }, depth + 1);
    if (Array.isArray(all)) return key;
    return all ? walk(all, [key, ...steps.slice(1)], (e) => evaluate(e, scope, depth + 1)) : along(from, [key, ...steps.slice(1)], { module }, depth + 1);
  }
  if (root === "each") return first === "value" && scope.block ? common(attr(scope.block, "for_each"), steps.slice(1), { module }, depth + 1) : undefined;
  if (root === "var") {
    const given = module.assigned.get(first);
    const from: Scope = given && module.parent ? { module: module.parent, ...(module.call && { block: module.call }) } : { module };
    return along(given ?? module.variables.get(first), steps.slice(1), from, depth + 1);
  }
  if (root === "local") return along(module.locals.get(first), steps.slice(1), { module }, depth + 1);
  if (root === "module" && typeof second === "string") {
    const child = module.children.get(first);
    return child && along(child.outputs.get(second), steps.slice(2), { module: child }, depth + 1);
  }
  const res = module.resources.get(`${root}.${first}`);
  if (!res || attr(res.block, "count") || attr(res.block, "for_each") || typeof second !== "string") return undefined;
  return along(attr(res.block, second), steps.slice(2), { module, block: res.block }, depth + 1);
}

function callFn(name: string, args: Expr[], ev: (e: Expr) => Value | undefined): Value | undefined {
  if (name === "try" || name === "coalesce") {
    for (const a of args) {
      const v = ev(a);
      if (v === undefined) return undefined;
      if (name === "try" || (v !== null && v !== "")) return v;
    }
    return undefined;
  }
  // The length of a list is known even if its elements are not.
  if (name === "length" && args[0]?.k === "list" && !args[0].items.some((i) => i.k === "opaque" || i.k === "for")) return args[0].items.length;
  const v = args.map(ev);
  if (v.includes(undefined)) return undefined;
  const [a, b, c] = v as Value[];
  const list = (x: Value | undefined): Value[] => (Array.isArray(x) ? x : x && typeof x === "object" ? Object.values(x) : []);
  switch (name) {
    case "length": return typeof a === "string" ? a.length : a && typeof a === "object" ? Object.keys(a).length : undefined;
    case "concat": return (v as Value[]).flatMap(list);
    case "flatten": return list(a).flat(20) as Value[];
    case "compact": return list(a).filter((x) => x !== null && x !== "");
    case "distinct":
    case "toset": return [...new Map(list(a).map((x) => [JSON.stringify(x), x])).values()];
    case "tolist": return list(a);
    case "tomap":
    case "tobool":
    case "nonsensitive":
    case "sensitive": return a;
    case "tostring": return a === null ? null : String(a);
    case "tonumber": return Number(a);
    case "merge": return Object.assign({}, ...(v as Value[]).filter((x) => x && typeof x === "object")) as Value;
    case "keys": return a && typeof a === "object" ? Object.keys(a).sort() : undefined;
    case "values": return list(a);
    case "contains": return list(a).some((x) => JSON.stringify(x) === JSON.stringify(b));
    case "element": { const l = list(a); return l.length ? l[Number(b) % l.length] : undefined; }
    case "lookup": return a && typeof a === "object" && !Array.isArray(a) ? (a[String(b)] ?? c) : undefined;
    case "join": return list(b).join(String(a));
    case "split": return String(b).split(String(a));
    case "lower": return String(a).toLowerCase();
    case "upper": return String(a).toUpperCase();
    case "max": return Math.max(...(v as Value[]).map(Number));
    case "min": return Math.min(...(v as Value[]).map(Number));
    case "cidrsubnet": return cidrSubnet(String(a), Number(b), Number(c));
    default: return undefined;
  }
}

function cidrSubnet(cidr: string, bits: number, index: number): string | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(cidr);
  if (!m) return undefined;
  const prefix = Number(m[5]) + bits;
  if (prefix > 32) return undefined;
  const base = m.slice(1, 5).reduce((n, o) => n * 256 + Number(o), 0) + index * 2 ** (32 - prefix);
  return `${[24, 16, 8, 0].map((s) => Math.floor(base / 2 ** s) % 256).join(".")}/${prefix}`;
}
