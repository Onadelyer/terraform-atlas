import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { highlight } from "../src/webview/highlight.ts";
import { root } from "./helpers.ts";

const kinds = (line: string) => highlight(line).filter((t) => t.kind).map((t) => `${t.kind}:${t.text}`);

test("colors distinguish names, references, strings and values", () => {
  assert.deepEqual(kinds('resource "aws_lb" "public" {'), ["word:resource", 'string:"aws_lb"', 'string:"public"']);
  assert.deepEqual(kinds("target_group_arns = [aws_lb_target_group.api[0].arn] # target"), ["key:target_group_arns", "ref:aws_lb_target_group.api[0].arn", "comment:# target"]);
  assert.deepEqual(kinds("count = var.on == true ? 2 : 0"), ["key:count", "ref:var.on", "value:true", "value:2", "value:0"]);
  assert.deepEqual(kinds("policy = jsonencode({"), ["key:policy", "call:jsonencode"]);
});

test("references inside a string are visible separately", () => {
  assert.deepEqual(kinds('Resource = "${var.bucket.arn}/*"'), ["key:Resource", 'string:"', "word:${", "ref:var.bucket.arn", "word:}", 'string:/*"']);
  assert.deepEqual(kinds('x = "a#b"'), ["key:x", 'string:"a#b"']);
});

test("highlighting does not change a single character in the examples", () => {
  const files = readdirSync(path.join(root, "examples"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tf"));
  assert.ok(files.length > 50);
  for (const f of files) for (const line of readFileSync(path.join(root, "examples", f), "utf8").split("\n")) assert.equal(highlight(line).map((t) => t.text).join(""), line);
  const slow = `x = "${"${a}".repeat(5000)}`;
  assert.equal(highlight(slow).map((t) => t.text).join(""), slow, "unclosed quotes do not hang the panel");
});
