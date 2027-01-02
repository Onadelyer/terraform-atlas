import ElkModule, { type ElkExtendedEdge, type ElkNode, type LayoutOptions } from "elkjs/lib/elk.bundled.js";
import { CLOUD, INTERNET, USERS } from "./aws.ts";
import { grid, isGrid, type Grid, type Span } from "./grid.ts";
import type { View, VEdge, VNode } from "./view.ts";

export interface Box { x: number; y: number; w: number; h: number }
export interface Point { x: number; y: number }
export interface PlacedNode extends Omit<VNode, "children"> { box: Box; depth: number; parent: string;
  /** The height of the caption below an icon. */
  caption?: number;
  /** A subnet or network with nothing in it: one slim row. */
  empty?: true;
  /** The parts of a wide box, relative to it. */
  spans?: Span[];
  /** The place around subnets with common resources. Everything inside keeps its position in it. */
  grid?: true;
  /** A subnet that stands in such a place, below the lines and the wide boxes. */
  column?: true }
export interface PlacedEdge extends VEdge { points: Point[] }
export interface Placed { nodes: PlacedNode[]; edges: PlacedEdge[]; width: number; height: number }

/** An icon with a caption below it, as in draw.io. The node's frame is the icon itself, so lines attach to it. */
export const ICON = 60, LABEL_W = 124;
const LABEL_H = 52;
export const HEADER_H = 34, PAD = 20, GAP = 20;
const CLOSED_W = 216, CLOSED_H = 84, EMPTY_H = 27, EMPTY_TAG = 44, ROW_GAP = 8;

// A CommonJS module arrives differently in Node and in an esbuild bundle.
const Elk = ((ElkModule as unknown as { default?: typeof ElkModule }).default ?? ElkModule) as typeof ElkModule;
const elk = new Elk();

const ROOT_OPTIONS: LayoutOptions = {
  "elk.algorithm": "layered",
  "elk.direction": "RIGHT",
  "elk.hierarchyHandling": "INCLUDE_CHILDREN",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.json.edgeCoords": "ROOT",
  // view.ts sets the order of elements, so the same input gives the same picture.
  "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
  "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
  "elk.padding": "[top=0,left=0,bottom=0,right=0]",
  "elk.spacing.nodeNode": String(GAP),
  "elk.spacing.edgeNode": "14",
  "elk.spacing.edgeEdge": "10",
  "elk.spacing.componentComponent": "32",
  "elk.spacing.labelNode": "2",
  "elk.layered.spacing.nodeNodeBetweenLayers": "44",
  "elk.layered.spacing.edgeNodeBetweenLayers": "16",
  "elk.layered.spacing.edgeEdgeBetweenLayers": "10",
};
/** `foot`: what stands at the bottom of the frame, below everything that has lines. */
const FRAME_OPTIONS = (n: VNode, foot?: Piece, side = PAD): LayoutOptions => ({
  "elk.padding": `[top=${HEADER_H + 8},left=${side},bottom=${PAD + (foot ? foot.h + GAP : 0)},right=${side}]`,
  "elk.nodeSize.constraints": "MINIMUM_SIZE",
  "elk.nodeSize.minimum": `(${Math.max(frameWidth(n), (foot?.w ?? 0) + 2 * PAD)},${HEADER_H + ICON})`,
});
/** The least width of a frame. */
export const frameWidth = (n: Pick<VNode, "node" | "title" | "kind" | "chips">): number => Math.max(LABEL_W + 2 * PAD, headerWidth(n));
const HEADER_MAX = 420;
/** The title of a frame must be readable: two subnets that differ only in the last word must not look the same. */
export function headerWidth({ node, title, kind, chips }: Pick<VNode, "node" | "title" | "kind" | "chips">, shared = false): number {
  const name = 66 + [node?.service, title].filter(Boolean).join(": ").length * 6.6 + (node?.count === undefined ? 0 : 26), small = node?.subtitle?.length ?? 0;
  // The address of a subnet stands under its name, so that several subnets fit side by side.
  const below = /subnet$|^tier$/.test(node?.type ?? "") && (shared || kind !== "closed" || chips.length > 0);
  return Math.min(HEADER_MAX, below ? Math.max(name, 44 + small * 5.8) : name + (small ? small * 5.8 + 6 : 0));
}
/** Space for a caption: ELK will let neither neighbours nor lines into it. */
const caption = (n: VNode) => ({ labels: [{ text: " ", width: LABEL_W, height: captionHeight(n) - 2 }], layoutOptions: { "elk.nodeLabels.placement": "[H_CENTER, V_BOTTOM, OUTSIDE]" } });

/** How many lines a text takes in a caption. Words break where main.ts lets them. */
function linesOf(text: string, chars: number): number {
  let lines = text ? 1 : 0, used = 0;
  for (const word of text.split(/(?<=[ _\-./])/)) {
    if (used && used + word.trimEnd().length > chars) { lines++; used = 0; }
    used += word.length;
    while (used > chars) { lines++; used -= chars; }
  }
  return Math.min(2, lines);
}
/** A short caption leaves no empty space below it. */
export function captionHeight({ node, title }: Pick<VNode, "node" | "title">): number {
  return Math.min(LABEL_H, 6 + 15 * Math.max(1, linesOf(node?.service || title, 18)) + 14 * linesOf(node?.service ? title : "", 19));
}
/** Nothing in the code works in this subnet or network. */
const isEmpty = (n: Pick<VNode, "kind" | "chips">): boolean => n.kind === "closed" && !n.chips.length;

/** A finished piece of the diagram. Coordinates are relative to its top left corner. */
export interface Piece { w: number; h: number; boxes: Map<string, Box>; routes: Map<string, Point[]> }

/**
 * ELK lays out only what is connected. An element whose connections never leave it is computed separately
 * and stands below, in even rows: first the flow, then everything else.
 */
export async function layout(source: View): Promise<Placed> {
  // Requests come from the left, so the internet is on the left too: a way out is laid out backwards.
  const turned = new Set(source.edges.filter((e) => e.kind === "route").map((e) => e.id));
  const placed = await arrangeAll({ ...source, edges: source.edges.map((e) => (turned.has(e.id) ? { ...e, from: e.to, to: e.from } : e)) });
  return { ...placed, edges: placed.edges.map((e) => (turned.has(e.id) ? { ...e, from: e.to, to: e.from, points: [...e.points].reverse() } : e)) };
}

async function arrangeAll(view: View): Promise<Placed> {
  const byId = new Map<string, VNode>(), parents = new Map<string, string>();
  const walk = (n: VNode, parent: string) => { byId.set(n.id, n); parents.set(n.id, parent); for (const c of n.children) walk(c, n.id); };
  for (const r of view.roots) walk(r, "");
  const path = (id: string): string[] => { const out: string[] = []; for (let at: string | undefined = id; at; at = parents.get(at)) out.push(at); return out; };

  const tied = new Set<string>();
  const shared = view.edges.map((e) => {
    const a = path(e.from), b = path(e.to), inB = new Set(b), inA = new Set(a);
    for (const id of a) if (!inB.has(id)) tied.add(id);
    for (const id of b) if (!inA.has(id)) tied.add(id);
    return a.filter((id) => inB.has(id));
  });
  /** A connection is computed in the nearest self-contained container that holds both of its ends. */
  const scopes = new Map<string, VEdge[]>();
  const inGrid = (i: number) => shared[i]!.some((id) => isGrid(byId.get(id)!));
  for (const [i, e] of view.edges.entries()) {
    if (inGrid(i)) continue;
    const scope = shared[i]!.find((id) => !tied.has(id)) ?? "";
    scopes.set(scope, [...(scopes.get(scope) ?? []), e]);
  }

  const packs = new Map<string, Piece>(), spans = new Map<string, Span[]>();
  /** How high the other ends of lines are in the first version of the layout. */
  let far: Map<string, number> | undefined;
  const gridOf = (n: VNode): Grid => { const g = grid(n, view.edges, far); g.boxes.set(n.id, { x: 0, y: 0, w: g.w, h: g.h }); for (const [id, s] of g.spans) spans.set(id, s); return g; };
  /** What stands at the bottom of each frame, and how wide the frames are in the first version of the layout. */
  const feet = new Map<string, Piece>(), widths = new Map<string, number>();
  const footOf = async (id: string, list: VNode[]): Promise<Piece | undefined> => {
    const loose = list.filter((c) => !tied.has(c.id));
    if (!loose.length) { feet.delete(id); return undefined; }
    const foot = await shelves(loose, single, widths.get(id));
    feet.set(id, foot);
    return foot;
  };
  const children = async (list: VNode[]): Promise<ElkNode[]> => Promise.all(list.filter((c) => tied.has(c.id)).map(async (n): Promise<ElkNode> => {
      if (isGrid(n)) {
        const g = gridOf(n);
        packs.set(n.id, g);
        return { id: n.id, width: g.w, height: g.h, layoutOptions: { "elk.portConstraints": "FIXED_POS" },
          ports: g.ports.map((p) => ({ id: `${p.edge} ${p.end}`, x: p.end === "to" ? 0 : g.w, y: p.y, width: 0, height: 0, layoutOptions: { "elk.port.side": p.end === "to" ? "WEST" : "EAST" } })) };
      }
      const joined = n.children.filter((c) => tied.has(c.id));
      if (n.kind === "frame" && !joined.length) { const p = await single(n); packs.set(n.id, p); return { id: n.id, width: p.w, height: p.h }; }
      // Icons that are not connected with each other are one column, and it stands in the middle of the frame.
      const own = new Set(joined.map((c) => c.id)), column = joined.every((c) => c.kind === "card") && !view.edges.some((e) => own.has(e.from) && own.has(e.to));
      const side = column ? (frameWidth(n) - LABEL_W) / 2 : PAD;
      if (n.kind === "frame") return { id: n.id, children: await children(n.children), layoutOptions: FRAME_OPTIONS(n, await footOf(n.id, n.children), side) };
      if (n.kind === "closed") return { id: n.id, ...size(n) };
      const label = caption(n), first = n.id === USERS || n.id === INTERNET;
      return { id: n.id, ...size(n), ...label, ...(first && { layoutOptions: { ...label.layoutOptions, "elk.layered.layering.layerConstraint": "FIRST" } }) };
    }));

  /** One self-contained element together with everything inside it. */
  const single = async (n: VNode): Promise<Piece> => {
    if (n.kind === "closed") { const { width: w, height: h } = size(n); return { w, h, boxes: new Map([[n.id, { x: 0, y: 0, w, h }]]), routes: new Map() }; }
    if (isGrid(n)) return gridOf(n);
    if (n.kind !== "frame") return { w: LABEL_W, h: ICON + captionHeight(n), boxes: new Map([[n.id, { x: (LABEL_W - ICON) / 2, y: 0, w: ICON, h: ICON }]]), routes: new Map() };
    const inner = await arrange(n.id, n.children);
    const w = Math.max(inner.w + 2 * PAD, LABEL_W + 2 * PAD, headerWidth(n)), h = inner.h + HEADER_H + 8 + PAD;
    const out: Piece = { w, h, boxes: new Map([[n.id, { x: 0, y: 0, w, h }]]), routes: new Map() };
    paste(out, inner, n.children.some((c) => c.kind === "closed" || c.kind === "frame") ? PAD : (w - inner.w) / 2, HEADER_H + 8);
    return out;
  };

  const arrange = async (scope: string, list: VNode[]): Promise<Piece> => {
    // Offices and other networks outside the cloud stand in a column next to it, where traffic comes from.
    const outside = list.some((c) => c.id === CLOUD) ? list.filter((c) => c.id !== CLOUD && !tied.has(c.id)) : [];
    if (outside.length) {
      const column = stack(await Promise.all(outside.map(single))), body = await arrange(scope, list.filter((c) => !outside.includes(c)));
      const out: Piece = { w: column.w + 2 * GAP + body.w, h: Math.max(column.h, body.h), boxes: new Map(), routes: new Map() };
      paste(out, column, 0, Math.max(0, (body.h - column.h) / 2));
      paste(out, body, column.w + 2 * GAP, 0);
      return out;
    }
    if (!list.some((c) => tied.has(c.id))) return shelves(list, single);
    const inside = (id: string) => path(id).some((x) => isGrid(byId.get(x)!));
    const mine = scopes.get(scope) ?? [], edges: ElkExtendedEdge[] = mine.map((e) => ({ id: e.id, sources: [inside(e.from) ? `${e.id} from` : e.from], targets: [inside(e.to) ? `${e.id} to` : e.to] }));
    const once = async () => {
      const out = read(await elk.layout({ id: "root", children: await children(list), edges: structuredClone(edges), layoutOptions: ROOT_OPTIONS }));
      const foot = await footOf(scope, list);
      if (foot) { paste(out, foot, 0, out.h + GAP); out.w = Math.max(out.w, foot.w); out.h += GAP + foot.h; }
      return out;
    };
    let plain = await once();
    // Now that the width is known, what stands at the bottom can use all of it.
    const feetNow = [...feet.keys()].filter((id) => id === scope || plain.boxes.has(id));
    for (const id of feetNow) widths.set(id, id === scope ? plain.w : plain.boxes.get(id)!.w - 2 * PAD);
    if (feetNow.length) plain = await once();
    if (!mine.some((e) => inside(e.from) || inside(e.to))) return plain;
    // Now that it is known where the lines go, the rows can be put into a better order.
    const before = far, first = new Map(spans);
    far = new Map(mine.flatMap((e): [string, number][] => { const r = plain.routes.get(e.id); return r?.length ? [[e.id, (inside(e.from) ? r.at(-1)! : r[0]!).y]] : []; }));
    const sorted = await once();
    far = before;
    if (crossings(sorted) <= crossings(plain)) return sorted;
    for (const [id, s] of first) spans.set(id, s);
    return plain;
  };

  const read = (result: ElkNode): Piece => {
    const out: Piece = { w: result.width ?? 0, h: result.height ?? 0, boxes: new Map(), routes: new Map() };
    const walk = (e: ElkNode, ox: number, oy: number) => {
      for (const c of e.children ?? []) {
        const x = ox + (c.x ?? 0), y = oy + (c.y ?? 0), p = packs.get(c.id);
        if (p) { paste(out, p, x, y); continue; }
        out.boxes.set(c.id, { x, y, w: c.width ?? 0, h: c.height ?? 0 });
        walk(c, x, y);
        const foot = feet.get(c.id);
        if (foot && c.children) paste(out, foot, x + PAD, y + (c.height ?? 0) - PAD - foot.h);
      }
    };
    walk(result, 0, 0);
    const ends = new Map(view.edges.map((e) => [e.id, e]));
    for (const e of result.edges ?? []) {
      const points = (e.sections ?? []).flatMap((s) => [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]).map((p) => ({ ...p })), { from, to } = ends.get(e.id)!;
      // ELK leads a line to the edge of a group of subnets. The rest is a straight piece inside it.
      if (points.length && e.sources[0] === `${e.id} from`) { const b = out.boxes.get(from)!; points[0]!.x = b.x + b.w; }
      if (points.length && e.targets[0] === `${e.id} to`) points.at(-1)!.x = out.boxes.get(to)!.x;
      out.routes.set(e.id, points);
    }
    return out;
  };

  const all: Piece = { w: 0, h: 0, boxes: new Map(), routes: new Map() };
  const body = await arrange("", view.roots);
  paste(all, body, PAD, PAD);
  // A caption may extend beyond the bounds ELK computed.
  const reach = [...byId.values()].map((n) => extent({ kind: n.kind, box: all.boxes.get(n.id)!, caption: captionHeight(n), ...(spans.has(n.id) && { spans: spans.get(n.id)! }) }));
  const width = Math.max(body.w + PAD, ...reach.map((b) => b.x + b.w)) + PAD, height = Math.max(body.h + PAD, ...reach.map((b) => b.y + b.h)) + PAD;
  return {
    width, height,
    nodes: [...byId.values()].map(({ children: _, ...n }) => ({ ...n, box: all.boxes.get(n.id)!, depth: path(n.id).length - 1, parent: parents.get(n.id)!,
      ...((n.kind === "card" || n.kind === "more") && !spans.has(n.id) && { caption: captionHeight(n) }), ...(isEmpty(n) && !isGrid(byId.get(parents.get(n.id)!) ?? { kind: "card" }) && { empty: true as const }),
      ...(spans.has(n.id) && { spans: spans.get(n.id)! }), ...(byId.get(n.id)!.children.length > 0 && isGrid(byId.get(n.id)!) && { grid: true as const }),
      ...(n.node?.container && isGrid(byId.get(parents.get(n.id)!) ?? { kind: "card" }) && { column: true as const }) })),
    edges: view.edges.map((e) => ({ ...e, points: all.routes.get(e.id) ?? [] })),
  };
}

/** How many times lines cross. */
function crossings({ routes }: Piece): number {
  const all = [...routes.values()].map((r) => r.slice(1).map((b, i) => ({ a: r[i]!, b, flat: Math.abs(r[i]!.y - b.y) < 0.5 })));
  let n = 0;
  for (const [i, p] of all.entries()) for (const q of all.slice(i + 1)) for (const s of p) for (const t of q) {
    if (s.flat === t.flat) continue;
    const [h, v] = s.flat ? [s, t] : [t, s];
    if (Math.min(h.a.x, h.b.x) < v.a.x && v.a.x < Math.max(h.a.x, h.b.x) && Math.min(v.a.y, v.b.y) < h.a.y && h.a.y < Math.max(v.a.y, v.b.y)) n++;
  }
  return n;
}

function paste(into: Piece, piece: Piece, dx: number, dy: number): void {
  for (const [id, b] of piece.boxes) into.boxes.set(id, { ...b, x: b.x + dx, y: b.y + dy });
  for (const [id, r] of piece.routes) into.routes.set(id, r.map((p) => ({ x: p.x + dx, y: p.y + dy })));
}

/**
 * Elements without lines in even rows: icons first, then frames, and at the bottom the subnets with nothing in them.
 * Without a given width, it tends towards a 16:10 ratio.
 */
async function shelves(list: VNode[], single: (n: VNode) => Promise<Piece>, width = 0): Promise<Piece> {
  const framed = (n: VNode) => n.kind === "frame" || n.kind === "closed", plain = list.filter((n) => !isEmpty(n));
  const [icons, frames, empty] = await Promise.all([plain.filter((n) => !framed(n)), plain.filter(framed), list.filter(isEmpty)].map((l) => Promise.all(l.map(single))));
  const all = [...icons!, ...frames!, ...empty!], area = all.reduce((s, i) => s + (i.w + GAP) * (i.h + GAP), 0);
  const limit = Math.max(width, ...all.map((i) => i.w), width ? 0 : Math.sqrt(area * 1.6));
  // Equal widths put the names of empty subnets into columns.
  const widest = Math.max(0, ...empty!.map((i) => i.w));
  for (const i of empty!) { i.w = widest; for (const b of i.boxes.values()) b.w = widest; }
  return stack([pack(icons!, limit), pack(frames!, limit), pack(empty!, limit, ROW_GAP)].filter((p) => p.boxes.size));
}

function stack(items: Piece[]): Piece {
  const out: Piece = { w: 0, h: 0, boxes: new Map(), routes: new Map() };
  for (const i of items) {
    const y = out.h && out.h + GAP;
    paste(out, i, 0, y);
    out.w = Math.max(out.w, i.w);
    out.h = y + i.h;
  }
  return out;
}

/** Shelves from left to right. The order is kept. */
function pack(items: Piece[], limit: number, gap = GAP): Piece {
  const out: Piece = { w: 0, h: 0, boxes: new Map(), routes: new Map() };
  let x = 0, y = 0, row = 0;
  for (const i of items) {
    if (x > 0 && x + i.w > limit) { x = 0; y += row + gap; row = 0; }
    paste(out, i, x, y);
    out.w = Math.max(out.w, x + i.w);
    x += i.w + gap;
    row = Math.max(row, i.h);
  }
  out.h = y + row;
  return out;
}

function size(n: VNode): { width: number; height: number } {
  if (n.kind !== "closed") { return { width: ICON, height: ICON }; }
  if (isEmpty(n)) return { width: headerWidth(n) + EMPTY_TAG, height: EMPTY_H };
  return { width: Math.max(CLOSED_W, n.chips.length * 58 + (n.extra ? 56 : 0), headerWidth(n)), height: CLOSED_H };
}

/** How much space a node really takes, including its caption. */
export function extent(n: Pick<PlacedNode, "kind" | "box" | "spans" | "caption">): Box {
  const { x, y, w, h } = n.box;
  return n.kind === "frame" || n.kind === "closed" || n.spans ? n.box : { x: x - (LABEL_W - w) / 2, y, w: LABEL_W, h: h + (n.caption ?? LABEL_H) };
}
