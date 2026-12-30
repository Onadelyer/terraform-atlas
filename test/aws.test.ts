import assert from "node:assert/strict";
import { test } from "node:test";
import { awsGraph, CLOUD, USERS, type AwsGraph } from "../src/core/aws.ts";
import { mergeGraphs } from "../src/core/diff.ts";
import { Session } from "../src/core/session.ts";
import { graphOf, shop } from "./helpers.ts";

const find = (g: AwsGraph, service: string) => [...g.nodes.values()].filter((n) => n.service === service);
const has = (g: AwsGraph, from: string, kind: string, to: string) => g.edges.some((e) => e.kind === kind && e.from.endsWith(from) && e.to.endsWith(to));

test("shop: users → gateway → load balancer → application → database", async () => {
  const g = awsGraph(await shop());
  assert.ok(has(g, USERS, "traffic", "aws_internet_gateway.main"));
  assert.ok(has(g, "aws_internet_gateway.main", "traffic", "aws_lb.public"));
  assert.ok(has(g, "aws_lb.public", "traffic", "aws_autoscaling_group.api"));
  assert.ok(has(g, "aws_autoscaling_group.api", "data", "aws_db_instance.main"));
  assert.ok(has(g, "aws_autoscaling_group.api", "event", "aws_sqs_queue.orders"), "writing to a queue is an event");
  assert.ok(!has(g, "aws_lb.public", "access", "aws_instance.worker"), "the load balancer does not send requests to the worker");
});

test("shop: subnets in two zones are one frame with everything they contained", async () => {
  const g = awsGraph(await shop());
  const [zone, ...rest] = find(g, "Public subnet");
  assert.equal(rest.length, 0);
  assert.equal(zone!.count, 2);
  assert.deepEqual([...g.nodes.values()].filter((n) => n.parent === zone!.id).map((n) => n.type).sort(), ["aws_lb", "aws_nat_gateway"]);
  assert.equal(g.alias.get("module.network.aws_subnet.public_a"), zone!.id);
  assert.ok([...g.nodes.values()].every((n) => !n.change), "no changes without a comparison");
});

test("no trace of Terraform reaches the architecture", async () => {
  const g = awsGraph(await graphOf(`variable "n" {}
resource "aws_lambda_function" "this" { count = var.n }
resource "aws_ssm_parameter" "p" {}
resource "aws_made_up_setting_thing" "x" {}
resource "helm_release" "h" {}
module "bucket" { source = "terraform-aws-modules/s3-bucket/aws" }
module "key" { source = "terraform-aws-modules/kms/aws" }
module "odd" { source = "acme/strange/aws" }`));
  assert.deepEqual([...g.nodes.values()].map((n) => n.service).sort(), ["", "External module", "Lambda", "S3"]);
  const [fn] = find(g, "Lambda");
  assert.equal(fn!.title, "");
  assert.equal(fn!.count, undefined);
  assert.match(g.notes.join(), /odd.*terraform init/);
  assert.match(g.notes.join(), /Supporting resources: 4/);
});

test("the name comes from the AWS attribute, not from the address", async () => {
  const g = awsGraph(await graphOf(`variable "env" { default = "prod" }\nresource "aws_sqs_queue" "main" { name = "orders-\${var.env}" }`));
  assert.equal(find(g, "SQS")[0]!.title, "orders-prod");
});

test("an Aurora cluster is one database, EventBridge rules are one service", async () => {
  const g = awsGraph(await graphOf(`resource "aws_rds_cluster" "c" {}
resource "aws_rds_cluster_instance" "i" {\n  count = 2\n  cluster_identifier = aws_rds_cluster.c.id\n}
resource "aws_lambda_function" "a" {}\nresource "aws_lambda_function" "b" {}
resource "aws_cloudwatch_event_rule" "a" { name = "nightly" }\nresource "aws_cloudwatch_event_rule" "b" {}
resource "aws_cloudwatch_event_target" "a" {\n  rule = aws_cloudwatch_event_rule.a.name\n  arn = aws_lambda_function.a.arn\n}
resource "aws_cloudwatch_event_target" "b" {\n  rule = aws_cloudwatch_event_rule.b.name\n  arn = aws_lambda_function.b.arn\n}`));
  const [db] = find(g, "Aurora");
  assert.equal(db!.container, false);
  assert.equal(db!.count, 2);
  assert.equal(find(g, "EventBridge").length, 1);
  assert.equal(g.edges.length, 2);
  assert.ok(g.edges.some((e) => e.notes.includes("nightly")), "the line remembers the rule name");
});

const farm = (n: number) => `resource "aws_vpc" "v" {}\nresource "aws_subnet" "s" { vpc_id = aws_vpc.v.id }\n` +
  Array.from({ length: n }, (_, i) => `resource "aws_instance" "srv${i}x" { subnet_id = aws_subnet.s.id }`).join("\n");

test("identical servers become a stack, and search shows the right one", async () => {
  const s = new Session(await graphOf(farm(10)), 40);
  const first = await s.scene();
  const stack = first.nodes.find((n) => n.data?.type === "aws_instance")!;
  assert.equal(stack.data!.count, 10);
  assert.ok(first.index.some((x) => x.id === "aws_instance.srv7x"));
  const hint = s.apply({ type: "reveal", ids: ["aws_instance.srv7x"] });
  assert.deepEqual(hint.focus, ["aws_instance.srv7x"]);
  assert.ok((await s.scene(hint)).nodes.some((n) => n.id === "aws_instance.srv7x"));
});

test("an added server is visible separately from the stack", async () => {
  const g = awsGraph(mergeGraphs(await graphOf(farm(9)), await graphOf(farm(10))));
  const servers = [...g.nodes.values()].filter((n) => n.type === "aws_instance");
  assert.deepEqual(servers.map((n) => [n.count ?? 1, n.change]).sort(), [[1, "added"], [9, undefined]]);
});

test("the Terraform tab shows literal references", async () => {
  const s = new Session(await shop(), 200);
  s.apply({ type: "lens", lens: "terraform" });
  const scene = await s.scene();
  const members = scene.edges.flatMap((e) => e.members);
  assert.ok(members.every((m) => m.kind === "ref"));
  assert.ok(members.some((m) => m.from.endsWith("aws_subnet.app") && m.to.endsWith("aws_vpc.main")), "the subnet mentions the VPC");
  assert.ok(!scene.nodes.some((n) => n.id === CLOUD || n.id === USERS));
});

test("'show separately' expands a stack even beyond the budget", async () => {
  const s = new Session(await graphOf(farm(10)), 5);
  s.apply({ type: "toggle", id: "aws_subnet.s", open: true });
  const stack = (await s.scene()).nodes.find((n) => n.id.startsWith("stack:"))!;
  s.apply({ type: "reset" });
  const scene = await s.scene(s.apply({ type: "split", id: stack.id }));
  assert.equal(scene.nodes.filter((n) => n.data?.type === "aws_instance").length, 10);
});
