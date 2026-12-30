export type TokenKind = "comment" | "string" | "value" | "ref" | "key" | "word" | "call";
export interface Token { text: string; kind?: TokenKind }

const INSERT = String.raw`\$\{(?:[^{}"]|"[^"]*"|\{[^{}]*\})*\}`;
const TOKENS = new RegExp([
  String.raw`(?<comment>(?:#|//).*|/\*.*?(?:\*/|$))`,
  String.raw`(?<string>"(?:[^"\\$]|\\.|${INSERT}|\$(?!\{))*")`,
  String.raw`(?<value>\b(?:true|false|null|\d+(?:\.\d+)?)\b(?![\w-]))`,
  // `aws_lb.public.arn`, including indexes in the middle.
  String.raw`(?<ref>[A-Za-z_][\w-]*(?:(?:\[[^\]\s]*\])*\.[A-Za-z_*][\w-]*)+)`,
  String.raw`(?<key>[A-Za-z_][\w-]*(?=\s*=(?![=>])))`,
  // A block word, `resource "…" "…" {`, or a language keyword.
  String.raw`(?<word>\b(?:for|in|if)\b|[A-Za-z_][\w-]*(?=\s*(?:"[^"]*"\s*)*\{))`,
  String.raw`(?<call>[A-Za-z_][\w-]*(?=\())`,
  String.raw`[A-Za-z_][\w-]*`,
].join("|"), "g");
const INSERTS = new RegExp(`(${INSERT})`);

/** Colors one line of HCL. This is for the eyes only: the content and character order do not change. */
export function highlight(line: string): Token[] {
  const out: Token[] = [];
  let at = 0;
  for (const m of line.matchAll(TOKENS)) {
    if (m.index > at) out.push({ text: line.slice(at, m.index) });
    at = m.index + m[0].length;
    const kind = Object.entries(m.groups!).find(([, v]) => v !== undefined)?.[0] as TokenKind | undefined;
    // Inside a string, `${…}` is code again, and references there must be visible.
    if (kind === "string") for (const [i, part] of m[0].split(INSERTS).entries()) {
      if (i % 2) out.push({ text: "${", kind: "word" }, ...highlight(part.slice(2, -1)), { text: "}", kind: "word" });
      else if (part) out.push({ text: part, kind });
    } else out.push({ text: m[0], ...(kind && { kind }) });
  }
  if (at < line.length) out.push({ text: line.slice(at) });
  return out;
}
