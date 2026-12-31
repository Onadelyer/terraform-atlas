import path from "node:path/posix";
import type { Category, EdgeKind } from "./catalog.ts";
import { CLOUD, GROUP } from "./aws.ts";
import type { Change, GEdge, GNode, Graph } from "./graph.ts";

export type Lens = "aws" | "terraform";

export interface ViewState {
  lens: Lens;
  budget: number;
  /** The person's decisions. Automation does not change them. */
  open: Record<string, boolean>;
  /** Containers whose full list is shown. */
  full: string[];
  /** Which lines are drawn. This does not affect the view, only the distances: see fit.ts. */
  kinds: EdgeKind[];
}

export const DEFAULT_KINDS: EdgeKind[] = ["traffic", "event", "access", "data"];
export const initialState = (budget = 40): ViewState => ({ lens: "aws", budget, open: {}, full: [], kinds: [...DEFAULT_KINDS] });

export interface Chip { type: string; short: string; label: string; cat: Category; count: number; ids: string[] }
export interface Tally { added: number; removed: number; modified: number; affected: number }

export interface VNode {
  id: string;
  kind: "frame" | "closed" | "card" | "more";
  node?: GNode;
  title: string;
  /** Containers merged with this one into a chain. */
  merged: string[];
  chips: Chip[];
  /** How many types did not fit into the summary. For a "more" card: how many connections are not drawn. */
  extra: number;
  tally: Tally;
  files: string[];
  children: VNode[];
}

export interface VEdge { id: string; from: string; to: string; kind: EdgeKind; change?: Change; members: string[];
  /** The frames mention each other: one line without a direction. It is not a cycle, because different resources inside are involved. */
  both?: true }
export interface View { roots: VNode[]; edges: VEdge[]; visible: number }

const LIST_LIMIT = 12;
/** The top level of the architecture gets more room: the services themselves are there. */
const CLOUD_LIMIT = 24;
const limitOf = (id: string): number => (id === CLOUD ? CLOUD_LIMIT : LIST_LIMIT);
const MAX_CHIPS = 4;
/** More lines than this into a "more" card show nothing but their number. */
const MORE_LINES = 5;
const CAT_ORDER: Category[] = ["edge", "network", "compute", "messaging", "database", "storage", "security", "module", "monitoring", "other"];
const KIND_ORDER: EdgeKind[] = ["traffic", "event", "data", "access", "ref"];

export class Tree {
  readonly nodes: Map<string, GNode>;
  readonly kids = new Map<string, GNode[]>();
  private readonly leafCache = new Map<string, GNode[]>();

  readonly lens: Lens;

  constructor(graph: Graph, lens: Lens) {
    this.lens = lens;
    this.nodes = lens === "aws" ? graph.nodes : byModule(graph);
    for (const n of this.nodes.values()) {
      const key = n.parent && this.nodes.has(n.parent) ? n.parent : "";
      const list = this.kids.get(key);
      if (list) list.push(n); else this.kids.set(key, [n]);
    }
    for (const list of this.kids.values()) list.sort(order);
  }

  children(id: string): GNode[] {
    return this.kids.get(id) ?? [];
  }

  /** All ordinary resources inside a container. */
  leaves(id: string): GNode[] {
    let hit = this.leafCache.get(id);
    if (!hit) this.leafCache.set(id, (hit = this.children(id).flatMap((c) => (c.container ? this.leaves(c.id) : [c]))));
    return hit;
  }

  inside(id: string): GNode[] {
    return this.children(id).flatMap((c) => [c, ...this.inside(c.id)]);
  }

  ancestors(id: string): string[] {
    const out: string[] = [];
    for (let at = this.nodes.get(id)?.parent; at && this.nodes.has(at); at = this.nodes.get(at)!.parent) out.push(at);
    return out;
  }
}

/** A stable order that does not depend on file order: the same code gives the same diagram. */
function order(a: GNode, b: GNode): number {
  const tone = (n: GNode) => (n.tone === "public" ? 0 : n.tone === "private" ? 2 : 1);
  return Number(a.of !== undefined) - Number(b.of !== undefined) || CAT_ORDER.indexOf(a.cat) - CAT_ORDER.indexOf(b.cat) || tone(a) - tone(b) || Number(b.container) - Number(a.container) || (a.id < b.id ? -1 : 1);
}

/** The "Terraform" tab: modules and files are the frames, while VPCs and subnets become cards. */
function byModule(graph: Graph): Map<string, GNode> {
  const out = new Map<string, GNode>();
  const real = [...graph.nodes.values()].filter((n) => !n.virtual && !(n.external && n.id.startsWith(`${n.parent ?? "\0"}.`)));
  const filesIn = new Map<string, Set<string>>();
  for (const n of real) filesIn.set(n.module, (filesIn.get(n.module) ?? new Set()).add(n.file));

  const frame = (id: string, title: string, service: string, parent: string | undefined, file: string): GNode => ({
    id, type: "module", container: true, virtual: true, external: false, cat: "module", service, short: "", title, name: "", facts: [], subtitle: "", weight: 60,
    ...(parent && { parent }), module: "", open: [], places: [], badges: [], details: [], file, line: 0, changes: [], print: new Map(),
  });
  const moduleFrame = (address: string): string | undefined => {
    if (!address) return undefined;
    const id = `module:${address}`;
    if (!out.has(id)) {
      const parts = address.split(".");
      out.set(id, frame(id, parts.at(-1)!, "Module", moduleFrame(parts.slice(0, -2).join(".")), ""));
    }
    return id;
  };
  for (const n of real) {
    let parent = moduleFrame(n.module);
    if (n.file && filesIn.get(n.module)!.size > 1) {
      const id = `file:${n.module}/${n.file}`;
      if (!out.has(id)) out.set(id, frame(id, path.basename(n.file), "File", parent, n.file));
      parent = id;
    }
    const { parent: _, ...rest } = n;
    out.set(n.id, { ...rest, container: false, ...(parent && { parent }) });
  }
  return out;
}

const changeBonus = (n: GNode): number => (n.change && n.change !== "affected" ? 100 : n.change ? 30 : 0);
const rank = (n: GNode): number => n.weight + changeBonus(n);

/**
 * Greedily opens the container with the greatest benefit per added element
 * while the number of visible elements stays within the budget.
 */
export function autoOpen(tree: Tree, budget: number): Set<string> {
  const open = new Set<string>();
  const frontier: GNode[][] = [];
  // Similar subnets or regions side by side open or stay closed together: otherwise they seem different.
  const add = (id: string) => {
    const alike = new Map<string, GNode[]>();
    for (const c of tree.children(id)) if (c.container) {
      // A closed frame around subnets would hide that they are separate, so it opens together with its network.
      if (c.type === GROUP) { open.add(c.id); add(c.id); continue; }
      const key = tree.lens === "aws" ? [c.type, ...tree.leaves(c.id).filter((l) => !l.of).map((l) => l.type).sort()].join("|") : c.id;
      alike.set(key, [...(alike.get(key) ?? []), c]);
    }
    frontier.push(...alike.values());
  };
  add("");
  const cost = (id: string): number => {
    // A subnet without resources of its own is a small box, so it must not close the network it belongs to.
    // Small icons repeat what is already counted.
    const list = tree.children(id).filter((c) => !c.of && !(tree.lens === "aws" && /subnet$/.test(c.type) && tree.children(c.id).every((x) => x.of))), leaves = list.filter((c) => !c.container).length;
    return list.filter((c) => c.type === GROUP).reduce((s, c) => s + cost(c.id), 0) + (tree.lens === "terraform" ? shownLeaves(list.length - leaves, limitOf(id)) : list.length - leaves) + shownLeaves(leaves, limitOf(id));
  };
  let visible = cost("");
  const value = (c: GNode) => Math.max(rank(c), ...tree.inside(c.id).map(rank));
  // The cloud is always open: collapsed, it says nothing.
  const cloud = frontier.findIndex(([c]) => c!.id === CLOUD);
  if (cloud >= 0) {
    frontier.splice(cloud, 1);
    open.add(CLOUD);
    visible += cost(CLOUD);
    add(CLOUD);
  }
  while (frontier.length) {
    let best = -1, bestScore = -1;
    for (const [i, list] of frontier.entries()) {
      const more = list.reduce((s, c) => s + cost(c.id), 0);
      if (visible + more > budget) continue;
      const score = Math.max(...list.map(value)) / Math.max(1, more);
      if (score > bestScore) [best, bestScore] = [i, score];
    }
    if (best < 0) break;
    for (const c of frontier.splice(best, 1)[0]!) {
      open.add(c.id);
      visible += cost(c.id);
      add(c.id);
    }
  }
  return open;
}

/** There is no point in hiding one or two elements behind a "1 more" card. */
function shownLeaves(n: number, limit = LIST_LIMIT): number {
  return n > limit + 2 ? limit + 1 : n;
}

export function buildView(graph: Graph, state: ViewState, tree = new Tree(graph, state.lens)): View {
  const open = autoOpen(tree, state.budget);
  for (const [id, yes] of Object.entries(state.open)) if (yes) open.add(id); else open.delete(id);
  const full = new Set(state.full);
  /** Where to find each node on the canvas: the node itself or its nearest visible ancestor. */
  const seat = new Map<string, string>();
  let visible = 0;

  const links = state.lens === "aws" ? graph.edges.filter((e) => e.kind !== "ref") : graph.edges;
  // Among equals, the busiest ones stay visible: the lines are the point of the diagram.
  const degree = new Map<string, number>();
  for (const e of links) for (const id of [e.from, e.to]) degree.set(id, (degree.get(id) ?? 0) + 1);
  const worth = (n: GNode): number => (n.of ? -1000 : 0) + rank(n) + Math.min(60, 6 * [n, ...tree.inside(n.id)].reduce((s, x) => s + (degree.get(x.id) ?? 0), 0));

  const seatAll = (n: GNode, at: string) => { seat.set(n.id, at); for (const x of tree.inside(n.id)) seat.set(x.id, at); };

  const make = (n: GNode): VNode => {
    if (!n.of) visible++;
    const base = { id: n.id, node: n, title: n.title, merged: [], chips: [], extra: 0, tally: tally([n]), files: n.file ? [n.file] : [], children: [] };
    if (!n.container) { seat.set(n.id, n.id); return { ...base, kind: "card" }; }
    const kids = tree.children(n.id), inside = tree.inside(n.id);
    const summary = { tally: tally([n, ...inside]), files: [...new Set([n, ...inside].map((x) => x.file).filter(Boolean))] };
    const only = kids.length === 1 && kids[0]!.container ? kids[0]! : undefined;
    // A frame with a single frame inside: we merge them to avoid an empty click.
    // On the architecture, a VPC with one subnet remains a VPC.
    if (only && !n.change && state.lens === "terraform") {
      const inner = make(only);
      visible--;
      seat.set(n.id, inner.id);
      return { ...inner, title: `${n.title} / ${inner.title}`, merged: [n.id, ...inner.merged] };
    }
    if (!open.has(n.id) || !kids.length) {
      seatAll(n, n.id);
      const all = chipsOf(tree.leaves(n.id));
      return { ...base, ...summary, kind: "closed", chips: all.slice(0, MAX_CHIPS), extra: Math.max(0, all.length - MAX_CHIPS) };
    }
    seat.set(n.id, n.id);
    return { ...base, ...summary, kind: "frame", children: list(n.id, kids) };
  };

  const list = (parent: string, kids: GNode[]): VNode[] => {
    const leaves = kids.filter((k) => !k.container);
    // Many equal modules in a row are cut like a long list. The architecture always shows its networks and regions.
    const frames = state.lens === "terraform" ? kids.filter((k) => k.container && !state.open[k.id]) : [];
    const limit = limitOf(parent), cut = (list: GNode[]) => (full.has(parent) || shownLeaves(list.length, limit) === list.length ? [] :
      [...list].sort((a, b) => worth(b) - worth(a) || order(a, b)).slice(limit));
    const hidden = [...cut(leaves), ...cut(frames)], gone = new Set(hidden);
    if (!hidden.length) return kids.map(make);
    const more = `more:${parent}`;
    for (const h of hidden) seatAll(h, more);
    visible++;
    return [
      ...kids.filter((k) => !gone.has(k)).map(make),
      { id: more, kind: "more", title: `${hidden.length} more`, merged: [], chips: chipsOf(hidden.flatMap((h) => (h.container ? tree.leaves(h.id) : [h]))).slice(0, MAX_CHIPS), extra: 0, tally: tally(hidden.flatMap((h) => [h, ...tree.inside(h.id)])), files: [...new Set(hidden.flatMap((h) => [h, ...tree.inside(h.id)]).map((h) => h.file).filter(Boolean))], children: [] },
    ];
  };

  const roots = list("", tree.children("")), edges = liftEdges(links, state.lens, tree, seat);
  const ends = new Map<string, VEdge[]>();
  for (const e of edges) for (const id of [e.from, e.to]) if (id.startsWith("more:")) ends.set(id, [...(ends.get(id) ?? []), e]);
  const busy = new Map([...ends].filter(([, l]) => l.length > MORE_LINES)), dropped = new Set([...busy.values()].flat());
  const count = (n: VNode): void => { if (busy.has(n.id)) n.extra = busy.get(n.id)!.reduce((s, e) => s + e.members.length, 0); n.children.forEach(count); };
  roots.forEach(count);
  return { roots, edges: edges.filter((e) => !dropped.has(e)), visible };
}

/** An end inside a collapsed container is lifted to it, and identical lines are merged. */
function liftEdges(links: GEdge[], lens: Lens, tree: Tree, seat: Map<string, string>): VEdge[] {
  const out = new Map<string, Omit<VEdge, "kind" | "change"> & { links: GEdge[] }>();
  for (const e of links) {
    const from = seat.get(e.from), to = seat.get(e.to);
    if (!from || !to || from === to || tree.ancestors(from).includes(to) || tree.ancestors(to).includes(from)) continue;
    const id = `${from}→${to}`, back = lens === "terraform" ? out.get(`${to}→${from}`) : undefined;
    const hit = out.get(id) ?? back;
    if (hit && hit === back) hit.both = true;
    if (!hit) { out.set(id, { id, from, to, members: [e.id], links: [e] }); continue; }
    hit.members.push(e.id);
    hit.links.push(e);
  }
  return [...out.values()].map(({ links, ...e }) => ({ ...e, ...lookOf(links) }));
}

/** How to draw a line that stands for these connections: the most important type wins. */
export function lookOf(links: Pick<GEdge, "kind" | "change">[]): Pick<VEdge, "kind" | "change"> {
  const kind = KIND_ORDER.find((k) => links.some((l) => l.kind === k))!;
  const changes = new Set(links.map((l) => l.change)), [only] = changes;
  const change = changes.size === 1 ? only : "modified";
  return { kind, ...(change && { change }) };
}

function chipsOf(leaves: GNode[]): Chip[] {
  const by = new Map<string, Chip & { weight: number }>(), own = new Set(leaves.filter((n) => !n.of).map((n) => n.id)), seen = new Set<string>();
  for (const n of leaves) {
    // A resource in several subnets of a closed network is still one resource.
    if (n.of && (own.has(n.of) || seen.has(n.of))) continue;
    if (n.of) seen.add(n.of);
    const count = typeof n.count === "number" ? n.count : 1;
    const c = by.get(n.service);
    if (c) { c.count += count; c.ids.push(n.id); } else by.set(n.service, { type: n.type, short: n.short, label: n.service, cat: n.cat, count, ids: [n.id], weight: n.weight });
  }
  return [...by.values()].sort((a, b) => b.weight - a.weight || (a.label < b.label ? -1 : 1)).map(({ weight: _, ...c }) => c);
}

function tally(nodes: GNode[]): Tally {
  const t: Tally = { added: 0, removed: 0, modified: 0, affected: 0 };
  for (const n of nodes) if (n.change && !n.of) t[n.change]++;
  return t;
}

/** Open exactly the path that leads to the resources. */
export function reveal(tree: Tree, state: ViewState, ids: string[]): ViewState {
  const open = { ...state.open }, full = new Set(state.full);
  for (const id of ids) {
    const n = tree.nodes.get(id);
    if (!n) continue;
    for (const a of tree.ancestors(id)) open[a] = true;
    if (!n.container) {
      const parent = n.parent && tree.nodes.has(n.parent) ? n.parent : "";
      const leaves = tree.children(parent).filter((c) => !c.container);
      if (shownLeaves(leaves.length, limitOf(parent)) !== leaves.length) full.add(parent);
    }
  }
  return { ...state, open, full: [...full] };
}
