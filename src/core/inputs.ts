import { display, evaluate, type Value } from "./evaluate.ts";
import { allExprs, attr, walkExpr, type Block, type Expr, type Place, type Step } from "./hcl.ts";
import { targets, type Module, type Scope, type Target } from "./project.ts";
import { SECRET } from "./snippet.ts";

/** The value of a variable, `local` or module output mentioned in a block. */
export interface Input {
  name: string;
  value?: string;
  /** Leads to resources rather than to a plain value. */
  targets: Target[];
  /** There is no value: `unset` was never set by anyone, `unknown` becomes known only after a plan. */
  missing?: "unset" | "unknown";
  /** Where the value is set. */
  at?: Place;
}

type Ref = Extract<Expr, { k: "ref" }>;
interface Definition { expr?: Expr; scope: Scope; at?: Place }

const LIMIT = 120;
const HIDDEN = "•••";

export function inputsOf(block: Block, scope: Scope): Input[] {
  const out = new Map<string, Input>();
  for (const e of allExprs(block)) walkExpr(e, (x) => {
    if (x.k !== "ref" || !["var", "local", "module"].includes(x.root) || typeof x.steps[0] !== "string") return;
    const ref = x.root === "module" ? x : { ...x, steps: known(x.steps) };
    const name = ref.root + ref.steps.map(stepText).join("");
    if (!out.has(name)) out.set(name, { name, ...resolve(ref, scope) });
  });
  return [...out.values()];
}

/** `var.subnets[count.index]` is the variable `var.subnets`: which element it is depends on the instance. */
function known(steps: Step[]): Step[] {
  const at = steps.findIndex((s) => typeof s !== "string" && typeof s !== "number");
  return at < 0 ? steps : steps.slice(0, at);
}

function stepText(s: Step): string {
  return typeof s === "string" ? `.${s}` : typeof s === "number" ? `[${s}]` : typeof s === "symbol" ? "[*]" : "[…]";
}

function resolve(ref: Ref, scope: Scope): Omit<Input, "name"> {
  const def = definition(ref, scope), at = def?.at && { at: def.at };
  const value = evaluate(ref, scope);
  const own = def?.expr && inside(def.expr, ref.steps.slice(1));
  const whole = own?.k === "tpl" && value === undefined ? display(own, def!.scope) : undefined;
  if (value !== undefined || whole !== undefined) {
    return { value: isSecret(ref, scope) ? HIDDEN : shorten(whole ?? value!), targets: [], ...at };
  }
  const found = isDirect(ref, scope) ? targets(ref, scope) : [];
  return { targets: found, ...(!found.length && { missing: def && !def.expr ? "unset" as const : "unknown" as const }), ...at };
}

/** Functions that only repackage values and do not build new ones from them. */
const PASS = new Set(["toset", "tolist", "concat", "flatten", "compact", "distinct", "try", "coalesce", "element", "one", "merge", "lookup", "values", "sensitive", "nonsensitive"]);

/**
 * Whether a variable is the resource itself (its id, a list of ids) rather than text built from its parts.
 * A bucket name that contains a queue name does not lead to the queue.
 */
function isDirect(e: Expr, scope: Scope, seen = new Set<string>()): boolean {
  const all = (list: Expr[]) => list.every((x) => isDirect(x, scope, seen));
  switch (e.k) {
    case "lit": return true;
    case "list": return all(e.items);
    case "obj": return all(e.entries.map((x) => x.value));
    case "cond": return all([e.yes, e.no]);
    case "call": return PASS.has(e.name) && all(e.args);
    case "access": return isDirect(e.base, scope, seen);
    case "ref": {
      if (!["var", "local", "module"].includes(e.root)) return true;
      const id = `${scope.module.address}|${e.root}${e.steps.map(stepText).join("")}`;
      if (seen.has(id)) return true;
      seen.add(id);
      const def = definition(e, scope);
      return !def?.expr || isDirect(inside(def.expr, e.steps.slice(1)), def.scope, seen);
    }
    default: return false;
  }
}

/** For `var.net.subnets`, only the `subnets` field of the object matters. */
function inside(e: Expr, steps: Step[]): Expr {
  const hit = e.k === "obj" ? e.entries.find((x) => x.key.k === "lit" && x.key.v === steps[0]) : undefined;
  return hit ? inside(hit.value, steps.slice(1)) : e;
}

function shorten(v: Value): string {
  const text = typeof v === "string" && v !== "" ? v : JSON.stringify(v, (key, x: unknown) => (SECRET.test(key) && typeof x === "string" ? HIDDEN : x));
  return text.length > LIMIT ? `${text.slice(0, LIMIT)}…` : text;
}

/** The expression behind a name and the place where it is written. */
function definition(ref: Ref, { module }: Scope): Definition | undefined {
  const name = String(ref.steps[0]);
  if (ref.root === "var") {
    const given = module.assigned.get(name), at = module.origins.get(name);
    if (given) return { expr: given, scope: module.parent ? { module: module.parent, ...(module.call && { block: module.call }) } : { module }, ...(at && { at }) };
    const b = module.blocks.find((x) => x.type === "variable" && x.labels[0] === name);
    return { scope: { module }, ...(b && placed(b, "default")) };
  }
  if (ref.root === "local") {
    const b = module.blocks.find((x) => x.type === "locals" && attr(x, name));
    return b && { scope: { module }, ...placed(b, name) };
  }
  const child = module.children.get(name);
  const b = child && outputBlock(child, ref);
  return b && { scope: { module: child }, ...placed(b, "value") };
}

function outputBlock(child: Module, ref: Ref): Block | undefined {
  const name = ref.steps.slice(1).find((s) => typeof s === "string" && child.outputs.has(s));
  return child.blocks.find((x) => x.type === "output" && x.labels[0] === name);
}

function placed(b: Block, name: string): { expr?: Expr; at: Place } {
  const a = b.attrs.find((x) => x.name === name);
  return { at: { file: b.file, line: a?.line ?? b.line }, ...(a && { expr: a.expr }) };
}

/** A secret stays a secret even when it is passed on under an ordinary name. */
function isSecret(ref: Ref, scope: Scope, seen = new Set<string>()): boolean {
  if (ref.steps.some((s) => typeof s === "string" && SECRET.test(s))) return true;
  const id = `${scope.module.address}|${ref.root}${ref.steps.map(stepText).join("")}`;
  if (seen.has(id)) return false;
  seen.add(id);
  const { module } = scope, name = String(ref.steps[0]);
  const declared = ref.root === "var" ? module.blocks.find((x) => x.type === "variable" && x.labels[0] === name)
    : ref.root === "module" && module.children.has(name) ? outputBlock(module.children.get(name)!, ref) : undefined;
  if (declared && evaluate(attr(declared, "sensitive"), scope) === true) return true;
  const def = definition(ref, scope);
  let found = false;
  // A password in a sibling field of an object does not make the other fields secret.
  if (def?.expr) walkExpr(inside(def.expr, ref.steps.slice(1)), (x) => {
    if (x.k === "call" && x.name === "sensitive") found = true;
    if (!found && x.k === "ref" && x.steps.length) found = isSecret(x, def.scope, seen);
  });
  return found;
}
