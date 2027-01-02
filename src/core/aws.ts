import { isKnown, typeDef, type EdgeKind } from "./catalog.ts";
import { blockOf, KIND_RANK, type Change, type GEdge, type GNode, type Graph } from "./graph.ts";
import { mergeReasons } from "./snippet.ts";

/**
 * The AWS architecture derived from the Terraform graph, as an engineer would draw it.
 * A resource that works in several subnets is one wide box across them, see `settle` and grid.ts.
 * One resource in AWS is one icon or frame, even if the code repeats it with `count`. Only parts that
 * cannot exist without their owner are drawn as the owner: rules of an event bus, instances of Aurora.
 * Addresses, modules, variables and supporting resources stay on the Terraform tab.
 */
export const CLOUD = "cloud", USERS = "users", INTERNET = "internet";

export const GROUP = "subnets";
const VPC = /^aws_(default_)?vpc$/, SUBNET = /^aws_(default_)?subnet$/, BALANCER = /^aws_(a|e)?lb$/;
/** They always work in one subnet. If several fit, we do not know which one it is. */
const SINGLE = new Set(["aws_instance", "aws_nat_gateway"]);
const STORES = new Set(["database", "storage"]);
const RULE = "aws_cloudwatch_event_rule";
const LABELS: Record<string, string> = {
  aws_cloudwatch_event_rule: "EventBridge", aws_cloudwatch_event_bus: "EventBridge", aws_scheduler_schedule: "EventBridge Scheduler",
  aws_rds_cluster: "Aurora", aws_rds_cluster_instance: "Aurora", aws_autoscaling_group: "EC2 Auto Scaling", aws_lb: "Load Balancer",
  aws_eks_node_group: "EKS Nodes", aws_eks_cluster: "EKS", aws_ecs_service: "ECS", aws_batch_job_queue: "AWS Batch",
  aws_egress_only_internet_gateway: "Egress-only Internet Gateway", aws_msk_cluster: "MSK (Kafka)", aws_customer_gateway: "On-premises network",
};

export interface AwsGraph extends Graph {
  /** Where to find a resource that was merged into another one. */
  alias: Map<string, string>;
  /** A repeated resource → all its icons. */
  copies: Map<string, string[]>;
}

export function awsGraph(source: Graph): AwsGraph {
  const nodes = new Map<string, GNode>(), into = new Map<string, string>(), repeated = new Map<string, string[]>();
  const linked = new Set(source.edges.filter((e) => e.kind !== "ref" && e.kind !== "route").flatMap((e) => [e.from, e.to]));
  let hidden = 0;

  for (const n of source.nodes.values()) {
    if (n.type === "group") continue;
    if (!belongs(n, linked)) { hidden++; continue; }
    const node = asAws(n), copies = n.copies;
    if (!copies) { if (n.type !== "tier") nodes.set(n.id, node); continue; }
    const { count: _, copies: __, ...one } = node, zone = SUBNET.test(one.type);
    for (const c of copies) {
      const { change: ___, ...rest } = one, change = c.change === undefined ? n.change : c.change;
      nodes.set(c.id, { ...rest, id: c.id, title: zone ? tidy(c.name, one.service) : c.name, facts: c.facts, subtitle: c.facts.map(([, v]) => v).join(" · "), places: c.places, ...(change && { change }) });
    }
    repeated.set(n.id, copies.map((c) => c.id));
  }

  const lookup = (id: string | undefined): string | undefined => {
    while (id && into.has(id)) id = into.get(id);
    return id && nodes.has(id) ? id : undefined;
  };
  const parentOf = (id: string | undefined): string | undefined => {
    for (let at = id; at; at = source.nodes.get(at)?.parent) { const hit = lookup(at); if (hit) return hit; }
    return undefined;
  };
  /** All icons of a resource. */
  const ends = (id: string): string[] => [...new Set((repeated.get(id) ?? [id]).flatMap((x) => lookup(x) ?? []))];
  const absorb = (host: GNode, guests: GNode[]) => {
    for (const g of guests) { if (g.id === host.id) continue; into.set(g.id, host.id); nodes.delete(g.id); }
    nodes.set(host.id, combine(host, guests));
  };

  settle(source, nodes, parentOf);
  // A database cluster is one database, not a frame with instances.
  for (const c of [...nodes.values()].filter((n) => n.type === "aws_rds_cluster")) {
    const own = [...nodes.values()].filter((n) => n.parent === c.id);
    if (own.length) absorb({ ...c, title: [c.title, own.length > 1 && `${own.length} instances`].filter(Boolean).join(", ") }, own);
  }
  // A rule belongs to its bus.
  for (const e of source.edges) {
    for (const from of ends(e.from)) for (const to of ends(e.to)) { const bus = nodes.get(from), rule = nodes.get(to);
    if (bus?.type === "aws_cloudwatch_event_bus" && rule?.type === RULE) absorb(bus, [rule]); }
  }
  // Rules without a bus of their own belong to the default one, and an account has only one of those.
  for (const list of groupBy([...nodes.values()].filter((n) => n.type === RULE), (n) => n.parent ?? "").values()) {
    if (list.length > 1) absorb({ ...plain(list[0]!), id: `bus:${list[0]!.parent ?? ""}`, title: `default bus, ${list.length} rules` }, list);
  }

  let edges = convert(source, nodes, ends);

  if (nodes.size) {
    const cloud = virtual(CLOUD, "AWS Cloud", true);
    for (const n of nodes.values()) if (!n.parent && n.type !== "aws_customer_gateway") n.parent = CLOUD;
    edges = [...entrances(nodes, edges), ...edges];
    nodes.set(CLOUD, cloud);
    edges.push(...exits(source, nodes, edges));
    if (edges.some((e) => e.to === INTERNET)) nodes.set(INTERNET, virtual(INTERNET, "Internet", false));
    if (edges.some((e) => e.from === USERS)) nodes.set(USERS, virtual(USERS, "Users", false));
  }

  const opaque = [...nodes.values()].filter((n) => n.type === "module").map((n) => n.title);
  const notes = [
    ...(opaque.length ? [`Contents unknown: ${opaque.join(", ")}. Run terraform init.`] : []),
    ...(hidden ? [`Supporting resources: ${hidden}, see the Terraform tab.`] : []),
  ];
  const alias = new Map<string, string>();
  for (const id of into.keys()) { const at = lookup(id); if (at) alias.set(id, at); }
  for (const [id, list] of repeated) if (!nodes.has(id)) { const at = lookup(list[0]); if (at) alias.set(id, at); }
  return { ...source, nodes, edges, notes, alias, copies: new Map([...repeated.keys()].map((id) => [id, ends(id)])) };
}

/**
 * Finds the frame of every node. A resource in one subnet is drawn in that subnet. Subnets with common resources
 * become one group, and such a resource belongs to the group: it is drawn across the subnets it uses.
 */
function settle(source: Graph, nodes: Map<string, GNode>, parentOf: (id: string | undefined) => string | undefined): void {
  const all = [...nodes.values()];
  const up = (id: string | undefined): string[] => { const out: string[] = []; for (let at = id; at && !out.includes(at); at = nodes.get(at)?.parent) out.push(at); return out; };
  /** A repeated subnet as a whole means all its copies. */
  const placesOf = (n: GNode): string[] => [...new Set(n.places.flatMap((id) => (nodes.has(id) ? [id] : source.nodes.get(id)?.copies?.map((c) => c.id) ?? [])))].filter((id) => id !== n.id && nodes.has(id));
  const home = (n: GNode): string | undefined => {
    const [first, ...rest] = placesOf(n).map(up);
    return first ? first.find((id) => rest.every((r) => r.includes(id))) : parentOf(source.nodes.get(blockOf(n.id))?.parent);
  };
  const assign = (n: GNode, parent: string | undefined) => { if (parent && parent !== n.id) n.parent = parent; else delete n.parent; };
  const isZone = (id: string) => SUBNET.test(nodes.get(id)!.type);
  for (const n of all) if (n.container && !SUBNET.test(n.type)) assign(n, home(n));
  for (const n of all) if (SUBNET.test(n.type)) assign(n, home(n));
  for (const n of all) if (!n.container) assign(n, home(n));

  /** A subnet → the first subnet of its group. */
  const first = new Map<string, string>(), lead = (id: string): string => (first.has(id) ? lead(first.get(id)!) : id);
  const shared = all.flatMap((n) => {
    const zones = n.container || SINGLE.has(n.type) ? [] : placesOf(n).filter(isZone);
    return zones.length > 1 && new Set(zones.map((z) => nodes.get(z)!.parent)).size === 1 ? [{ n, zones }] : [];
  });
  for (const { zones } of shared) for (const z of zones) { const a = lead(zones[0]!), b = lead(z); if (a !== b) first.set(b, a); }
  const groups = new Map<string, string>();
  for (const { n, zones } of shared) {
    const key = lead(zones[0]!), id = `${GROUP}:${key}`, parent = nodes.get(key)!.parent;
    if (!groups.has(key)) { groups.set(key, id); nodes.set(id, { ...virtual(id, "", true), type: GROUP, cat: "network", service: "Subnets", ...(parent && { parent }) }); }
    n.across = zones;
  }
  for (const n of all) if (SUBNET.test(n.type)) { const id = groups.get(lead(n.id)); if (id) n.parent = id; }
  for (const { n, zones } of shared) n.parent = groups.get(lead(zones[0]!))!;
}

function belongs(n: GNode, linked: Set<string>): boolean {
  if (n.type === "region" || n.type === "tier") return true;
  if (n.type === "module") return n.aws !== "";
  if (!n.type.startsWith("aws_") || typeDef(n.type).support) return false;
  // An unfamiliar type with no place and no connections is almost always a setting, not a service.
  return isKnown(n.type) || linked.has(n.id) || Boolean(n.parent && !n.parent.startsWith("group:") && !n.parent.startsWith("region:"));
}

function asAws(n: GNode): GNode {
  const type = n.aws || n.type, def = n.aws ? typeDef(type) : undefined;
  const { count, ...rest } = n;
  const zone = SUBNET.test(type) || type === "tier";
  const service = type === "aws_route53_zone" && n.tone === "private" ? "Route 53 private zone" : zone ? (n.tone === "public" ? "Public subnet" : n.tone === "private" ? "Private subnet" : "Subnet") + (count === "?" ? "s" : "") : (LABELS[type] ?? def?.label ?? n.service);
  return {
    ...rest, type, service, title: n.name, subtitle: n.facts.map(([, v]) => v).join(" · "), print: new Map(),
    ...(def && { cat: def.cat, short: def.short, weight: def.weight }),
    ...(n.type === "module" && !n.aws && { service: "External module", title: n.title }),
    container: VPC.test(type) || zone || type === "region",
    ...(type === "region" && place(n.title)), ...(zone && { title: tidy(type === "tier" ? n.title : n.name, service) }),
    // An unknown count is only visible after a plan; it says nothing about the architecture.
    ...(typeof count === "number" && { count }),
  };
}

/** The region is not always written in the code. We do not pass off a provider name as a region. */
function place(title: string): Partial<GNode> {
  if (/^[a-z]{2}(-[a-z]+)+-\d$/.test(title)) return { title };
  return title === "main region" ? { service: "", title: "Main account" } : { service: "Another account or region", title };
}

/** "Public subnet: public subnets" says the same thing twice, and "Private subnet: private subnets client" hides the important word. */
function tidy(name: string, service: string): string {
  const known = [...service.toLowerCase().split(" "), "subnets?", "ids?"].join("|");
  return name.replace(/subnets?(?=\d)/i, "").replace(new RegExp(`^((${known})([ _-]+|$))+`, "i"), "").replace(new RegExp(`([ _-]+(${known}))+$`, "i"), "").replace(/([ _-])subnets?[ _-]/i, "$1");
}

function plain(n: GNode): GNode {
  const { count: _, change: _c, ...rest } = n;
  return { ...rest, title: "", subtitle: "", facts: [], details: [], badges: [], changes: [], open: [], places: [], file: "", line: 0 };
}

function combine(host: GNode, guests: GNode[]): GNode {
  const all = [...(host.members ? [] : host.file ? [host] : []), ...guests];
  const changes = new Set(guests.map((g) => g.change));
  const [only] = changes;
  const change: Change | undefined = host.change ?? (changes.size > 1 ? "modified" : only);
  const by = <T extends { id: string }>(list: T[]) => [...new Map(list.map((x) => [x.id, x])).values()];
  const { change: _, ...rest } = host;
  return {
    ...rest, ...(change && { change }),
    members: [...(host.members ?? []), ...all.flatMap((g) => g.members ?? [{ id: g.id, title: g.title || g.id.split(".").at(-1)!, service: g.service, facts: g.facts.map(([, v]) => v).join(" · ") }])],
    badges: by([...host.badges, ...guests.flatMap((g) => g.badges)]),
    details: by([...host.details, ...guests.flatMap((g) => g.details)]),
    open: [...new Set([...host.open, ...guests.flatMap((g) => g.open)])],
    exposed: host.exposed || guests.some((g) => g.exposed),
    changes: [...host.changes, ...guests.flatMap((g) => g.changes.map((c) => ({ ...c, path: `${g.title || g.id}: ${c.path}` })))],
  };
}

function groupBy(list: GNode[], key: (n: GNode) => string): Map<string, GNode[]> {
  const out = new Map<string, GNode[]>();
  for (const n of list) out.set(key(n), [...(out.get(key(n)) ?? []), n]);
  return out;
}

function virtual(id: string, title: string, container: boolean): GNode {
  return {
    id, type: id, container, virtual: true, external: false, cat: "edge", service: "", short: "", title, name: "", facts: [], subtitle: "", weight: 100,
    module: "", open: [], places: [], badges: [], details: [], file: "", line: 0, changes: [], print: new Map(),
  };
}

/** Keeps only what represents a flow of requests, events or data. */
function convert(source: Graph, nodes: Map<string, GNode>, ends: (id: string) => string[]): GEdge[] {
  const out = new Map<string, GEdge & { states: Set<Change | undefined> }>();
  const balanced = new Set(source.edges.filter((e) => e.kind === "traffic").map((e) => e.from));
  const above = (id: string): string[] => { const p = nodes.get(id)?.parent; return p ? [p, ...above(p)] : []; };
  for (const e of source.edges) if (e.kind !== "route") for (const [from, to] of pairs(e, source, ends)) {
    if (from === to || above(from).includes(to) || above(to).includes(from)) continue;
    const a = nodes.get(from)!, b = nodes.get(to)!;
    const kind = meaning(e, a, b, balanced);
    if (!kind) continue;
    const id = `${from}→${to}`, was = source.nodes.get(e.from);
    // After EventBridge rules are merged, the line remembers which rule created it.
    const rule = was?.type === RULE && from !== e.from ? [[was.name, ...was.facts.map(([, v]) => v)].filter(Boolean).join(", ")] : [];
    const notes = [...rule, ...e.notes.filter((n) => !/reference|^IAM$|_/.test(n))].filter(Boolean);
    const hit = out.get(id);
    if (!hit) { out.set(id, { id, from, to, kind, notes, via: [...e.via], reasons: e.reasons, states: new Set([e.change]) }); continue; }
    if (KIND_RANK.indexOf(kind) < KIND_RANK.indexOf(hit.kind)) hit.kind = kind;
    hit.notes = [...new Set([...hit.notes, ...notes])];
    hit.via = [...new Set([...hit.via, ...e.via])];
    hit.reasons = mergeReasons([...hit.reasons, ...e.reasons], KIND_RANK);
    hit.states.add(e.change);
  }
  for (const e of [...out.values()]) {
    const back = out.get(`${e.to}→${e.from}`);
    if (back && KIND_RANK.indexOf(back.kind) < KIND_RANK.indexOf(e.kind)) out.delete(e.id);
  }
  return [...out.values()].map(({ states, ...e }) => {
    const [only] = states, change = states.size === 1 ? only : "modified";
    return { ...e, ...(change && { change }) };
  });
}

/** Which icon is connected to which. `count.index` in the code that creates the connection pairs the copies one to one. */
function pairs(e: GEdge, source: Graph, ends: (id: string) => string[]): [string, string][] {
  const from = source.nodes.get(e.from)?.copies, to = source.nodes.get(e.to)?.copies;
  if (!from || !to) return ends(e.from).flatMap((a) => ends(e.to).map((b): [string, string] => [a, b]));
  const oneToOne = e.reasons.some((r) => r.steps.some((s) => s.hits.some((h) => /\b(count\.index|each\.(key|value))\b/.test(s.lines[h - s.start] ?? ""))));
  return from.flatMap((a, i) => to.flatMap((b, j) => {
    if (Object.entries(a.at).some(([k, v]) => b.at[k] !== undefined && b.at[k] !== v)) return [];
    if (oneToOne && i % to.length !== j % from.length) return [];
    return ends(a.id).flatMap((x) => ends(b.id).map((y): [string, string] => [x, y]));
  }));
}

function meaning(e: GEdge, a: GNode, b: GNode, balanced: Set<string>): EdgeKind | undefined {
  if (e.kind === "traffic") return "traffic";
  // API Gateway's permission to invoke a Lambda is a request someone waits for, not an event.
  if (e.kind === "event" && a.cat === "edge" && b.cat === "compute") return "traffic";
  if (a.container || b.container) return undefined;
  // Storage reads nothing by itself: such a line is only a side effect of a shared policy.
  if (e.kind !== "event" && a.cat === "storage") return undefined;
  if (e.kind === "event") return "event";
  if (a.cat === "security") return undefined;
  if (e.kind === "access") {
    // A load balancer sends requests only to its target groups, even if the rule allows more.
    if (BALANCER.test(a.type) && balanced.has(e.from)) return undefined;
    return STORES.has(b.cat) ? "data" : "access";
  }
  // The name of a queue or a table inside a build is only text for a config file.
  if (e.kind === "ref" && /^aws_code/.test(a.type) && !(b.type === "aws_ecr_repository" || (b.cat === "storage" && a.type === "aws_codepipeline"))) return undefined;
  if (e.kind === "ref" && (a.cat !== "compute" || !(STORES.has(b.cat) || b.cat === "messaging"))) return undefined;
  return b.cat === "messaging" ? "event" : "data";
}

/** Where users enter the system. */
function entrances(nodes: Map<string, GNode>, edges: GEdge[]): GEdge[] {
  const out: GEdge[] = [];
  const add = (from: string, to: string, why: string) => out.push({
    id: `${from}→${to}`, from, to, kind: "traffic", notes: [], via: [],
    reasons: [{ kind: "traffic", note: "", about: `There is no direct reference in the code. ${why}`, steps: [] }],
  });
  const fed = new Set(edges.filter((e) => e.kind === "traffic").map((e) => e.to));
  const feeds = new Set(edges.filter((e) => e.kind === "traffic").map((e) => e.from));
  const vpcOf = (n: GNode): string | undefined => { for (let at: GNode | undefined = n; at; at = nodes.get(at.parent ?? "")) if (VPC.test(at.type)) return at.id; return undefined; };
  for (const n of nodes.values()) {
    const direct = n.cat === "compute" && n.open.length > 0 && (n.across ?? [n.parent ?? ""]).every((id) => nodes.get(id)?.tone === "public");
    if (fed.has(n.id) || !(n.exposed || direct)) continue;
    const vpc = vpcOf(n);
    const gateway = vpc && [...nodes.values()].find((x) => x.type === "aws_internet_gateway" && x.parent === vpc);
    const why = n.exposed ? "The service accepts requests from the internet." : `The resource is in a public subnet and its security group is open to the internet: ${n.open.join(", ")}.`;
    if (gateway) { add(gateway.id, n.id, why); feeds.add(gateway.id); } else add(USERS, n.id, why);
  }
  for (const n of nodes.values()) if (/^aws_(internet_gateway|route53_zone|wafv2_web_acl)$/.test(n.type) && n.tone !== "private" && feeds.has(n.id) && !fed.has(n.id)) add(USERS, n.id, "This is an entry point: the service passes traffic on, but receives none from anything in this code.");
  return out;
}

/**
 * The way out to the internet: subnet → NAT Gateway → Internet Gateway → internet. Subnets that stand together and
 * leave through the same gateway share one line. An empty subnet has nobody to go out.
 */
function exits(source: Graph, nodes: Map<string, GNode>, edges: GEdge[]): GEdge[] {
  const out = new Map<string, GEdge>();
  const add = (from: string, to: string, e: Pick<GEdge, "via" | "reasons" | "change">) => {
    const id = `${from}→${to}`, hit = out.get(id);
    if (hit) { hit.reasons = mergeReasons([...hit.reasons, ...e.reasons], KIND_RANK); if (hit.change !== e.change) hit.change = "modified"; return; }
    out.set(id, { id, from, to, kind: "route", notes: [], via: [...e.via], reasons: e.reasons, ...(e.change && { change: e.change }) });
  };
  const fed = (gate: string, id: string) => edges.some((e) => e.from === gate && e.to === id);
  const routes = source.edges.filter((e) => e.kind === "route" && nodes.has(e.from) && nodes.has(e.to));
  for (const e of routes) {
    const zone = nodes.get(e.from)!, gate = nodes.get(e.to)!, inside = [...nodes.values()].filter((n) => n.parent === zone.id || n.across?.includes(zone.id));
    const nats = inside.filter((n) => n.type === "aws_nat_gateway");
    const from = nodes.get(zone.parent ?? "")?.type === GROUP ? zone.parent! : zone.id;
    if (gate.type === "aws_nat_gateway") { if (inside.length > nats.length && !nats.includes(gate)) add(from, gate.id, e); continue; }
    for (const n of nats) add(n.id, gate.id, e);
    // What the gateway sends requests to is already connected with it.
    if (inside.length > nats.length && !inside.some((n) => fed(gate.id, n.id))) add(from, gate.id, e);
  }
  const gates = new Set([...out.values()].map((e) => e.to).filter((id) => nodes.get(id)!.type === "aws_internet_gateway"));
  for (const id of gates) if (!edges.some((e) => e.from === USERS && e.to === id)) {
    add(id, INTERNET, { via: [], reasons: [{ kind: "route", note: "", about: "There is no direct reference in the code. An Internet Gateway connects its VPC with the internet.", steps: [] }] });
  }
  return [...out.values()];
}
