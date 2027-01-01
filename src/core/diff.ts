import { blockOf, maskChange, type Change, type Copy, type GEdge, type GNode, type Graph, type Label, type PropChange } from "./graph.ts";

/** One graph with "before" and "after": the layout is computed once, so nothing jumps. */
export function mergeGraphs(before: Graph, after: Graph): Graph {
  const rename = renamer(after.moved);
  const old = new Map([...before.nodes.values()].map((n) => [rename(n.id), n]));
  const nodes = new Map<string, GNode>();
  const changedLabels = new Map<string, PropChange[]>();
  for (const l of after.labels.values()) {
    const was = [...before.labels.values()].find((x) => rename(x.id) === l.id);
    const changes = was ? comparePrints(was.print, l.print) : [];
    if (changes.length) changedLabels.set(l.id, changes);
  }

  for (const n of after.nodes.values()) nodes.set(n.id, compareNode(old.get(n.id), n, changedLabels, rename));

  // A virtual container may have disappeared along with the reason for grouping.
  const parentOf = (n: GNode): string | undefined => {
    let at = n.parent;
    while (at) {
      const id = rename(at), p = before.nodes.get(at);
      if (after.nodes.has(id) || !p?.virtual) return id;
      at = p.parent;
    }
    return undefined;
  };
  for (const [id, n] of old) {
    if (nodes.has(id) || n.virtual) continue;
    const { parent: _, ...rest } = n;
    const parent = parentOf(n);
    nodes.set(id, { ...rest, id, change: "removed", ...(parent && { parent }) });
  }

  return {
    ...after, nodes, edges: mergeEdges(before.edges, after.edges, rename), refs: mergeEdges(before.refs, after.refs, rename),
    code: (id) => {
      const now = after.code(id), was = now ? undefined : before.code(old.get(id)?.id ?? id);
      return now ?? (was && { ...was, removed: true });
    },
    labels: new Map<string, Label>([...[...before.labels].map(([k, v]) => [rename(k), v] as const), ...after.labels]),
  };
}

function compareNode(was: GNode | undefined, now: GNode, labels: Map<string, PropChange[]>, rename: (id: string) => string): GNode {
  if (now.virtual) return now;
  if (!was) return { ...now, change: "added" };
  const copies = compareCopies(was, now, rename);
  const changes = comparePrints(was.print, now.print);
  if (was.id !== now.id) changes.unshift({ path: "address", before: was.id, after: now.id });
  const lost = was.badges.filter((b) => !now.badges.some((x) => x.id === rename(b.id)));
  const gained = now.badges.filter((b) => !was.badges.some((x) => rename(x.id) === b.id));
  for (const b of lost) changes.push({ path: `label ${b.short}`, before: b.label });
  for (const b of gained) changes.push({ path: `label ${b.short}`, after: b.label });
  const badges = now.badges.map((b) => (labels.has(b.id) ? { ...b, change: "modified" as const } : b));
  const fromLabels = now.badges.flatMap((b) => (labels.get(b.id) ?? []).map((c) => ({ ...c, path: `${b.short} ${b.label} / ${c.path}` })));
  const change: Change | undefined = changes.length ? "modified" : fromLabels.length ? "affected" : undefined;
  // A new count adds or removes copies. The others stay as they were.
  const onlyCount = copies?.some((c) => c.change) && changes.every((c) => c.path === "count" || c.path === "for_each") && !fromLabels.length;
  return {
    ...now, badges, changes: [...changes, ...fromLabels], ...(change && { change }),
    ...(copies && { copies: onlyCount ? copies.map((c) => ({ ...c, change: c.change ?? null })) : copies }),
  };
}

function compareCopies(was: GNode, now: GNode, rename: (id: string) => string): Copy[] | undefined {
  if (!was.copies && !now.copies) return undefined;
  /** Terraform treats a resource without `count` as its first copy. */
  const listOf = (n: GNode, twin: GNode): Copy[] => n.copies ?? [{ id: twin.copies![0]!.id, at: twin.copies![0]!.at, name: n.name, facts: n.facts, subtitle: n.subtitle, places: n.places }];
  const old = listOf(was, now).map((c) => ({ ...c, id: rename(c.id) })), list = listOf(now, was);
  const before = new Set(old.map((c) => c.id)), after = new Set(list.map((c) => c.id));
  return [...list.map((c): Copy => (before.has(c.id) ? c : { ...c, change: "added" })), ...old.filter((c) => !after.has(c.id)).map((c): Copy => ({ ...c, change: "removed" }))];
}

export function comparePrints(before: Map<string, string>, after: Map<string, string>): PropChange[] {
  const out: PropChange[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(path), b = after.get(path);
    if (a !== b) out.push(maskChange({ path, ...(a !== undefined && { before: a }), ...(b !== undefined && { after: b }) }));
  }
  return out;
}

function mergeEdges(before: GEdge[], after: GEdge[], rename: (id: string) => string): GEdge[] {
  const old = new Map(before.map((e) => {
    const from = rename(e.from), to = rename(e.to);
    return [`${from}→${to}`, { ...e, id: `${from}→${to}`, from, to }];
  }));
  const out = after.map((e): GEdge => (old.has(e.id) ? e : { ...e, change: "added" }));
  const now = new Set(after.map((e) => e.id));
  for (const [id, e] of old) if (!now.has(id)) out.push({ ...e, change: "removed" });
  return out;
}

/** A `moved` block can move a resource or a whole module. */
function renamer(moved: { from: string; to: string }[]): (id: string) => string {
  return (id) => {
    for (const { from, to } of moved) {
      if (id === from) return to;
      if (id.startsWith(`${from}.`) || id.startsWith(`${from}[`)) return to + id.slice(from.length);
      // Virtual ids contain the parent's address after a colon.
      const at = id.indexOf(`:${from}/`);
      if (at > 0) return id.slice(0, at + 1) + to + id.slice(at + 1 + from.length);
    }
    return id;
  };
}

interface Plan { format_version?: string; resource_changes?: { address: string; mode: string; type: string; name: string; change: { actions: string[] } }[] }

const stateOf = (set: Set<string>): Change => (set.size > 1 || set.has("update") ? "modified" : set.has("create") ? "added" : "removed");
const ACTION_TEXT: Record<string, string> = { create: "create", delete: "delete", update: "update" };

/** We take only addresses and actions: values in a plan may be secrets in plain text. */
export function applyPlan(graph: Graph, json: unknown): Graph {
  const plan = json as Plan | null;
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.resource_changes)) {
    throw new Error("This does not look like the output of 'terraform show -json': resource_changes is missing.");
  }
  const actions = new Map<string, Set<string>>(), exact = new Map<string, Set<string>>();
  for (const rc of plan.resource_changes) {
    if (rc.mode !== "managed") continue;
    const id = blockOf(rc.address);
    exact.set(rc.address, new Set(rc.change.actions.filter((a) => a in ACTION_TEXT)));
    const set = actions.get(id) ?? new Set<string>();
    for (const a of rc.change.actions) if (a in ACTION_TEXT) set.add(a);
    if (set.size) actions.set(id, set);
  }

  const nodes = new Map([...graph.nodes].map(([id, n]) => [id, { ...n, changes: [...n.changes] }]));
  const badgeOf = new Map<string, string>();
  const missing: string[] = [];
  for (const [id, set] of actions) {
    const text = [...set].map((a) => ACTION_TEXT[a]).join(" + ");
    const own = nodes.get(id);
    if (own) {
      own.change = stateOf(set);
      // The plan names every copy, so the unchanged ones stay unmarked.
      if (own.copies) own.copies = own.copies.map((c) => ({ ...c, change: exact.get(c.id)?.size ? stateOf(exact.get(c.id)!) : null }));
      own.changes.push({ path: "plan", after: set.has("create") && set.has("delete") ? "replace or change the count" : text });
      continue;
    }
    if (graph.labels.has(id)) { badgeOf.set(id, text); continue; }
    const owners = [...nodes.values()].filter((n) => n.details.some((d) => d.id === id));
    for (const n of owners) { n.change ??= "modified"; n.changes.push({ path: id, after: text }); }
    if (!owners.length) missing.push(`${id} (${text})`);
  }
  for (const n of nodes.values()) {
    for (const b of n.badges) {
      const text = badgeOf.get(b.id);
      if (!text) continue;
      n.change ??= "affected";
      n.changes.push({ path: `${b.short} ${b.label}`, after: text });
    }
    n.badges = n.badges.map((b) => (badgeOf.has(b.id) ? { ...b, change: "modified" } : b));
  }
  const notes = missing.length ? [...graph.notes, `In the plan but not on the canvas: ${missing.join(", ")}.`] : graph.notes;
  return { ...graph, nodes, notes };
}
