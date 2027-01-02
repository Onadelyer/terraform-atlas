import assert from "node:assert/strict";
import { test } from "node:test";
import { awsGraph, CLOUD, type AwsGraph } from "../src/core/aws.ts";
import { buildView, DEFAULT_KINDS, initialState } from "../src/core/view.ts";
import type { EdgeKind } from "../src/core/catalog.ts";
import { Session } from "../src/core/session.ts";
import { graphOf, shop } from "./helpers.ts";

const aws = async (code: string): Promise<AwsGraph> => awsGraph(await graphOf(code));
const lines = (g: AwsGraph): string[] => g.edges.map((e) => `${e.from} ${e.kind} ${e.to}`).sort();
const node = (g: AwsGraph, id: string) => g.nodes.get(g.alias.get(id) ?? id)!;

const lambda = (actions: string, effect = "Allow") => `
resource "aws_sqs_queue" "q" {}
resource "aws_iam_role" "r" {}
resource "aws_iam_role_policy" "p" {
  role   = aws_iam_role.r.id
  policy = jsonencode({ Statement = [{ Effect = "${effect}", Action = ${actions}, Resource = aws_sqs_queue.q.arn }] })
}
resource "aws_lambda_function" "f" { role = aws_iam_role.r.arn }`;

test("IAM: the actions decide the direction, and Deny is not a connection", async () => {
  assert.deepEqual(lines(await aws(lambda(`["sqs:SendMessage"]`))), ["aws_lambda_function.f event aws_sqs_queue.q"]);
  assert.deepEqual(lines(await aws(lambda(`["sqs:ReceiveMessage", "sqs:DeleteMessage"]`))), ["aws_sqs_queue.q event aws_lambda_function.f"]);
  assert.deepEqual(lines(await aws(lambda(`["sqs:SendMessage"]`, "Deny"))), []);
});

test("subnets: the route table decides what is public, not the name", async () => {
  const g = await aws(`
resource "aws_vpc" "v" {}
resource "aws_internet_gateway" "i" { vpc_id = aws_vpc.v.id }
resource "aws_subnet" "web" { vpc_id = aws_vpc.v.id }
resource "aws_subnet" "db" { vpc_id = aws_vpc.v.id }
resource "aws_route_table" "t" {
  vpc_id = aws_vpc.v.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.i.id
  }
}
resource "aws_route_table_association" "a" {
  subnet_id      = aws_subnet.web.id
  route_table_id = aws_route_table.t.id
}`);
  assert.equal(node(g, "aws_subnet.web").service, "Public subnet");
  assert.equal(node(g, "aws_subnet.db").service, "Private subnet");
});

const WAY_OUT = `
resource "aws_vpc" "v" {}
resource "aws_internet_gateway" "i" { vpc_id = aws_vpc.v.id }
resource "aws_subnet" "web" {
  count  = 2
  vpc_id = aws_vpc.v.id
}
resource "aws_subnet" "app" {
  count  = 2
  vpc_id = aws_vpc.v.id
}
resource "aws_subnet" "spare" { vpc_id = aws_vpc.v.id }
resource "aws_nat_gateway" "n" {
  count     = 2
  subnet_id = aws_subnet.web[count.index].id
}
resource "aws_route_table" "web" {
  route { gateway_id = aws_internet_gateway.i.id }
}
resource "aws_route_table" "app" {
  count = 2
  route { nat_gateway_id = aws_nat_gateway.n[count.index].id }
}
resource "aws_route_table_association" "web" {
  count          = 2
  subnet_id      = aws_subnet.web[count.index].id
  route_table_id = aws_route_table.web.id
}
resource "aws_route_table_association" "app" {
  count          = 2
  subnet_id      = aws_subnet.app[count.index].id
  route_table_id = aws_route_table.app[count.index].id
}
resource "aws_route_table_association" "spare" {
  subnet_id      = aws_subnet.spare.id
  route_table_id = aws_route_table.app[0].id
}`;
const OUT = ["aws_internet_gateway.i route internet", "aws_nat_gateway.n[0] route aws_internet_gateway.i", "aws_nat_gateway.n[1] route aws_internet_gateway.i"];

test("the way out: every subnet leaves through the NAT gateway of its own route table, and an empty one has no line", async () => {
  const g = await aws(`${WAY_OUT}\nresource "aws_instance" "x" {\n count = 2\n subnet_id = aws_subnet.app[count.index].id\n}`);
  assert.deepEqual(lines(g), ["aws_internet_gateway.i route internet", ...OUT.slice(1), "aws_subnet.app[0] route aws_nat_gateway.n[0]", "aws_subnet.app[1] route aws_nat_gateway.n[1]"]);
  assert.match(g.edges.find((e) => e.from === "aws_subnet.app[0]")!.reasons[0]!.steps.flatMap((s) => s.lines).join("\n"), /nat_gateway_id/);
});

test("the way out: subnets that stand together share the line, and nobody goes out of a network without resources", async () => {
  const shared = await aws(`${WAY_OUT}\nresource "aws_lambda_function" "f" { vpc_config { subnet_ids = aws_subnet.app[*].id } }`);
  assert.deepEqual(lines(shared), [...OUT, "subnets:aws_subnet.app[0] route aws_nat_gateway.n[0]", "subnets:aws_subnet.app[0] route aws_nat_gateway.n[1]"]);
  assert.deepEqual(lines(await aws(WAY_OUT)), OUT);
});

test("for: only the values that the expression takes are connected", async () => {
  const g = await aws(`
resource "aws_vpc" "v" {}
resource "aws_subnet" "a" { vpc_id = aws_vpc.v.id }
resource "aws_subnet" "b" { vpc_id = aws_vpc.v.id }
locals { nets = { app = { id = aws_subnet.a.id, other = aws_subnet.b.id } } }
resource "aws_instance" "x" { subnet_id = [for k, n in local.nets : n.id][0] }`);
  assert.equal(node(g, "aws_instance.x").parent, node(g, "aws_subnet.a").id);
});

test("a private Route 53 zone is not an entry point for users", async () => {
  const g = await aws(`
resource "aws_vpc" "v" {}
resource "aws_lb" "l" { internal = true }
resource "aws_route53_zone" "z" {
  name = "corp.local"
  vpc { vpc_id = aws_vpc.v.id }
}
resource "aws_route53_record" "r" {
  zone_id = aws_route53_zone.z.id
  alias { name = aws_lb.l.dns_name }
}`);
  assert.equal(node(g, "aws_route53_zone.z").service, "Route 53 private zone");
  assert.ok(!lines(g).some((l) => l.startsWith("users")));
});

test("an on-premises device is outside AWS Cloud", async () => {
  const g = await aws(`resource "aws_customer_gateway" "office" {}\nresource "aws_sqs_queue" "q" {}`);
  assert.equal(node(g, "aws_customer_gateway.office").parent, undefined);
  assert.equal(node(g, "aws_sqs_queue.q").parent, CLOUD);
});

test("CodeDeploy points to the service that it updates", async () => {
  const g = await aws(`
resource "aws_ecs_service" "s" {}
resource "aws_codedeploy_app" "a" {}
resource "aws_codedeploy_deployment_group" "g" {
  app_name = aws_codedeploy_app.a.name
  ecs_service { service_name = aws_ecs_service.s.name }
}`);
  assert.deepEqual(lines(g), ["aws_codedeploy_app.a event aws_ecs_service.s"]);
});

const regions = (names: string[], extra = "") => names.map((r) => `
provider "aws" {
  alias  = "${r}"
  region = "${r}"
}
resource "aws_sns_topic" "${r}" { provider = aws.${r} }
resource "aws_guardduty_detector" "${r}" { provider = aws.${r} }`).join("\n") + extra;

test("equal regions stay separate frames", async () => {
  const source = await graphOf(regions(["eu-west-1", "eu-west-2", "eu-west-3", "us-east-1"], `\nresource "aws_sqs_queue" "q" { provider = aws.us-east-1 }`));
  const frames = (g: AwsGraph) => [...g.nodes.values()].filter((n) => n.type === "region").map((n) => n.title).sort();
  assert.deepEqual(frames(awsGraph(source)), ["eu-west-1", "eu-west-2", "eu-west-3", "us-east-1"]);
});

test("a busy 'more' card states the number of its connections instead of drawing them", async () => {
  const code = Array.from({ length: 40 }, (_, i) => `
resource "aws_sns_topic" "t${i}x" {}
resource "aws_sqs_queue" "q${i}x" {}
resource "aws_sns_topic_subscription" "s${i}x" {
  topic_arn = aws_sns_topic.t${i}x.arn
  endpoint  = aws_sqs_queue.q${i}x.arn
}`).join("\n");
  const view = buildView(await aws(code), { ...initialState(), lens: "aws" });
  const more = view.roots.flatMap((r) => [r, ...r.children]).find((n) => n.id.startsWith("more:"))!;
  assert.ok(more.extra > 5);
  assert.ok(!view.edges.some((e) => e.from === more.id || e.to === more.id));
});

test("Terraform tab: mentions in both directions are one line", async () => {
  const g = await graphOf(`
resource "aws_sns_topic" "a" { display_name = aws_sqs_queue.b.name }
resource "aws_sqs_queue" "b" { policy = aws_sns_topic.a.arn }`);
  const { edges } = buildView({ ...g, edges: g.refs }, { ...initialState(), lens: "terraform" });
  assert.equal(edges.length, 1);
  assert.equal(edges[0]!.both, true);
});

test("choosing which lines to show changes the distances but not the order", async () => {
  for (const [graph, budget] of [[await shop(), 40], [await shop(), 5]] as const) {
    const s = new Session(graph, budget);
    s.apply({ type: "kinds", kinds: [...DEFAULT_KINDS] });
    const all = await s.scene();
    for (const kinds of [["traffic"], ["event"], ["data", "access"], []] as EdgeKind[][]) {
      s.apply({ type: "kinds", kinds });
      const some = await s.scene(), now = new Map(some.nodes.map((n) => [n.id, n]));
      assert.deepEqual(some.nodes.map((n) => [n.id, n.parent, n.kind]), all.nodes.map((n) => [n.id, n.parent, n.kind]));
      assert.ok(some.width <= all.width && some.height <= all.height);
      for (const a of all.nodes) for (const b of all.nodes) if (a !== b && a.parent === b.parent) {
        const p = now.get(a.id)!.box, q = now.get(b.id)!.box;
        if (a.box.x + a.box.w <= b.box.x) assert.ok(p.x + p.w <= q.x + 0.01, `${a.id} stays to the left of ${b.id}`);
        if (a.box.y + a.box.h <= b.box.y) assert.ok(p.y + p.h <= q.y + 0.01, `${a.id} stays above ${b.id}`);
      }
      for (const n of some.nodes) {
        const f = now.get(n.parent)?.box;
        if (f) assert.ok(n.box.x >= f.x && n.box.y >= f.y && n.box.x + n.box.w <= f.x + f.w && n.box.y + n.box.h <= f.y + f.h, `${n.id} stays in its frame`);
      }
      for (const e of some.edges) {
        for (const [i, p] of e.points.slice(1).entries()) assert.ok(Math.abs(p.x - e.points[i]!.x) < 1 || Math.abs(p.y - e.points[i]!.y) < 1, "lines have only right angles");
        for (const [id, p] of [[e.from, e.points[0]!], [e.to, e.points.at(-1)!]] as const) {
          const b = now.get(id)!.box;
          assert.ok(p.x >= b.x - 1 && p.x <= b.x + b.w + 1 && p.y >= b.y - 1 && p.y <= b.y + b.h + 1, "lines stay attached");
        }
      }
      assert.ok(some.edges.every((e) => e.members.every((m) => kinds.includes(m.kind))));
      const want = all.edges.filter((e) => e.members.some((m) => kinds.includes(m.kind))).map((e) => e.id);
      assert.deepEqual(some.edges.map((e) => e.id), want);
      if (budget === 40 && !kinds.length) assert.ok(some.width < all.width && some.height <= all.height, "the space of hidden lines is gone");
    }
    s.apply({ type: "kinds", kinds: all.kinds });
    assert.deepEqual(await s.scene(), all);
  }
});
