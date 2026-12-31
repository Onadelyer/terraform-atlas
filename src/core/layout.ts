import ElkModule, { type ElkExtendedEdge, type ElkNode, type LayoutOptions } from "elkjs/lib/elk.bundled.js";
import { USERS } from "./aws.ts";
import type { View, VEdge, VNode } from "./view.ts";

export interface Box { x: number; y: number; w: number; h: number }
export interface Point { x: number; y: number }
export interface PlacedNode extends Omit<VNode, "children"> { box: Box; depth: number; parent: string }
export interface PlacedEdge extends VEdge { points: Point[] }
export interface Placed { nodes: PlacedNode[]; edges: PlacedEdge[]; width: number; height: number }

/** An icon with a caption below it, as in draw.io. The node's frame is the icon itself, so lines attach to it. */
export const ICON = 60, SMALL = 40, LABEL_W = 124, LABEL_H = 52;
export const HEADER_H = 34, PAD = 20, GAP = 20;
const CLOSED_W = 216, CLOSED_H = 84, EMPTY_H = 48;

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
const FRAME_OPTIONS = (n: VNode): LayoutOptions => ({
  "elk.padding": `[top=${HEADER_H + 8},left=${PAD},bottom=${PAD},right=${PAD}]`,
  "elk.nodeSize.constraints": "MINIMUM_SIZE",
  "elk.nodeSize.minimum": `(${Math.max(LABEL_W + 4 * PAD, frameWidth(n))},${HEADER_H + ICON})`,
});
/** The least width of a frame. */
export const frameWidth = (n: Pick<VNode, "node" | "title">): number => Math.max(LABEL_W + 2 * PAD, headerWidth(n));
const HEADER_MAX = 420;
/** The title of a frame must be readable: two subnets that differ only in the last word must not look the same. */
function headerWidth({ node, title }: Pick<VNode, "node" | "title">): number {
  const small = node?.subtitle ? Math.min(node.subtitle.length, 18) * 6 + 6 : 0;
  return Math.min(HEADER_MAX, 66 + [node?.service, title].filter(Boolean).join(": ").length * 6.6 + (node?.count === undefined ? 0 : 26) + small);
}
/** Space for a caption: ELK will let neither neighbours nor lines into it. */
const CAPTION = { labels: [{ text: " ", width: LABEL_W, height: LABEL_H - 2 }], layoutOptions: { "elk.nodeLabels.placement": "[H_CENTER, V_BOTTOM, OUTSIDE]" } };

/** A finished piece of the diagram. Coordinates are relative to its top left corner. */
interface Piece { w: number; h: number; boxes: Map<string, Box>; routes: Map<string, Point[]> }

/**
 * ELK lays out only what is connected. An element whose connections never leave it
 * is computed separately and placed on a grid: ELK itself would line such elements up in one tall column.
 */
export async function layout(view: View): Promise<Placed> {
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
  for (const [i, e] of view.edges.entries()) {
    const scope = shared[i]!.find((id) => !tied.has(id)) ?? "";
    scopes.set(scope, [...(scopes.get(scope) ?? []), e]);
  }

  const packs = new Map<string, Piece>();
  const children = async (parent: string, list: VNode[]): Promise<ElkNode[]> => {
    const out = await Promise.all(list.filter((c) => tied.has(c.id)).map(async (n): Promise<ElkNode> =>
      n.kind === "frame" ? { id: n.id, children: await children(n.id, n.children), layoutOptions: FRAME_OPTIONS(n) } : { id: n.id, ...size(n), ...(n.kind !== "closed" && (n.id === USERS ? { ...CAPTION, layoutOptions: { ...CAPTION.layoutOptions, "elk.layered.layering.layerConstraint": "FIRST" } } : CAPTION)) }));
    const loose = list.filter((c) => !tied.has(c.id));
    if (loose.length) {
      const id = `pack:${parent}`, p = pack(await Promise.all(loose.map(single)), row(loose));
      packs.set(id, p);
      out.push({ id, width: p.w, height: p.h });
    }
    return out;
  };

  /** One self-contained element together with everything inside it. */
  const single = async (n: VNode): Promise<Piece> => {
    if (n.kind === "closed") { const { width: w, height: h } = size(n); return { w, h, boxes: new Map([[n.id, { x: 0, y: 0, w, h }]]), routes: new Map() }; }
    if (n.kind !== "frame") { const { width: w } = size(n); return { w: LABEL_W, h: w + LABEL_H, boxes: new Map([[n.id, { x: (LABEL_W - w) / 2, y: 0, w, h: w }]]), routes: new Map() }; }
    const inner = await arrange(n.id, n.children);
    const w = Math.max(inner.w + 2 * PAD, LABEL_W + 2 * PAD, headerWidth(n)), h = inner.h + HEADER_H + 8 + PAD;
    const out: Piece = { w, h, boxes: new Map([[n.id, { x: 0, y: 0, w, h }]]), routes: new Map() };
    paste(out, inner, PAD, HEADER_H + 8);
    return out;
  };

  const arrange = async (scope: string, list: VNode[]): Promise<Piece> => {
    if (!list.some((c) => tied.has(c.id))) return pack(await Promise.all(list.map(single)), row(list));
    const edges: ElkExtendedEdge[] = (scopes.get(scope) ?? []).map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] }));
    const result: ElkNode = await elk.layout({ id: "root", children: await children(scope, list), edges, layoutOptions: ROOT_OPTIONS });
    const out: Piece = { w: result.width ?? 0, h: result.height ?? 0, boxes: new Map(), routes: new Map() };
    const read = (e: ElkNode, ox: number, oy: number) => {
      for (const c of e.children ?? []) {
        const x = ox + (c.x ?? 0), y = oy + (c.y ?? 0), p = packs.get(c.id);
        if (p) { paste(out, p, x, y); continue; }
        out.boxes.set(c.id, { x, y, w: c.width ?? 0, h: c.height ?? 0 });
        read(c, x, y);
      }
    };
    read(result, 0, 0);
    for (const e of result.edges ?? []) out.routes.set(e.id, (e.sections ?? []).flatMap((s) => [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]));
    return out;
  };

  const all: Piece = { w: 0, h: 0, boxes: new Map(), routes: new Map() };
  const body = await arrange("", view.roots);
  paste(all, body, PAD, PAD);
  // A caption may extend beyond the bounds ELK computed.
  const reach = [...byId.values()].map((n) => extent({ kind: n.kind, box: all.boxes.get(n.id)! }));
  const width = Math.max(body.w + PAD, ...reach.map((b) => b.x + b.w)) + PAD, height = Math.max(body.h + PAD, ...reach.map((b) => b.y + b.h)) + PAD;
  return {
    width, height,
    nodes: [...byId.values()].map(({ children: _, ...n }) => ({ ...n, box: all.boxes.get(n.id)!, depth: path(n.id).length - 1, parent: parents.get(n.id)! })),
    edges: view.edges.map((e) => ({ ...e, points: all.routes.get(e.id) ?? [] })),
  };
}

function paste(into: Piece, piece: Piece, dx: number, dy: number): void {
  for (const [id, b] of piece.boxes) into.boxes.set(id, { ...b, x: b.x + dx, y: b.y + dy });
  for (const [id, r] of piece.routes) into.routes.set(id, r.map((p) => ({ x: p.x + dx, y: p.y + dy })));
}

/** Small icons stand in a row of up to three: a subnet is a wide box, and a column of them would only make it tall. */
const row = (list: VNode[]): number => (list.some((n) => n.node?.of) ? Math.min(3, list.length) * (LABEL_W + GAP) - GAP : 0);

/** Shelves from left to right. The order is kept, and the width tends towards a 16:10 ratio. */
function pack(items: Piece[], least = 0): Piece {
  const out: Piece = { w: 0, h: 0, boxes: new Map(), routes: new Map() };
  const area = items.reduce((s, i) => s + (i.w + GAP) * (i.h + GAP), 0);
  const limit = Math.max(least, Math.sqrt(area * 1.6), ...items.map((i) => i.w));
  let x = 0, y = 0, row = 0;
  for (const i of items) {
    if (x > 0 && x + i.w > limit) { x = 0; y += row + GAP; row = 0; }
    paste(out, i, x, y);
    out.w = Math.max(out.w, x + i.w);
    x += i.w + GAP;
    row = Math.max(row, i.h);
  }
  out.h = y + row;
  return out;
}

function size(n: VNode): { width: number; height: number } {
  if (n.kind !== "closed") { const side = n.node?.of ? SMALL : ICON; return { width: side, height: side }; }
  return { width: Math.max(CLOSED_W, n.chips.length * 58 + (n.extra ? 56 : 0), headerWidth(n)), height: n.chips.length ? CLOSED_H : EMPTY_H };
}

/** How much space a node really takes, including its caption. */
export function extent(n: Pick<PlacedNode, "kind" | "box">): Box {
  const { x, y, w, h } = n.box;
  return n.kind === "frame" || n.kind === "closed" ? n.box : { x: x - (LABEL_W - w) / 2, y, w: LABEL_W, h: h + LABEL_H };
}
