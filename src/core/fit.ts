import { extent, frameWidth, GAP, HEADER_H, PAD, type Box, type Placed, type PlacedEdge, type PlacedNode, type Point } from "./layout.ts";

type Axis = "x" | "y";
/** Something that takes a place on the axis. Its sides move together with the variables `from` and `to`. */
interface Item {
  from: number; to: number;
  /** The current sides on the axis, and the span across it. */
  low: number; high: number; start: number; end: number;
  node?: PlacedNode; edge?: string;
}
/** A straight piece of a line that runs across the axis, so that it has one position on it. */
interface Run { v: number; at: number; start: number; end: number; first: boolean; last: boolean }

const LINE_GAP = 10, LINE_NODE = 16, COLUMN_GAP = 44, PORT = 6, NEAR = 8;

/**
 * Fits the diagram to the lines that are shown. It is still the same diagram: what was to the left of, or above,
 * something else stays there, and only the distances, the sizes of frames and the bends of lines change.
 * The top left corner is fixed: things move towards it only as far as they have to.
 *
 * Every rule is "b is at least d further than a", and d is never more than the distance in the full diagram.
 * So the full diagram itself obeys all the rules, and a solution always exists.
 */
export function fit(full: Placed, shown: ReadonlySet<string>): Placed {
  if (full.edges.every((e) => shown.has(e.id))) return full;
  const edges = full.edges.filter((e) => shown.has(e.id));
  return along("x", along("y", { ...full, edges }));
}

function along(axis: Axis, all: Placed): Placed {
  const X = axis === "x", nodes = new Map(all.nodes.map((n) => [n.id, n]));
  /** A group of subnets moves as a whole, with everything in it. */
  const whole = (id: string): string => { for (let n = nodes.get(id); n; n = nodes.get(n.parent)) if (n.grid) return n.id; return id; };
  const within = new Set(all.edges.filter((e) => nodes.get(whole(e.from))!.grid && whole(e.from) === whole(e.to)).map((e) => e.id));
  const d = { ...all, nodes: all.nodes.filter((n) => whole(n.id) === n.id), edges: all.edges.filter((e) => !within.has(e.id)) };
  const size = X ? d.width : d.height;
  const side = (b: Box) => X ? { low: b.x, high: b.x + b.w, start: b.y, end: b.y + b.h } : { low: b.y, high: b.y + b.h, start: b.x, end: b.x + b.w };
  const pos = (p: Point) => X ? p.x : p.y, across = (p: Point) => X ? p.y : p.x;
  const parents = new Set(d.nodes.map((n) => n.parent));

  const was: number[] = [], rules: Rule[] = [];
  const variable = (at: number) => was.push(at) - 1;
  const rule = (a: number, b: number, gap: number) => { rules.push({ a, b, d: gap }); };
  /** The side `high` of one item stays before the side `low` of another. */
  const before = (a: Item, b: Item, gap: number) => rule(a.to, b.from, was[b.from]! - was[a.to]! - (b.low - a.high) + Math.min(b.low - a.high, gap));

  // A frame has two sides that move separately. Everything else has a fixed size.
  const items = new Map<string, Item>(), vars = new Map<string, [number, number]>();
  for (const n of d.nodes) {
    const b = side(n.box), from = variable(b.low), framed = n.kind === "frame" && !n.grid && parents.has(n.id), to = framed ? variable(b.high) : from;
    vars.set(n.id, [from, to]);
    items.set(n.id, { from, to, node: n, ...side(extent(n)) });
    if (framed) rule(from, to, Math.min(b.high - b.low, X ? frameWidth(n) : HEADER_H));
  }
  const runs = new Map<string, Run[]>(), lines: Item[] = [];
  for (const e of d.edges) {
    const list: Run[] = [];
    for (let i = 1; i < e.points.length; i++) {
      const p = e.points[i - 1]!, q = e.points[i]!;
      if (Math.abs(pos(p) - pos(q)) > 0.5) continue;
      const at = pos(p), run = { v: variable(at), at, start: Math.min(across(p), across(q)), end: Math.max(across(p), across(q)), first: i === 1, last: i === e.points.length - 1 };
      list.push(run);
      lines.push({ from: run.v, to: run.v, low: at, high: at, start: run.start, end: run.end, edge: e.id });
    }
    // A line that became straight keeps its points, so that the change can be animated.
    runs.set(e.id, list);
  }

  // Columns with a line between them stand further apart, so that the arrow can be seen.
  const path = (id: string): string[] => { const out: string[] = []; for (let n = nodes.get(id); n; n = nodes.get(n.parent)) out.push(n.id); return out; };
  const linked = new Set(d.edges.flatMap((e) => path(e.from).flatMap((a) => path(e.to).flatMap((b) => [`${a} ${b}`, `${b} ${a}`]))));

  // Neighbours in one frame keep their order even when they are far from each other.
  for (const n of d.nodes) {
    const a = items.get(n.id)!;
    for (const m of d.nodes) {
      if (m === n || m.parent !== n.parent) continue;
      const b = items.get(m.id)!;
      if (a.high <= b.low + 0.5) before(a, b, X && linked.has(`${n.id} ${m.id}`) ? COLUMN_GAP : GAP);
      else {
        // Only the captions reach past each other.
        const p = side(n.box), q = side(m.box);
        if (p.high <= q.low) before({ ...a, ...p }, { ...b, ...q }, GAP);
        else if (p.low <= q.low) rule(a.from, b.from, 0);
      }
    }
    const f = items.get(n.parent);
    if (!f) continue;
    rule(f.from, a.from, was[a.from]! - a.low + Math.min(a.low - f.low, X ? PAD : HEADER_H + 8));
    rule(a.to, f.to, a.high - was[a.to]! + Math.min(f.high - a.high, PAD));
  }
  for (const [i, l] of lines.entries()) {
    for (const m of lines.slice(i + 1)) if (l.end - l.start > 0.5 && m.end - m.start > 0.5 && m.edge !== l.edge && near(l, m)) { if (l.low <= m.low) before(l, m, LINE_GAP); else before(m, l, LINE_GAP); }
    for (const it of items.values()) {
      if (!near(l, it)) continue;
      const n = it.node!, b = side(n.box);
      if (n.grid && l.low > b.low && l.low < b.high) continue;
      if (n.kind === "frame" && l.low > b.low && l.low < b.high) {
        rule(it.from, l.from, Math.min(l.low - b.low, X ? LINE_GAP : HEADER_H));
        rule(l.from, it.to, Math.min(b.high - l.low, LINE_GAP));
        continue;
      }
      // A line may pass over the empty corner next to an icon, but never over the icon.
      const body = l.low > it.low && l.low < it.high ? { ...it, ...b } : it;
      if (l.low <= body.low) before(l, body, LINE_NODE); else if (l.low >= body.high) before(body, l, LINE_NODE);
    }
  }

  // Lines stay attached to their icons.
  const ports = new Map<string, { v: number; at: number }[]>();
  for (const e of d.edges) for (const r of runs.get(e.id)!) for (const [end, id, p] of [[r.first, e.from, e.points[0]!], [r.last, e.to, e.points.at(-1)!]] as const) {
    if (!end) continue;
    const n = nodes.get(whole(id))!, b = side(n.box), v = vars.get(n.id)!;
    if (n.grid) { rule(v[0], r.v, r.at - b.low); rule(r.v, v[0], b.low - r.at); continue; }
    rule(v[0], r.v, Math.min(r.at - b.low, PORT));
    rule(r.v, v[1], Math.min(b.high - r.at, PORT) - (v[0] === v[1] ? b.high - b.low : 0));
    if (n.kind === "card") { const key = `${id} ${across(p) > (b.start + b.end) / 2}`; ports.set(key, [...(ports.get(key) ?? []), { v: r.v, at: r.at }]); }
  }

  // Wishes: each one is fulfilled only if it does not break a rule or make the diagram larger.
  const wishes: Rule[][] = [];
  const same = (a: number, b: number, gap = 0) => wishes.push([{ a, b, d: gap }, { a: b, b: a, d: -gap }]);
  const rows = new Map<string, PlacedNode[]>();
  for (const n of d.nodes) if (vars.get(n.id)![0] === vars.get(n.id)![1]) { const key = `${n.parent} ${n.kind} ${Math.round(side(n.box).low)}`; rows.set(key, [...(rows.get(key) ?? []), n]); }
  for (const row of rows.values()) for (let i = 1; i < row.length; i++) same(vars.get(row[i - 1]!.id)![0], vars.get(row[i]!.id)![0]);
  const bends = [...runs.values()].flatMap((l) => l.slice(1).map((r, i) => [l[i]!, r] as const)).sort(([a, b], [c, e]) => Math.abs(a.at - b.at) - Math.abs(c.at - e.at));
  if (!X) for (const [a, b] of bends) same(a.v, b.v);
  for (const [key, list] of ports) {
    const n = nodes.get(key.slice(0, key.lastIndexOf(" ")))!, b = side(n.box), length = b.high - b.low, step = Math.min(LINE_GAP, length / (list.length + 1));
    list.sort((p, q) => p.at - q.at).forEach((p, i) => same(vars.get(n.id)![0], p.v, length / 2 + (i - (list.length - 1) / 2) * step));
  }

  // Contents keep their place inside a frame, for example in the middle, if there is room for that.
  const keeps: Rule[][] = d.nodes.filter((n) => vars.has(n.parent)).map((n) => {
    const a = vars.get(n.parent)![0], b = vars.get(n.id)![0], gap = was[b]! - was[a]!;
    return [{ a, b, d: gap }, { a: b, b: a, d: -gap }];
  });

  const least = [...items.values(), ...lines].map((i) => ({ v: i.from, d: was[i.from]! - i.low + Math.min(i.low, PAD) }));
  const ends = [...items.values(), ...lines].map((i) => ({ v: i.to, d: i.high - was[i.to]! + Math.min(size - i.high, PAD) }));
  const { at, total } = solve(was, rules, wishes, keeps, least, ends, size, d.nodes.filter((n) => vars.get(n.id)![0] !== vars.get(n.id)![1]).sort((a, b) => b.depth - a.depth).map((n) => vars.get(n.id)!));

  const moved = new Map<string, PlacedNode>(d.nodes.map((n) => {
    const [a, b] = vars.get(n.id)!, low = at[a]!, box = X ? { ...n.box, x: low, ...(a !== b && { w: at[b]! - low }) } : { ...n.box, y: low, ...(a !== b && { h: at[b]! - low }) };
    return [n.id, { ...n, box }];
  }));
  for (const n of all.nodes) if (!moved.has(n.id)) {
    const at = whole(n.id), by = moved.get(at)!.box[axis] - nodes.get(at)!.box[axis];
    moved.set(n.id, { ...n, box: { ...n.box, [axis]: n.box[axis] + by } });
  }
  return { ...d, ...(X ? { width: total } : { height: total }), nodes: all.nodes.map((n) => moved.get(n.id)!), edges: all.edges.map((e) => within.has(e.id) ? { ...e, points: e.points.map((p) => ({ ...p, [axis]: p[axis] + moved.get(e.from)!.box[axis] - nodes.get(e.from)!.box[axis] })) } : ({ ...e, points: reroute(e, axis, runs.get(e.id)!.map((r) => at[r.v]!), nodes, moved) })) };
}

const near = (a: Item, b: Item) => a.start < b.end + NEAR && b.start < a.end + NEAR;

/** Points take the new positions of the straight pieces, and the ends of a line stay on the sides of its nodes. */
function reroute(e: PlacedEdge, axis: Axis, at: number[], old: Map<string, PlacedNode>, now: Map<string, PlacedNode>): Point[] {
  const out = e.points.map((p) => ({ ...p })), len = axis === "x" ? "w" : "h";
  let k = 0;
  const set = new Set<number>();
  for (let i = 1; i < out.length; i++) if (Math.abs(e.points[i - 1]![axis] - e.points[i]![axis]) <= 0.5) {
    out[i - 1]![axis] = out[i]![axis] = at[k++]!;
    set.add(i - 1).add(i);
  }
  for (const [i, id] of [[0, e.from], [out.length - 1, e.to]] as const) if (!set.has(i)) {
    const a = old.get(id)!.box, b = now.get(id)!.box, p = e.points[i]![axis];
    out[i]![axis] = Math.abs(p - a[axis]) < Math.abs(p - a[axis] - a[len]) ? p - a[axis] + b[axis] : p - a[axis] - a[len] + b[axis] + b[len];
  }
  return out;
}

interface Rule { a: number; b: number; d: number }

/** The smallest diagram that obeys the rules, with everything as close to its old position as possible. */
function solve(was: number[], rules: Rule[], wishes: Rule[][], keeps: Rule[][], least: { v: number; d: number }[], ends: { v: number; d: number }[], size: number, frames: [number, number][]): { at: number[]; total: number } {
  const next: Rule[][] = was.map(() => []), prev: Rule[][] = was.map(() => []);
  const add = (r: Rule) => { next[r.a]!.push(r); prev[r.b]!.push(r); };
  const drop = (r: Rule) => { next[r.a]!.splice(next[r.a]!.indexOf(r), 1); prev[r.b]!.splice(prev[r.b]!.indexOf(r), 1); };
  const limit = was.map(() => size);
  for (const e of ends) limit[e.v] = Math.min(limit[e.v]!, size - e.d);

  /** Pushes everything after the given variables as far as the rules need. False: there is no room. */
  const push = (low: number[], queue: number[]): boolean => {
    for (let v = queue.pop(); v !== undefined; v = queue.pop()) for (const r of next[v]!) {
      const x = low[v]! + r.d;
      if (x <= low[r.b]! + 1e-6) continue;
      if (x > limit[r.b]! + 0.01) return false;
      low[r.b] = x;
      queue.push(r.b);
    }
    return true;
  };
  let low = was.map(() => 0);
  for (const s of least) low[s.v] = Math.max(low[s.v]!, s.d);
  rules.forEach(add);
  if (!push(low, was.map((_, i) => i))) return { at: was, total: size };
  const grant = (list: Rule[][]) => {
    for (const w of list) {
      const trial = [...low];
      w.forEach(add);
      if (push(trial, w.map((r) => r.a))) low = trial; else w.forEach(drop);
    }
  };
  grant(wishes);

  const total = Math.max(...ends.map((e) => low[e.v]! + e.d));
  const furthest = () => {
    const high = was.map(() => total);
    for (const e of ends) high[e.v] = Math.min(high[e.v]!, total - e.d);
    const queue = was.map((_, i) => i);
    for (let v = queue.pop(); v !== undefined; v = queue.pop()) for (const r of prev[v]!) {
      const x = high[v]! - r.d;
      if (x < high[r.a]! - 1e-6) { high[r.a] = x; queue.push(r.a); }
    }
    return high;
  };
  // From here on the size is decided.
  limit.splice(0, limit.length, ...furthest());
  grant(keeps);
  const high = furthest();
  // Everything stays where it was, unless there is no room for it any more or a neighbour pushes it.
  const at = low.map((x, i) => Math.max(x, Math.min(was[i]!, high[i]!)));
  limit.splice(0, limit.length, ...high);
  if (!push(at, was.map((_, i) => i))) at.splice(0, at.length, ...low);
  // The right and bottom sides of frames follow their contents.
  for (const [, b] of frames) at[b] = Math.max(0, ...prev[b]!.map((r) => at[r.a]! + r.d));
  return { at, total };
}
