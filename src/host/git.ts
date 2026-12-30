import { execFile } from "node:child_process";
import path from "node:path/posix";
import { promisify } from "node:util";
import type { FileSource } from "../core/project.ts";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await run("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;

export interface Commit { hash: string; subject: string; date: string }

export async function repoRoot(dir: string): Promise<string | undefined> {
  return git(dir, "rev-parse", "--show-toplevel").then((s) => s.trim(), () => undefined);
}

/** Commits that touched Terraform files in these folders, newest first. */
export async function history(repo: string, dirs: string[], limit = 100): Promise<Commit[]> {
  const specs = dirs.map((d) => path.relative(repo, d)).filter((d) => !d.startsWith("..") && !d.includes(".terraform"))
    .flatMap((d) => [`:(glob)${path.join(d, "*.tf")}`, `:(glob)${path.join(d, "*.tfvars")}`]);
  if (!specs.length) return [];
  // In a repository without commits git log fails, and that is a normal situation.
  const out = await git(repo, "log", `-n${limit}`, "--format=%H%x1f%s%x1f%aI", "--", ...specs).catch(() => "");
  return out.split("\n").filter(Boolean).map((l) => { const [hash, subject, date] = l.split("\x1f"); return { hash: hash!, subject: subject!, date: date! }; });
}

/** Files as of a commit. External module code is not committed, so we take it from disk. */
export function commitSource(repo: string, hash: string, disk: FileSource): FileSource {
  let files: Promise<Map<string, string[]>> | undefined;
  const byDir = () => (files ??= git(repo, "-c", "core.quotepath=off", "ls-tree", "-r", "--name-only", hash).then((out) => {
    const map = new Map<string, string[]>();
    for (const f of out.split("\n").filter(Boolean)) {
      const dir = path.join(repo, path.dirname(f));
      map.set(dir, [...(map.get(dir) ?? []), path.basename(f)]);
    }
    return map;
  }));
  const external = (p: string) => p.includes("/.terraform/");
  return {
    list: async (dir) => (external(dir) ? disk.list(dir) : ((await byDir()).get(path.normalize(dir).replace(/\/$/, "")) ?? [])),
    read: async (file) => {
      if (external(file)) return disk.read(file);
      const known = (await byDir()).get(path.dirname(file))?.includes(path.basename(file));
      return known ? git(repo, "show", `${hash}:${path.relative(repo, file)}`) : undefined;
    },
  };
}
