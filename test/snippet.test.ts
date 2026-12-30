import assert from "node:assert/strict";
import { test } from "node:test";
import { awsGraph } from "../src/core/aws.ts";
import { mergeGraphs } from "../src/core/diff.ts";
import type { GEdge, Graph } from "../src/core/graph.ts";
import { maskSecrets, Snippets, type Snippet } from "../src/core/snippet.ts";
import { graphOf, shop } from "./helpers.ts";

const edge = (g: Graph, from: string, to: string): GEdge => {
  const e = g.edges.find((x) => x.from.endsWith(from) && x.to.endsWith(to));
  assert.ok(e, `no connection ${from} → ${to}`);
  return e;
};
/** The highlighted lines as a person will see them. */
const lit = (s: Snippet[]) => s.map((x) => `${x.path}: ${x.hits.map((n) => x.lines[n - x.start]!.trim().replace(/\s+/g, " ")).join(" + ")}`);

test("the chain goes from the first mention of the resource to the line that creates the connection", async () => {
  const [reason] = edge(awsGraph(await shop()), "aws_autoscaling_group.api", "aws_db_instance.main").reasons;
  assert.deepEqual(lit(reason!.steps), [
    "modules/app/main.tf: value = aws_security_group.app.id",
    "main.tf: app_sg_id = module.app.security_group_id",
    "modules/data/main.tf: referenced_security_group_id = var.app_sg_id",
  ]);
  assert.equal(reason!.about, "Security groups: app → db");
  assert.ok(reason!.steps.every((s) => s.lines.length === 3), "one line before and one after");
});

test("load balancer → application: the path through the listener and the target group", async () => {
  const [reason, access] = edge(awsGraph(await shop()), "aws_lb.public", "aws_autoscaling_group.api").reasons;
  assert.deepEqual(lit(reason!.steps).map((x) => x.split(": ")[1]), [
    "load_balancer_arn = aws_lb.public.arn", "target_group_arn = aws_lb_target_group.api.arn", "target_group_arns = [aws_lb_target_group.api.arn]",
  ]);
  assert.equal(access!.note, "port 8080");
});

test("both ends in one resource become one snippet", async () => {
  const [reason] = edge(awsGraph(await shop()), "aws_sqs_queue.orders", "aws_lambda_function.fulfil").reasons;
  assert.deepEqual(reason!.steps.map((s) => s.hits.length), [2]);
});

test("the line is taken from inside a multi-line expression", async () => {
  const g = await graphOf(`resource "aws_s3_bucket" "b" {}
resource "aws_iam_role" "r" {}
resource "aws_iam_role_policy" "p" {
  role = aws_iam_role.r.id
  policy = jsonencode({
    Statement = [{
      Action   = "s3:*"
      Resource = aws_s3_bucket.b.arn
    }]
  })
}
resource "aws_lambda_function" "f" { role = aws_iam_role.r.arn }`);
  assert.deepEqual(edge(g, "function.f", "bucket.b").reasons[0]!.steps.map((s) => s.hits), [[7]]);
});

test("a derived arrow explains the rule instead of inventing a line", async () => {
  const [reason] = edge(awsGraph(await shop()), "users", "aws_internet_gateway.main").reasons;
  assert.deepEqual(reason!.steps, []);
  assert.match(reason!.about!, /no direct reference/);
});

test("references on the Terraform tab have code too", async () => {
  const g = await shop();
  assert.ok(g.refs.length > 0 && g.refs.every((e) => e.reasons.length && e.reasons.every((r) => r.steps.length)));
});

test("a removed connection shows the code from the old version", async () => {
  const code = (dlq: string) => `resource "aws_sqs_queue" "dlq" {}\nresource "aws_sqs_queue" "q" {\n${dlq}\n}`;
  const g = mergeGraphs(await graphOf(code("  redrive_policy = jsonencode({ deadLetterTargetArn = aws_sqs_queue.dlq.arn })")), await graphOf(code("")));
  const e = edge(awsGraph(g), "queue.q", "queue.dlq");
  assert.equal(e.change, "removed");
  assert.match(lit(e.reasons[0]!.steps)[0]!, /deadLetterTargetArn/);
});

test("every snippet knows the header of its block", async () => {
  const g = awsGraph(await shop());
  const [rule] = edge(g, "aws_autoscaling_group.api", "aws_db_instance.main").reasons;
  assert.deepEqual(rule!.steps.map((s) => s.header!.text), ['output "security_group_id" {', 'module "data" {', 'resource "aws_vpc_security_group_ingress_rule" "db_from_app" {']);
  // In an output the header is the previous line; in the others it is above the snippet.
  assert.deepEqual(rule!.steps.map((s) => s.header!.line >= s.start), [true, false, false]);
});

test("neighbouring blocks are not merged, because each has its own header", async () => {
  const g = await graphOf(`resource "aws_sqs_queue" "q" {}
locals { arn = aws_sqs_queue.q.arn }
resource "aws_lambda_event_source_mapping" "m" {
  event_source_arn = local.arn
  function_name = aws_lambda_function.f.arn
}
resource "aws_lambda_function" "f" {}`);
  assert.deepEqual(edge(g, "queue.q", "function.f").reasons[0]!.steps.map((s) => [s.header!.line, s.hits]), [[1, [1]], [2, [3, 4]]]);
});

test("snippets at the edges of a file do not go past its bounds", () => {
  const s = new Snippets(new Map([["/w/a.tf", "a\nb\nc\nd\ne\nf"]]), "/w");
  assert.deepEqual(s.steps([{ file: "/w/a.tf", line: 0 }, { file: "/w/a.tf", line: 5 }]).map((x) => [x.start, x.lines]), [[0, ["a", "b"]], [4, ["e", "f"]]]);
});

test("secrets are masked, while references to them remain", () => {
  assert.deepEqual(maskSecrets([
    'password = "hunter2"', "db_password = var.db_password", 'DB_SECRET = "${aws_secretsmanager_secret.x.arn}:key"', 'name = "ok"',
    'variable "api_token" {', '  default = "abc"', "}", '  default = "abc"', "private_key = <<EOF", "line", "EOF", "tail",
  ]), [
    'password = "•••"', "db_password = var.db_password", 'DB_SECRET = "${aws_secretsmanager_secret.x.arn}•••"', 'name = "ok"',
    'variable "api_token" {', '  default = "•••"', "}", '  default = "abc"', "private_key = <<EOF", "•••", "EOF", "tail",
  ]);
});
