import path from "node:path/posix";
import { applyPlan, mergeGraphs } from "../core/diff.ts";
import { buildGraph, type Graph } from "../core/graph.ts";
import { loadProject, type FileSource } from "../core/project.ts";
import { Session, type Command } from "../core/session.ts";
import { commitSource, history, repoRoot, type Commit } from "./git.ts";
import type { FromView, ToView, Version } from "./protocol.ts";

const EMPTY: Graph = { nodes: new Map(), edges: [], refs: [], labels: new Map(), unplaced: [], notes: [], moved: [], code: () => undefined };

/** One open diagram. It knows nothing about VS Code, so it works both in the browser preview and in another IDE. */
export class Diagram {
  readonly rootDir: string;
  private readonly source: FileSource;
  private readonly post: (m: ToView) => void;
  private readonly budget: number;
  private session: Session | undefined;
  private commits: Commit[] = [];
  private repo: string | undefined;
  private from: Version | undefined;
  private to: Version = "work";
  private plan: { name: string; json: unknown } | undefined;
  /** A commit is immutable, so its graph needs to be computed only once. */
  private readonly graphs = new Map<string, Promise<Graph>>();
  private turn = 0;

  constructor(rootDir: string, source: FileSource, budget: number, post: (m: ToView) => void) {
    this.rootDir = rootDir;
    this.source = source;
    this.budget = budget;
    this.post = post;
  }

  async handle(m: FromView): Promise<void> {
    switch (m.type) {
      case "ready": return this.refresh();
      case "command": return this.command(m.command);
      case "compare": this.from = m.from; this.to = m.to; return this.refresh();
      case "clearPlan": this.plan = undefined; return this.refresh();
      case "inspect": if (this.session) this.post({ type: "code", id: m.id, code: this.session.inspect(m.id) }); return;
      case "open": return;
    }
  }

  async setPlan(name: string, json: unknown): Promise<void> {
    // We validate before saving so that a bad file does not break the open diagram.
    applyPlan(EMPTY, json);
    this.plan = { name, json };
    this.from = undefined;
    this.to = "work";
    await this.refresh();
  }

  /** Re-read the code and redraw. The expansion state is kept. */
  async refresh(): Promise<void> {
    const turn = ++this.turn;
    this.post({ type: "busy" });
    try {
      const graph = await this.currentGraph();
      if (turn !== this.turn) return;
      if (this.session) this.session.setGraph(graph); else this.session = new Session(graph, this.budget);
      await this.send(turn, {});
    } catch (e) {
      if (turn === this.turn) this.post({ type: "error", text: e instanceof Error ? e.message : String(e) });
    }
  }

  private async command(cmd: Command): Promise<void> {
    if (!this.session) return;
    const turn = ++this.turn;
    try {
      await this.send(turn, this.session.apply(cmd));
    } catch (e) {
      this.post({ type: "error", text: e instanceof Error ? e.message : String(e) });
    }
  }

  private async send(turn: number, hint: { anchor?: string; focus?: string[] }): Promise<void> {
    const scene = await this.session!.scene(hint);
    // A newer action may have arrived while we were computing.
    if (turn !== this.turn) return;
    this.post({
      type: "scene", scene, name: path.basename(this.rootDir),
      compare: { commits: this.commits, to: this.to, ...(this.from && { from: this.from }), ...(this.plan && { plan: this.plan.name }) },
    });
  }

  private async currentGraph(): Promise<Graph> {
    const work = await loadProject(this.source, this.rootDir);
    this.repo ??= await repoRoot(this.rootDir);
    if (this.repo) this.commits = await history(this.repo, work.modules.map((m) => m.dir));
    const at = (v: Version) => (v === "work" ? buildGraph(work) : v === "empty" ? EMPTY : this.graphAt(v));
    const after = await at(this.to);
    const graph = this.from ? mergeGraphs(await at(this.from), after) : after;
    return this.plan ? applyPlan(graph, this.plan.json) : graph;
  }

  private graphAt(hash: string): Promise<Graph> {
    let hit = this.graphs.get(hash);
    if (!hit) {
      hit = loadProject(commitSource(this.repo!, hash, this.source), this.rootDir).then(buildGraph);
      this.graphs.set(hash, hit);
      hit.catch(() => this.graphs.delete(hash));
    }
    return hit;
  }
}

/** Folders that nobody calls as a module: these are the ones to start a diagram from. */
export async function findRoots(source: FileSource, dirs: string[]): Promise<{ dir: string; uses: Set<string> }[]> {
  const loaded = await Promise.all(dirs.map(async (dir) => ({ dir, project: await loadProject(source, dir) })));
  const called = new Set(loaded.flatMap(({ project }) => project.modules.slice(1).map((m) => m.dir)));
  return loaded.filter(({ dir }) => !called.has(dir)).map(({ dir, project }) => ({ dir, uses: new Set(project.modules.map((m) => m.dir)) }));
}
