import { isKnown, typeDef, type EdgeKind } from "./catalog.ts";
import { KIND_RANK, type Change, type GEdge, type GNode, type Graph } from "./graph.ts";
import { mergeReasons } from "./snippet.ts";

/**
 * The AWS architecture derived from the Terraform graph, as an engineer would draw it.
 * Addresses, modules, variables and supporting resources stay on the Terraform tab.
 */
export const CLOUD = "cloud", USERS = "users";

/** How many identical neighbouring resources become one icon with a number. */
const STACK = 4;
const VPC = /^aws_(default_)?vpc$/, SUBNET = /^(aws_(default_)?subnet|tier)$/, BALANCER = /^aws_(a|e)?lb$/;
const STORES = new Set(["database", "storage"]);
/** On diagrams this is one service, no matter how many rules or secrets it holds. */
const HUBS = new Set(["aws_cloudwatch_event_rule", "aws_scheduler_schedule", "aws_secretsmanager_secret", "aws_ecr_repository"]);
const LABELS: Record<string, string> = {
  aws_cloudwatch_event_rule: "EventBridge", aws_cloudwatch_event_bus: "EventBridge", aws_scheduler_schedule: "EventBridge Scheduler",
  aws_rds_cluster: "Aurora", aws_rds_cluster_instance: "Aurora", aws_autoscaling_group: "EC2 Auto Scaling", aws_lb: "Load Balancer",
  aws_eks_node_group: "EKS Nodes", aws_eks_cluster: "EKS", aws_ecs_service: "ECS", aws_batch_job_queue: "AWS Batch",
  aws_egress_only_internet_gateway: "Egress-only Internet Gateway", aws_msk_cluster: "MSK (Kafka)", aws_customer_gateway: "On-premises network",
};

export interface AwsGraph extends Graph {
  /** Where to find a resource that was merged into another one. */
  alias: Map<string, string>;
}

/** At least this many equal regions become one frame. */
const REGIONS = 3;

/** `split`: stacks the person asked to see item by item. */
export function awsGraph(source: Graph, split: ReadonlySet<string> = new Set()): AwsGraph {
  const nodes = new Map<string, GNode>(), into = new Map<string, string>();
  const linked = new Set(source.edges.filter((e) => e.kind !== "ref").flatMap((e) => [e.from, e.to]));
  let hidden = 0;

  for (const n of source.nodes.values()) {
    if (n.type === "group") continue;
    if (!belongs(n, linked)) { hidden++; continue; }
    nodes.set(n.id, asAws(n));
  }

  const lookup = (id: string | undefined): string | undefined => {
    while (id && into.has(id)) id = into.get(id);
    return id && nodes.has(id) ? id : undefined;
  };
  const parentOf = (id: string | undefined): string | undefined => {
    for (let at = id; at; at = source.nodes.get(at)?.parent) { const hit = lookup(at); if (hit) return hit; }
    return undefined;
  };
  const absorb = (host: GNode, guests: GNode[]) => {
    for (const g of guests) { if (g.id === host.id) continue; into.set(g.id, host.id); nodes.delete(g.id); }
    nodes.set(host.id, combine(host, guests));
  };

  // Subnets with the same purpose in different zones are drawn as one frame.
  for (const t of [...nodes.values()].filter((n) => n.type === "tier")) {
    const zones = [...nodes.values()].filter((n) => n.parent === t.id && SUBNET.test(n.type));
    absorb({ ...t, type: "aws_subnet", virtual: false, count: sum(zones) }, zones);
  }
  // A database cluster is one database, not a frame with instances.
  for (const c of [...nodes.values()].filter((n) => n.type === "aws_rds_cluster")) {
    const own = [...nodes.values()].filter((n) => n.parent === c.id);
    const { count: _, ...rest } = c;
    absorb({ ...rest, ...(sum(own) > 1 && { count: sum(own) }) }, own);
  }
  for (const n of nodes.values()) {
    const parent = parentOf(n.parent);
    if (parent) n.parent = parent; else delete n.parent;
  }
  // A rule belongs to its bus.
  for (const e of source.edges) {
    const bus = nodes.get(lookup(e.from) ?? ""), rule = nodes.get(lookup(e.to) ?? "");
    if (bus?.type === "aws_cloudwatch_event_bus" && rule?.type === "aws_cloudwatch_event_rule") absorb(bus, [rule]);
  }
  for (const list of groupBy([...nodes.values()].filter((n) => HUBS.has(n.type)), (n) => `${n.type}|${n.parent ?? ""}`).values()) {
    if (list.length > 1) absorb({ ...plain(list[0]!), id: `hub:${list[0]!.type}|${list[0]!.parent ?? ""}` }, list);
  }

  for (const n of nodes.values()) for (const s of n.spans) {
    const zone = nodes.get(lookup(s) ?? "");
    if (zone && zone.id !== n.parent && zone.id !== n.id && !(zone.usedBy ??= []).includes(n.service)) zone.usedBy.push(n.service);
  }
  for (const list of sameRegions(nodes, convert(source, nodes, lookup))) {
    const [first, ...others] = list as [Map<string, GNode>, ...Map<string, GNode>[]];
    const region = first.get("")!, id = `stack:${region.id}`, names = list.map((r) => r.get("")!.title);
    if (split.has(id)) continue;
    absorb({ ...plain(region), id, service: "", title: `${list.length} regions with the same setup`, subtitle: names.join(", ") }, list.map((r) => r.get("")!));
    for (const [key, n] of first) if (key) {
      absorb({ ...n, title: n.title.replaceAll(region.title, "").replace(/[ _-]+$/, "").trim() }, others.map((r) => r.get(key)!));
    }
    for (const n of nodes.values()) if (n.parent === region.id) n.parent = id;
  }

  let edges = convert(source, nodes, lookup);
  // Identical resources with identical neighbours: one icon with a number.
  const around = new Map<string, string[]>();
  for (const e of edges) {
    around.set(e.from, [...(around.get(e.from) ?? []), `>${e.to}${e.kind}`]);
    around.set(e.to, [...(around.get(e.to) ?? []), `<${e.from}${e.kind}`]);
  }
  const sign = (n: GNode) => [n.type, n.parent, n.change, ...(around.get(n.id) ?? []).sort()].join("|");
  let stacked = false;
  for (const [key, list] of groupBy([...nodes.values()].filter((n) => !n.container && n.type !== "module"), sign)) {
    const id = `stack:${key}`;
    if (list.length < STACK || split.has(id)) continue;
    absorb({ ...plain(list[0]!), id, count: sum(list) }, list);
    stacked = true;
  }
  if (stacked) edges = convert(source, nodes, lookup);

  if (nodes.size) {
    const cloud = virtual(CLOUD, "AWS Cloud", true);
    for (const n of nodes.values()) if (!n.parent && n.type !== "aws_customer_gateway") n.parent = CLOUD;
    edges = [...entrances(nodes, edges), ...edges];
    nodes.set(CLOUD, cloud);
    if (edges.some((e) => e.from === USERS)) nodes.set(USERS, virtual(USERS, "Users", false));
  }

  const opaque = [...nodes.values()].filter((n) => n.type === "module").map((n) => n.title);
  const notes = [
    ...(opaque.length ? [`Contents unknown: ${opaque.join(", ")}. Run terraform init.`] : []),
    ...(hidden ? [`Supporting resources: ${hidden}, see the Terraform tab.`] : []),
  ];
  const alias = new Map<string, string>();
  for (const id of into.keys()) { const at = lookup(id); if (at) alias.set(id, at); }
  return { ...source, nodes, edges, notes, alias };
}

/**
 * Regions with the same resources and the same connections, for example a security baseline switched on everywhere.
 * Each group lists its regions as "place inside the region" → node.
 */
function sameRegions(nodes: Map<string, GNode>, edges: GEdge[]): Map<string, GNode>[][] {
  const regions = [...nodes.values()].filter((n) => n.type === "region");
  if (regions.length < REGIONS) return [];
  const home = new Map<string, { region: GNode; key: string }>();
  const parts = regions.map((region) => {
    const inside = new Map([["", region]]);
    const walk = (parent: string, path: string) => {
      const seen = new Map<string, number>();
      for (const n of [...nodes.values()].filter((x) => x.parent === parent).sort((a, b) => (a.id.replaceAll(region.title, "") < b.id.replaceAll(region.title, "") ? -1 : 1))) {
        const name = `${path}/${n.type}:${n.title.replaceAll(region.title, "")}`, i = seen.get(name) ?? 0;
        seen.set(name, i + 1);
        inside.set(`${name}#${i}`, n);
        home.set(n.id, { region, key: `${name}#${i}` });
        walk(n.id, `${name}#${i}`);
      }
    };
    walk(region.id, "");
    return inside;
  });
  const lines = new Map<GNode, string[]>();
  for (const e of edges) {
    const a = home.get(e.from), b = home.get(e.to);
    const end = (x: typeof a, id: string, self: GNode) => (x?.region === self ? x.key : id);
    for (const region of new Set([a?.region, b?.region])) if (region) lines.set(region, [...(lines.get(region) ?? []), `${end(a, e.from, region)}→${end(b, e.to, region)} ${e.kind}`]);
  }
  const groups = new Map<string, Map<string, GNode>[]>();
  for (const p of parts) {
    const region = p.get("")!, sign = JSON.stringify([region.change, [...p].map(([k, n]) => [k, n.count, n.change, n.tone]), (lines.get(region) ?? []).sort()]);
    if (p.size > 1) groups.set(sign, [...(groups.get(sign) ?? []), p]);
  }
  return [...groups.values()].filter((g) => g.length >= REGIONS);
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
  const zone = SUBNET.test(type);
  const service = type === "aws_route53_zone" && n.tone === "private" ? "Route 53 private zone" : zone ? (n.tone === "public" ? "Public subnet" : n.tone === "private" ? "Private subnet" : "Subnet") : (LABELS[type] ?? def?.label ?? n.service);
  return {
    ...rest, type, service, title: n.name, subtitle: n.facts.map(([, v]) => v).join(" · "), print: new Map(),
    ...(def && { cat: def.cat, short: def.short, weight: def.weight }),
    ...(n.type === "module" && !n.aws && { service: "External module", title: n.title }),
    container: VPC.test(type) || zone || type === "region",
    ...(type === "region" && place(n.title)), ...(type === "tier" && { title: tidy(n.title, service) }), ...(zone && type !== "tier" && { title: tidy(n.name, service) }),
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
  const known = [...service.toLowerCase().split(" "), "subnets", "ids?"].join("|");
  return name.replace(new RegExp(`^((${known})([ _-]+|$))+`, "i"), "").replace(new RegExp(`([ _-]+(${known}))+$`, "i"), "");
}

function plain(n: GNode): GNode {
  const { count: _, change: _c, ...rest } = n;
  return { ...rest, title: "", subtitle: "", facts: [], details: [], badges: [], changes: [], open: [], spans: [], file: "", line: 0 };
}

function combine(host: GNode, guests: GNode[]): GNode {
  const all = [...(host.members ? [] : host.file && !host.id.startsWith("tier:") ? [host] : []), ...guests];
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

const sum = (list: GNode[]): number => list.reduce((s, n) => s + (typeof n.count === "number" ? n.count : 1), 0);

function groupBy(list: GNode[], key: (n: GNode) => string): Map<string, GNode[]> {
  const out = new Map<string, GNode[]>();
  for (const n of list) out.set(key(n), [...(out.get(key(n)) ?? []), n]);
  return out;
}

function virtual(id: string, title: string, container: boolean): GNode {
  return {
    id, type: id, container, virtual: true, external: false, cat: "edge", service: "", short: "", title, name: "", facts: [], subtitle: "", weight: 100,
    module: "", open: [], spans: [], badges: [], details: [], file: "", line: 0, changes: [], print: new Map(),
  };
}

/** Keeps only what represents a flow of requests, events or data. */
function convert(source: Graph, nodes: Map<string, GNode>, lookup: (id: string) => string | undefined): GEdge[] {
  const out = new Map<string, GEdge & { states: Set<Change | undefined> }>();
  const balanced = new Set(source.edges.filter((e) => e.kind === "traffic").map((e) => e.from));
  const above = (id: string): string[] => { const p = nodes.get(id)?.parent; return p ? [p, ...above(p)] : []; };
  for (const e of source.edges) {
    const from = lookup(e.from), to = lookup(e.to);
    if (!from || !to || from === to || above(from).includes(to) || above(to).includes(from)) continue;
    const a = nodes.get(from)!, b = nodes.get(to)!;
    const kind = meaning(e, a, b, balanced);
    if (!kind) continue;
    const id = `${from}→${to}`, was = source.nodes.get(e.from);
    // After EventBridge rules are merged, the line remembers which rule created it.
    const rule = was && from !== e.from && HUBS.has(was.type) ? [[was.name, ...was.facts.map(([, v]) => v)].filter(Boolean).join(", ")] : [];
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
    const direct = n.cat === "compute" && n.open.length > 0 && nodes.get(n.parent ?? "")?.tone === "public";
    if (fed.has(n.id) || !(n.exposed || direct)) continue;
    const vpc = vpcOf(n);
    const gateway = vpc && [...nodes.values()].find((x) => x.type === "aws_internet_gateway" && x.parent === vpc);
    const why = n.exposed ? "The service accepts requests from the internet." : `The resource is in a public subnet and its security group is open to the internet: ${n.open.join(", ")}.`;
    if (gateway) { add(gateway.id, n.id, why); feeds.add(gateway.id); } else add(USERS, n.id, why);
  }
  for (const n of nodes.values()) if (/^aws_(internet_gateway|route53_zone|wafv2_web_acl)$/.test(n.type) && n.tone !== "private" && feeds.has(n.id) && !fed.has(n.id)) add(USERS, n.id, "This is an entry point: the service passes traffic on, but receives none from anything in this code.");
  return out;
}
