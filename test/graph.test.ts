import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGraph } from "../src/core/graph.ts";
import { edgeText, graphOf, project, shop } from "./helpers.ts";

const VPC = `resource "aws_vpc" "main" { cidr_block = "10.0.0.0/16" }\n`;
const SUBNET = `resource "aws_subnet" "app" { vpc_id = aws_vpc.main.id }\n`;

test("shop example: every resource is where an architect would draw it", async () => {
  const g = await shop();
  const parent = (id: string) => g.nodes.get(id)?.parent;
  assert.equal(parent("module.data.aws_db_instance.main"), "module.network.aws_subnet.data");
  assert.equal(parent("module.app.aws_autoscaling_group.api"), "module.network.aws_subnet.app");
  assert.equal(parent("module.network.aws_nat_gateway.main"), "module.network.aws_subnet.public_a");
  assert.equal(parent("module.app.aws_lb.public"), "tier:module.network.aws_vpc.main/public/public");
  assert.equal(parent("aws_s3_bucket.uploads"), undefined);
  assert.equal(g.nodes.get("module.network.aws_subnet.data")?.tone, "private");
  assert.equal(g.nodes.get("module.app.aws_instance.worker")?.count, 3);
  assert.deepEqual(g.nodes.get("module.app.aws_lb.public")?.open, ["port 443"]);
  assert.deepEqual(g.unplaced, []);
});

test("shop example: connections are derived from listeners, SGs, IAM and events", async () => {
  const edges = edgeText(await shop());
  for (const e of [
    "aws_internet_gateway.main traffic aws_lb.public",
    "aws_lb.public traffic aws_autoscaling_group.api",
    "aws_instance.worker access aws_db_instance.main",
    "aws_autoscaling_group.api data aws_s3_bucket.uploads",
    "aws_sqs_queue.orders event aws_lambda_function.fulfil",
    "aws_sqs_queue.orders event aws_sqs_queue.orders_dlq",
    "aws_lambda_function.fulfil data aws_dynamodb_table.receipts",
  ]) assert.ok(edges.includes(e), `missing: ${e}\n${edges.join("\n")}`);
  assert.ok(!edges.includes("aws_lambda_function.fulfil data aws_sqs_queue.orders"), "a reverse line next to an event is redundant");
});

test("v1 regression: a nested block before subnet_id does not lose the placement", async () => {
  const g = await graphOf(VPC + SUBNET + `resource "aws_instance" "web" {\n  root_block_device { volume_size = 10 }\n  subnet_id = aws_subnet.app.id\n}`);
  assert.equal(g.nodes.get("aws_instance.web")?.parent, "aws_subnet.app");
});

test("an unfinished block does not break the rest of the file", async () => {
  const g = await graphOf(VPC + `resource "aws_subnet" "broken" {\n  vpc_id = \n  cidr = aws_\n\n` + SUBNET + `resource "aws_sqs_queue" "q" {}\n`);
  assert.ok(g.nodes.has("aws_vpc.main"));
  assert.equal(g.nodes.get("aws_subnet.app")?.parent, "aws_vpc.main");
  assert.ok(g.nodes.has("aws_sqs_queue.q"));
});

test("the unknown stays unknown", async () => {
  const g = await graphOf(`variable "n" {}\nvariable "cidr" {}\nresource "aws_vpc" "main" { cidr_block = var.cidr }\nresource "aws_sqs_queue" "q" { count = var.n }`);
  assert.equal(g.nodes.get("aws_vpc.main")?.subtitle, "");
  assert.equal(g.nodes.get("aws_sqs_queue.q")?.count, "?");
});

test("count = 0 removes a resource, including inside a module", async () => {
  const g = buildGraph(await project({
    "/w/main.tf": `variable "on" { default = false }\nresource "aws_sqs_queue" "q" { count = var.on ? 1 : 0 }\nmodule "m" {\n  source = "./m"\n  count = var.on ? 1 : 0\n}`,
    "/w/m/main.tf": `resource "aws_sns_topic" "t" {}`,
  }));
  assert.equal(g.nodes.size, 0);
});

test("two calls of one module give different resources", async () => {
  const g = buildGraph(await project({
    "/w/main.tf": VPC + `module "a" {\n  source = "./m"\n  vpc = aws_vpc.main.id\n}\nmodule "b" {\n  source = "./m"\n  vpc = null\n}`,
    "/w/m/main.tf": `variable "vpc" {}\nresource "aws_subnet" "s" { vpc_id = var.vpc }`,
  }));
  assert.equal(g.nodes.get("module.a.aws_subnet.s")?.parent, "aws_vpc.main");
  assert.equal(g.nodes.get("module.b.aws_subnet.s")?.parent, undefined);
});

test("an object with subnets: exactly the given key is used", async () => {
  const g = await graphOf(VPC + `resource "aws_subnet" "x" { vpc_id = aws_vpc.main.id }\nresource "aws_subnet" "y" { vpc_id = aws_vpc.main.id }
locals { nets = { web = aws_subnet.x.id, db = aws_subnet.y.id } }
resource "aws_instance" "i" { subnet_id = local.nets.db }\nresource "aws_instance" "j" { subnet_id = local.nets["web"] }`);
  assert.equal(g.nodes.get("aws_instance.i")?.parent, "aws_subnet.y");
  assert.equal(g.nodes.get("aws_instance.j")?.parent, "aws_subnet.x");
});

test("an external VPC module without terraform init becomes a VPC with subnets", async () => {
  const g = await graphOf(`module "vpc" {\n  source = "terraform-aws-modules/vpc/aws"\n  cidr = "10.1.0.0/16"\n  private_subnets = ["10.1.1.0/24", "10.1.2.0/24"]\n}
resource "aws_instance" "i" { subnet_id = module.vpc.private_subnets[0] }\nresource "aws_lb" "l" { subnets = module.vpc.public_subnets }`);
  assert.equal(g.nodes.get("module.vpc")?.type, "aws_vpc");
  assert.equal(g.nodes.get("aws_instance.i")?.parent, "module.vpc.private_subnets");
  assert.equal(g.nodes.get("aws_lb.l")?.parent, "module.vpc.public_subnets");
  assert.match(g.notes.join(), /terraform init/);
});

test("an installed module is read from .terraform/modules", async () => {
  const g = buildGraph(await project({
    "/w/main.tf": `module "q" { source = "acme/queue/aws" }`,
    "/w/.terraform/modules/modules.json": JSON.stringify({ Modules: [{ Key: "", Dir: "." }, { Key: "q", Dir: ".terraform/modules/q" }] }),
    "/w/.terraform/modules/q/main.tf": `resource "aws_sqs_queue" "this" {}`,
  }));
  assert.equal(g.nodes.get("module.q.aws_sqs_queue.this")?.title, "q");
});

test("circular references do not cause an endless loop", async () => {
  const g = await graphOf(`locals {\n  a = local.b\n  b = local.a\n}\nresource "aws_instance" "i" { subnet_id = local.a }`);
  assert.ok(g.nodes.has("aws_instance.i"));
});

test("secrets do not reach the code in the panel", async () => {
  const g = await graphOf(`resource "aws_db_instance" "d" { password = "hunter2" }`);
  assert.ok(!JSON.stringify(g.code("aws_db_instance.d")).includes("hunter2"));
});

test("different regions become frames", async () => {
  const g = await graphOf(`provider "aws" { region = "eu-west-1" }\nprovider "aws" {\n  alias = "us"\n  region = "us-east-1"\n}\nresource "aws_s3_bucket" "a" {}\nresource "aws_s3_bucket" "b" { provider = aws.us }`);
  assert.equal(g.nodes.get("aws_s3_bucket.a")?.parent, "region:eu-west-1");
  assert.equal(g.nodes.get("aws_s3_bucket.b")?.parent, "region:us-east-1");
});

test("dynamic block: values come from for_each", async () => {
  const g = await graphOf(VPC + SUBNET + `variable "nets" { default = null }
resource "aws_security_group" "a" {}
resource "aws_security_group" "b" {
  dynamic "ingress" {
    for_each = [{ port = 5432, from = aws_security_group.a.id }]
    iterator = it
    content {
      from_port       = it.value.port
      to_port         = it.value.port
      security_groups = [it.value.from]
    }
  }
}
resource "aws_lb" "l" { subnets = [aws_subnet.app.id] }
resource "aws_lb_target_group" "t" {}
resource "aws_lb_listener" "h" {
  load_balancer_arn = aws_lb.l.arn
  default_action { target_group_arn = aws_lb_target_group.t.arn }
}
resource "aws_ecs_service" "s" {
  dynamic "network_configuration" {
    for_each = [{ subnets = [aws_subnet.app.id], security_groups = [aws_security_group.a.id] }]
    content {
      subnets         = network_configuration.value.subnets
      security_groups = network_configuration.value.security_groups
    }
  }
  dynamic "load_balancer" {
    for_each = { web = { tg = aws_lb_target_group.t.arn } }
    content { target_group_arn = load_balancer.value.tg }
  }
}
resource "aws_db_instance" "d" { vpc_security_group_ids = [aws_security_group.b.id] }`);
  assert.equal(g.nodes.get("aws_ecs_service.s")?.parent, "aws_subnet.app");
  const e = edgeText(g);
  assert.ok(e.includes("aws_lb.l traffic aws_ecs_service.s"), e.join("\n"));
  assert.deepEqual(g.edges.find((x) => x.to === "aws_db_instance.d")?.notes, ["port 5432"]);
});

test("a data source pointing to a known subnet does not create a duplicate", async () => {
  const g = await graphOf(VPC + SUBNET + `data "aws_subnet" "x" { id = aws_subnet.app.id }\ndata "aws_vpc" "unused" { default = true }
resource "aws_security_group" "sg" { vpc_id = data.aws_subnet.x.vpc_id }\nresource "aws_instance" "i" { subnet_id = data.aws_subnet.x.id }`);
  assert.equal(g.nodes.get("aws_instance.i")?.parent, "aws_subnet.app");
  assert.deepEqual([...g.nodes.keys()].filter((k) => k.startsWith("data.")), []);
});

test("someone else's VPC from data becomes an external container", async () => {
  const g = await graphOf(`data "aws_vpc" "corp" { default = true }\ndata "aws_subnets" "all" {\n  filter {\n    values = [data.aws_vpc.corp.id]\n  }\n}\nresource "aws_lb" "l" { subnets = data.aws_subnets.all.ids }`);
  assert.equal(g.nodes.get("aws_lb.l")?.parent, "data.aws_subnets.all");
  assert.equal(g.nodes.get("data.aws_subnets.all")?.parent, "data.aws_vpc.corp");
  assert.equal(g.nodes.get("data.aws_vpc.corp")?.external, true);
});

test("a DNS record in an external zone belongs to the load balancer", async () => {
  const g = await graphOf(`data "aws_route53_zone" "z" { name = "x.com" }\nresource "aws_lb" "l" {}\nresource "aws_route53_record" "r" {\n  zone_id = data.aws_route53_zone.z.id\n  alias { name = aws_lb.l.dns_name }\n}`);
  assert.deepEqual(g.nodes.get("aws_lb.l")?.details.map((d) => d.id), ["aws_route53_record.r"]);
});

test("each.key in a name does not make a resource depend on everything in for_each", async () => {
  const g = await graphOf(`resource "aws_sqs_queue" "q" {}
locals { runners = { linux = { queue = aws_sqs_queue.q.arn, os = "linux" } } }
resource "aws_lambda_function" "named" {
  for_each = local.runners
  function_name = "run-\${each.key}"
  runtime = each.value.missing
}
resource "aws_lambda_function" "uses" {
  for_each = local.runners
  environment { variables = { Q = each.value.queue } }
}`);
  assert.ok(edgeText(g).includes("aws_lambda_function.uses data aws_sqs_queue.q"));
  assert.ok(!g.edges.some((e) => e.from === "aws_lambda_function.named" && e.kind === "data"), edgeText(g).join("\n"));
});
