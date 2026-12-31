import assert from "node:assert/strict";
import { test } from "node:test";
import { awsGraph } from "../src/core/aws.ts";
import { applyPlan } from "../src/core/diff.ts";
import { Session } from "../src/core/session.ts";
import { graphOf } from "./helpers.ts";

const NET = `resource "aws_vpc" "v" { cidr_block = "10.0.0.0/16" }
resource "aws_subnet" "app" {
  count      = 3
  vpc_id     = aws_vpc.v.id
  cidr_block = cidrsubnet(aws_vpc.v.cidr_block, 8, count.index)
}\n`;

test("each copy of a subnet has its own frame and its own address range", async () => {
  const g = awsGraph(await graphOf(NET));
  const zones = [...g.nodes.values()].filter((n) => n.type === "aws_subnet");
  assert.deepEqual(zones.map((n) => n.subtitle), ["10.0.0.0/24", "10.0.1.0/24", "10.0.2.0/24"]);
  assert.ok(zones.every((n) => n.parent === "aws_vpc.v" && n.count === undefined), "no frame around them when nothing is shared");
});

test("an index leads to the exact subnet: a number, count.index, element, an output", async () => {
  const g = awsGraph(await graphOf(`${NET}
locals { ids = aws_subnet.app[*].id }
resource "aws_instance" "one" { subnet_id = aws_subnet.app[2].id }
resource "aws_instance" "each" {
  count     = 4
  subnet_id = element(aws_subnet.app.*.id, count.index)
}
resource "aws_instance" "local" { subnet_id = local.ids[1] }
resource "aws_lb" "two" { subnets = [aws_subnet.app[0].id, aws_subnet.app[1].id] }`));
  const at = (id: string) => g.nodes.get(id)!;
  assert.equal(at("aws_instance.one").parent, "aws_subnet.app[2]");
  assert.deepEqual([0, 1, 2, 3].map((i) => at(`aws_instance.each[${i}]`).parent), [0, 1, 2, 0].map((i) => `aws_subnet.app[${i}]`));
  assert.equal(at("aws_instance.local").parent, "aws_subnet.app[1]");
  assert.equal(at(at("aws_lb.two").parent!).service, "Private subnets");
  assert.deepEqual([...g.nodes.values()].filter((n) => n.of).map((n) => [n.of, n.parent]), [0, 1].map((i) => ["aws_lb.two", `aws_subnet.app[${i}]`]));
});

test("for_each: copies are called by their keys, and each.key pairs them one to one", async () => {
  const g = awsGraph(await graphOf(`
locals { names = toset(["orders", "bills"]) }
resource "aws_sqs_queue" "q" { for_each = local.names }
resource "aws_lambda_function" "f" { for_each = local.names }
resource "aws_lambda_event_source_mapping" "m" {
  for_each         = local.names
  event_source_arn = aws_sqs_queue.q[each.key].arn
  function_name    = aws_lambda_function.f[each.key].arn
}`));
  assert.deepEqual([...g.nodes.values()].filter((n) => n.type === "aws_sqs_queue").map((n) => n.title).sort(), ["q bills", "q orders"]);
  assert.deepEqual(g.edges.map((e) => `${e.from} ${e.to}`).sort(), ["bills", "orders"].map((k) => `aws_sqs_queue.q["${k}"] aws_lambda_function.f["${k}"]`));
});

test("secrets, schedules and registries are separate, and rules belong to their bus", async () => {
  const g = awsGraph(await graphOf(["aws_secretsmanager_secret", "aws_scheduler_schedule", "aws_ecr_repository", "aws_cloudwatch_event_rule"]
    .map((t) => `resource "${t}" "a" {}\nresource "${t}" "b" {}`).join("\n")));
  const count = (s: string) => [...g.nodes.values()].filter((n) => n.service === s).length;
  assert.deepEqual(["Secrets Manager", "EventBridge Scheduler", "ECR", "EventBridge"].map(count), [2, 2, 2, 1]);
});

test("a plan marks only the copies it changes", async () => {
  const g = awsGraph(applyPlan(await graphOf(`resource "aws_instance" "i" { count = 3 }`), {
    resource_changes: [{ address: "aws_instance.i[2]", mode: "managed", type: "aws_instance", name: "i", change: { actions: ["create"] } }],
  }));
  assert.deepEqual([0, 1, 2].map((i) => g.nodes.get(`aws_instance.i[${i}]`)!.change), [undefined, undefined, "added"]);
});

test("similar subnets are all open or all closed", async () => {
  const code = `${NET}${["a", "b", "c", "d", "e"].map((x) => `resource "aws_instance" "${x}" {\n  count = 3\n  subnet_id = aws_subnet.app[count.index].id\n}`).join("\n")}`;
  for (const budget of [5, 8, 12, 16, 40]) {
    const scene = await new Session(await graphOf(code), budget).scene();
    assert.ok(new Set(scene.nodes.filter((n) => n.data?.type === "aws_subnet").map((n) => n.kind)).size <= 1, `budget ${budget}`);
  }
});
