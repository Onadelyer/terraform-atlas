/** Reads the draw.io shape bundle (js/stencils.min.js). The format is reproduced from their decoder; no third-party code is executed. */
import { inflateRawSync } from "node:zlib";

export interface Tag { name: string; attrs: Record<string, string>; kids: Tag[] }

const DRAW = new Set(["move", "line", "quad", "curve", "arc", "rect", "roundrect", "ellipse", "text", "image", "include-shape"]);
const X = new Set(["x", "x1", "x2", "x3"]), Y = new Set(["y", "y1", "y2", "y3"]);

export function readStencils(bundle: string, file: string): Tag {
  const packed = new RegExp(`${file.replace(".", "\\.")}["']?\\]?\\s*[:=]\\s*["']([^"']+)["']`).exec(bundle)?.[1];
  if (!packed) throw new Error(`The bundle has no ${file}`);
  const d = inflateRawSync(Buffer.from(packed, "base64"));
  const parts: Buffer[] = [];
  for (let i = 0, o = 20; i < 5; i++) { const n = d.readUInt32BE(4 * i); parts.push(d.subarray(o, o + n)); o += n; }
  const ops = parts[0]!, texts = parts[4]!.toString("utf8").split("\0"), at = [0, 0, 0, 0];
  let nextText = 0, px = 0, py = 0;
  const names: string[] = [], attrNames: string[] = [], root: Tag = { name: "", attrs: {}, kids: [] }, stack = [root];
  let last = new Map<string, number>();
  const op = () => ops[at[0]!++]!;
  const num = (k: 1 | 2 | 3): number => {
    let n = 0, m = 1, c: number;
    do { c = parts[k]![at[k]!++]!; n += (c & 127) * m; m *= 128; } while (c & 128);
    return n % 2 ? -(n + 1) / 2 : n / 2;
  };
  while (at[0]! < ops.length) {
    const code = op();
    if (code === 255) { stack.pop(); continue; }
    if (code >> 1 === names.length) names.push(texts[nextText++]!);
    const name = names[code >> 1]!, tag: Tag = { name, attrs: {}, kids: [] };
    stack.at(-1)!.kids.push(tag);
    if (name === "shape") { px = py = 0; last = new Map(); }
    for (let i = op(); i > 0; i--) {
      const id = op();
      if (id === attrNames.length) attrNames.push(texts[nextText++]!);
      const a = attrNames[id]!;
      if (op() === 0) tag.attrs[a] = texts[nextText++]!;
      else if (DRAW.has(name) && X.has(a)) tag.attrs[a] = String((px += num(1)) / 1000);
      else if (DRAW.has(name) && Y.has(a)) tag.attrs[a] = String((py += num(2)) / 1000);
      else { const key = `${name} ${a}`, v = (last.get(key) ?? 0) + num(3); last.set(key, v); tag.attrs[a] = String(v / 1000); }
    }
    if (!(code & 1)) stack.push(tag);
  }
  return root.kids[0]!;
}
