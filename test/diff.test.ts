import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { applyPlan, mergeGraphs } from "../src/core/diff.ts";
import { fileDeps } from "../src/core/files.ts";
import { loadProject } from "../src/core/project.ts";
import { disk, graphOf, project, root } from "./helpers.ts";

const diff = async (a: string, b: string) => mergeGraphs(await graphOf(a), await graphOf(b));
const change = (g: Awaited<ReturnType<typeof diff>>, id: string) => g.nodes.get(id)?.change;

test("added, removed, modified and unchanged", async () => {
  const g = await diff(
    `resource "aws_sqs_queue" "gone" {}\nresource "aws_sqs_queue" "same" {}\nresource "aws_instance" "i" { instance_type = "t3.micro" }`,
    `resource "aws_sns_topic" "new" {}\nresource "aws_sqs_queue" "same" {}\nresource "aws_instance" "i" { instance_type = "t3.large" }`,
  );
  assert.equal(change(g, "aws_sqs_queue.gone"), "removed");
  assert.equal(change(g, "aws_sns_topic.new"), "added");
  assert.equal(change(g, "aws_sqs_queue.same"), undefined);
  assert.deepEqual(g.nodes.get("aws_instance.i")!.changes, [{ path: "instance_type", before: "t3.micro", after: "t3.large" }]);
});

test("a changed variable is visible even if the resource text is the same", async () => {
  const src = (t: string) => `variable "t" { default = "${t}" }\nresource "aws_instance" "i" { instance_type = var.t }`;
  assert.equal(change(await diff(src("a"), src("b")), "aws_instance.i"), "modified");
});

test("a changed detail marks its owner, a changed SG marks its users", async () => {
  const src = (v: string, port: number) => `resource "aws_s3_bucket" "b" {}\nresource "aws_s3_bucket_versioning" "b" {\n  bucket = aws_s3_bucket.b.id\n  versioning_configuration { status = "${v}" }\n}
resource "aws_security_group" "sg" {\n  ingress { from_port = ${port} }\n}\nresource "aws_instance" "i" { vpc_security_group_ids = [aws_security_group.sg.id] }`;
  const g = await diff(src("Enabled", 80), src("Suspended", 443));
  assert.equal(change(g, "aws_s3_bucket.b"), "modified");
  assert.equal(change(g, "aws_instance.i"), "affected");
});

test("moved means a rename", async () => {
  const g = await diff(`resource "aws_sqs_queue" "old" { name = "q" }`, `resource "aws_sqs_queue" "new" { name = "q" }\nmoved {\n  from = aws_sqs_queue.old\n  to = aws_sqs_queue.new\n}`);
  assert.equal(g.nodes.size, 1);
  assert.deepEqual(g.nodes.get("aws_sqs_queue.new")!.changes, [{ path: "address", before: "aws_sqs_queue.old", after: "aws_sqs_queue.new" }]);
});

test("a changed secret is visible without its value", async () => {
  const g = await diff(`resource "aws_db_instance" "d" { password = "aaa" }`, `resource "aws_db_instance" "d" { password = "bbb" }`);
  assert.deepEqual(g.nodes.get("aws_db_instance.d")!.changes, [{ path: "password", before: "•••", after: "•••" }]);
});

test("plan JSON is overlaid by address without indexes", async () => {
  const rc = (address: string, actions: string[]) => ({ address, mode: "managed", type: "", name: "", change: { actions, before: { password: "S3CRET" } } });
  const g = applyPlan(await graphOf(`resource "aws_instance" "i" { count = 2 }\nresource "aws_sqs_queue" "q" {}`), {
    resource_changes: [rc("aws_instance.i[0]", ["no-op"]), rc("aws_instance.i[1]", ["create"]), rc("aws_sqs_queue.q", ["delete", "create"]), rc("aws_sqs_queue.lost", ["delete"])],
  });
  assert.equal(g.nodes.get("aws_instance.i")!.change, "added");
  assert.equal(g.nodes.get("aws_sqs_queue.q")!.change, "modified");
  assert.match(g.notes.join(), /aws_sqs_queue\.lost/);
  assert.ok(!JSON.stringify([...g.nodes.values()]).includes("S3CRET"));
  assert.throws(() => applyPlan(g, {}), /resource_changes/);
});

test("file dependencies: direct, indirect and nothing extra", async () => {
  const p = await project({
    "/w/main.tf": `module "m" {\n  source = "./m"\n  x = var.x\n}`,
    "/w/vars.tf": `variable "x" { default = 1 }`,
    "/w/unrelated.tf": `resource "aws_sqs_queue" "q" {}`,
    "/w/m/a.tf": `variable "x" {}\nmodule "deep" { source = "../deep" }`,
    "/w/deep/d.tf": `resource "aws_sns_topic" "t" {}`,
  });
  const d = fileDeps(p, "/w/main.tf");
  assert.deepEqual([...d.direct.keys()].sort(), ["/w/m/a.tf", "/w/vars.tf"]);
  assert.deepEqual(d.direct.get("/w/m/a.tf"), ["module.m"]);
  assert.deepEqual([...d.indirect], ["/w/deep/d.tf"]);
});

test("all examples can be read", async () => {
  const table = await readFile(path.join(root, "examples/README.md"), "utf8");
  const listed = [...table.matchAll(/`(examples\/github\/[^`]+)`/g)].map((m) => m[1]!);
  assert.equal(listed.length, (await readdir(path.join(root, "examples/github"))).length);
  for (const dir of ["examples/shop", ...listed]) {
    const p = await loadProject(disk, path.join(root, dir));
    assert.ok(p.resources.size > 0, dir);
    for (const m of p.modules) for (const f of m.files) await assert.doesNotReject(readFile(f, "utf8"));
  }
});
