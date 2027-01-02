import { CATEGORY_LABEL, FACT_LABEL, moduleType, NAME_ATTRS, PLACE_ATTRS, typeDef, type Category, type EdgeKind, type TypeDef } from "./catalog.ts";
import { display, evaluate, follow, type Value } from "./evaluate.ts";
import { attr, pick, type Block, type Expr, type Place } from "./hcl.ts";
import { exprGrants, resourceGrants, useOf, type Grant } from "./iam.ts";
import { inputsOf, type Input } from "./inputs.ts";
import { blockTargets, join, targets, type Module, type Project, type Resource, type Scope, type Target } from "./project.ts";
import { chain, mergeReasons, SECRET, Snippets, type Reason, type Snippet } from "./snippet.ts";

export type Change = "added" | "removed" | "modified" | "affected";
export interface PropChange { path: string; before?: string; after?: string }

export interface Badge { id: string; short: string; label: string; change?: Change }
export interface Detail { id: string; label: string; file: string; line: number }

export interface GNode {
  id: string;
  type: string;
  /** A frame in the network lens. In the "Terraform" lens, modules are the frames. */
  container: boolean;
  /** A container that is not in the code: a subnet group, a region, a category. */
  virtual: boolean;
  /** Described outside this code (`data`) or in an unavailable module. */
  external: boolean;
  cat: Category;
  service: string;
  short: string;
  title: string;
  /** The name in AWS without a trace of Terraform variables. Empty if there is no meaningful name. */
  name: string;
  /** Characteristics whose values are known: CIDR, type, engine. */
  facts: [string, string][];
  /** What a module with unavailable code actually creates. Empty string: nothing important. */
  aws?: string;
  /** Accepts requests from the internet. */
  exposed?: boolean;
  /** Resources merged into this one on the AWS architecture. */
  members?: { id: string; title: string; service: string; facts: string }[];
  subtitle: string;
  weight: number;
  parent?: string;
  module: string;
  /** Number of instances; "?" when it cannot be known without a plan. */
  count?: number | "?";
  tone?: "public" | "private";
  /** Ports open to the whole internet. */
  open: string[];
  /** Exact subnets or networks the resource works in: `aws_subnet.app[0]`. */
  places: string[];
  /** Repeated with `count` or `for_each`: what differs between the copies. */
  copies?: Copy[];
  /** The subnets that the resource uses when there are several. It is drawn as one wide box across them. */
  across?: string[];
  badges: Badge[];
  details: Detail[];
  file: string;
  line: number;
  change?: Change;
  changes: PropChange[];
  /** Attributes of the resource itself and its details, for comparing versions. */
  print: Map<string, string>;
}

/** One copy of a repeated resource. In AWS it is a separate resource, so the architecture draws it separately. */
export interface Copy {
  /** The full address, as Terraform writes it: `aws_subnet.app[0]`. */
  id: string;
  /** Repeated resource or module → which copy of it this is. */
  at: Record<string, string>;
  name: string;
  facts: [string, string][];
  subtitle: string;
  places: string[];
  /** The state of this copy when it differs from the whole resource. `null`: nothing changed. */
  change?: Change | null;
}

export interface GEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  notes: string[];
  /** Addresses the connection was derived from. */
  via: string[];
  /** The code that created the connection. The most important reason comes first. */
  reasons: Reason[];
  change?: Change;
}

/** A Terraform block and the values of the variables it uses. */
export interface CodeBlock {
  id: string;
  label: string;
  snippet: Snippet;
  /** The code comes from the old version: it is not in the working files. */
  removed?: true;
  inputs: (Omit<Input, "targets" | "at"> & { links: { id: string; label: string }[]; at?: { file: string; path: string; line: number } })[];
}

export interface Label { id: string; type: string; short: string; service: string; title: string; members: string[]; file: string; line: number; print: Map<string, string> }

export interface Graph {
  nodes: Map<string, GNode>;
  edges: GEdge[];
  /** Literal references in the code: `from` mentions `to`. */
  refs: GEdge[];
  labels: Map<string, Label>;
  /** In the code but not on the canvas: details without an owner and labels without users. */
  unplaced: Detail[];
  /** What the diagram does not show or could not determine. */
  notes: string[];
  moved: { from: string; to: string }[];
  /** Code by address. Computed on demand, because only the selected resource needs it. */
  code: (id: string) => CodeBlock | undefined;
}

const GENERIC = new Set(["this", "main", "default", "example"]);
const VPC = /^aws_(default_)?vpc$/;
/** Build tools receive names to put them into a config file: they do not work with the database themselves. */
const BUILD = /^aws_(codebuild_project|codepipeline|codedeploy_app)$/;
/** Module inputs that carry permissions rather than settings. */
const POLICY_INPUT = /polic(y|ies)|statement/;
/** More neighbours than this, and "one of them is the client" becomes a guess. */
const MAX_NEAR = 2;
/** So many separate icons help nobody, so the resource stays one icon with a number. */
const MAX_COPIES = 100;
const MAX_ACCESS_PAIRS = 400;
export const KIND_RANK: EdgeKind[] = ["traffic", "event", "data", "access", "route", "ref"];

/** A found node or label and the lines that led to it. */
interface Hit { id: string; trail: Place[] }

export function buildGraph(project: Project): Graph {
  return new Builder(project).build();
}

class Builder {
  private readonly nodes = new Map<string, GNode>();
  private readonly labels = new Map<string, Label>();
  private readonly edges = new Map<string, GEdge>();
  private readonly notes: string[] = [];
  private readonly unplaced: Detail[] = [];
  private readonly active: Resource[];
  private readonly project: Project;
  private readonly snippets: Snippets;
  private readonly refCache = new Map<string, Target[]>();
  /** target group → the listeners that reference it. */
  private readonly listenersOf = new Map<string, Resource[]>();
  private readonly detailsOf = new Map<string, Resource[]>();
  private readonly slotsOf = new Map<Module, Slot[]>();
  /** subnet or network → its route tables, and the lines that attach them. */
  private readonly tablesOf = new Map<string, { table: string; picks?: string[]; trail: Place[] }[]>();
  private readonly scopes = new Map<string, Scope["copy"]>();

  constructor(project: Project) {
    this.project = project;
    this.snippets = new Snippets(project.texts, project.root.dir, new Map(project.modules.flatMap((m) => m.files.map((f) => [f, m.blocks.filter((b) => b.file === f)] as const))));
    this.active = [...project.resources.values()].filter((r) => r.mode === "managed" && instances(r) !== 0);
  }

  build(): Graph {
    this.createNodes();
    this.indexDetails();
    this.placeContainers();
    this.markSubnets();
    this.groupSubnets();
    this.placeNodes();
    this.attachDetails();
    this.linkNodes();
    this.dropUnusedExternal();
    this.groupRegional();
    this.reportGaps();
    return {
      nodes: this.nodes, edges: [...this.edges.values()], refs: this.references(), labels: this.labels,
      unplaced: this.unplaced, notes: this.notes, moved: this.project.moved, code: (id) => this.code(id),
    };
  }

  private code(id: string): CodeBlock | undefined {
    const r = this.project.resources.get(id);
    // Subnets of an unavailable VPC module have no block of their own: the module call describes them.
    const m = r ? undefined : this.project.modules.find((x) => x.call && (x.address === id || (x.opaque && id.startsWith(`${x.address}.`))));
    const block = r?.block ?? m?.call;
    if (!block) return undefined;
    const inputs = inputsOf(block, { module: r?.module ?? m!.parent!, block }).map(({ targets: found, at, ...rest }) => ({
      ...rest, links: found.map((t) => this.linkTo(t)), ...(at && { at: { ...at, path: this.snippets.pathOf(at.file) } }),
    }));
    return { id, label: r ? typeDef(r.type).label : "Module call", snippet: this.snippets.block(block), inputs };
  }

  private linkTo(t: Target): { id: string; label: string } {
    if (t.kind === "resource") return { id: t.resource.address, label: `${typeDef(t.resource.type).label} ${title(t.resource)}` };
    const subnets = /^([a-z]+)_subnet/.exec(t.output), id = subnets && `${t.module.address}.${subnets[1]}_subnets`;
    return { id: id && this.nodes.has(id) ? id : t.module.address, label: `${t.module.address}.${t.output}` };
  }

  // Creation

  private createNodes(): void {
    for (const r of this.active) {
      const def = typeDef(r.type);
      if (def.role === "container" || def.role === "node") this.nodes.set(r.address, this.toNode(r, def));
      if (def.role === "label") this.addLabel(r.address, r.type, def.short, def.label, title(r), r.block);
    }
    for (const m of this.project.modules) if (m.opaque && instancesOfModule(m) !== 0) this.addOpaqueModule(m);
  }

  private addLabel(id: string, type: string, short: string, service: string, name: string, block: Block): void {
    this.labels.set(id, { id, type, short, service, title: name, members: [], file: block.file, line: block.line, print: printOf(block, { module: this.moduleOf(id), block }) });
  }

  private moduleOf(id: string): Module {
    return this.project.resources.get(id)?.module ?? this.project.modules.find((m) => m.address === id)?.parent ?? this.project.root;
  }

  /** All copies of a module: it may be repeated together with the modules around it. */
  private moduleSlots(m: Module): Slot[] {
    let hit = this.slotsOf.get(m);
    if (!hit) this.slotsOf.set(m, (hit = m.parent && m.call ? repeated(this.moduleSlots(m.parent), m.address, `module.${m.name}`, m.call, { module: m.parent, block: m.call }) : [{ id: "", at: {}, label: "", copy: {} }]));
    return hit;
  }

  private copiesOf(slots: Slot[], id: string, block: Block, scope: Scope, def: TypeDef, fallback: string): Copy[] {
    const list = slots.map((s): Copy => {
      const own: Scope = { ...scope, copy: s.copy };
      this.scopes.set(s.id, s.copy);
      return { id: s.id, at: s.at, name: awsName(block, own, fallback, def), facts: factsOf(block, own, def), subtitle: subtitleOf(block, own, def), places: [] };
    });
    // Copies that are called the same can only be told apart by their number or key.
    const same = new Set(list.map((c) => c.name)).size < list.length;
    return same ? list.map((c, i) => ({ ...c, name: [c.name, slots[i]!.label].filter(Boolean).join(" ") })) : list;
  }

  /** The exact copies of a repeated container that a reference means. `at` is the copy we look from. */
  private exact(id: string, picks: string[] | undefined, at: Record<string, string>): string[] {
    const all = this.nodes.get(id)?.copies;
    if (!all) return [id];
    // Inside a repeated module, everything belongs to the same copy of the module.
    const near = all.filter((c) => Object.entries(c.at).every(([k, v]) => k === id || at[k] === undefined || at[k] === v));
    const list = near.length ? near : all;
    const chosen = picks && list.filter((c, i) => picks.some((p) => c.at[id] === p || (/^\d+$/.test(p) && c.at[id] !== undefined && Number(p) >= list.length && Number(p) % list.length === i)));
    return (chosen?.length ? chosen : list).map((c) => c.id);
  }

  private toNode(r: Resource, def: TypeDef): GNode {
    const slots = manyOf(r) ? repeated(this.moduleSlots(r.module), r.address, r.address.slice(r.module.address ? r.module.address.length + 1 : 0), r.block, { module: r.module, block: r.block }) : [];
    const scope: Scope = { module: r.module, block: r.block, ...(slots.length === 1 && { copy: slots[0]!.copy }) };
    const subtitle = subtitleOf(r.block, scope, def);
    const n = instances(r);
    return {
      ...blank(r.address, r.type, def), container: def.role === "container", external: r.mode === "data",
      title: title(r), name: awsName(r.block, scope, def.cat === "network" ? r.name : nameOf(r), def), facts: factsOf(r.block, scope, def),
      ...(isPrivateZone(r.type, r.block, scope) && { tone: "private" as const }), exposed: isExposed(r.type, r.block, scope), subtitle, module: r.module.address, file: r.block.file, line: r.block.line,
      print: printOf(r.block, { module: r.module, block: r.block }),
      ...(n !== 1 && { count: n }),
      ...(slots.length > 1 && { copies: this.copiesOf(slots, r.address, r.block, scope, def, def.cat === "network" ? r.name : nameOf(r)) }),
    };
  }

  /** The module's code is unavailable. We recognise the most common modules by name; the rest are plain cards. */
  private addOpaqueModule(m: Module): void {
    const call = m.call!;
    const scope: Scope = { module: m.parent!, block: call };
    const source = m.source ?? "";
    if (/security-group|\/iam\b/.test(source)) {
      const sg = source.includes("security-group");
      return this.addLabel(m.address, sg ? "aws_security_group" : "aws_iam_role", sg ? "SG" : "IAM", `Module ${source}`, m.name, call);
    }
    const vpc = /(^|\/)vpc(\/|$)/.test(source);
    const def = vpc ? typeDef("aws_vpc") : { ...typeDef("module"), cat: "module" as const, label: `Module ${source}`, short: "MOD", weight: 50 };
    const n = instancesOfModule(m), real = vpc ? undefined : moduleType(source);
    const slots = typeof n === "number" && n <= MAX_COPIES ? this.moduleSlots(m) : [];
    const base: GNode = {
      ...blank(m.address, vpc ? "aws_vpc" : "module", def), container: vpc, external: true, title: m.name,
      name: awsName(call, scope, m.name, real ? typeDef(real) : def), facts: vpc && known(attr(call, "cidr"), scope) ? [["CIDR", known(attr(call, "cidr"), scope)]] : [],
      ...(real !== undefined && { aws: real, exposed: isExposed(real, call, scope) }),
      subtitle: vpc ? shortText(attr(call, "cidr"), scope) : source, module: m.parent!.address,
      file: call.file, line: call.line, print: printOf(call, scope),
      ...(n !== 1 && { count: n }),
      ...(slots.length > 1 && { copies: this.copiesOf(slots, m.address, call, scope, real ? typeDef(real) : def, m.name) }),
    };
    this.nodes.set(m.address, base);
    if (vpc) for (const a of call.attrs) if (/^[a-z]+_subnets$/.test(a.name)) this.moduleSubnets(m, a.name);
  }

  /** A subnet group inside an unavailable VPC module: `module.vpc.private_subnets`. */
  private moduleSubnets(m: Module, name: string): string {
    const id = `${m.address}.${name}`;
    if (!this.nodes.has(id)) {
      const size = evaluate(attr(m.call!, name), { module: m.parent!, block: m.call! });
      const def = typeDef("aws_subnet");
      this.nodes.set(id, {
        ...blank(id, "aws_subnet", def), container: true, external: true, title: name.replace(/_subnets$/, ""), name: name.replace(/_subnets$/, ""),
        facts: Array.isArray(size) ? [["CIDR", shortValue(size)]] : [],
        subtitle: Array.isArray(size) ? shortValue(size) : "", parent: m.address, places: [m.address], module: m.parent!.address,
        tone: name.startsWith("public") ? "public" : "private", file: m.call!.file, line: m.call!.line,
        ...(Array.isArray(size) ? size.length > 1 && { count: size.length, copies: size.map((v, i): Copy => ({
          id: `${id}[${i}]`, at: { [id]: String(i) }, name: `${name.replace(/_subnets$/, "")} ${i + 1}`, facts: [["CIDR", shortValue(v)]], subtitle: shortValue(v), places: [m.address],
        })) } : { count: "?" as const }),
      });
    }
    return id;
  }

  // References

  private refs(r: Resource): Target[] {
    let hit = this.refCache.get(r.address);
    if (!hit) this.refCache.set(r.address, (hit = blockTargets(r.block, r.module)));
    return hit;
  }

  private at(r: Resource, path: string): Target[] {
    return pick(r.block, path).flatMap((e) => targets(e, { module: r.module, block: r.block }));
  }

  private indexDetails(): void {
    for (const r of this.active) {
      if (/^aws_(a?lb)_listener(_rule)?$/.test(r.type)) {
        for (const t of this.refs(r)) if (t.kind === "resource" && t.resource.type.endsWith("lb_target_group")) push(this.listenersOf, t.resource.address, r);
      }
    }
    for (const r of this.active) {
      if (typeDef(r.type).role !== "detail") continue;
      for (const h of this.holders(r)) push(this.detailsOf, h.id, r);
    }
  }

  /** Who a resource belongs to: a node or a label. */
  private holders(r: Resource, seen = new Set<string>()): Hit[] {
    if (this.nodes.has(r.address) || this.labels.has(r.address)) return [{ id: r.address, trail: [] }];
    if (seen.has(r.address)) return [];
    seen.add(r.address);
    // `data "aws_network_interface"` looks up an address of something we already have.
    if (r.mode === "data" && r.type === "aws_network_interface") return uniqHits(this.refs(r).flatMap((t) => this.holdersOf(t, seen)));
    const def = typeDef(r.type);
    if (def.role !== "detail") return [];
    if (r.type.endsWith("lb_target_group")) {
      return uniqHits((this.listenersOf.get(r.address) ?? []).flatMap((l) => {
        const mention = this.refs(l).find((t) => t.kind === "resource" && t.resource === r)?.trail ?? [];
        return this.holders(l, seen).map((h) => ({ id: h.id, trail: [...mention, ...h.trail] }));
      }));
    }
    const owner = def.owner ?? [];
    for (const a of owner) {
      // "*" means an unknown type of setting: we treat the first mentioned resource as the owner.
      const found = uniqHits((a === "*" ? this.refs(r) : this.at(r, a)).flatMap((t) => this.holdersOf(t, seen)));
      if (found.length) return a === "*" ? found.slice(0, 1) : found;
    }
    // A region has one Config recorder, so the channel next to it is its own.
    if (r.type === "aws_config_delivery_channel") return this.active.filter((x) => x.type === "aws_config_configuration_recorder" && x.module === r.module).map((x) => ({ id: x.address, trail: [] }));
    return [];
  }

  private holdersOf(t: Target, seen = new Set<string>()): Hit[] {
    if (t.kind === "resource") return this.holders(t.resource, seen).map((h) => ({ id: h.id, trail: [...t.trail, ...h.trail] }));
    return this.nodes.has(t.module.address) || this.labels.has(t.module.address) ? [{ id: t.module.address, trail: t.trail }] : [];
  }

  /** Nodes and labels an attribute leads to. */
  private hits(r: Resource, path: string): Hit[] {
    return uniqHits(this.at(r, path).flatMap((t) => this.holdersOf(t)));
  }

  // Placement

  /** The containers a reference points to, down to the exact copy. Through a subnet group we go to its subnets. */
  private containers(t: Target, from: Record<string, string> = {}): string[] {
    if (t.kind === "module") {
      const node = this.nodes.get(t.module.address);
      if (node?.type !== "aws_vpc") return [];
      const m = /^([a-z]+)_subnet/.exec(t.output);
      return this.exact(m ? this.moduleSubnets(t.module, `${m[1]}_subnets`) : node.id, m ? t.picks : undefined, from);
    }
    const r = t.resource;
    if (/_subnet_group$/.test(r.type)) return this.at(r, "subnet_ids").flatMap((x) => this.containers(x, from));
    if (r.type === "aws_batch_compute_environment") return this.at(r, "compute_resources.subnets").flatMap((x) => this.containers(x, from));
    if (r.mode === "data") return this.externalContainer(r, t.picks, from);
    return this.nodes.get(r.address)?.container ? this.exact(r.address, t.picks, from) : [];
  }

  /** `data "aws_vpc"`: the network was created elsewhere, but our resources live in it. */
  private externalContainer(r: Resource, picks: string[] | undefined, from: Record<string, string>): string[] {
    const type = { aws_vpc: "aws_vpc", aws_subnet: "aws_subnet", aws_subnets: "aws_subnet", aws_subnet_ids: "aws_subnet" }[r.type];
    if (!type) return [];
    // `data "aws_subnet" { id = aws_subnet.app.id }` is that same subnet, not a new one.
    const known = uniq(["id", "ids", "subnet_id"].flatMap((a) => this.at(r, a)).flatMap((t) => this.containers(t)));
    if (known.length) return known;
    if (!this.nodes.has(r.address)) {
      const node = this.toNode({ ...r, type }, typeDef(type));
      // `data "aws_subnets"` finds several subnets, but how many is unknown.
      if (type !== r.type) { node.count = "?"; delete node.copies; }
      this.nodes.set(r.address, node);
      if (type === "aws_subnet") {
        const parent = this.refs(r).flatMap((t) => this.containers(t)).find((c) => this.nodes.get(blockOf(c))?.type === "aws_vpc");
        if (parent) { node.parent = blockOf(parent); node.places = [parent]; }
      }
    }
    return this.exact(r.address, picks, from);
  }

  private place(node: GNode, block: Block, scope: Scope): void {
    const find = (group: string[], own: Scope, at: Record<string, string>) =>
      uniq(group.flatMap((path) => pick(block, path)).flatMap((e) => targets(e, own)).flatMap((t) => this.containers(t, at)).filter((c) => blockOf(c) !== node.id));
    for (const group of PLACE_ATTRS) {
      const found = find(group, scope, {});
      if (!found.length) continue;
      node.places = found;
      for (const c of node.copies ?? []) c.places = find(group, { ...scope, copy: this.scopes.get(c.id) }, c.at);
      const parent = this.commonAncestor(uniq(found.map(blockOf)));
      if (parent && parent !== node.id) node.parent = parent;
      return;
    }
    // A default subnet never names its network: it is always the default one of the same region.
    const home = node.type === "aws_default_subnet" && [...this.nodes.values()].find((n) => n.type === "aws_default_vpc" && n.module === node.module);
    if (home) { node.parent = home.id; node.places = [home.id]; return; }
    // The network is not specified directly, but the security group belongs to a specific VPC.
    const vpc = blockTargets(block, scope.module).flatMap((t) => (t.kind === "resource" && t.resource.type === "aws_security_group" ? this.at(t.resource, "vpc_id") : [])).flatMap((t) => this.containers(t))[0];
    if (vpc && blockOf(vpc) !== node.id) { node.parent = blockOf(vpc); node.places = [vpc]; }
  }

  private placeContainers(): void {
    // A copy, because external containers are added during the walk.
    for (const n of [...this.nodes.values()]) {
      const r = this.project.resources.get(n.id);
      if (n.container && r) this.place(n, r.block, { module: r.module, block: r.block });
    }
  }

  private placeNodes(): void {
    for (const n of [...this.nodes.values()]) {
      // A database cluster is a frame too, but its place depends on how the subnets were grouped.
      if (n.container && n.type !== "aws_rds_cluster") continue;
      const r = this.project.resources.get(n.id);
      if (r) {
        this.place(n, r.block, { module: r.module, block: r.block });
        // EFS does not know its own network: its mount targets do.
        if (!n.parent) {
          const c = uniq((this.detailsOf.get(n.id) ?? []).filter((d) => d.type === "aws_efs_mount_target").flatMap((d) => this.at(d, "subnet_id")).flatMap((t) => this.containers(t)));
          const parent = c.length ? this.commonAncestor(uniq(c.map(blockOf))) : undefined;
          if (parent) { n.parent = parent; n.places = c; }
        }
        continue;
      }
      const m = this.project.modules.find((x) => x.address === n.id);
      if (m?.call) this.place(n, m.call, { module: m.parent!, block: m.call });
    }
  }

  private chain(id: string): string[] {
    const out: string[] = [];
    for (let at: string | undefined = id; at && !out.includes(at); at = this.nodes.get(at)?.parent) out.push(at);
    return out;
  }

  private commonAncestor(ids: string[]): string | undefined {
    const [first, ...rest] = ids.map((i) => this.chain(i));
    return first?.find((c) => rest.every((r) => r.includes(c)));
  }

  /**
   * A subnet is public when its route table leads to an Internet Gateway. Without a table of its own it uses
   * the main one of its VPC. `map_public_ip_on_launch` only hands out addresses: without a route they are useless.
   */
  private markSubnets(): void {
    const resources = (r: Resource, path: string) => this.at(r, path).flatMap((t) => (t.kind === "resource" ? [t.resource] : []));
    const toIgw = (r: Resource, path: string) => resources(r, path).some((t) => t.type === "aws_internet_gateway");
    /** The main table of a VPC is known by the VPC itself: `aws_vpc.x.main_route_table_id`. */
    const isPublic = new Set<string>(), main = new Map<string, string>(), tables = new Map<string, string[]>();
    for (const r of this.active) {
      if (r.type === "aws_default_route_table") for (const v of resources(r, "default_route_table_id")) main.set(v.address, r.address);
      if (r.type === "aws_main_route_table_association") for (const v of resources(r, "vpc_id")) for (const t of resources(r, "route_table_id")) main.set(v.address, t.address);
      if (/^aws_(default_)?route_table$/.test(r.type) && toIgw(r, "route.gateway_id")) isPublic.add(r.address);
      if (r.type === "aws_route" && toIgw(r, "gateway_id")) for (const t of resources(r, "route_table_id")) isPublic.add(t.address);
      if (r.type === "aws_route_table_association") for (const n of resources(r, "subnet_id")) for (const t of this.at(r, "route_table_id")) if (t.kind === "resource") {
        push(tables, n.address, t.resource.address);
        push(this.tablesOf, n.address, { table: t.resource.address, trail: t.trail, ...(t.picks && { picks: t.picks }) });
      }
    }
    for (const [vpc, table] of main) push(this.tablesOf, vpc, { table, trail: [] });
    const leads = (table: string) => isPublic.has(table) || isPublic.has(main.get(table) ?? "");
    for (const n of this.nodes.values()) {
      if (n.type === "aws_default_subnet") n.tone = "public";
      if (n.type !== "aws_subnet" || n.tone) continue;
      const r = this.project.resources.get(n.id);
      if (!r || r.mode === "data") continue;
      const own = tables.get(n.id), vpc = this.project.resources.get(n.parent ?? "");
      if (own) n.tone = own.some(leads) ? "public" : "private";
      else if (vpc?.mode === "managed") n.tone = leads(vpc.address) ? "public" : "private";
      // The network was created elsewhere and we cannot see its routes, so the setting is the only sign.
      else if (evaluate(attr(r.block, "map_public_ip_on_launch"), { module: r.module, block: r.block }) === true) n.tone = "public";
    }
  }

  /** `private_a` and `private_b` are one logical group in different zones. */
  private groupSubnets(): void {
    const groups = new Map<string, GNode[]>(), plain = new Map<string, GNode>();
    for (const n of this.nodes.values()) {
      const name = this.project.resources.get(n.id)?.name;
      if (n.type !== "aws_subnet" || !n.parent || !name) continue;
      const stem = /^(.+?)[_-]?(?:(?:az|zone)?[_-]?(?:\d+[a-f]?|(?<=[_-])[a-f])|(?<=[_-])(?:one|two|three|first|second|third))$/.exec(name)?.[1]?.replace(/[_-]+$/, "");
      const key = (x: string) => `tier:${n.parent}/${x}/${n.tone ?? ""}`;
      if (stem) push(groups, key(stem), n); else plain.set(key(name), n);
    }
    // `public_subnet` next to `public_subnet2` is the first of the same series.
    for (const [id, n] of plain) groups.get(id)?.unshift(n);
    for (const [id, members] of groups) {
      const first = members[0]!;
      if (members.length < 2) continue;
      const stem = id.split("/").at(-2)!;
      this.nodes.set(id, {
        ...blank(id, "tier", { ...typeDef("aws_subnet"), label: "Subnet group", weight: 45 }), container: true, virtual: true,
        title: stem, subtitle: `subnets: ${members.length}, different zones`, parent: first.parent!, module: first.module,
        file: first.file, line: first.line, ...(first.tone && { tone: first.tone }),
      });
      for (const m of members) m.parent = id;
    }
  }

  private groupRegional(): void {
    const regionOf = (n: GNode): string | undefined => {
      const r = this.project.resources.get(n.id);
      const m = r?.module ?? this.moduleOf(n.id);
      return providerRegion(r ? attr(r.block, "provider") : undefined, m);
    };
    // CloudFront and Route 53 belong to the whole account, so they stay outside the regions.
    const top = [...this.nodes.values()].filter((n) => !n.parent && !this.isGlobal(n));
    const regions = new Map(top.map((n) => [n.id, regionOf(n) ?? "main region"]));
    if (new Set(regions.values()).size > 1) {
      for (const n of top) {
        const name = regions.get(n.id)!;
        n.parent = this.virtualGroup(`region:${name}`, name, "Region", "network", 95, undefined);
      }
    }
    const byCat = new Map<string, GNode[]>();
    for (const n of top) if (!n.container && n.cat !== "edge" && n.cat !== "module") push(byCat, `group:${n.parent ?? ""}/${n.cat}`, n);
    for (const [id, list] of byCat) {
      if (list.length < 3) continue;
      const { cat, parent } = list[0]!;
      this.virtualGroup(id, CATEGORY_LABEL[cat], "Regional services", cat, 50, parent);
      for (const n of list) n.parent = id;
    }
  }

  private isGlobal(n: GNode): boolean {
    const r = this.project.resources.get(n.id);
    if (n.type === "aws_wafv2_web_acl" && r) return evaluate(attr(r.block, "scope"), { module: r.module, block: r.block }) === "CLOUDFRONT";
    return Boolean(typeDef(n.aws || n.type).global);
  }

  private virtualGroup(id: string, name: string, service: string, cat: Category, weight: number, parent: string | undefined): string {
    if (!this.nodes.has(id)) {
      this.nodes.set(id, { ...blank(id, id.startsWith("region:") ? "region" : "group", { role: "container", cat, label: service, short: "", weight }), container: true, virtual: true, title: name, ...(parent && { parent }) });
    }
    return id;
  }

  // Labels, details, connections

  /** Everything a resource references, together with shared details: launch template, task definition, policy. */
  private reach(r: Resource): { nodes: Map<string, Place[]>; labels: Set<string>; parts: Resource[] } {
    const out = { nodes: new Map<string, Place[]>(), labels: new Set<string>(), parts: [] as Resource[] };
    const seen = new Set([r.address]);
    const visit = (ts: Target[], before: Place[]) => {
      for (const t of ts) {
        const id = t.kind === "resource" ? t.resource.address : t.module.address, trail = [...before, ...t.trail];
        if (this.nodes.has(id)) { if (!out.nodes.has(id)) out.nodes.set(id, trail); continue; }
        if (this.labels.has(id)) { out.labels.add(id); continue; }
        if (t.kind !== "resource" || seen.has(id)) continue;
        seen.add(id);
        // A build only rewrites the image in a task definition: the roles and repositories of the task are not its own.
        const part = typeDef(t.resource.type).role === "part" && !(BUILD.test(r.type) && t.resource.type === "aws_ecs_task_definition");
        if (part) out.parts.push(t.resource);
        if (part || t.resource.type === "aws_iam_policy_document") visit(this.refs(t.resource), trail);
      }
    };
    visit(this.refs(r), []);
    return out;
  }

  private attachDetails(): void {
    const owned = new Set<string>();
    for (const n of this.nodes.values()) {
      const r = this.project.resources.get(n.id);
      const own = this.detailsOf.get(n.id) ?? [];
      const reach = r ? this.reach(r) : this.moduleReach(n.id);
      const labels = new Set(reach.labels);
      if (n.type === "aws_sfn_state_machine" && r) this.passJobRole(r, labels, reach.nodes);
      for (const d of own) for (const l of this.reach(d).labels) labels.add(l);
      for (const d of [...own, ...reach.parts]) {
        owned.add(d.address);
        n.details.push(toDetail(d));
        for (const [k, v] of printOf(d.block, { module: d.module, block: d.block })) n.print.set(`${short(d)}: ${k}`, v);
      }
      for (const id of [...labels].sort()) {
        const l = this.labels.get(id)!;
        l.members.push(n.id);
        n.badges.push({ id, short: l.short, label: l.title });
      }
    }
    for (const l of this.labels.values()) {
      for (const d of this.detailsOf.get(l.id) ?? []) {
        owned.add(d.address);
        for (const [k, v] of printOf(d.block, { module: d.module, block: d.block })) l.print.set(`${short(d)}: ${k}`, v);
        const reach = this.reach(d);
        for (const p of reach.parts) owned.add(p.address);
      }
    }
    for (const r of this.active) {
      const role = typeDef(r.type).role;
      if ((role === "detail" || role === "part" || role === "hidden") && !owned.has(r.address)) this.unplaced.push(toDetail(r));
    }
    for (const l of this.labels.values()) if (!l.members.length) this.unplaced.push({ id: l.id, label: l.service, file: l.file, line: l.line });
  }

  /** The definition names the role a job will run with. It is the job's role, not the state machine's. */
  private passJobRole(r: Resource, labels: Set<string>, found: Map<string, Place[]>): void {
    const own = new Set(this.hits(r, "role_arn").map((h) => h.id));
    const job = [...found.keys()].map((id) => this.nodes.get(id)!).find((n) => n.type === "aws_emrserverless_application");
    for (const id of labels) {
      const l = this.labels.get(id)!;
      if (l.type !== "aws_iam_role" || own.has(id)) continue;
      labels.delete(id);
      if (!job) continue;
      l.members.push(job.id);
      job.badges.push({ id, short: l.short, label: l.title });
    }
  }

  private moduleReach(id: string, skip?: RegExp): ReturnType<Builder["reach"]> {
    const out = { nodes: new Map<string, Place[]>(), labels: new Set<string>(), parts: [] as Resource[] };
    const m = this.project.modules.find((x) => x.address === id);
    if (!m?.call) return out;
    const attrs = m.call.attrs.filter((a) => skip !== POLICY_INPUT || !POLICY_INPUT.test(a.name)), found = blockTargets({ ...m.call, attrs }, m.parent!);
    for (const h of uniqHits(found.flatMap((t) => this.holdersOf(t)))) {
      if (this.nodes.has(h.id)) out.nodes.set(h.id, h.trail); else out.labels.add(h.id);
    }
    for (const t of found) if (t.kind === "resource" && /^aws_iam_policy/.test(t.resource.type)) {
      for (const [to, trail] of this.reach(t.resource).nodes) if (!out.nodes.has(to)) out.nodes.set(to, [...t.trail, ...trail]);
    }
    return out;
  }

  private because(kind: EdgeKind, note: string, places: Place[], about?: string): Reason {
    return { kind, note, steps: this.snippets.steps(places), ...(about && { about }) };
  }

  private linkNodes(): void {
    for (const r of this.active) {
      const def = typeDef(r.type);
      for (const l of def.links ?? []) {
        const from = this.hits(r, l.from), to = this.hits(r, l.to);
        for (const a of from) for (const b of to) this.connect(a.id, b.id, this.because(l.kind, def.label, chain(a.trail, b.trail)), r.address);
      }
      for (const f of def.flows ?? []) {
        for (const other of this.hits(r, f.attr)) {
          const [a, b] = f.dir === "in" ? [other.id, r.address] : [r.address, other.id];
          this.connect(a, b, this.because(f.kind, f.note ?? f.attr, chain(other.trail)), r.address);
        }
      }
    }
    for (const r of this.active) {
      if (r.type !== "aws_config_delivery_channel") continue;
      for (const from of this.holders(r)) for (const [path, kind] of [["s3_bucket_name", "data"], ["sns_topic_arn", "event"]] as const) {
        for (const to of this.hits(r, path)) this.connect(from.id, to.id, this.because(kind, "delivery channel", chain(to.trail)), r.address);
      }
    }
    this.linkGateways();
    this.linkRoutes();
    this.linkSecurityGroups();
    this.linkOrigins();
    this.linkGlue();
    this.linkReferences();
    // IAM goes last: a permission matters less than any other sign.
    this.linkIam();
    this.linkVpcWide();
    this.dropWeaker();
  }

  /** A public load balancer receives traffic through the Internet Gateway of its VPC. */
  private linkGateways(): void {
    const all = [...this.nodes.values()];
    const vpcOf = (n: GNode) => this.chain(n.id).find((c) => this.nodes.get(c)?.type === "aws_vpc");
    for (const igw of all.filter((n) => n.type === "aws_internet_gateway")) {
      for (const lb of all.filter((n) => /^aws_(a|e)?lb$/.test(n.type) && vpcOf(n) && vpcOf(n) === vpcOf(igw))) {
        const r = this.project.resources.get(lb.id)!;
        const internal = r.block.attrs.find((a) => a.name === "internal");
        if (internal && evaluate(internal.expr, { module: r.module, block: r.block }) !== false) continue;
        const about = "There is no direct reference in the code. The load balancer is public because it does not have internal = true, and its VPC has an Internet Gateway.";
        this.connect(igw.id, lb.id, this.because("traffic", "public load balancer", internal ? [{ file: r.block.file, line: internal.line }] : [], about), lb.id);
      }
    }
  }

  /**
   * How a subnet gets out to the internet: through the gateway named in its route table. With one NAT gateway
   * per zone, every copy of the subnet has its own, so these lines join exact copies: `aws_subnet.app[1]`.
   */
  private linkRoutes(): void {
    const ways = new Map<string, Target[]>();
    for (const r of this.active) {
      if (/^aws_(default_)?route_table$/.test(r.type)) for (const p of ["route.nat_gateway_id", "route.gateway_id"]) for (const t of this.at(r, p)) push(ways, r.address, t);
      if (r.type === "aws_route") for (const table of this.at(r, "route_table_id")) if (table.kind === "resource") {
        for (const p of ["nat_gateway_id", "gateway_id"]) for (const t of this.at(r, p)) push(ways, table.resource.address, { ...t, trail: [...table.trail, ...t.trail] });
      }
    }
    for (const n of [...this.nodes.values()]) {
      if (!/^aws_(default_)?subnet$/.test(n.type)) continue;
      const vpc = this.chain(n.id).find((c) => VPC.test(this.nodes.get(c)?.type ?? "")), zones = n.copies?.map((c) => c.id) ?? [n.id];
      for (const { table, picks, trail } of this.tablesOf.get(n.id) ?? this.tablesOf.get(vpc ?? "") ?? []) for (const t of ways.get(table) ?? []) {
        if (t.kind !== "resource" || !/^aws_(nat|internet)_gateway$/.test(t.resource.type) || !this.nodes.has(t.resource.address)) continue;
        const gates = this.exact(t.resource.address, t.picks, {}), reason = this.because("route", "route table", chain(trail, t.trail));
        for (const [i, from] of zones.entries()) {
          const at = picks?.length === 1 && /^\d+$/.test(picks[0]!) ? Number(picks[0]) : i, to = gates[at % gates.length]!, id = `${from}→${to}`;
          if (!this.edges.has(id)) this.edges.set(id, { id, from, to, kind: "route", notes: [], via: [table], reasons: [reason] });
        }
      }
    }
  }

  /** "The database SG admits the application SG" means the application can reach the database. */
  private linkSecurityGroups(): void {
    for (const r of this.active) {
      const scope: Scope = { module: r.module, block: r.block };
      const rules: { into: string[]; block: Block; sources: string[] }[] = [];
      if (r.type === "aws_security_group") {
        for (const b of r.block.blocks.filter((x) => x.type === "ingress")) rules.push({ into: [r.address], block: b, sources: ["security_groups"] });
      } else if (r.type === "aws_vpc_security_group_ingress_rule") {
        rules.push({ into: this.labelTargets(r, "security_group_id"), block: r.block, sources: ["referenced_security_group_id"] });
      } else if (r.type === "aws_security_group_rule" && evaluate(attr(r.block, "type"), scope) === "ingress") {
        rules.push({ into: this.labelTargets(r, "security_group_id"), block: r.block, sources: ["source_security_group_id"] });
      }
      for (const rule of rules) {
        const port = portText(rule.block, scope);
        const from = uniqHits(rule.sources.flatMap((a) => pick(rule.block, a)).flatMap((e) => targets(e, scope)).flatMap((t) => this.holdersOf(t)));
        const open = ["cidr_blocks", "ipv6_cidr_blocks", "cidr_ipv4", "cidr_ipv6"].flatMap((a) => pick(rule.block, a)).some((e) => /0\.0\.0\.0\/0|::\/0/.test(JSON.stringify(evaluate(e, scope) ?? "")));
        for (const sg of rule.into) {
          const members = this.labels.get(sg)?.members ?? [];
          if (open) for (const m of members) { const n = this.nodes.get(m)!; if (!n.open.includes(port)) n.open.push(port); }
          for (const { id: src, trail } of from) {
            if (src === sg) continue;
            const callers = this.labels.get(src)?.members ?? [];
            if (callers.length * members.length > MAX_ACCESS_PAIRS) {
              this.notes.push(`Access not shown for ${src} → ${sg}: ${callers.length * members.length} resource pairs.`);
              continue;
            }
            const reason = this.because("access", port, chain(trail), `Security groups: ${this.labels.get(src)?.title} → ${this.labels.get(sg)?.title}`);
            for (const a of callers) for (const b of members) this.connect(a, b, reason, r.address);
          }
        }
      }
    }
  }

  private labelTargets(r: Resource, path: string): string[] {
    return this.hits(r, path).map((h) => h.id).filter((id) => this.labels.has(id));
  }

  /** CloudFront often names the load balancer by its domain: `domain_name = var.domain`, and the DNS record has the same name. */
  private linkOrigins(): void {
    const scopeOf = (r: Resource): Scope => ({ module: r.module, block: r.block });
    const key = (e: Expr, scope: Scope): string | undefined => {
      const v = evaluate(e, scope);
      if (typeof v === "string" && v) return v;
      const end = follow(e, scope);
      return end.expr.k === "ref" && end.expr.root === "var" ? `${end.scope.module.address}|var.${String(end.expr.steps[0])}` : undefined;
    };
    for (const cf of this.active.filter((r) => r.type === "aws_cloudfront_distribution")) for (const e of pick(cf.block, "origin.domain_name")) {
      const domain = key(e, scopeOf(cf));
      if (!domain || targets(e, scopeOf(cf)).some((t) => this.holdersOf(t).length)) continue;
      for (const record of this.active.filter((r) => r.type === "aws_route53_record")) {
        const name = attr(record.block, "name");
        if (!name || key(name, scopeOf(record)) !== domain) continue;
        const line = record.block.attrs.find((a) => a.name === "name")!.line;
        for (const h of [...this.hits(record, "alias.name"), ...this.hits(record, "records")]) {
          this.connect(cf.address, h.id, this.because("traffic", "origin", [...(e.k === "ref" ? [e.at] : []), { file: record.block.file, line }, ...h.trail], "The origin is a domain name, and a DNS record with the same name points to this resource."), record.address);
        }
      }
    }
  }

  /** The steps of a workflow: what a trigger waits for → what it starts. Jobs are often named by plain text. */
  private linkGlue(): void {
    const types = { job_name: "aws_glue_job", crawler_name: "aws_glue_crawler" };
    for (const r of this.active) {
      if (r.type !== "aws_glue_trigger") continue;
      const scope: Scope = { module: r.module, block: r.block };
      const steps = (block: string): Hit[] => uniqHits(Object.entries(types).flatMap(([a, type]) => {
        const found = this.hits(r, `${block}.${a}`), names = pick(r.block, `${block}.${a}`).map((e) => evaluate(e, scope));
        return found.length ? found : this.active.filter((x) => x.type === type && names.includes(evaluate(attr(x.block, "name"), { module: x.module, block: x.block }) ?? NaN)).map((x) => ({ id: x.address, trail: [{ file: r.block.file, line: r.block.line }] }));
      }));
      const before = steps("predicate.conditions"), from = before.length ? before : this.hits(r, "workflow_name");
      for (const a of from) for (const b of steps("actions")) this.connect(a.id, b.id, this.because("event", before.length ? "then" : "starts", chain(a.trail, b.trail)), r.address);
    }
  }

  /** A role's policy names a bucket → resources with this role work with the bucket. The actions give the direction. */
  private linkIam(): void {
    for (const l of this.labels.values()) {
      if (l.type !== "aws_iam_role" || !l.members.length) continue;
      const role = this.project.resources.get(l.id);
      const grants = [...(role ? resourceGrants(role) : []), ...(this.detailsOf.get(l.id) ?? []).flatMap((d) => resourceGrants(d))];
      this.allow(l.members.filter((m) => !this.nodes.get(m)!.container), grants, `IAM role policy: ${l.title}`, l.id);
    }
    // A module whose code is unavailable creates its role inside, but the policy is passed to it from here.
    for (const m of this.project.modules) {
      if (!m.opaque || !m.call || !this.nodes.has(m.address) || this.nodes.get(m.address)!.container) continue;
      const scope: Scope = { module: m.parent!, block: m.call };
      this.allow([m.address], m.call.attrs.filter((a) => POLICY_INPUT.test(a.name)).flatMap((a) => exprGrants(a.expr, scope)), `Policy passed to the module: ${m.name}`, m.address);
    }
  }

  private allow(members: string[], grants: Grant[], about: string, via: string): void {
    const used = new Map<string, { trail: Place[]; actions?: string[] }>();
    for (const g of grants) for (const h of this.holdersOf(g.target)) {
      if (!this.nodes.has(h.id)) continue;
      const hit = used.get(h.id);
      if (!hit) used.set(h.id, { trail: h.trail, ...(g.actions && { actions: g.actions }) });
      else if (hit.actions && g.actions) hit.actions = [...hit.actions, ...g.actions];
      else delete hit.actions;
    }
    for (const [id, { trail, actions }] of used) {
      const to = this.nodes.get(id)!, use = useOf(to.aws || to.type, actions);
      if (use === "none") continue;
      // Several services often share one role. If the code shows which of them works with the resource, the others only have spare permissions.
      const proven = members.filter((m) => this.edges.has(`${m}→${id}`) || this.edges.has(`${id}→${m}`));
      const reason = this.because(use === "in" ? "event" : "data", "IAM", chain(trail), about);
      for (const m of proven.length ? proven : members) {
        // The pipeline passes files to its stages by itself.
        if (/codebuild/.test(m) && !proven.length && [...this.edges.values()].some((e) => e.to === id && e.notes.includes("artifacts"))) continue;
        // A known direction is stronger: whoever is configured to send to a queue is not its reader.
        const back = this.edges.get(use === "in" ? `${m}→${id}` : `${id}→${m}`);
        if (back && (back.kind === "event" || back.kind === "traffic")) continue;
        if (use === "in") this.connect(id, m, reason, via); else this.connect(m, id, reason, via);
      }
    }
  }

  private linkReferences(): void {
    const stores = new Set<Category>(["database", "storage", "messaging"]);
    for (const n of this.nodes.values()) {
      if (n.container) continue;
      const r = this.project.resources.get(n.id), type = n.aws || n.type;
      const found = (r ? this.reach(r) : this.moduleReach(n.id, POLICY_INPUT)).nodes;
      // Step Functions starts the EMR job, but it is the job that reads the bucket.
      const emr = type === "aws_sfn_state_machine" ? [...found.keys()].find((x) => this.nodes.get(x)?.type === "aws_emrserverless_application") : undefined;
      for (const [id, trail] of found) {
        const to = this.nodes.get(id)!, kind = to.aws || to.type;
        if (to.container && to.cat !== "database") continue;
        if (emr && kind === "aws_s3_bucket") {
          this.edges.delete(`${n.id}→${id}`);
          this.connect(emr, id, this.because("data", "job", chain(trail), "The state machine starts a job in this application, and the job's parameters name the bucket."), n.id);
          continue;
        }
        const uses = typeDef(type).cat === "compute" && !BUILD.test(type) && (stores.has(to.cat) || kind === "aws_secretsmanager_secret") && kind !== "aws_ecr_repository";
        this.connect(n.id, id, this.because(uses ? "data" : "ref", uses ? "reference in configuration" : "reference", chain(trail)), n.id);
      }
    }
  }

  /** A database or broker open to its whole VPC: when there is no better sign, the few servers next to it are its clients. */
  private linkVpcWide(): void {
    const vpcOf = (id: string) => this.chain(id).find((c) => VPC.test(this.nodes.get(c)?.type ?? ""));
    const busy = new Set([...this.edges.values()].filter((e) => e.kind !== "ref").map((e) => e.to));
    for (const r of this.active) {
      if (r.type !== "aws_security_group") continue;
      const scope: Scope = { module: r.module, block: r.block };
      for (const id of this.labels.get(r.address)?.members ?? []) {
        const n = this.nodes.get(id)!, vpc = this.project.resources.get(vpcOf(id) ?? "");
        if (busy.has(id) || !vpc || !(n.cat === "database" || /^aws_(msk_cluster|mq_broker)$/.test(n.type))) continue;
        const cidr = evaluate(attr(vpc.block, "cidr_block"), { module: vpc.module, block: vpc.block });
        const rules = r.block.blocks.filter((b) => b.type === "ingress" && cidr !== undefined && [evaluate(attr(b, "cidr_blocks"), scope)].flat().includes(cidr));
        const near = [...this.nodes.values()].filter((x) => x.cat === "compute" && !x.container && vpcOf(x.id) === vpc.address);
        if (!rules.length || near.length > MAX_NEAR) continue;
        for (const b of rules) for (const x of near) {
          this.connect(x.id, id, this.because("access", portText(b, scope), [{ file: b.file, line: b.line }], "There is no direct reference in the code. The security group admits the whole VPC, and this is one of the few servers in it."), r.address);
        }
      }
    }
  }

  /** Who mentions whom, with no conclusions about traffic: this is exactly what the Terraform tab shows. */
  private references(): GEdge[] {
    const out = new Map<string, GEdge>();
    for (const n of this.nodes.values()) {
      const r = this.project.resources.get(n.id);
      const sources = r ? [r, ...(this.detailsOf.get(n.id) ?? [])].map((x) => [x.address, this.reach(x).nodes] as const) : [[n.id, this.moduleReach(n.id).nodes] as const];
      for (const [via, found] of sources) for (const [to, trail] of found) {
        if (to === n.id) continue;
        const id = `${n.id}→${to}`, hit = out.get(id), reason = this.because("ref", via, chain(trail));
        if (hit) { hit.via.push(via); hit.reasons = mergeReasons([...hit.reasons, reason], KIND_RANK); }
        else out.set(id, { id, from: n.id, to, kind: "ref", notes: [], via: [via], reasons: [reason] });
      }
    }
    return [...out.values()];
  }

  private connect(from: string, to: string, reason: Reason, via: string): void {
    if (from === to || !this.nodes.has(from) || !this.nodes.has(to)) return;
    if (this.chain(from).includes(to) || this.chain(to).includes(from)) return;
    const id = `${from}→${to}`, { kind, note } = reason;
    const e = this.edges.get(id);
    if (!e) { this.edges.set(id, { id, from, to, kind, notes: [note], via: [via], reasons: [reason] }); return; }
    if (KIND_RANK.indexOf(kind) < KIND_RANK.indexOf(e.kind)) e.kind = kind;
    if (kind !== "ref" && !e.notes.includes(note)) e.notes.push(note);
    if (!e.via.includes(via)) e.via.push(via);
    e.reasons = mergeReasons([...e.reasons, reason], KIND_RANK);
  }

  /** Queue → Lambda is already shown as an event; a reverse "Lambda reads the queue" line only confuses. */
  private dropWeaker(): void {
    for (const e of [...this.edges.values()]) {
      const back = this.edges.get(`${e.to}→${e.from}`);
      if (!back) continue;
      const strong = back.kind === "traffic" || back.kind === "event";
      if ((e.kind === "ref" && back.kind !== "ref") || (e.kind === "data" && strong)) this.edges.delete(e.id);
    }
  }

  /** We show someone else's network only if something of ours is in it. */
  private dropUnusedExternal(): void {
    const foreign = [...this.nodes.values()].filter((n) => n.external && this.project.resources.get(n.id)?.mode === "data");
    const inUse = new Set([...this.nodes.values()].filter((n) => !foreign.includes(n)).flatMap((n) => this.chain(n.id)));
    for (const n of foreign) if (!inUse.has(n.id)) this.nodes.delete(n.id);
  }

  private reportGaps(): void {
    const opaque = this.project.modules.filter((m) => m.opaque).map((m) => m.address);
    if (opaque.length) this.notes.push(`The code of these modules is unavailable, run terraform init: ${opaque.join(", ")}.`);
    if (this.unplaced.length) this.notes.push(`Not on the canvas: ${this.unplaced.length} supporting resources without a visible owner.`);
  }
}

// Helpers

function blank(id: string, type: string, def: TypeDef): GNode {
  return {
    id, type, container: false, virtual: false, external: false, cat: def.cat, service: def.label, short: def.short, title: id, name: "", facts: [],
    subtitle: "", weight: def.weight, module: "", open: [], places: [], badges: [], details: [], file: "", line: 0, changes: [], print: new Map(),
  };
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}

function uniq<T>(list: T[]): T[] {
  return [...new Set(list)];
}

/** The same resource may have been found by several paths. We keep the first one. */
function uniqHits(list: Hit[]): Hit[] {
  const seen = new Set<string>();
  return list.filter((h) => !seen.has(h.id) && seen.add(h.id));
}

function short(r: Resource): string {
  return join(r.type.replace(/^aws_/, ""), r.name);
}

function toDetail(r: Resource): Detail {
  return { id: r.address, label: typeDef(r.type).label, file: r.block.file, line: r.block.line };
}

/** A person calls `module.vpc.aws_vpc.this` "vpc", not "this", and `module.alb_server.aws_alb.alb` "alb_server", not "alb". */
function nameOf(r: Resource): string {
  const flat = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!GENERIC.has(r.name) && !flat(r.type).includes(flat(r.name))) return r.name;
  for (let m: Module | undefined = r.module; m?.parent; m = m.parent) if (!GENERIC.has(m.name)) return m.name;
  return r.name;
}

function title(r: Resource): string {
  const name = nameOf(r);
  return GENERIC.has(name) ? short(r) : name;
}

function known(e: Expr | undefined, scope: Scope): string {
  const v = e && evaluate(e, scope);
  return v === undefined || v === null || JSON.stringify(v).includes("${") ? "" : shortValue(v);
}

function subtitleOf(block: Block, scope: Scope, def: TypeDef): string {
  return (def.subtitle ?? []).map((a) => shortText(pick(block, a)[0], scope)).filter(Boolean).join(" · ");
}

function factsOf(block: Block, scope: Scope, def: TypeDef): [string, string][] {
  return (def.subtitle ?? []).map((a): [string, string] => [FACT_LABEL[a] ?? a, known(pick(block, a)[0], scope)]).filter(([, v]) => v);
}

function awsName(block: Block, scope: Scope, fallback: string, def: TypeDef): string {
  const real = NAME_ATTRS.map((a) => known(pick(block, a)[0], scope)).find((v) => v && v !== "true" && v !== "false");
  const text = real ?? fallback.replaceAll("_", " ");
  const flat = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  // "VPC: vpc" or "Lambda: this" add nothing to the service name.
  return GENERIC.has(text) || [def.label, def.short, `${def.label} function`].some((x) => flat(x) === flat(text)) ? "" : text;
}

function isExposed(type: string, block: Block, scope: Scope): boolean {
  if (/^aws_(a|e)?lb$/.test(type)) { const e = attr(block, "internal"); return !e || evaluate(e, scope) === false; }
  if (type === "aws_api_gateway_rest_api") return !pick(block, "endpoint_configuration.types").some((e) => JSON.stringify(evaluate(e, scope) ?? "").includes("PRIVATE"));
  return /^aws_(cloudfront_distribution|apigatewayv2_api|appsync_graphql_api|apprunner_service|amplify_app|globalaccelerator_accelerator|elastic_beanstalk_environment)$/.test(type);
}

/** Such a zone answers only inside its networks. */
function isPrivateZone(type: string, block: Block, scope: Scope): boolean {
  return type === "aws_route53_zone" && (block.blocks.some((b) => b.type === "vpc") || !!attr(block, "vpc_id") || evaluate(attr(block, "private_zone"), scope) === true);
}

function shortValue(v: Value): string {
  return Array.isArray(v) ? v.join(", ") : typeof v === "object" ? "" : String(v);
}

function shortText(e: Expr | undefined, scope: Scope): string {
  if (!e) return "";
  const v = evaluate(e, scope);
  return v !== undefined && v !== null ? shortValue(v) : (display(e, scope) ?? "");
}

/** The value if it can be computed, because a changed variable matters more than identical text. */
function printOf(block: Block, scope: Scope, prefix = "", out = new Map<string, string>()): Map<string, string> {
  for (const a of block.attrs) out.set(prefix + a.name, display(a.expr, scope) ?? a.text.replace(/\s+/g, " "));
  const seen = new Map<string, number>();
  for (const b of block.blocks) {
    const n = seen.get(b.type) ?? 0;
    seen.set(b.type, n + 1);
    printOf(b, scope, `${prefix}${b.type}${n ? `[${n}]` : ""}.`, out);
  }
  return out;
}

export function maskChange(c: PropChange): PropChange {
  if (!SECRET.test(c.path)) return c;
  return { path: c.path, ...(c.before !== undefined && { before: "•••" }), ...(c.after !== undefined && { after: "•••" }) };
}

interface Slot { id: string; at: Record<string, string>; label: string; copy: NonNullable<Scope["copy"]> }

/** The address without copies: `module.a["x"].aws_subnet.b[0]` → `module.a.aws_subnet.b`. */
export function blockOf(id: string): string {
  return id.replace(/\["[^"]*"\]|\[\d+\]/g, "");
}

const manyOf = (r: Resource): boolean => { const n = instances(r); return typeof n === "number" && n <= MAX_COPIES; };

/** Every copy of a block inside every copy of its module. A single copy keeps the plain address. */
function repeated(outer: Slot[], address: string, name: string, block: Block, scope: Scope): Slot[] {
  const n = repeat(block, scope), each = attr(block, "for_each"), value = each && evaluate(each, scope);
  const listed = each && follow(each, scope), entries = listed?.expr.k === "obj" ? listed.expr.entries.map((e) => evaluate(e.key, listed.scope)) : [];
  const keys = Array.isArray(value) ? value.map(String) : value && typeof value === "object" ? Object.keys(value) : entries.every((k) => k !== undefined) ? entries.map(String) : [];
  return outer.flatMap((o) => Array.from({ length: typeof n === "number" ? n : 1 }, (_, i): Slot => {
    const key = keys[i], id = join(o.id, name);
    const copy = each ? { ...(key !== undefined && { key }) } : { index: i };
    if (n === 1 || n === "?") return { ...o, id, copy: n === "?" ? {} : copy };
    return { id: `${id}[${key === undefined ? i : JSON.stringify(key)}]`, at: { ...o.at, [address]: key ?? String(i) }, label: [o.label, key ?? String(i + 1)].filter(Boolean).join(" "), copy };
  }));
}

function repeat(block: Block, scope: Scope): number | "?" {
  const e = attr(block, "count") ?? attr(block, "for_each");
  if (!e) return 1;
  const v = evaluate(e, scope);
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v && typeof v === "object") return Object.keys(v).length;
  return sizeOf(e, scope) ?? "?";
}

/** How many elements a list has whose values are unknown. */
function sizeOf(e: Expr, scope: Scope): number | undefined {
  if (e.k === "list") return e.items.length;
  if (e.k === "obj") return e.entries.length;
  if (e.k === "call" && (e.name === "toset" || e.name === "tomap") && e.args[0]) return sizeOf(e.args[0], scope);
  // A filter that depends on the elements makes the number unknown.
  if (e.k === "for") return e.test ? undefined : sizeOf(e.source, scope);
  if (e.k !== "ref" || e.steps.length !== 1 || typeof e.steps[0] !== "string") return undefined;
  const { module } = scope;
  if (e.root === "local") { const next = module.locals.get(e.steps[0]); return next && sizeOf(next, { module }); }
  if (e.root !== "var") return undefined;
  const given = module.assigned.get(e.steps[0]);
  const next = given ?? module.variables.get(e.steps[0]);
  return next && sizeOf(next, { module: given && module.parent ? module.parent : module });
}

function times(a: number | "?", b: number | "?"): number | "?" {
  return a === 0 || b === 0 ? 0 : a === "?" || b === "?" ? "?" : a * b;
}

function instancesOfModule(m: Module): number | "?" {
  return m.parent && m.call ? times(repeat(m.call, { module: m.parent, block: m.call }), instancesOfModule(m.parent)) : 1;
}

function instances(r: Resource): number | "?" {
  return times(repeat(r.block, { module: r.module, block: r.block }), instancesOfModule(r.module));
}

function portText(b: Block, scope: Scope): string {
  const from = evaluate(attr(b, "from_port"), scope), to = evaluate(attr(b, "to_port"), scope);
  const proto = evaluate(attr(b, "protocol") ?? attr(b, "ip_protocol"), scope);
  if (proto === "-1" || proto === "all") return "all ports";
  if (from === undefined || from === null) return "port ?";
  return from === to || to === undefined ? `port ${String(from)}` : `ports ${String(from)}–${String(to)}`;
}

/** The region from the `provider` attribute or from the `providers` map in module calls. */
function providerRegion(own: Expr | undefined, module: Module): string | undefined {
  const alias = own?.k === "ref" ? own.steps.find((s) => typeof s === "string") : undefined;
  if (module.parent && module.call) {
    const map = attr(module.call, "providers");
    const wanted = alias ? `aws.${alias}` : "aws";
    const hit = map?.k === "obj" ? map.entries.find((e) => (e.key.k === "lit" && e.key.v === wanted) || (e.key.k === "ref" && [e.key.root, ...e.key.steps].join(".") === wanted)) : undefined;
    return providerRegion(hit?.value, module.parent);
  }
  const block = module.providers.find((p) => p.labels[0] === "aws" && (alias ? evaluate(attr(p, "alias"), { module }) === alias : !attr(p, "alias")));
  const region = block && display(attr(block, "region"), { module });
  return region ?? alias;
}
