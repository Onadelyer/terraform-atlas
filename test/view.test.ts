import assert from "node:assert/strict";
import { test } from "node:test";
import { extent, layout, type Placed } from "../src/core/layout.ts";
import { Session } from "../src/core/session.ts";
import { buildView, initialState, reveal, Tree } from "../src/core/view.ts";
import { graphOf, shop } from "./helpers.ts";

/** 12 VPCs with 4 subnets each, 6 servers in every subnet: 288 EC2 instances. */
function big(): string {
  let s = "";
  for (let v = 0; v < 12; v++) {
    s += `resource "aws_vpc" "v${v}x" {}\n`;
    for (const n of ["web", "app", "db", "ops"]) {
      s += `resource "aws_subnet" "${n}_v${v}x" { vpc_id = aws_vpc.v${v}x.id }\n`;
      for (let i = 0; i < 6; i++) s += `resource "aws_instance" "${n}_${v}_${i}" { subnet_id = aws_subnet.${n}_v${v}x.id }\n`;
    }
  }
  return s;
}

function overlaps(p: Placed): string[] {
  const bad: string[] = [];
  const by = new Map<string, Placed["nodes"]>();
  for (const n of p.nodes) by.set(n.parent, [...(by.get(n.parent) ?? []), n]);
  for (const list of by.values()) for (const [i, a] of list.entries()) for (const b of list.slice(i + 1)) {
    const p = extent(a), q = extent(b);
    if (p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h) bad.push(`${a.id} × ${b.id}`);
  }
  const at = new Map(p.nodes.map((n) => [n.id, n]));
  for (const n of p.nodes) {
    const q = at.get(n.parent)?.box, b = extent(n);
    if (q && (b.x < q.x || b.y < q.y || b.x + b.w > q.x + q.w + 0.5 || b.y + b.h > q.y + q.h + 0.5)) bad.push(`${n.id} outside ${n.parent}`);
  }
  return bad;
}

test("a large infrastructure fits the budget, and an EC2 instance is found in one step", async () => {
  const g = await graphOf(big());
  const state = initialState(40);
  const view = buildView(g, state);
  assert.ok(view.visible <= 40, `visible ${view.visible}`);
  const target = "aws_instance.db_7_3";
  const ids = (roots: typeof view.roots): string[] => roots.flatMap((r) => [r.id, ...ids(r.children)]);
  assert.ok(!ids(view.roots).includes(target));
  const after = buildView(g, reveal(new Tree(g, "aws"), state, [target]));
  assert.ok(ids(after.roots).includes(target));
  assert.ok(after.visible <= view.visible + 12, "only one path was opened");
});

test("closing by hand is stronger than automation", async () => {
  const g = await shop();
  const vpc = "module.network.aws_vpc.main";
  const view = buildView(g, { ...initialState(), open: { [vpc]: false } });
  const node = view.roots.find((r) => r.id === vpc)!;
  assert.equal(node.kind, "closed");
  assert.ok(node.chips.some((c) => c.short === "EC2" && c.count === 3));
  assert.ok(view.edges.some((e) => e.from === vpc && e.to === "group:/messaging" || e.from === vpc && e.to === "aws_s3_bucket.uploads"), "lines were lifted to the VPC");
});

test("a long list is cut, the rest is behind a 'more' card", async () => {
  const many = Array.from({ length: 40 }, (_, i) => `resource "aws_instance" "i${i}x" { subnet_id = aws_subnet.s.id }`).join("\n");
  const g = await graphOf(`resource "aws_vpc" "v" {}\nresource "aws_subnet" "s" { vpc_id = aws_vpc.v.id }\n${many}`);
  const [vpc] = buildView(g, { ...initialState(), lens: "aws", open: {} }).roots;
  assert.equal(vpc!.children[0]!.children.at(-1)!.title, "28 more");
});

for (const lens of ["aws", "terraform"] as const) {
  test(`layout (${lens}): no overlaps and the same on repeat`, async () => {
    const g = await shop();
    const run = () => layout(buildView(g, { ...initialState(200), lens }));
    const a = await run();
    assert.deepEqual(overlaps(a), []);
    assert.ok(a.edges.length > 5 && a.edges.every((e) => e.points.length >= 2), "every line has a route");
    assert.deepEqual(await run(), a);
  });
}

test("layout of a large graph without overlaps", async () => {
  const g = await graphOf(big());
  assert.deepEqual(overlaps(await layout(buildView(g, initialState(500)))), []);
});

test("the scene survives postMessage", async () => {
  const s = new Session(await shop(), 40);
  const hint = s.apply({ type: "toggle", id: "module.network.aws_vpc.main", open: false });
  const scene = await s.scene(hint);
  assert.deepEqual(structuredClone(scene), scene);
  assert.deepEqual(JSON.parse(JSON.stringify(scene)), scene);
  assert.equal(scene.anchor, "module.network.aws_vpc.main");
});
