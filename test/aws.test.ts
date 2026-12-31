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

test("shop: every subnet is a separate frame, and shared resources go across them", async () => {
  const g = awsGraph(await shop()), at = (id: string) => g.nodes.get(id)!;
  assert.equal(find(g, "Public subnet").length, 2);
  assert.deepEqual(at("module.app.aws_lb.public").across, ["a", "b"].map((x) => `module.network.aws_subnet.public_${x}`));
  assert.equal(at("module.network.aws_nat_gateway.main").parent, "module.network.aws_subnet.public_a");
  assert.deepEqual([0, 1, 2].map((i) => at(`module.app.aws_instance.worker[${i}]`).parent), [0, 1, 0].map((i) => `module.network.aws_subnet.app[${i}]`));
  assert.deepEqual([...g.nodes.values()].filter((n) => n.across?.includes("module.network.aws_subnet.app[1]")).map((n) => n.service), ["EC2 Auto Scaling"]);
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
  assert.equal(db!.title, "c, 2 instances");
  assert.equal(find(g, "EventBridge").length, 1);
  assert.equal(g.edges.length, 2);
  assert.ok(g.edges.some((e) => e.notes.includes("nightly")), "the line remembers the rule name");
});

const farm = (n: number) => `resource "aws_vpc" "v" {}\nresource "aws_subnet" "s" { vpc_id = aws_vpc.v.id }\n` +
  Array.from({ length: n }, (_, i) => `resource "aws_instance" "srv${i}x" { subnet_id = aws_subnet.s.id }`).join("\n");

test("identical servers stay separate, and search opens the full list", async () => {
  const s = new Session(await graphOf(farm(20)), 40);
  const first = await s.scene(), servers = (x: typeof first) => x.nodes.filter((n) => n.data?.type === "aws_instance").length;
  assert.equal(servers(first), 12);
  assert.ok(first.nodes.some((n) => n.title === "8 more"));
  const hint = s.apply({ type: "reveal", ids: ["aws_instance.srv7x"] });
  assert.deepEqual(hint.focus, ["aws_instance.srv7x"]);
  assert.equal(servers(await s.scene(hint)), 20);
});

test("an added server is visible separately", async () => {
  const states = (g: AwsGraph) => [...g.nodes.values()].filter((n) => n.type === "aws_instance").map((n) => n.change ?? "same").sort();
  assert.deepEqual(states(awsGraph(mergeGraphs(await graphOf(farm(2)), await graphOf(farm(3))))), ["added", "same", "same"]);
  const counted = (n: number) => graphOf(`resource "aws_instance" "web" { count = ${n} }`);
  assert.deepEqual(states(awsGraph(mergeGraphs(await counted(2), await counted(3)))), ["added", "same", "same"]);
  assert.deepEqual(states(awsGraph(mergeGraphs(await counted(3), await counted(1)))), ["removed", "removed", "same"]);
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

