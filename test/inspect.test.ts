import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeGraphs } from "../src/core/diff.ts";
import { buildGraph, type CodeBlock, type Graph } from "../src/core/graph.ts";
import { Session } from "../src/core/session.ts";
import { graphOf, project, shop } from "./helpers.ts";

const open = (g: Graph, id: string) => new Session(g, 40).inspect(id);
const input = (b: CodeBlock | undefined, name: string) => b?.inputs.find((i) => i.name === name);

test("a load balancer consists of a main block and two supporting ones", async () => {
  const { main, parts, members } = open(await shop(), "module.app.aws_lb.public");
  assert.equal(main!.snippet.lines[0], 'resource "aws_lb" "public" {');
  assert.equal(main!.snippet.lines.at(-1), "}");
  assert.equal(main!.snippet.path, "modules/app/main.tf");
  assert.deepEqual(parts.map((p) => p.id.split(".").at(-2)).sort(), ["aws_lb_listener", "aws_lb_target_group"]);
  assert.deepEqual(members, []);
});

test("merged subnets are equal, and users have no code", async () => {
  const g = await shop(), s = new Session(g, 40);
  const zone = (await s.scene()).nodes.find((n) => n.data?.service === "Public subnet")!;
  const { main, members } = s.inspect(zone.id);
  assert.equal(main, undefined);
  assert.deepEqual(members.map((m) => m.id.split(".").at(-1)), ["public_a", "public_b"]);
  assert.equal(s.inspect("module:module.app").main!.snippet.lines[0], 'module "app" {');
  assert.deepEqual(s.inspect("users"), { parts: [], members: [] });
});

test("a variable's value and the line where it is set", async () => {
  const { main } = open(await shop(), "module.app.aws_lb.public");
  const env = input(main, "var.env")!, nets = input(main, "var.public_subnets")!;
  assert.equal(env.value, "prod");
  assert.equal(env.at!.path, "main.tf");
  assert.equal(nets.value, undefined);
  assert.deepEqual(nets.links.map((l) => l.label), ["Public subnet"], "two zones are one frame on the diagram");
  const vpc = open(await shop(), "module.network.aws_vpc.main");
  assert.equal(input(vpc.main, "var.vpc_cidr")!.value, "10.0.0.0/16");
});

test("tfvars, default, local and unknown", async () => {
  const p = await project({
    "/w/main.tf": `variable "size" { default = "small" }
variable "zone" {
  default = "a"
}
variable "none" {}
locals {
  name = "x-\${var.zone}-\${random_id.r.hex}"
}
resource "random_id" "r" {}
resource "aws_instance" "i" {
  instance_type = var.size
  availability_zone = var.zone
  key_name = var.none
  tags = { Name = local.name, Id = local.missing }
}`,
    "/w/terraform.tfvars": `\nsize = "large"`,
  });
  const { main } = open(buildGraph(p), "aws_instance.i");
  assert.deepEqual([input(main, "var.size")!.value, input(main, "var.size")!.at!.path, input(main, "var.size")!.at!.line], ["large", "terraform.tfvars", 1]);
  assert.deepEqual([input(main, "var.zone")!.value, input(main, "var.zone")!.at!.line], ["a", 2]);
  assert.equal(input(main, "var.none")!.missing, "unset");
  assert.equal(input(main, "local.name")!.value, "x-a-*");
  assert.equal(input(main, "local.missing")!.missing, "unknown");
});

test("a composed name does not pretend to be a resource", async () => {
  const g = await graphOf(`resource "aws_sqs_queue" "q" {}
resource "aws_subnet" "s" {}
locals {
  name = lower("logs-\${aws_sqs_queue.q.id}")
  nets = { app = [aws_subnet.s.id], odd = [for x in aws_sqs_queue.q : x] }
}
resource "aws_instance" "i" {
  key_name = local.name
  subnet_id = local.nets.app[0]
}`);
  const { main } = open(g, "aws_instance.i");
  assert.deepEqual([input(main, "local.name")!.links, input(main, "local.name")!.missing], [[], "unknown"]);
  assert.deepEqual(input(main, "local.nets.app[0]")!.links.map((l) => l.id), ["aws_subnet.s"]);
});

test("a secret is hidden by name, by sensitive, and under another name", async () => {
  const g = await graphOf(`variable "db_password" { default = "hunter2" }
variable "plain" {
  default = "hunter3"
  sensitive = true
}
locals {
  hidden = var.plain
  conf = { user = "admin", password = "hunter4" }
}
resource "aws_db_instance" "d" {
  password = var.db_password
  username = local.hidden
  tags = local.conf
  identifier = local.conf.user
}`);
  const { main } = open(g, "aws_db_instance.d");
  assert.deepEqual(["var.db_password", "local.hidden"].map((n) => input(main, n)!.value), ["•••", "•••"]);
  assert.match(input(main, "local.conf")!.value!, /admin/);
  assert.equal(input(main, "local.conf.user")!.value, "admin", "a sibling field with a password hides nothing");
  assert.ok(!JSON.stringify(main).includes("hunter"));
});

test("a module without code shows its call", async () => {
  const g = await graphOf(`variable "n" { default = "jobs" }\nmodule "q" {\n  source = "terraform-aws-modules/sqs/aws"\n  name = var.n\n}`);
  const { main } = open(g, "module.q");
  assert.equal(main!.snippet.lines[0], 'module "q" {');
  assert.equal(input(main, "var.n")!.value, "jobs");
});

test("a removed or renamed resource shows its old code", async () => {
  const before = await graphOf(`resource "aws_sqs_queue" "gone" { name = "old" }\nresource "aws_sqs_queue" "a" { name = "a1" }`);
  const after = await graphOf(`moved {\n  from = aws_sqs_queue.a\n  to = aws_sqs_queue.b\n}\nresource "aws_sqs_queue" "b" { name = "a2" }`);
  const g = mergeGraphs(before, after);
  const gone = open(g, "aws_sqs_queue.gone").main!;
  assert.match(gone.snippet.lines[0]!, /"old"/);
  assert.equal(gone.removed, true);
  assert.match(open(g, "aws_sqs_queue.b").main!.snippet.lines[0]!, /"a2"/);
});
