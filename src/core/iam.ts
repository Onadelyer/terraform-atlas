import { follow, evaluate } from "./evaluate.ts";
import { attr, pick, type Block, type Expr, type Place } from "./hcl.ts";
import { targets, type Resource, type Scope, type Target } from "./project.ts";

/** One resource named in a policy statement. `actions` is absent when the actions cannot be read from the code. */
export interface Grant { target: Target; actions?: string[] }

/** `out`: the holder of the role calls the resource. `in`: the resource feeds the holder, as a queue feeds its reader. */
export type Use = "out" | "in" | "none";

const POLICY = /^aws_iam_(policy|policy_document)$/;
const POLICY_ATTRS = ["policy", "inline_policy.policy", "policy_arn", "policy_arns", "managed_policy_arns", "source_policy_documents", "override_policy_documents"];
/** Functions whose arguments are themselves policies. */
const PASS = new Set(["jsonencode", "try", "coalesce", "one", "concat", "compact", "flatten", "distinct", "merge", "toset", "tolist", "values"]);

/** What the policies attached through this resource allow. `Deny` allows nothing. */
export function resourceGrants(r: Resource, seen = new Set<string>()): Grant[] {
  if (seen.has(r.address)) return [];
  seen.add(r.address);
  const scope: Scope = { module: r.module, block: r.block };
  const own = r.type === "aws_iam_policy_document" ? r.block.blocks.filter((b) => b.type === "statement").flatMap((b) => statementBlock(b, scope)) : [];
  return [...own, ...POLICY_ATTRS.flatMap((a) => pick(r.block, a)).flatMap((e) => exprGrants(e, scope, seen))];
}

export function exprGrants(expr: Expr, scope: Scope, seen = new Set<string>()): Grant[] {
  const at = follow(expr, scope), e = at.expr;
  const next = (list: Expr[]) => list.flatMap((x) => exprGrants(x, at.scope, seen));
  if (e.k === "obj") {
    const field = (name: string) => e.entries.find((x) => x.key.k === "lit" && String(x.key.v).toLowerCase() === name)?.value;
    const resource = field("resource") ?? field("resources"), action = field("action") ?? field("actions");
    if (resource && (action || field("effect"))) return grant(field("effect"), action, targets(resource, at.scope), at.scope);
    return next(e.entries.map((x) => x.value));
  }
  if (e.k === "list") return next(e.items);
  if (e.k === "call" && PASS.has(e.name)) return next(e.args);
  if (e.k === "cond") {
    const test = evaluate(e.test, at.scope);
    return next([...(test === false ? [] : [e.yes]), ...(test === true ? [] : [e.no])]);
  }
  if (e.k === "tpl") { const found = jsonGrants(e.parts, at.scope); if (found) return found; }
  return targets(expr, scope).flatMap((t): Grant[] => {
    if (t.kind !== "resource" || !POLICY.test(t.resource.type)) return [{ target: t }];
    return resourceGrants(t.resource, seen).map((g) => ({ ...g, target: { ...g.target, trail: [...t.trail, ...g.target.trail] as Place[] } }));
  });
}

function statementBlock(b: Block, scope: Scope): Grant[] {
  return grant(attr(b, "effect"), attr(b, "actions"), pick(b, "resources").flatMap((e) => targets(e, scope)), scope);
}

function grant(effect: Expr | undefined, action: Expr | undefined, found: Target[], scope: Scope): Grant[] {
  if (effect && evaluate(effect, scope) === "Deny") return [];
  const at = action && follow(action, scope);
  const list = at?.expr.k === "list" ? at.expr.items.map((i) => evaluate(i, at.scope)) : at ? [evaluate(at.expr, at.scope)].flat() : [];
  const actions = list.every((a) => typeof a === "string") && list.length ? (list as string[]) : undefined;
  return found.map((target) => ({ target, ...(actions && { actions }) }));
}

const MARK = "\u0001";

/** A policy written as JSON text with `${…}` inside. `undefined` if the text is not JSON. */
function jsonGrants(parts: Expr[], scope: Scope): Grant[] | undefined {
  let text = "", quoted = false;
  for (const [i, p] of parts.entries()) {
    if (p.k !== "lit") { text += quoted ? `${MARK}${i}${MARK}` : `"${MARK}${i}${MARK}"`; continue; }
    const piece = String(p.v);
    for (let j = 0; j < piece.length; j++) { if (piece[j] === "\\") j++; else if (piece[j] === '"') quoted = !quoted; }
    text += piece;
  }
  type Statement = { Effect?: string; Action?: string | string[]; Resource?: string | string[] };
  let doc: { Statement?: Statement | Statement[] };
  // A real control character is not allowed inside a JSON string, so the marker is escaped.
  try { doc = JSON.parse(text.replaceAll(MARK, "\\u0001")) as typeof doc; } catch { return undefined; }
  if (!doc?.Statement) return undefined;
  return [doc.Statement].flat().filter((s) => s.Effect !== "Deny").flatMap((s) => {
    const used = [s.Resource ?? []].flat().flatMap((r) => [...String(r).matchAll(new RegExp(`${MARK}(\\d+)${MARK}`, "g"))].map((m) => parts[Number(m[1])]!));
    const actions = [s.Action ?? []].flat();
    return used.flatMap((e) => targets(e, scope)).map((target) => ({ target, ...(actions.length && { actions }) }));
  });
}

/** The prefix of actions by resource type. Permission for another service says nothing about this one. */
const SERVICE: [RegExp, string[]][] = [
  [/^aws_sqs_/, ["sqs"]], [/^aws_sns_/, ["sns"]], [/^aws_s3_/, ["s3"]], [/^aws_dynamodb_/, ["dynamodb"]], [/^aws_kinesis_stream$/, ["kinesis"]],
  [/^aws_kinesis_firehose_/, ["firehose"]], [/^aws_lambda_/, ["lambda"]], [/^aws_sfn_/, ["states"]], [/^aws_secretsmanager_/, ["secretsmanager"]],
  [/^aws_ssm_/, ["ssm"]], [/^aws_cloudwatch_event_/, ["events"]], [/^aws_ecr_/, ["ecr"]], [/^aws_codebuild_/, ["codebuild"]], [/^aws_codedeploy_/, ["codedeploy"]],
  [/^aws_(db|rds)_/, ["rds", "rds-data", "rds-db"]], [/^aws_glue_/, ["glue"]], [/^aws_ecs_/, ["ecs"]],
];
/** Reading settings is not working with the service: every client library asks for a queue's attributes. */
const SETTINGS = /^[\w-]+:(Describe|List|Tag|Untag|GetQueue|BatchGetProjects$|Get\w*(Policy|Policies|Acl|Configuration|Attributes|Tagging|Location|Versioning)$)/i;
const READS: [RegExp, RegExp, RegExp][] = [
  [/^aws_sqs_/, /:(ReceiveMessage|DeleteMessage)/i, /^$/],
  [/^aws_kinesis_stream$/, /:(GetRecords|GetShardIterator|SubscribeToShard)/i, /:Put/i],
  [/^aws_dynamodb_/, /:(GetRecords|GetShardIterator)/i, /:(?!GetRecords|GetShardIterator|DescribeStream|ListStreams)/i],
];
/** For these services only some actions mean that one calls the other. */
const CALLS: [RegExp, RegExp][] = [
  [/^aws_lambda_/, /:Invoke/i], [/^aws_sns_/, /:Publish/i], [/^aws_sfn_/, /:Start/i], [/^aws_codebuild_/, /:Start/i], [/^aws_codedeploy_/, /:CreateDeployment$/i],
];

export function useOf(type: string, actions: string[] | undefined): Use {
  if (!actions) return "out";
  const service = SERVICE.find(([re]) => re.test(type))?.[1];
  const own = actions.filter((a) => a === "*" || !service || service.includes(a.split(":")[0]!));
  const real = own.filter((a) => !SETTINGS.test(a));
  if (!real.length) return "none";
  if (real.some((a) => a === "*" || a.endsWith(":*"))) return "out";
  const reads = READS.find(([re]) => re.test(type));
  if (reads && real.some((a) => reads[1].test(a)) && !real.some((a) => reads[2].test(a))) return "in";
  const calls = CALLS.find(([re]) => re.test(type));
  return calls && !real.some((a) => calls[1].test(a)) ? "none" : "out";
}
