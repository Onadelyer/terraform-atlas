import path from "node:path/posix";
import * as vscode from "vscode";
import { fileDeps } from "../core/files.ts";
import { initHcl } from "../core/hcl.ts";
import { loadProject, type FileSource } from "../core/project.ts";
import { Diagram, findRoots } from "../host/diagram.ts";
import type { FromView, ToView } from "../host/protocol.ts";
import { DependencyDecorations } from "./decorations.ts";

const EXCLUDE = "**/{node_modules,.terraform,.git}/**";
const decoder = new TextDecoder();
const uriOf = (p: string) => vscode.Uri.file(p);

/** The disk with unsaved text from open editors on top. */
const workspace: FileSource = {
  list: async (dir) => (await Promise.resolve(vscode.workspace.fs.readDirectory(uriOf(dir))).catch(() => [])).map(([name]) => name),
  read: async (file) => {
    const doc = vscode.workspace.textDocuments.find((d) => d.isDirty && d.uri.scheme === "file" && d.uri.path === file);
    if (doc) return doc.getText();
    return Promise.resolve(vscode.workspace.fs.readFile(uriOf(file))).then((b) => decoder.decode(b), () => undefined);
  },
};

interface Open { panel: vscode.WebviewPanel; diagram: Diagram }

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const dist = vscode.Uri.joinPath(context.extensionUri, "dist");
  await initHcl(vscode.Uri.joinPath(dist, "web-tree-sitter.wasm").fsPath, vscode.Uri.joinPath(dist, "terraform.wasm").fsPath);

  const opened = new Map<string, Open>();
  const decorations = new DependencyDecorations();
  let current: Extract<ToView, { type: "file" }> = { type: "file", direct: [], indirect: [] };
  let activeFile: string | undefined;

  const updateActive = async () => {
    const editor = vscode.window.activeTextEditor;
    // Focusing the diagram itself does not reset the selected file.
    if (editor) activeFile = editor.document.uri.path.endsWith(".tf") && editor.document.uri.scheme === "file" ? editor.document.uri.path : undefined;
    const file = activeFile;
    const deps = file ? fileDeps(await loadProject(workspace, path.dirname(file)), file) : undefined;
    if (file !== activeFile) return;
    current = { type: "file", direct: [...(deps?.direct.keys() ?? [])], indirect: [...(deps?.indirect ?? [])], ...(file && { active: file }) };
    decorations.set(vscode.workspace.getConfiguration("tfAtlas").get("highlightDependencies", true) ? deps : undefined);
    for (const o of opened.values()) void o.panel.webview.postMessage(current);
  };

  const open = async (dir: string) => {
    const existing = opened.get(dir);
    if (existing) { existing.panel.reveal(); return; }
    const panel = vscode.window.createWebviewPanel("tfAtlas", `Diagram: ${path.basename(dir)}`, vscode.ViewColumn.Beside, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [dist],
    });
    const budget = vscode.workspace.getConfiguration("tfAtlas").get("budget", 40);
    const diagram = new Diagram(dir, workspace, budget, (m) => void panel.webview.postMessage(m));
    opened.set(dir, { panel, diagram });
    panel.onDidDispose(() => opened.delete(dir));
    panel.webview.onDidReceiveMessage(async (m: FromView) => {
      if (m.type === "open") {
        const at = new vscode.Position(m.line, 0);
        const beside = vscode.window.visibleTextEditors.find((e) => e.viewColumn !== panel.viewColumn)?.viewColumn ?? vscode.ViewColumn.One;
        await vscode.window.showTextDocument(uriOf(m.file), { viewColumn: beside, selection: new vscode.Range(at, at) });
        return;
      }
      await diagram.handle(m);
      if (m.type === "ready") void panel.webview.postMessage(current);
    });
    panel.webview.html = page(panel.webview, dist);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      for (const o of opened.values()) void o.diagram.refresh();
      void updateActive();
    }, 300);
  };
  const isTerraform = (uri: vscode.Uri) => /\.(tf|tfvars)$/.test(uri.path);
  const watcher = vscode.workspace.createFileSystemWatcher("**/*.{tf,tfvars}");

  context.subscriptions.push(
    decorations, watcher,
    vscode.window.registerFileDecorationProvider(decorations),
    watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed),
    vscode.workspace.onDidChangeTextDocument((e) => { if (e.contentChanges.length && isTerraform(e.document.uri)) changed(); }),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("tfAtlas")) void updateActive(); }),
    vscode.window.onDidChangeActiveTextEditor(() => void updateActive()),
    vscode.commands.registerCommand("tfAtlas.open", async (uri?: vscode.Uri) => {
      const dir = await chooseRoot(uri ?? vscode.window.activeTextEditor?.document.uri);
      if (dir) await open(dir);
    }),
    vscode.commands.registerCommand("tfAtlas.loadPlan", async () => {
      const target = [...opened.values()].find((o) => o.panel.active) ?? [...opened.values()][0];
      if (!target) { void vscode.window.showInformationMessage("Open a diagram first."); return; }
      const [file] = (await vscode.window.showOpenDialog({ title: "Output of terraform show -json", filters: { JSON: ["json"] } })) ?? [];
      if (!file) return;
      try {
        await target.diagram.setPlan(path.basename(file.path), JSON.parse(decoder.decode(await vscode.workspace.fs.readFile(file))));
      } catch (e) {
        void vscode.window.showErrorMessage(`Could not read the plan: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
    vscode.commands.registerCommand("tfAtlas.toggleHighlight", () => {
      const config = vscode.workspace.getConfiguration("tfAtlas");
      return config.update("highlightDependencies", !config.get("highlightDependencies", true), vscode.ConfigurationTarget.Global);
    }),
  );
  void updateActive();
}

/** A module file is open → we show the infrastructure that uses this module. */
async function chooseRoot(uri: vscode.Uri | undefined): Promise<string | undefined> {
  const found = await vscode.workspace.findFiles("**/*.tf", EXCLUDE);
  const dirs = [...new Set(found.map((f) => path.dirname(f.path)))].sort();
  const here = uri && (uri.path.endsWith(".tf") ? path.dirname(uri.path) : uri.path);
  if (here && !dirs.includes(here) && uri.path.endsWith(".tf")) return here;
  if (!dirs.length) { void vscode.window.showInformationMessage("The workspace has no .tf files."); return undefined; }
  const roots = await findRoots(workspace, dirs);
  const fitting = here ? roots.filter((r) => r.uses.has(here) || r.dir.startsWith(`${here}/`)) : roots;
  const options = fitting.length ? fitting : roots;
  if (options.length === 1) return options[0]!.dir;
  const pick = await vscode.window.showQuickPick(
    options.map((r) => ({ label: path.basename(r.dir), description: vscode.workspace.asRelativePath(uriOf(r.dir)), dir: r.dir })),
    { title: "Which infrastructure do you want to see?", matchOnDescription: true },
  );
  return pick?.dir;
}

function page(webview: vscode.Webview, dist: vscode.Uri): string {
  const at = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(dist, name)).toString();
  const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" href="${at("webview.css")}"></head><body><script src="${at("webview.js")}"></script></body></html>`;
}

export function deactivate(): void {}
