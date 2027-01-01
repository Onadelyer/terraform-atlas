import { awsGraph, CLOUD, type AwsGraph } from "./aws.ts";
import type { EdgeKind } from "./catalog.ts";
import { fit } from "./fit.ts";
import type { CodeBlock, GEdge, GNode, Graph } from "./graph.ts";
import { layout, type Box, type Placed, type Point } from "./layout.ts";
import { buildView, initialState, lookOf, reveal, Tree, type Chip, type Lens, type Tally, type VEdge, type ViewState } from "./view.ts";

/** Everything needed for drawing. It goes through postMessage, so it is plain data only. */
export interface Scene {
  nodes: SceneNode[];
  edges: SceneEdge[];
  width: number;
  height: number;
  lens: Lens;
  kinds: EdgeKind[];
  total: number;
  notes: string[];
  tally: Tally;
  index: { id: string; title: string; service: string; path: string }[];
  /** The container that was clicked: the camera keeps it in place. */
  anchor?: string;
  /** What to zoom the camera to. */
  focus?: string[];
}

export interface SceneNode {
  id: string;
  parent: string;
  kind: "frame" | "closed" | "card" | "more";
  box: Box;
  depth: number;
  title: string;
  chips: Chip[];
  extra: number;
  tally: Tally;
  files: string[];
  data?: Omit<GNode, "print">;
}

export interface SceneEdge extends Omit<VEdge, "members"> {
  points: Point[];
  members: Omit<GEdge, "id">[];
}

/** The code of a resource on the diagram. It may consist of several Terraform blocks. */
export interface Inspection {
  main?: CodeBlock;
  /** Supporting resources: a listener, a bucket policy, a launch template. */
  parts: CodeBlock[];
  /** Equal resources merged into one icon. */
  members: CodeBlock[];
}

export type Command =
  | { type: "toggle"; id: string; open: boolean }
  | { type: "reveal"; ids: string[] }
  | { type: "more"; parent: string }
  | { type: "split"; id: string }
  | { type: "lens"; lens: Lens }
  | { type: "kinds"; kinds: EdgeKind[] }
  | { type: "reset" };

/** The state of one open diagram. Independent of the editor. */
export class Session {
  private graph: Graph;
  private state: ViewState;
  /** The layout with all lines. The diagram with only some of them is made from it, so the order never changes. */
  private arranged?: Promise<{ graph: Omit<AwsGraph, "alias">; tree: Tree; placed: Placed }> | undefined;

  constructor(graph: Graph, budget: number) {
    this.graph = graph;
    this.state = initialState(budget);
  }

  setGraph(graph: Graph): void {
    this.graph = graph;
    this.arranged = undefined;
  }

  /** What we draw: the AWS architecture, or the Terraform code with its references. */
  private drawn(): AwsGraph {
    const { graph, state } = this;
    return state.lens === "aws" ? awsGraph(graph, new Set(state.split)) : { ...graph, edges: graph.refs, alias: new Map() };
  }

  apply(cmd: Command): { anchor?: string; focus?: string[] } {
    const s = this.state;
    if (cmd.type !== "kinds") this.arranged = undefined;
    switch (cmd.type) {
      case "toggle": this.state = { ...s, open: { ...s.open, [cmd.id]: cmd.open } }; return { anchor: cmd.id };
      case "more": this.state = { ...s, full: [...s.full, cmd.parent] }; return cmd.parent ? { anchor: cmd.parent } : {};
      case "split": {
        // The person asked to see it, so all containers on the path stay open despite the budget.
        const ids = this.drawn().nodes.get(cmd.id)?.members?.map((m) => m.id) ?? [];
        this.state = { ...s, split: [...s.split, cmd.id] };
        this.state = reveal(new Tree(this.drawn(), s.lens), this.state, ids);
        return { focus: ids };
      }
      case "reveal": {
        // The searched resource may have been merged with others: we split the stack and show the rest where it is.
        const before = this.drawn().alias, stacks = cmd.ids.map((id) => before.get(id)).filter((id) => id?.startsWith("stack:")) as string[];
        this.state = { ...s, split: [...new Set([...s.split, ...stacks])] };
        const { alias, ...graph } = this.drawn(), ids = [...new Set(cmd.ids.map((id) => alias.get(id) ?? id))];
        this.state = reveal(new Tree(graph, s.lens), this.state, ids);
        return { focus: ids };
      }
      // Frames differ between lenses, so decisions from one lens do not apply to the other, but do not disturb it either.
      case "lens": this.state = { ...s, lens: cmd.lens }; return { focus: [] };
      case "kinds": this.state = { ...s, kinds: cmd.kinds }; return {};
      case "reset": this.state = { ...initialState(s.budget), lens: s.lens, kinds: s.kinds }; return { focus: [] };
    }
  }

  /** A module frame on the Terraform tab is not a graph node, but it does have a module call. */
  inspect(id: string): Inspection {
    const g = this.drawn(), n = g.nodes.get(id);
    const get = (at: string): CodeBlock | undefined => {
      const b = g.code(at);
      return b && { ...b, inputs: b.inputs.map((i) => ({ ...i, links: [...new Map(i.links.map((l) => [g.alias.get(l.id) ?? l.id, l])).entries()].map(([to, l]) => {
        const node = g.nodes.get(to);
        return { id: node ? to : "", label: node ? [node.service, node.title].filter(Boolean).join(" ") : l.label };
      }) })) };
    };
    const main = get(id.replace(/^module:/, "")), all = (ids: string[]) => [...new Set(ids)].filter((x) => x !== id).flatMap((x) => get(x) ?? []);
    return { ...(main && { main }), parts: all(n?.details.map((d) => d.id) ?? []), members: all(n?.members?.map((m) => m.id) ?? []) };
  }

  private async arrange(): Promise<{ graph: Omit<AwsGraph, "alias">; tree: Tree; placed: Placed }> {
    const { alias: _, ...graph } = this.drawn(), tree = new Tree(graph, this.state.lens);
    return { graph, tree, placed: await layout(buildView(graph, this.state, tree)) };
  }

  async scene(hint: { anchor?: string; focus?: string[] } = {}): Promise<Scene> {
    const { lens } = this.state, kinds: EdgeKind[] = lens === "aws" ? this.state.kinds : ["ref"];
    const { graph, tree, placed: full } = await (this.arranged ??= this.arrange());
    const placeOf = (id: string) => tree.ancestors(id).reverse().map((a) => tree.nodes.get(a)!).filter((a) => a.id !== CLOUD).map((a) => a.title || a.service).join(" / ");
    const edges = new Map(graph.edges.map((e) => [e.id, e]));
    const placed = fit(full, new Set(full.edges.filter((e) => e.members.some((id) => kinds.includes(edges.get(id)!.kind))).map((e) => e.id)));
    const real = [...tree.nodes.values()].filter((n) => !n.virtual);
    const tally: Tally = { added: 0, removed: 0, modified: 0, affected: 0 };
    for (const n of real) if (n.change) tally[n.change]++;
    return {
      nodes: placed.nodes.map(({ node, merged: _, ...n }) => ({ ...n, ...(node && { data: strip(node) }) })),
      edges: placed.edges.flatMap(({ kind: _, change: __, ...e }) => {
        const shown = e.members.map((id) => edges.get(id)!).filter((m) => kinds.includes(m.kind));
        return shown.length ? [{ ...e, ...lookOf(shown), members: shown.map(({ id: _, ...rest }) => rest) }] : [];
      }),
      width: placed.width, height: placed.height, lens, kinds,
      total: real.reduce((s, n) => s + (n.members?.length || 1), 0), notes: graph.notes, tally,
      index: real.flatMap((n) => [{ id: n.id, title: n.title || n.service, service: n.service, path: placeOf(n.id) },
        ...(n.members ?? []).filter((m) => m.id !== n.id).map((m) => ({ id: m.id, title: m.title, service: m.service, path: placeOf(n.id) }))]),
      ...hint,
    };
  }
}

function strip(n: GNode): Omit<GNode, "print"> {
  const { print: _, ...rest } = n;
  return rest;
}
