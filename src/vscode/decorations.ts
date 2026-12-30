import path from "node:path/posix";
import * as vscode from "vscode";
import type { FileDeps } from "../core/files.ts";

/** Highlights in the Explorer what the open file depends on. */
export class DependencyDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<undefined>();
  readonly onDidChangeFileDecorations = this.changed.event;
  private deps: FileDeps | undefined;
  /** We mark folders ourselves: VS Code propagates a color only from files that are already expanded. */
  private folders = new Map<string, "direct" | "indirect">();

  set(deps: FileDeps | undefined): void {
    if (!deps && !this.deps) return;
    this.deps = deps;
    this.folders = new Map();
    const mark = (file: string, kind: "direct" | "indirect") => {
      for (let d = path.dirname(file); d !== path.dirname(d); d = path.dirname(d)) if (!this.folders.has(d)) this.folders.set(d, kind);
    };
    for (const f of deps?.direct.keys() ?? []) mark(f, "direct");
    for (const f of deps?.indirect ?? []) mark(f, "indirect");
    this.changed.fire(undefined);
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== "file" || !this.deps) return undefined;
    const why = this.deps.direct.get(uri.path);
    if (why) {
      const list = why.length > 6 ? `${why.slice(0, 6).join(", ")} and ${why.length - 6} more` : why.join(", ");
      return { badge: "↓", color: new vscode.ThemeColor("tfAtlas.direct"), tooltip: `Used for: ${list}` };
    }
    if (this.deps.indirect.has(uri.path)) return { badge: "⇣", color: new vscode.ThemeColor("tfAtlas.indirect"), tooltip: "Indirect dependency" };
    const folder = this.folders.get(uri.path);
    return folder && { color: new vscode.ThemeColor(`tfAtlas.${folder}`), tooltip: "Contains dependencies of the open file" };
  }

  dispose(): void {
    this.changed.dispose();
  }
}
