import { GAP, HEADER_H, ICON, LABEL_W, PAD, captionHeight, headerWidth, type Box, type Piece, type Point } from "./layout.ts";
import type { VEdge, VNode } from "./view.ts";

/**
 * Subnets that share resources stand side by side as columns. A shared resource is one wide box across exactly
 * the subnets it uses. Everything with connections has a row of its own, so its lines run straight to the edge.
 */
/** As high as an icon, so that lines between neighbouring frames are straight and the frames stand level. */
export const BAR_H = 60;
const COLUMN_GAP = 12, INSET = 10, CHIPS_H = 50, LANE = 12, STEP = 10;

/** Where a line leaves the grid (`y` is relative to it), and where it really starts or ends inside. */
export interface Port { edge: string; end: "from" | "to"; y: number; x: number }
export interface Grid extends Piece { ports: Port[]; spans: Map<string, Span[]> }
/** A part of a wide box, relative to it. There are several when a subnet in the middle does not use the resource. */
export interface Span { x: number; w: number }

export const isGrid = (n: Pick<VNode, "kind" | "node">): boolean => n.kind === "frame" && n.node?.type === "subnets";

/** `far`: how high the other end of each line is. It sets the order of rows and lines, so that fewer of them cross. */
export function grid(n: VNode, edges: VEdge[], far?: ReadonlyMap<string, number>): Grid {
  const columns = arrange(n.children.filter((c) => c.node?.container), n.children);
  const inside = new Map<string, string>();
  for (const c of [n, ...columns]) for (const x of [c, ...c.children]) inside.set(x.id, c.id);
  const mine = edges.filter((e) => inside.has(e.from) || inside.has(e.to));
  const linesOf = (id: string) => mine.filter((e) => e.from === id || e.to === id);
  const mean = (id: string): number => { const all = linesOf(id).flatMap((e) => far?.get(e.id) ?? []); return all.length ? all.reduce((a, b) => a + b, 0) / all.length : Infinity; };

  const out: Grid = { w: 0, h: 0, boxes: new Map(), routes: new Map(), ports: [], spans: new Map() };
  const at = new Map<string, Span>();
  for (const c of columns) {
    const w = Math.max(LABEL_W + 2 * PAD, headerWidth(c, true), c.chips.length * 58 + (c.extra ? 56 : 0));
    at.set(c.id, { x: out.w, w });
    out.w += w + COLUMN_GAP;
  }
  out.w -= COLUMN_GAP;
  let y = HEADER_H + 8;

  // A closed subnet shows what is inside, and its lines run below that.
  const closed = columns.filter((c) => c.kind === "closed" && c.chips.length);
  /** The box of an element, and the height at which its lines may be attached. */
  const seats = new Map<string, { box: Box; low: number; high: number }>();
  if (closed.length) y += CHIPS_H;
  for (const c of closed) {
    const count = linesOf(c.id).length;
    if (!count) continue;
    seats.set(c.id, { box: { ...at.get(c.id)!, y: 0, h: 0 }, low: y, high: y + count * STEP });
    y += count * STEP + GAP / 2;
  }

  const wide = n.children.filter((c) => !c.node?.container), inner = columns.flatMap((c) => (c.kind === "frame" ? c.children : []));
  const rows = [...wide, ...inner].filter((x) => linesOf(x.id).length);
  if (far) { const height = new Map(rows.map((r) => [r.id, mean(r.id)])); rows.sort((a, b) => (height.get(a.id)! - height.get(b.id)!) || 0); }
  const put = (x: VNode, box: Box) => { out.boxes.set(x.id, box); seats.set(x.id, { box, low: box.y + 6, high: box.y + box.h - 6 }); };
  const bar = (x: VNode) => {
    const used = columns.map((c) => !x.node?.across || x.node.across.includes(c.id)), parts: Span[] = [];
    for (const [i, c] of columns.entries()) {
      if (!used[i]) continue;
      const s = at.get(c.id)!, last = parts.at(-1);
      if (last && used[i - 1]) last.w = s.x + s.w - INSET - last.x; else parts.push({ x: s.x + INSET, w: s.w - 2 * INSET });
    }
    const x0 = parts[0]!.x, end = parts.at(-1)!;
    put(x, { x: x0, y, w: end.x + end.w - x0, h: BAR_H });
    out.spans.set(x.id, parts.map((p) => ({ x: p.x - x0, w: p.w })));
    y += BAR_H + GAP;
  };
  const icon = (x: VNode, left: number, top: number) => put(x, { x: left + (LABEL_W - ICON) / 2, y: top, w: ICON, h: ICON });
  for (const x of rows) {
    if (wide.includes(x)) { bar(x); continue; }
    const s = at.get(inside.get(x.id)!)!;
    icon(x, s.x + (s.w - LABEL_W) / 2, y);
    y += ICON + captionHeight(x) + GAP / 2;
  }
  for (const x of wide) if (!rows.includes(x)) bar(x);
  // Elements without lines need no row of their own.
  let deepest = y;
  for (const c of columns) {
    const s = at.get(c.id)!, list = inner.filter((x) => inside.get(x.id) === c.id && !rows.includes(x));
    const tall = Math.max(0, ...list.map(captionHeight)), fit = Math.max(1, Math.floor((s.w - PAD + GAP) / (LABEL_W + GAP)));
    for (const [i, x] of list.entries()) {
      const inRow = Math.min(fit, list.length - Math.floor(i / fit) * fit), left = s.x + (s.w - inRow * LABEL_W - (inRow - 1) * GAP) / 2;
      icon(x, left + (i % fit) * (LABEL_W + GAP), y + Math.floor(i / fit) * (ICON + tall + GAP / 2));
    }
    deepest = Math.max(deepest, y + Math.ceil(list.length / fit) * (ICON + tall + GAP / 2));
  }
  out.h = Math.max(deepest, HEADER_H + 16);
  for (const c of columns) out.boxes.set(c.id, { ...at.get(c.id)!, y: 0, h: out.h });

  // Lines between two elements of the grid turn around in the free space on its right.
  const local = mine.filter((e) => inside.has(e.from) && inside.has(e.to)), right = out.w;
  if (local.length) out.w += LANE * (local.length + 1);
  const spots = new Map<string, Point>();
  for (const [id, s] of seats) for (const side of ["left", "right"] as const) {
    const list = linesOf(id).filter((e) => (side === "left" ? e.to === id && !local.includes(e) : e.from === id || local.includes(e)));
    const height = (e: VEdge): number => { const other = local.includes(e) ? seats.get(e.from === id ? e.to : e.from)!.low : undefined; return other ?? far?.get(e.id) ?? 0; };
    if (far) list.sort((a, b) => height(a) - height(b));
    const step = Math.min(STEP, (s.high - s.low) / Math.max(1, list.length)), middle = (s.low + s.high) / 2;
    list.forEach((e, i) => spots.set(`${e.id} ${e.from === id ? "from" : "to"}`, { x: side === "left" ? s.box.x : s.box.x + s.box.w, y: middle + (i - (list.length - 1) / 2) * step }));
  }
  // A line of the whole group ends where an icon in a neighbouring frame has its middle, so that the frames stand level.
  const busy = mine.flatMap((e) => (!local.includes(e) && inside.has(e.to) && e.to !== n.id ? [spots.get(`${e.id} to`)!.y] : [])), level = HEADER_H + 8 + ICON / 2;
  for (const [i, e] of linesOf(n.id).entries()) spots.set(`${e.id} ${e.from === n.id ? "from" : "to"}`, { x: e.from === n.id ? out.w : 0, y: (busy.some((y) => Math.abs(y - level) < 2 * STEP) ? HEADER_H / 2 - 4 : level) + i * STEP });
  const reach = (e: VEdge) => Math.abs(spots.get(`${e.id} from`)!.y - spots.get(`${e.id} to`)!.y);
  for (const [i, e] of [...local].sort((a, b) => reach(a) - reach(b)).entries()) {
    const a = spots.get(`${e.id} from`)!, b = spots.get(`${e.id} to`)!, x = right + LANE * (i + 1);
    out.routes.set(e.id, [a, { x, y: a.y }, { x, y: b.y }, b]);
  }
  for (const e of mine) if (!local.includes(e)) {
    const end = inside.has(e.from) ? "from" as const : "to" as const, p = spots.get(`${e.id} ${end}`)!;
    out.ports.push({ edge: e.id, end, x: p.x, y: p.y });
  }
  return out;
}

const MANY = 7;

/** The order of columns in which shared resources use neighbouring subnets. The usual order is kept if it is as good. */
function arrange(columns: VNode[], all: VNode[]): VNode[] {
  const sets = all.flatMap((x) => (x.node?.across ? [new Set(x.node.across)] : []));
  const gaps = (list: VNode[]) => sets.reduce((s, set) => s + list.filter((c, i) => set.has(c.id) && !(i > 0 && set.has(list[i - 1]!.id))).length, 0);
  let best = columns, least = gaps(columns);
  if (least === sets.length || columns.length > MANY) return best;
  const walk = (done: VNode[], left: VNode[]) => {
    if (!left.length) { const g = gaps(done); if (g < least) [best, least] = [done, g]; return; }
    for (const c of left) walk([...done, c], left.filter((x) => x !== c));
  };
  walk([], columns);
  return best;
}
