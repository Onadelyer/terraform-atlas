import assert from "node:assert/strict";
import { test } from "node:test";
import { awsGraph } from "../src/core/aws.ts";
import { DEFAULT_KINDS } from "../src/core/view.ts";
import { extent } from "../src/core/layout.ts";
import { Session } from "../src/core/session.ts";
import { graphOf, shop } from "./helpers.ts";

const NET = `resource "aws_vpc" "v" { cidr_block = "10.0.0.0/16" }
resource "aws_subnet" "s" {
  count  = 2
  vpc_id = aws_vpc.v.id
}\n`;
const IDS = "aws_subnet.s[*].id";
const group = (type: string) => `resource "${type}" "g" { subnet_ids = ${IDS} }\n`;

/** How each service names its subnets. */
const SERVICES: Record<string, string> = {
  aws_lb: `subnets = ${IDS}`,
  aws_elb: `subnets = ${IDS}`,
  aws_autoscaling_group: `vpc_zone_identifier = ${IDS}`,
  aws_ecs_service: `network_configuration {\n subnets = ${IDS}\n }`,
  aws_lambda_function: `vpc_config {\n subnet_ids = ${IDS}\n }`,
  aws_eks_cluster: `vpc_config {\n subnet_ids = ${IDS}\n }`,
  aws_codebuild_project: `vpc_config {\n subnets = ${IDS}\n }`,
  aws_mwaa_environment: `network_configuration {\n subnet_ids = ${IDS}\n }`,
  aws_emrserverless_application: `network_configuration {\n subnet_ids = ${IDS}\n }`,
  aws_emr_cluster: `ec2_attributes {\n subnet_ids = ${IDS}\n }`,
  aws_msk_cluster: `broker_node_group_info {\n client_subnets = ${IDS}\n }`,
  aws_opensearch_domain: `vpc_options {\n subnet_ids = ${IDS}\n }`,
  aws_transfer_server: `endpoint_details {\n subnet_ids = ${IDS}\n }`,
  aws_vpc_endpoint: `subnet_ids = ${IDS}`,
  aws_db_proxy: `vpc_subnet_ids = ${IDS}`,
  aws_db_instance: "db_subnet_group_name = aws_db_subnet_group.g.name",
  aws_rds_cluster: "db_subnet_group_name = aws_db_subnet_group.g.name",
  aws_elasticache_replication_group: "subnet_group_name = aws_elasticache_subnet_group.g.name",
  aws_redshift_cluster: "cluster_subnet_group_name = aws_redshift_subnet_group.g.name",
  aws_neptune_cluster: "neptune_subnet_group_name = aws_neptune_subnet_group.g.name",
  aws_dms_replication_instance: "replication_subnet_group_id = aws_dms_replication_subnet_group.g.id",
};

for (const [type, code] of Object.entries(SERVICES)) test(`${type} is visible in every subnet it uses`, async () => {
  const used = /(aws_\w+_subnet_group)/.exec(code)?.[1];
  const g = awsGraph(await graphOf(`${NET}${used ? group(used) : ""}resource "${type}" "x" {\n ${code}\n}`));
  const small = [...g.nodes.values()].filter((n) => n.of === `${type}.x`);
  assert.deepEqual(small.map((n) => n.parent), ["aws_subnet.s[0]", "aws_subnet.s[1]"]);
  assert.ok(g.edges.every((e) => small.every((n) => n.id !== e.from && n.id !== e.to)), "lines belong to the full icon");
});

test("a resource in one subnet is simply inside it, and a server whose subnet is unknown is not guessed", async () => {
  const g = awsGraph(await graphOf(`${NET}resource "aws_lb" "one" { subnets = [aws_subnet.s[0].id] }
resource "aws_instance" "i" { subnet_id = var.x ? aws_subnet.s[0].id : aws_subnet.s[1].id }`));
  assert.equal(g.nodes.get("aws_lb.one")!.parent, "aws_subnet.s[0]");
  assert.ok([...g.nodes.values()].every((n) => !n.of));
});

test("small icons are not counted, and a closed network counts each resource once", async () => {
  const s = new Session(await shop(), 40), scene = await s.scene();
  const small = scene.nodes.filter((n) => n.data?.of);
  assert.equal(small.length, 8);
  assert.ok(scene.index.every((n) => !n.id.includes("@")));
  const vpc = "module.network.aws_vpc.main";
  s.apply({ type: "toggle", id: vpc, open: false });
  const closed = (await s.scene()).nodes.find((n) => n.id === vpc)!;
  assert.ok(closed.chips.every((c) => new Set(c.ids).size === c.ids.length && c.ids.every((id) => !id.includes("@"))));
});

test("small icons stay inside their subnets, whichever lines are shown", async () => {
  const s = new Session(await shop(), 40);
  for (const kinds of [DEFAULT_KINDS, ["traffic" as const], []]) {
    s.apply({ type: "kinds", kinds });
    const { nodes } = await s.scene();
    for (const n of nodes.filter((x) => x.data?.of)) {
      const a = extent(n), b = nodes.find((x) => x.id === n.parent)!.box;
      assert.ok(a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h, `${n.id} with ${kinds.join() || "no lines"}`);
    }
  }
});
