import assert from "node:assert/strict";
import { test } from "node:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { awsGraph } from "../src/core/aws.ts";
import { DEFAULT_KINDS } from "../src/core/view.ts";
import { buildGraph } from "../src/core/graph.ts";
import { extent, type Box } from "../src/core/layout.ts";
import { loadProject } from "../src/core/project.ts";
import { Session, type Scene } from "../src/core/session.ts";
import { disk, graphOf, root, shop } from "./helpers.ts";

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

for (const [type, code] of Object.entries(SERVICES)) test(`${type} goes across every subnet it uses`, async () => {
  const used = /(aws_\w+_subnet_group)/.exec(code)?.[1];
  const g = awsGraph(await graphOf(`${NET}${used ? group(used) : ""}resource "${type}" "x" {\n ${code}\n}`));
  assert.deepEqual(g.nodes.get(`${type}.x`)!.across, ["aws_subnet.s[0]", "aws_subnet.s[1]"]);
});

test("a resource in one subnet is simply inside it, and a server whose subnet is unknown is not guessed", async () => {
  const g = awsGraph(await graphOf(`${NET}resource "aws_lb" "one" { subnets = [aws_subnet.s[0].id] }
resource "aws_instance" "i" { subnet_id = var.x ? aws_subnet.s[0].id : aws_subnet.s[1].id }`));
  assert.equal(g.nodes.get("aws_lb.one")!.parent, "aws_subnet.s[0]");
  assert.ok([...g.nodes.values()].every((n) => !n.across));
});

const touches = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Every wide box covers its subnets and no others, nothing overlaps, and lines run into the right boxes without crossing icons. */
function check({ nodes, edges }: Scene): void {
  const at = new Map(nodes.map((n) => [n.id, n])), icons = nodes.filter((n) => n.kind === "card" || n.kind === "more");
  for (const n of nodes.filter((x) => x.spans)) for (const c of nodes.filter((x) => x.column && x.parent === n.parent)) {
    const covered = n.spans!.some((s) => touches({ ...n.box, x: n.box.x + s.x, w: s.w }, c.box));
    assert.equal(covered, n.data!.across!.includes(c.id), `${n.id} and ${c.id}`);
  }
  for (const [i, a] of icons.entries()) for (const b of icons.slice(i + 1)) assert.ok(!touches(extent(a), extent(b)), `${a.id} × ${b.id}`);
  for (const n of nodes) {
    const f = at.get(n.parent), b = extent(n);
    if (f) assert.ok(b.x >= f.box.x - 1 && b.y >= f.box.y - 1 && b.x + b.w <= f.box.x + f.box.w + 1 && b.y + b.h <= f.box.y + f.box.h + 1, `${n.id} is inside ${f.id}`);
    if (f?.grid) continue;
    for (const m of nodes) if (m.id > n.id && m.parent === n.parent) assert.ok(!touches(b, extent(m)), `${n.id} × ${m.id}`);
  }
  for (const e of edges) {
    const [p, q] = [e.points[0]!, e.points.at(-1)!];
    for (const [point, id] of [[p, e.from], [q, e.to]] as const) {
      const b = at.get(id)!.box;
      assert.ok([b.x, b.x + b.w].some((x) => Math.abs(x - point.x) < 1) && point.y >= b.y - 1 && point.y <= b.y + b.h + 1, `${e.id} is attached to ${id}`);
    }
    for (const [i, b] of e.points.slice(1).entries()) {
      const a = e.points[i]!, line = { x: Math.min(a.x, b.x) + 1, y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x) - 2, h: Math.abs(a.y - b.y) };
      for (const n of icons) if (n.id !== e.from && n.id !== e.to) assert.ok(!touches(line, n.box), `${e.id} runs over ${n.id}`);
    }
  }
}

test("shop: wide boxes and lines are in place, whichever lines are shown", async () => {
  const s = new Session(await shop(), 40);
  assert.equal((await s.scene()).nodes.filter((n) => n.spans).length, 4);
  for (const kinds of [DEFAULT_KINDS, ["traffic" as const], ["data" as const, "event" as const], []]) {
    s.apply({ type: "kinds", kinds });
    check(await s.scene());
  }
});

test("a subnet in the middle that is not used is not covered, or the subnets change places", async () => {
  const lb = (name: string, ...i: number[]) => `resource "aws_lb" "${name}" { subnets = [${i.map((x) => `aws_subnet.s[${x}].id`).join()}] }\n`;
  const net = NET.replace("count  = 2", "count  = 3");
  const one = await new Session(await graphOf(net + lb("a", 0, 2)), 40).scene();
  check(one);
  assert.equal(one.nodes.find((n) => n.id === "aws_lb.a")!.spans!.length, 1);
  const all = await new Session(await graphOf(net + lb("a", 0, 1) + lb("b", 1, 2) + lb("c", 0, 2)), 40).scene();
  check(all);
  assert.deepEqual(all.nodes.flatMap((n) => n.spans?.length ?? []).sort(), [1, 1, 2]);
});

test("subnets without resources are equal slim rows below the others", async () => {
  const net = NET.replace("count  = 2", "count  = 5"), { nodes } = await new Session(await graphOf(`${net}resource "aws_instance" "i" { subnet_id = aws_subnet.s[1].id }`), 40).scene();
  const used = nodes.find((n) => n.id === "aws_subnet.s[1]")!, empty = nodes.filter((n) => n.empty);
  assert.equal(empty.length, 4);
  assert.equal(new Set(empty.map((n) => `${n.box.w} ${n.box.h}`)).size, 1);
  assert.ok(empty.every((n) => n.box.h < 30 && n.box.y >= used.box.y + used.box.h));
});

test("a subnet is not empty when a shared resource covers it", async () => {
  const { nodes } = await new Session(await graphOf(`${NET}resource "aws_lb" "l" { subnets = ${IDS} }`), 40).scene();
  assert.ok(nodes.every((n) => !n.empty));
});

test("a subnet with shared resources can be closed", async () => {
  const s = new Session(await shop(), 40), id = "module.network.aws_subnet.app[0]";
  s.apply({ type: "toggle", id, open: false });
  const scene = await s.scene();
  check(scene);
  assert.ok(scene.nodes.find((n) => n.id === id)!.chips.some((c) => c.label === "EC2" && c.count === 2));
});

for (const dir of (await readdir(path.join(root, "examples/github"))).sort()) test(`example ${dir}: wide boxes and lines are in place`, async () => {
  const found = [...(await readFile(path.join(root, "examples/README.md"), "utf8")).matchAll(/`(examples\/github\/[^`]+)`/g)].map((m) => m[1]!).find((p) => p.split("/")[2] === dir);
  if (!found) return;
  const s = new Session(buildGraph(await loadProject(disk, path.join(root, found))), 40);
  check(await s.scene());
  s.apply({ type: "kinds", kinds: ["traffic"] });
  check(await s.scene());
});
