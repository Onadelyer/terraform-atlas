import type { EdgeKind } from "../core/catalog.ts";
import type { CodeBlock, Change, PropChange } from "../core/graph.ts";
import type { Command, Scene, SceneEdge, SceneNode } from "../core/session.ts";
import type { Reason, Snippet } from "../core/snippet.ts";
import type { Compare, FromView, ToView, Version } from "../host/protocol.ts";
import { Camera } from "./camera.ts";
import { highlight } from "./highlight.ts";
import { h, s } from "./dom.ts";
import { FALLBACK, GROUPS, ICONS, type GroupRef } from "./icon-map.ts";
import { SHAPES } from "./icons.ts";
import "./style.css";

declare function acquireVsCodeApi(): { postMessage(m: FromView): void };
const vscode = acquireVsCodeApi();
const send = (m: FromView) => vscode.postMessage(m);
const command = (c: Command) => send({ type: "command", command: c });

const KINDS: { kind: EdgeKind; label: string; hint: string }[] = [
  { kind: "traffic", label: "Traffic", hint: "Requests: load balancers, API, CDN" },
  { kind: "event", label: "Events", hint: "Messages, subscriptions, triggers" },
  { kind: "access", label: "Network access", hint: "Connections allowed by security groups" },
  { kind: "data", label: "Data", hint: "Reads and writes to databases and storage" },
  { kind: "route", label: "Way out", hint: "How subnets reach the internet: route tables, NAT and internet gateways" },
  { kind: "ref", label: "References", hint: "One resource mentions another in the code" },
];
const CHANGE: Record<Change, { sign: string; label: string }> = {
  added: { sign: "+", label: "added" }, removed: { sign: "−", label: "removed" },
  modified: { sign: "~", label: "modified" }, affected: { sign: "≈", label: "related rules changed" },
};

let scene: Scene | undefined;
let compare: Compare = { commits: [], to: "work" };
let files: Extract<ToView, { type: "file" }> = { type: "file", direct: [], indirect: [] };
/** The selection: a node, a line, or all resources with a label. */
let selected: { kind: "node" | "edge" | "badge"; id: string } | undefined;

let inspected: Extract<ToView, { type: "code" }> | undefined;
/** Code blocks expanded in the panel. */
const unfolded = new Set<string>();

// Frame

const frames = h("div", { class: "layer" });
const lines = s("svg", { class: "lines" });
const cards = h("div", { class: "layer" });
const world = h("div", { class: "world" }, frames, lines, cards);
const stage = h("div", { class: "stage" }, world);
const panel = h("aside", { class: "panel", hidden: true });
const bar = h("header", { class: "bar" });
const time = h("div", { class: "bar time" });
const status = h("footer", { class: "status", role: "status" });
const empty = h("div", { class: "empty", hidden: true });
document.body.append(bar, time, h("main", {}, h("div", { class: "canvas" }, stage, empty, zoomButtons()), panel), status);
const camera = new Camera(stage, world);

function zoomButtons(): HTMLElement {
  const b = (label: string, title: string, go: () => void) => h("button", { title, "aria-label": title, on: { click: go } }, label);
  return h("div", { class: "zoom" },
    b("+", "Zoom in", () => camera.zoomTo(camera.view.k * 1.3, undefined, undefined, true)),
    b("−", "Zoom out", () => camera.zoomTo(camera.view.k / 1.3, undefined, undefined, true)),
    b("⛶", "Show everything", fitAll));
}

function fitAll(): void {
  camera.touched = false;
  if (scene) camera.fit({ x: 0, y: 0, w: scene.width, h: scene.height });
}

// Toolbar

const search = h("input", { id: "search", type: "search", placeholder: "Find a resource", "aria-label": "Find a resource", autocomplete: "off", role: "combobox", "aria-expanded": "false", "aria-controls": "results" });
const results = h("ul", { id: "results", role: "listbox", hidden: true });
const lensBox = h("div", { class: "segments", role: "group", "aria-label": "What to show" });
const kindBox = h("div", { class: "kinds", role: "group", "aria-label": "Which connections to show" });
bar.append(h("div", { class: "search" }, search, results), lensBox, kindBox,
  h("button", { class: "plain", title: "Restore the initial expansion", on: { click: () => command({ type: "reset" }) } }, "Reset expansion"),
  h("details", { class: "help" }, h("summary", {}, "How to use"), h("ul", {},
    ...["Click an icon to see what it is connected to, with details on the right.", "A wide box is one resource that works in all the subnets it covers.", "Click an arrow to see the Terraform code that created it.", "The AWS tab shows the architecture; the Terraform tab shows what references what in the code.", "Double-click an icon to open its code.", "The plus and minus in a frame's corner expand and collapse it.",
      "Click an icon in a collapsed frame to open the path to exactly those resources.", "The ‹ › arrows above the diagram step through the changes between commits.", "Scroll to move the canvas, or hold Ctrl or ⌘ and scroll to zoom."].map((t) => h("li", {}, t)))));

let hits: Scene["index"] = [];
let cursor = 0;

function runSearch(): void {
  const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
  hits = words.length ? (scene?.index ?? []).filter((n) => { const t = `${n.id} ${n.title} ${n.service} ${n.path}`.toLowerCase(); return words.every((w) => t.includes(w)); }).slice(0, 12) : [];
  cursor = 0;
  drawResults();
}

function drawResults(): void {
  const show = search.value.trim() !== "";
  results.hidden = !show;
  search.setAttribute("aria-expanded", String(show));
  results.replaceChildren(...(hits.length ? hits.map((n, i) => h("li", { role: "option", "aria-selected": i === cursor, on: { mousedown: (e: MouseEvent) => { e.preventDefault(); go(n.id); } } },
    h("b", {}, n.title), ` ${n.service}`, n.path && h("small", {}, n.path))) : [h("li", { class: "none" }, "Nothing found")]));
}

function go(id: string): void {
  search.value = "";
  results.hidden = true;
  selected = { kind: "node", id };
  command({ type: "reveal", ids: [id] });
}

search.addEventListener("input", runSearch);
search.addEventListener("blur", () => { results.hidden = true; });
search.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    cursor = Math.max(0, Math.min(hits.length - 1, cursor + (e.key === "ArrowDown" ? 1 : -1)));
    drawResults();
  } else if (e.key === "Enter" && hits[cursor]) go(hits[cursor]!.id);
  else if (e.key === "Escape") { search.value = ""; results.hidden = true; }
});
document.addEventListener("keydown", (e) => {
  if ((e.key === "f" && (e.ctrlKey || e.metaKey)) || (e.key === "/" && document.activeElement !== search)) { e.preventDefault(); search.focus(); }
  if (e.key === "Escape" && document.activeElement !== search) select(undefined);
});

function drawBar(sc: Scene): void {
  lensBox.replaceChildren(...([["aws", "AWS", "Architecture: services, network, flows"], ["terraform", "Terraform", "Modules, files and references between resources"]] as const).map(([lens, label, title]) =>
    h("button", { title, "aria-pressed": sc.lens === lens, on: { click: () => command({ type: "lens", lens }) } }, label)));
  kindBox.hidden = sc.lens === "terraform";
  kindBox.replaceChildren(...KINDS.filter((k) => k.kind !== "ref").map(({ kind, label, hint }) => {
    const on = sc.kinds.includes(kind);
    return h("button", { title: hint, "aria-pressed": on, class: `kind ${kind}`, on: { click: () => command({ type: "kinds", kinds: on ? sc.kinds.filter((k) => k !== kind) : [...sc.kinds, kind] }) } },
      s("svg", { width: 18, height: 8, "aria-hidden": "true" }, s("path", { d: "M0 4H18" })), label);
  }));
}

// Time

function drawTime(sc: Scene): void {
  const { commits, from, to, plan } = compare;
  if (plan) {
    time.hidden = false;
    time.replaceChildren(h("span", {}, "Plan ", h("b", {}, plan)), tallyText(sc), h("button", { class: "plain", on: { click: () => send({ type: "clearPlan" }) } }, "Remove plan"));
    return;
  }
  time.hidden = !commits.length;
  const ids: Version[] = ["work", ...commits.map((c) => c.hash)];
  const name = (v: Version) => { const c = commits.find((x) => x.hash === v); return v === "work" ? "Working copy" : v === "empty" ? "Empty" : `${day(c?.date)}  ${c?.subject ?? v.slice(0, 7)}`; };
  const pick = (id: string, label: string, options: (Version | "")[], value: string, change: (v: string) => void) =>
    h("label", {}, `${label} `, h("select", { id, on: { change: (e: Event) => change((e.target as HTMLSelectElement).value) } },
      ...options.map((v) => h("option", { value: v, selected: v === value }, v === "" ? "No comparison" : name(v)))));
  const at = ids.indexOf(to);
  /** Show one step of history: what exactly this version changed. */
  const step = (i: number) => send({ type: "compare", from: ids[i + 1] ?? "empty", to: ids[i]! });
  const nav = (label: string, title: string, i: number, off: boolean) => h("button", { title, "aria-label": title, disabled: off, on: { click: () => step(i) } }, label);
  time.replaceChildren(
    nav("‹", "Previous change", from ? at + 1 : 1, from !== undefined && at >= ids.length - 1),
    nav("›", "Next change", at - 1, !from || at <= 0),
    pick("from", "Before", ["", ...ids.slice(1), "empty"], from ?? "", (v) => send({ type: "compare", to, ...(v && { from: v }) })),
    pick("to", "After", ids, to, (v) => send({ type: "compare", to: v, ...(from && { from }) })),
    from && tallyText(sc) || "");
}

function day(iso: string | undefined): string {
  return iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";
}

function tallyText(sc: Scene): HTMLElement {
  const parts = (Object.keys(CHANGE) as Change[]).filter((c) => sc.tally[c]);
  return h("span", { class: "tally" }, ...(parts.length ? parts.map((c) => h("span", { class: `sign ${c}`, title: CHANGE[c].label }, `${CHANGE[c].sign}${sc.tally[c]}`)) : ["No changes"]));
}

// Canvas

const drawn = new Map<string, HTMLElement>();

function draw(sc: Scene): void {
  cancelAnimationFrame(motion);
  world.classList.remove("morph");
  const keep = new Set<string>();
  for (const n of sc.nodes) {
    // A frame and a card look different, so the element is recreated on expansion.
    const key = `${n.id}|${n.kind}`;
    keep.add(key);
    const old = drawn.get(key);
    const next = nodeElement(n);
    if (old) {
      // We keep the old element so that CSS moves it smoothly to its new place.
      old.className = next.className;
      for (const a of ["title", "aria-label"]) if (next.hasAttribute(a)) old.setAttribute(a, next.getAttribute(a)!);
      old.replaceChildren(...next.childNodes);
      place(old, n);
    } else {
      place(next, n);
      drawn.set(key, next);
      (n.kind === "frame" || n.column ? frames : cards).append(next);
    }
  }
  for (const [key, el] of drawn) if (!keep.has(key)) { el.remove(); drawn.delete(key); }
  // Inner frames must be above outer ones.
  for (const n of sc.nodes) if (n.kind === "frame" || n.column) drawn.get(`${n.id}|${n.kind}`)!.style.zIndex = String(n.depth);
  shape.boxes = new Map(sc.nodes.map((n) => [n.id, n.box]));
  drawEdges(sc);
  empty.hidden = sc.nodes.length > 0;
  if (!sc.nodes.length) empty.textContent = sc.lens === "aws" ? "No AWS resources found here. Check the Terraform tab or open the folder with the root module." : "There are no resources here. Open the folder with the Terraform root module.";
  paint();
}

function place(el: HTMLElement, { box: b }: Pick<SceneNode, "box">): void {
  el.style.transform = `translate(${b.x}px, ${b.y}px)`;
  el.style.width = `${b.w}px`;
  el.style.height = `${b.h}px`;
}

type Spot = { x: number; y: number };
/** Where everything is on the screen right now, also in the middle of a movement. */
const shape = { boxes: new Map<string, SceneNode["box"]>(), routes: new Map<string, Spot[]>(), marks: new Map<string, Spot>() };
let motion = 0;
const FADE = 120, MOVE = 450;

/**
 * Shows the same diagram with other lines. Hidden lines fade out, then icons, frames and lines move together,
 * and then new lines appear. The top left corner and the zoom do not change.
 */
function morph(sc: Scene): void {
  const from = { boxes: new Map(shape.boxes), routes: new Map(shape.routes), marks: new Map(shape.marks) };
  const ids = new Set(sc.edges.map((e) => e.id)), shownBefore = [...lines.querySelectorAll<SVGGElement>(".edge:not(.leaving)")];
  const was = new Set(shownBefore.map((g) => g.dataset.id)), leaving = shownBefore.filter((g) => !ids.has(g.dataset.id!));
  draw(sc);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const to = { boxes: new Map(shape.boxes), routes: new Map(shape.routes), marks: new Map(shape.marks) };
  const paths = [...lines.querySelectorAll<SVGGElement>(".edge")].map((g) => ({ id: g.dataset.id!, paths: g.querySelectorAll("path"), mark: g.querySelector(".many"), g }));
  for (const { g, id } of paths) if (!was.has(id)) g.classList.add("entering");
  for (const g of leaving) { g.classList.remove("entering"); g.classList.add("leaving"); lines.append(g); }
  world.classList.add("morph");

  const mix = (a: number, b: number, t: number) => a + (b - a) * t, spot = (a: Spot, b: Spot, t: number): Spot => ({ x: mix(a.x, b.x, t), y: mix(a.y, b.y, t) });
  const step = (t: number) => {
    for (const n of sc.nodes) {
      const b = to.boxes.get(n.id)!, a = from.boxes.get(n.id) ?? b, box = { ...spot(a, b, t), w: mix(a.w, b.w, t), h: mix(a.h, b.h, t) };
      shape.boxes.set(n.id, box);
      place(drawn.get(`${n.id}|${n.kind}`)!, { box });
    }
    for (const p of paths) {
      const b = to.routes.get(p.id)!, old = from.routes.get(p.id), a = was.has(p.id) && old?.length === b.length ? old : b, points = b.map((q, i) => spot(a[i]!, q, t));
      shape.routes.set(p.id, points);
      for (const path of p.paths) path.setAttribute("d", route(points));
      const end = to.marks.get(p.id);
      if (!p.mark || !end) continue;
      const mark = spot(a === b ? end : from.marks.get(p.id) ?? end, end, t);
      shape.marks.set(p.id, mark);
      p.mark.setAttribute("transform", `translate(${mark.x} ${mark.y})`);
    }
  };
  let start: number | undefined;
  const frame = (time: number) => {
    start ??= time;
    const t = Math.min(1, Math.max(0, (time - start - FADE) / MOVE));
    step((1 - Math.cos(Math.PI * t)) / 2);
    if (t < 1) { motion = requestAnimationFrame(frame); return; }
    for (const g of leaving) g.remove();
    world.classList.remove("morph");
  };
  step(0);
  motion = requestAnimationFrame(frame);
}

function nodeElement(n: SceneNode): HTMLElement {
  if (n.kind === "more") return moreElement(n);
  return n.kind === "card" ? iconElement(n) : groupElement(n);
}

function moreElement(n: SceneNode): HTMLElement {
  return h("button", { class: "card more", title: "Show the full list", on: { click: () => command({ type: "more", parent: n.parent }) } },
    h("span", { class: "pile" }, "•••"), h("span", { class: "caption" }, h("b", {}, n.title), n.extra > 0 && h("small", {}, `${n.extra} connections`)), tallyMarks(n));
}

/** A resource: an AWS icon with a caption below it. */
function iconElement(n: SceneNode): HTMLElement {
  const d = n.data!;
  const pick = () => select({ kind: "node", id: n.id });
  const times = d.count === undefined ? "" : ` (×${d.count})`;
  const aws = scene!.lens === "aws", users = d.type === "users" || d.type === "internet";
  const [main, second] = aws && d.service ? [d.service, n.title] : [n.title, d.service];
  const hint = [[d.service, n.title].filter(Boolean).join(": ") + times, d.subtitle, !aws && d.count === "?" ? "The count will be known after terraform plan" : "", n.spans && `One resource in ${d.across?.length} subnets`].filter(Boolean).join("\n");
  const el = h("div", { class: `card${users ? " users" : ""}${n.spans ? " across" : ""}${d.change ? ` changed ${d.change}` : ""}`, role: "button", tabindex: 0, "data-id": n.id, title: hint, "aria-label": `${d.service} ${n.title}${times}${n.spans ? `, in ${d.across?.length} subnets` : ""}` },
    ...(n.spans ? barParts(n.spans) : []), icon(d.type, n.spans ? 48 : 60),
    h("span", { class: `caption${(main + times).length > 20 ? " long" : ""}` }, h("b", {}, breakable(main + times)), second && h("small", {}, breakable(second))),
    d.change && h("span", { class: `mark ${d.change}`, title: CHANGE[d.change].label }, CHANGE[d.change].sign));
  if (n.spans) {
    // The name stands in the widest part, so it never covers a subnet that is not used.
    const main = n.spans.reduce((a, b) => (b.w > a.w ? b : a));
    for (const [k, v] of [["--tone", ICONS[d.type]?.color ?? "#5a6c86"], ["--left", `${main.x}px`], ["--wide", `${main.w}px`]] as const) el.style.setProperty(k, v);
  }
  el.addEventListener("click", pick);
  el.addEventListener("dblclick", () => openCode(n));
  el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); } });
  el.addEventListener("mouseenter", () => { if (!selected) paint(n.id); });
  el.addEventListener("mouseleave", () => { if (!selected) paint(); });
  return el;
}

/** Lets long names wrap after separators rather than in the middle of a word. */
const breakable = (text: string) => text.replace(/([_\-./])(?=\w)/g, "$1\u200b");

/** A container: an AWS group frame, expanded or collapsed. */
function groupElement(n: SceneNode): HTMLElement {
  if (n.grid) return h("div", { class: "frame grid", "data-id": n.id });
  const d = n.data!, open = n.kind === "frame", look = groupLook(d.type, d.tone);
  const hollow = !open && !n.chips.length, fixed = d.type === "cloud";
  const toggle = () => { if (!hollow && !fixed) command({ type: "toggle", id: n.id, open: !open }); };
  const times = d.count === undefined ? "" : ` (×${d.count})`;
  const name = d.service && n.title && d.service !== n.title ? `${d.service}: ${n.title}` : n.title || d.service;
  const zone = /subnet$|^tier$/.test(d.type);
  const head = h("div", { class: `head${zone && !n.empty ? " two" : ""}`, title: `${name}${times}${d.subtitle ? `\n${d.subtitle}` : ""}${hollow ? "\nNo resource in this code works here" : fixed ? "" : `\nDouble-click: ${open ? "collapse" : "expand"}`}` },
    look.icon && glyph(look.icon, look.color, 25),
    h("span", { class: "name" }, h("span", {}, name !== n.title && n.title && h("i", {}, `${d.service}: `), (n.title || d.service) + times), d.subtitle && h("small", {}, d.subtitle)), n.empty && h("em", {}, "empty"),
    d.change && h("span", { class: `sign ${d.change}`, title: CHANGE[d.change].label }, CHANGE[d.change].sign), tallyMarks(n),
    !hollow && !fixed && h("button", { class: "toggle", "aria-expanded": open, title: open ? "Collapse" : "Expand", "aria-label": `${open ? "Collapse" : "Expand"} ${n.title}`, on: { click: (e: Event) => { e.stopPropagation(); toggle(); } } }, open ? "−" : "+"));
  const kind = ["aws_subnet", "aws_default_subnet"].includes(d.type) ? "subnet" : d.virtual ? "virtual" : "solid";
  const el = h("div", { class: `${open || n.column ? "frame" : `card closed${n.empty ? " empty-zone" : ""}`} ${fixed ? "cloud" : kind}${d.tone ? ` ${d.tone}` : ""}${d.change ? ` changed ${d.change}` : ""}`, "data-id": n.id }, head,
    !open && !hollow && h("div", { class: "chips" }, ...n.chips.map((c) =>
      h("button", { class: "chip", title: `${c.label}: ${c.count}. Click to open the path to them`, "aria-label": `${c.label}: ${c.count}`, on: { click: (e: Event) => { e.stopPropagation(); command({ type: "reveal", ids: c.ids }); } } }, icon(c.type, 24), `×${c.count}`)),
      n.extra > 0 && h("span", { class: "chip" }, `+${n.extra}`)));
  el.style.setProperty("--tone", look.color);
  if (fixed) return el;
  const target = open || n.column ? head : el;
  target.addEventListener("click", () => select({ kind: "node", id: n.id }));
  target.addEventListener("dblclick", toggle);
  return el;
}

function groupLook(type: string, tone: "public" | "private" | undefined): GroupRef {
  if (type === "cloud") return GROUPS.cloud;
  if (type === "aws_vpc" || type === "aws_default_vpc") return GROUPS.vpc;
  if (type === "aws_rds_cluster") return GROUPS.aurora;
  if (type === "region") return GROUPS.region;
  if (tone) return GROUPS[tone];
  return /subnets?$/.test(type) ? GROUPS.subnet : GROUPS.plain;
}

/** A single-color draw.io shape. */
function glyph(shape: string, color: string, size: number, inset = 0): SVGSVGElement {
  const { w, h: high, d } = SHAPES[shape]!;
  // Padding is computed in the shape's coordinates so as not to distort its proportions.
  const k = Math.max(w, high) / (1 - 2 * inset);
  return s("svg", { width: size, height: size, viewBox: `${(w - k) / 2} ${(high - k) / 2} ${k} ${k}`, "aria-hidden": "true" }, s("path", { d, fill: color }));
}

function icon(type: string, size: number): Element {
  const ref = ICONS[type];
  if (!ref) return h("span", { class: "icon unknown", style: `width:${size}px;height:${size}px;font-size:${size / 3.6}px`, "aria-hidden": "true" }, glyph(type === "module" ? FALLBACK[1]! : FALLBACK[0]!, "#fff", size, 0.18));
  if (!ref.tile) return h("span", { class: "icon" }, glyph(ref.shape, ref.color, size));
  return h("span", { class: "icon", style: `background:${ref.color}` }, glyph(ref.shape, "#fff", size, 0.1));
}

/** The background of a wide box: a part for each run of neighbouring subnets, joined where a subnet is not used. */
const barParts = (spans: NonNullable<SceneNode["spans"]>): HTMLElement[] => [...spans.slice(1).map((s, i) => { const from = spans[i]!.x + spans[i]!.w; return h("span", { class: "join", style: `left:${from}px;width:${s.x - from}px` }); }),
  ...spans.map((s) => h("span", { class: "part-of", style: `left:${s.x}px;width:${s.w}px` }))];

/** How many changes are hidden inside. The container's own change already has a separate sign. */
function tallyMarks(n: SceneNode): HTMLElement | false {
  const own = n.data?.change;
  const marks = (["added", "removed", "modified"] as const).map((c) => [c, n.tally[c] - (own === c ? 1 : 0)] as const).filter(([, v]) => v > 0);
  return marks.length > 0 && h("span", { class: "tally" }, ...marks.map(([c, v]) => h("span", { class: `sign ${c}`, title: `Inside, ${CHANGE[c].label}: ${v}` }, `${CHANGE[c].sign}${v}`)));
}

const ARROWS = [...KINDS.map((k) => k.kind), "added", "removed"];

function drawEdges(sc: Scene): void {
  lines.setAttribute("width", String(sc.width));
  lines.setAttribute("height", String(sc.height));
  const defs = s("defs", {}, ...ARROWS.map((k) => s("marker", { id: `arrow-${k}`, class: `arrow ${k}`, viewBox: "0 0 10 8", refX: 10, refY: 4, markerWidth: 10, markerHeight: 8, markerUnits: "userSpaceOnUse", orient: "auto" }, s("path", { d: "M0 0 10 4 0 8 2.5 4z" }))));
  const taken: { x: number; y: number }[] = [];
  shape.routes = new Map(sc.edges.map((e) => [e.id, e.points]));
  shape.marks.clear();
  lines.replaceChildren(defs, ...sc.edges.map((e) => {
    const d = route(e.points), look = e.change === "added" || e.change === "removed" ? e.change : e.kind;
    const mid = e.members.length > 1 ? middle(e.points, taken) : { x: 0, y: 0 };
    if (e.members.length > 1) shape.marks.set(e.id, mid);
    const g = s("g", { class: `edge ${e.kind}${e.change ? ` ${e.change}` : ""}`, "data-id": e.id },
      s("path", { class: "hit", d }), s("path", { class: "line", d, ...(!e.both && { "marker-end": `url(#arrow-${look})` }) }),
      e.members.length > 1 && s("g", { class: "many", transform: `translate(${mid.x} ${mid.y})` }, s("circle", { r: 9 }), s("text", { dy: 4 }, String(e.members.length))),
      s("title", {}, edgeTitle(e)));
    g.addEventListener("click", (ev) => { ev.stopPropagation(); select({ kind: "edge", id: e.id }); });
    return g;
  }));
}

function edgeTitle(e: SceneEdge): string {
  const list = e.members.slice(0, 6).map((m) => `${label(m.from)} → ${label(m.to)}${m.notes.length ? `: ${m.notes.join(", ")}` : ""}`);
  return [...list, ...(e.members.length > 6 ? [`${e.members.length - 6} more`] : [])].join("\n");
}

function label(id: string): string {
  const known = scene?.index.find((n) => n.id === id);
  if (known && scene!.lens === "aws" && known.service !== known.title) return `${known.service} ${known.title}`;
  return known?.title ?? scene?.nodes.find((n) => n.id === id)?.title ?? id;
}

function route(p: { x: number; y: number }[]): string {
  return p.map((q, i) => `${i ? "L" : "M"}${q.x} ${q.y}`).join("");
}

/** A place for the number on a line, where it does not cover another number. */
function middle(p: { x: number; y: number }[], taken: { x: number; y: number }[]): { x: number; y: number } {
  const seg = p.slice(1).map((b, i) => ({ a: p[i]!, b, l: Math.hypot(b.x - p[i]!.x, b.y - p[i]!.y) }));
  const long = seg.reduce((m, x) => (x.l > m.l ? x : m), seg[0]!);
  const spots = [.5, .4, .6, .3, .7, .2, .8].map((t) => ({ x: long.a.x + (long.b.x - long.a.x) * t, y: long.a.y + (long.b.y - long.a.y) * t }));
  const spot = spots.find((s) => taken.every((o) => Math.hypot(s.x - o.x, s.y - o.y) > 20)) ?? spots[0]!;
  taken.push(spot);
  return spot;
}

// Selection

/** We request code only for the selection: together with the whole diagram it would take too much space. */
function inspect(): void {
  if (selected?.kind === "node") send({ type: "inspect", id: selected.id });
}

function select(next: typeof selected): void {
  if (next?.id !== selected?.id) unfolded.clear();
  selected = next;
  paint();
  drawPanel();
  inspect();
}

/** Dims everything unrelated to the selection and marks the nodes of the open file. */
function paint(hover?: string): void {
  if (!scene) return;
  const lit = new Set<string>(), litEdges = new Set<string>();
  const main = selected?.kind === "node" ? selected.id : hover;
  if (main) {
    lit.add(main);
    for (const n of scene.nodes) if (n.kind !== "frame" && (within(n, main) || n.data?.across?.includes(main))) lit.add(n.id);
    for (const e of scene.edges) if (lit.has(e.from) || lit.has(e.to)) litEdges.add(e.id);
    for (const e of scene.edges) if (litEdges.has(e.id)) { lit.add(e.from); lit.add(e.to); }
  } else if (selected?.kind === "edge") {
    litEdges.add(selected.id);
    const e = scene.edges.find((x) => x.id === selected!.id);
    if (e) { lit.add(e.from); lit.add(e.to); }
  } else if (selected?.kind === "badge") {
    for (const n of scene.nodes) if (n.data?.badges.some((b) => b.id === selected!.id)) lit.add(n.id);
  }
  const dim = lit.size > 0;
  stage.classList.toggle("focus", dim);
  stage.classList.toggle("comparing", compare.from !== undefined || compare.plan !== undefined);
  const { active } = files, direct = new Set(files.direct);
  for (const n of scene.nodes) {
    const el = drawn.get(`${n.id}|${n.kind}`)!;
    el.classList.toggle("lit", lit.has(n.id));
    el.classList.toggle("selected", selected?.kind === "node" && selected.id === n.id);
    const mine = scene.lens === "terraform" && n.kind !== "frame" && active !== undefined && n.files.includes(active);
    el.classList.toggle("infile", mine);
    el.classList.toggle("usedbyfile", !mine && scene!.lens === "terraform" && n.kind !== "frame" && n.files.some((f) => direct.has(f)));
  }
  for (const g of lines.querySelectorAll<SVGGElement>(".edge")) g.classList.toggle("lit", litEdges.has(g.dataset.id!));
}

function within(n: SceneNode, ancestor: string): boolean {
  for (let at = n.parent; at; at = scene!.nodes.find((x) => x.id === at)?.parent ?? "") if (at === ancestor) return true;
  return false;
}

stage.addEventListener("click", (e) => { if (e.target === stage || (e.target as Element).matches(".world, .layer, .frame, .cloud .head *")) select(undefined); });

function openCode(n: { data?: { file: string; line: number } }): void {
  if (n.data?.file) send({ type: "open", file: n.data.file, line: n.data.line });
}

// Details panel

function drawPanel(): void {
  const body = selected && panelBody();
  panel.hidden = !body;
  panel.classList.toggle("wide", selected?.kind === "edge" || selected?.kind === "node");
  if (body) panel.replaceChildren(h("button", { class: "close", title: "Close", "aria-label": "Close details", on: { click: () => select(undefined) } }, "×"), ...body);
}

function section(title: string, ...items: (Node | false)[]): HTMLElement | false {
  const real = items.filter((i): i is Node => i !== false);
  return real.length > 0 && h("section", {}, h("h3", {}, title), ...real);
}

const jump = (id: string) => h("button", { class: "link", title: id, on: { click: () => go(id) } }, label(id));

function edgeRow(m: SceneEdge["members"][number], self?: string): HTMLElement {
  const kind = KINDS.find((k) => k.kind === m.kind)!.label;
  return h("li", {}, ...(self === m.from ? ["→ ", jump(m.to)] : self === m.to ? ["← ", jump(m.from)] : [jump(m.from), " → ", jump(m.to)]),
    m.change && h("span", { class: `sign ${m.change}` }, ` ${CHANGE[m.change].sign}`), m.kind !== "ref" && h("small", {}, [kind, m.notes.join(", ")].filter(Boolean).join(": ")), scene!.lens === "terraform" && h("small", { class: "via" }, `from ${m.via.join(", ")}`));
}

const REASONS = 5;

/** The Terraform lines that created the connection. Each reason numbers its steps separately. */
function reasonsView(m: SceneEdge["members"][number]): Node[] {
  const [first, rest] = [m.reasons.slice(0, REASONS), m.reasons.slice(REASONS)];
  // A single reference is already named in the connection row, so its address need not be repeated as a heading.
  const view = (r: Reason) => reasonView(m.kind === "ref" && m.reasons.length === 1 ? { ...r, note: "" } : r, m.change === "removed");
  return [...first.map(view), ...(rest.length ? [h("details", { class: "code" }, h("summary", {}, `More reasons: ${rest.length}`), ...rest.map(view))] : [])];
}

function reasonView(r: Reason, removed: boolean): HTMLElement {
  const name = r.note === "IAM" ? "IAM permission" : /[._]/.test(r.note) ? r.note : r.note.charAt(0).toUpperCase() + r.note.slice(1);
  return h("section", { class: "reason" }, r.note !== "" && h("h3", {}, name), r.about !== undefined && h("p", { class: "muted" }, r.about),
    r.steps.length > 0 && h("ol", { class: "steps" }, ...r.steps.map((step, i) => stepView(step, i + 1, i === r.steps.length - 1, removed))));
}

function stepView(step: Snippet, n: number, last: boolean, removed: boolean): HTMLElement {
  return h("li", {},
    h("div", { class: "where" }, h("b", { class: "step" }, String(n)), whereLink(step, step.hits.at(-1)!, removed), last && h("small", {}, "creates the connection")),
    snippetView(step));
}

function whereLink(at: { file: string; path: string }, line: number, removed = false): HTMLElement {
  const where = `${at.path}:${line + 1}`;
  // A removed line is no longer in the current file, so there is nothing to open.
  return removed ? h("span", {}, `was in ${where}`) : h("button", { class: "link", title: "Open in the editor", on: { click: () => send({ type: "open", file: at.file, line }) } }, where);
}

function snippetView(s: Snippet, limit = Infinity): HTMLElement {
  const { header } = s, apart = header !== undefined && header.line < s.start;
  const row = (at: number, text: string) => h("div", { class: `row${s.hits.includes(at) ? " hit" : ""}${at === header?.line ? " title" : ""}` },
    h("span", { class: "no", "aria-hidden": "true" }, String(at + 1)), h("code", {}, ...highlight(text).map((t) => (t.kind ? h("span", { class: `t-${t.kind}` }, t.text) : t.text))));
  return h("div", { class: "snippet", tabindex: "0", role: "group", "aria-label": `Code: ${s.path}:${s.start + 1}` }, h("div", { class: "rows" },
    apart && row(header.line, header.text),
    // The block's content must stay indented under its header.
    ...s.lines.slice(0, limit).map((text, i) => row(s.start + i, apart ? `  ${text}` : text))));
}

const LONG = 30;

/** A whole Terraform block and the values of the variables mentioned in it. */
function blockView(b: CodeBlock): Node[] {
  const key = `${b.id}#all`, total = b.snippet.lines.length;
  // There is no point in hiding two or three lines behind a button.
  const cut = total > LONG + 5 && !unfolded.has(key);
  return [
    h("div", { class: "where" }, whereLink(b.snippet, b.snippet.start, b.removed)),
    snippetView(b.snippet, cut ? LONG : Infinity),
    ...(cut ? [h("button", { class: "plain", on: { click: () => { unfolded.add(key); drawPanel(); } } }, `Show all code, lines: ${total}`)] : []),
    ...inputsView(b),
  ];
}

const INPUTS = 8;

function inputsView(b: CodeBlock): Node[] {
  if (!b.inputs.length) return [];
  const key = `${b.id}#inputs`, empty = (i: CodeBlock["inputs"][number]) => Number(i.missing !== undefined || i.value === "null");
  // In large modules most variables are not set. The meaningful ones should come first.
  const sorted = [...b.inputs].sort((x, y) => empty(x) - empty(y)), all = sorted.length <= INPUTS + 2 || unfolded.has(key);
  return [
    h("h3", {}, "Variable values"),
    h("dl", { class: "inputs" }, ...(all ? sorted : sorted.slice(0, INPUTS)).flatMap((i) => [
      h("dt", {}, i.name),
      h("dd", {}, ...inputValue(i), i.at !== undefined && h("small", {}, whereLink(i.at, i.at.line, b.removed))),
    ])),
    ...(all ? [] : [h("button", { class: "plain", on: { click: () => { unfolded.add(key); drawPanel(); } } }, `Show all variables: ${sorted.length}`)]),
  ];
}

function inputValue(i: CodeBlock["inputs"][number]): (Node | string)[] {
  if (i.value !== undefined) return [h("span", { class: "value" }, i.value)];
  if (i.missing) return [h("span", { class: "muted" }, i.missing === "unset" ? "value not set" : "unknown until plan")];
  return i.links.map((l) => h("span", { class: "to" }, "→ ", l.id ? jump(l.id) : l.label));
}

/** A collapsed block. What was opened stays open when the diagram updates. */
function foldedBlock(b: CodeBlock, name: string, about: string): HTMLElement {
  const el = h("details", { class: "code", open: unfolded.has(b.id) }, h("summary", {}, h("span", { class: "part" }, name), " ", h("small", {}, about)), ...blockView(b));
  el.addEventListener("toggle", () => { if (el.open) unfolded.add(b.id); else unfolded.delete(b.id); });
  return h("li", {}, el);
}

function changeRow(c: PropChange): HTMLElement {
  return h("li", {}, h("small", {}, c.path), c.before !== undefined && h("del", {}, c.before), c.after !== undefined && h("ins", {}, c.after));
}

function panelBody(): (Node | string)[] | undefined {
  if (!scene || !selected) return undefined;
  const { kind, id } = selected;
  const all = scene.edges.flatMap((e) => e.members);
  const list = (rows: Node[]) => rows.length > 0 && h("ul", {}, ...rows);
  const clean = (x: (Node | string | false)[]) => x.filter((i): i is Node | string => i !== false);
  if (kind === "edge") {
    const e = scene.edges.find((x) => x.id === id);
    if (!e) return undefined;
    const [only] = e.members;
    if (e.members.length === 1) return clean([h("h2", {}, "Connection"), h("ul", {}, edgeRow(only!)), ...reasonsView(only!)]);
    return clean([h("h2", {}, `Connections: ${e.members.length}`), list(e.members.map((m) => {
      const row = edgeRow(m);
      row.append(h("details", { class: "code" }, h("summary", {}, "Code"), ...reasonsView(m)));
      return row;
    }))]);
  }
  if (kind === "badge") {
    const users = scene.nodes.filter((n) => n.data?.badges.some((b) => b.id === id));
    const b = users[0]?.data!.badges.find((x) => x.id === id);
    return b && clean([h("h2", {}, `${b.short} ${b.label}`), h("code", {}, id), section("Visible resources with this label", list(users.map((n) => h("li", {}, jump(n.id)))))]);
  }
  const n = scene.nodes.find((x) => x.id === id), d = n?.data;
  if (!n || !d) return undefined;
  const links = all.filter((m) => m.from === id || m.to === id);
  const changes = d.change !== undefined && section(`Changes: ${CHANGE[d.change].label}`, list(d.changes.map(changeRow)));
  const { main, parts, members } = inspected?.id === id ? inspected.code : { main: undefined, parts: [], members: [] };
  const code = main !== undefined && section("Code", ...blockView(main));
  const made = section("Made of", list(parts.map((b) => foldedBlock(b, b.id.split(".").slice(-2).join("."), b.label))));
  if (scene.lens === "terraform") return clean([
    h("h2", {}, n.title), h("p", { class: "muted" }, d.service), !d.virtual && h("code", {}, d.id), changes, code, made,
    section("References", list(links.filter((m) => m.from === id).map((m) => edgeRow(m, id)))),
    section("Referenced by", list(links.filter((m) => m.to === id).map((m) => edgeRow(m, id)))),
    section("Labels", list(d.badges.map((b) => h("li", {}, h("button", { class: "link", on: { click: () => select({ kind: "badge", id: b.id }) } }, `${b.short} ${b.label}`))))),
  ]);
  if (d.type === "users") return clean([h("h2", {}, n.title), h("p", { class: "muted" }, "Requests from the internet"), section("Connections", list(links.map((m) => edgeRow(m, id))))]);
  if (d.type === "internet") return clean([h("h2", {}, n.title), h("p", { class: "muted" }, "Where resources inside the network can connect to. Nothing here means that the internet can connect to them."), section("Connections", list(links.map((m) => edgeRow(m, id))))]);
  const facts: [string, string][] = [...d.facts, ...(typeof d.count === "number" && d.count > 1 ? [["Count", String(d.count)] as [string, string]] : [])];
  const guards = (short: string) => d.badges.filter((b) => b.short === short).map((b) => h("li", {}, h("button", { class: "link", on: { click: () => select({ kind: "badge", id: b.id }) } }, b.label)));
  return clean([
    h("h2", {}, d.service), n.title !== "" && h("p", { class: "muted" }, n.title),
    facts.length > 0 && section("Characteristics", h("dl", {}, ...facts.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]))),
    changes, code, made,
    section("Connections", list(links.map((m) => edgeRow(m, id)))),
    section("Security groups", list(guards("SG"))), section("IAM roles", list(guards("IAM"))),
    d.members !== undefined && section(`Inside: ${d.members.length}`, list(d.members.map((m) => {
      const about = [m.service, m.facts].filter(Boolean).join(" · "), b = members.find((x) => x.id === m.id);
      return b ? foldedBlock(b, m.title, about) : h("li", {}, m.title, h("small", {}, about));
    }))),
  ]);
}

// Messaging with the shell

function show(next: Scene): void {
  const first = !scene, before = scene;
  const anchorBox = (sc: Scene | undefined) => sc?.nodes.find((n) => n.id === next.anchor)?.box;
  const relined = before !== undefined && before.lens === next.lens && before.kinds.join() !== next.kinds.join();
  const was = next.anchor && anchorBox(before), now = next.anchor && anchorBox(next);
  scene = next;
  drawBar(next);
  drawTime(next);
  if (relined) morph(next); else draw(next);
  // The found resource may have been part of another icon.
  if (next.focus?.length === 1 && selected?.kind === "node") selected = { kind: "node", id: next.focus[0]! };
  if (selected?.kind === "edge" && !next.edges.some((e) => e.id === selected!.id)) selected = undefined;
  if (selected?.kind === "node" && !next.index.some((n) => n.id === selected!.id) && !next.nodes.some((n) => n.id === selected!.id)) selected = undefined;
  paint();
  drawPanel();
  inspect();
  if (was && now) {
    camera.touched = true;
    // The clicked container stays under the cursor.
    const { x, y, k } = camera.view;
    camera.move({ k, x: x + (was.x - now.x) * k, y: y + (was.y - now.y) * k }, true);
  } else if (first) camera.fit({ x: 0, y: 0, w: next.width, h: next.height }, 1, false);
  else if (next.focus) focusOn(next.focus);
  // Other lines do not move the camera, unless the diagram has grown beyond the screen.
  else if (!camera.touched && !(relined && fits(next))) fitAll();
  const visible = next.nodes.filter((n) => n.kind === "card" && !n.data!.virtual).length;
  status.replaceChildren(h("span", {}, `Resources: ${next.total}${next.lens === "terraform" ? `, on screen ${visible}` : ""}`), ...next.notes.map((n) => h("span", { class: "note" }, n)));
}

function fits(sc: Scene): boolean {
  const { x, y, k } = camera.view;
  return x + sc.width * k <= stage.clientWidth + 1 && y + sc.height * k <= stage.clientHeight + 1;
}

function focusOn(ids: string[]): void {
  const boxes = scene!.nodes.filter((n) => ids.includes(n.id)).map((n) => n.box);
  if (!boxes.length) return fitAll();
  camera.touched = true;
  const x = Math.min(...boxes.map((b) => b.x)), y = Math.min(...boxes.map((b) => b.y));
  const w = Math.max(...boxes.map((b) => b.x + b.w)) - x, H = Math.max(...boxes.map((b) => b.y + b.h)) - y;
  camera.fit({ x: x - 160, y: y - 120, w: w + 320, h: H + 240 }, 1);
}

window.addEventListener("message", ({ data }: MessageEvent<ToView>) => {
  document.body.classList.toggle("busy", data.type === "busy");
  switch (data.type) {
    case "scene": compare = data.compare; show(data.scene); break;
    case "code": inspected = data; if (selected?.kind === "node" && selected.id === data.id) drawPanel(); break;
    case "file": files = data; paint(); break;
    case "error": status.replaceChildren(h("span", { class: "problem" }, `Could not build the diagram: ${data.text}`)); break;
    case "busy": break;
  }
});
send({ type: "ready" });
