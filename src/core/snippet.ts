import path from "node:path/posix";
import type { EdgeKind } from "./catalog.ts";
import type { Block, Place } from "./hcl.ts";

/** A piece of a file. Line numbers start at zero, as everywhere in the core. */
export interface Snippet {
  file: string;
  /** The path from the infrastructure root: this is what the person sees. */
  path: string;
  start: number;
  lines: string[];
  /** The lines where the reference itself stands. */
  hits: number[];
  /** The first line of the block that contains the reference: `resource "…" "…" {`. It may already be among `lines`. */
  header?: { line: number; text: string };
}

/** One reason a connection exists. The steps go from the first mention of the resource to the line that creates the connection. */
export interface Reason {
  kind: EdgeKind;
  note: string;
  /** What the code alone does not show: whose role this is, or which rule produced the arrow. */
  about?: string;
  steps: Snippet[];
}

export const SECRET = /password|secret|token|private_key/i;
const CONTEXT = 1;
const SECRET_KEY = new RegExp(`[\\w.-]*(?:${SECRET.source})[\\w.-]*(?:"?\\s*=(?!=)|"\\s*:)\\s*`, "i");
const HIDDEN = "•••";

/** A reference trail goes from the connection inwards, but it is easier to read the other way round. */
export function chain(...trails: Place[][]): Place[] {
  return [...trails.flatMap((t) => t.slice(1).reverse()), ...trails.flatMap((t) => t.slice(0, 1))];
}

export class Snippets {
  private readonly texts: ReadonlyMap<string, string>;
  private readonly rootDir: string;
  private readonly blocks: ReadonlyMap<string, Block[]>;
  private readonly cache = new Map<string, string[]>();

  constructor(texts: ReadonlyMap<string, string>, rootDir: string, blocks: ReadonlyMap<string, Block[]> = new Map()) {
    this.blocks = blocks;
    this.texts = texts;
    this.rootDir = rootDir;
  }

  steps(places: Place[]): Snippet[] {
    const spans: { file: string; start: number; end: number; hits: number[]; header: number | undefined }[] = [];
    for (const { file, line } of places) {
      const last = this.linesOf(file).length - 1;
      if (line > last) continue;
      const start = Math.max(0, line - CONTEXT), end = Math.min(last, line + CONTEXT), prev = spans.at(-1);
      const header = this.blocks.get(file)?.findLast((b) => b.line <= line && line <= b.endLine)?.line;
      // Neighbouring lines of one block read as one place.
      if (prev?.file === file && prev.header === header && start <= prev.end + 1 && end >= prev.start - 1) {
        prev.start = Math.min(prev.start, start);
        prev.end = Math.max(prev.end, end);
        if (!prev.hits.includes(line)) prev.hits.push(line);
      } else spans.push({ file, start, end, hits: [line], header });
    }
    return spans.map(({ file, start, end, hits, header }) => ({
      file, path: this.pathOf(file), start, lines: dedent(this.linesOf(file).slice(start, end + 1)), hits: hits.sort((a, b) => a - b),
      ...(header !== undefined && { header: { line: header, text: this.linesOf(file)[header]!.trim() } }),
    }));
  }

  /** The whole block, from its header to the closing brace. */
  block(b: Block): Snippet {
    const lines = dedent(this.linesOf(b.file).slice(b.line, b.endLine + 1));
    return { file: b.file, path: this.pathOf(b.file), start: b.line, lines, hits: [], header: { line: b.line, text: lines[0] ?? "" } };
  }

  pathOf(file: string): string {
    return path.relative(this.rootDir, file);
  }

  private linesOf(file: string): string[] {
    let hit = this.cache.get(file);
    if (!hit) this.cache.set(file, (hit = maskSecrets((this.texts.get(file) ?? "").split(/\r?\n/))));
    return hit;
  }
}

/** The same reason may have arrived by several paths: through an attribute and through the general reference search. */
export function mergeReasons(list: Reason[], rank: EdgeKind[]): Reason[] {
  const out = new Map<string, Reason>();
  for (const r of [...list].sort((a, b) => rank.indexOf(a.kind) - rank.indexOf(b.kind))) {
    const last = r.steps.at(-1);
    const key = last ? `${last.file}:${last.hits.join()}:${last.lines.join("\n")}` : (r.about ?? r.note);
    if (!out.has(key)) out.set(key, r);
  }
  return [...out.values()];
}

function dedent(lines: string[]): string[] {
  const depth = Math.min(...lines.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)![0].length));
  return lines.map((l) => l.slice(depth).trimEnd());
}

/** A secret may have ended up in the snippet simply as a neighbouring line. */
export function maskSecrets(lines: string[]): string[] {
  let until: RegExp | undefined, secretVariable = false;
  return lines.map((line) => {
    if (until) {
      if (until.test(line)) { until = undefined; return line; }
      return line.trim() && HIDDEN;
    }
    const variable = /^\s*variable\s+"([^"]+)"/.exec(line);
    if (variable) secretVariable = SECRET.test(variable[1]!);
    else if (/^}/.test(line)) secretVariable = false;
    const key = (secretVariable ? /\bdefault\s*=\s*/ : SECRET_KEY).exec(line);
    if (!key) return line;
    const at = key.index + key[0].length, value = line.slice(at);
    const heredoc = /^<<-?\s*"?(\w+)"?/.exec(value);
    if (heredoc) { until = new RegExp(`^\\s*${heredoc[1]}\\s*$`); return line; }
    return line.slice(0, at) + value.replace(/"((?:[^"\\$]|\\.|\$\{[^}]*\}|\$)*)"/g, (_, text: string) =>
      `"${text.split(/(\$\{[^}]*\})/).map((p) => (p === "" || p.startsWith("${") ? p : HIDDEN)).join("")}"`);
  });
}
