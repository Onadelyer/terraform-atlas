import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { initHcl } from "../src/core/hcl.ts";
import type { FileSource } from "../src/core/project.ts";
import type { Scene } from "../src/core/session.ts";
import { Diagram } from "../src/host/diagram.ts";
import type { FromView, ToView } from "../src/host/protocol.ts";

const disk: FileSource = {
  list: (d) => readdir(d).catch(() => []),
  read: (f) => readFile(f, "utf8").catch(() => undefined),
};

const SHIM = `window.acquireVsCodeApi = () => ({ getState() {}, setState() {}, async postMessage(m) {
  const r = await fetch("/message", { method: "POST", body: JSON.stringify(m) });
  for (const data of await r.json()) window.postMessage(data, "*");
} });`;

export interface Served { url: string; scene(): Scene | undefined; problem(): string | undefined; close(): void }

/** Serves the diagram of one folder to a browser. Port 0 means any free port. */
export async function serve(dir: string, port: number): Promise<Served> {
  await initHcl("dist/web-tree-sitter.wasm", "dist/terraform.wasm");
  let outbox: ToView[] = [], scene: Scene | undefined, problem: string | undefined;
  const diagram = new Diagram(path.resolve(dir), disk, 40, (m) => {
    outbox.push(m);
    if (m.type === "scene") scene = m.scene;
    if (m.type === "error") problem = m.text;
  });
  const server = createServer(async (req, res) => {
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      outbox = [];
      await diagram.handle(JSON.parse(body) as FromView);
      res.setHeader("content-type", "application/json").end(JSON.stringify(outbox));
      return;
    }
    const name = path.basename(new URL(req.url ?? "/", "http://x").pathname);
    if (name === "webview.js" || name === "webview.css") {
      res.setHeader("content-type", name.endsWith("js") ? "text/javascript" : "text/css").end(await readFile(`dist/${name}`));
      return;
    }
    const light = req.url?.includes("light");
    res.setHeader("content-type", "text/html; charset=utf-8").end(`<!doctype html><html lang="en"><meta charset="utf-8"><link rel="stylesheet" href="/webview.css">
<body class="${light ? "vscode-light" : "vscode-dark"}"><script>${SHIM}</script><script src="/webview.js"></script></body></html>`);
  });
  await new Promise<void>((done, fail) => server.once("error", fail).listen(port, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    scene: () => scene,
    problem: () => problem,
    close: () => { server.close(); server.closeAllConnections(); },
  };
}
