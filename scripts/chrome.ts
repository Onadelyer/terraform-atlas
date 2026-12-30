import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PLACES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

export interface Page {
  open(url: string): Promise<void>;
  run<T>(js: string): Promise<T>;
  resize(width: number, height: number, scale: number): Promise<void>;
  png(): Promise<Buffer>;
  close(): Promise<void>;
}

export async function until(ready: () => boolean | Promise<boolean>, seconds: number, what: string): Promise<void> {
  for (const end = Date.now() + seconds * 1000; !(await ready());) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** A headless browser with its own temporary profile, driven over the DevTools protocol. */
export async function openChrome(): Promise<Page> {
  const exe = process.env.CHROME ?? PLACES.find(existsSync);
  if (!exe) throw new Error("Chrome was not found. Put the path to it in the CHROME environment variable.");
  const profile = await mkdtemp(path.join(tmpdir(), "atlas-chrome-"));
  const chrome = spawn(exe, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "about:blank"], { stdio: "ignore" });
  const exited = new Promise<void>((done) => { chrome.once("exit", () => done()); chrome.once("error", () => done()); });
  const close = async () => { chrome.kill(); await exited; await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); };
  try {
    let port = "", target: string | undefined;
    await until(async () => {
      port ||= (await readFile(path.join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0]!;
      if (!port) return false;
      const pages = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json() as Promise<{ type: string; webSocketDebuggerUrl: string }[]>).catch(() => []);
      target = pages.find((p) => p.type === "page")?.webSocketDebuggerUrl;
      return target !== undefined;
    }, 30, "Chrome to start");

    const ws = new WebSocket(target!);
    await new Promise((done, fail) => { ws.onopen = done; ws.onerror = () => fail(new Error("Could not connect to Chrome")); });
    let last = 0;
    const waiting = new Map<number, { done(v: any): void; fail(e: Error): void }>();
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(String(data));
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) w?.fail(new Error(m.error.message)); else w?.done(m.result);
    };
    ws.onclose = () => { for (const w of waiting.values()) w.fail(new Error("Chrome closed unexpectedly")); };
    const call = (method: string, params: object = {}) => new Promise<any>((done, fail) => { waiting.set(++last, { done, fail }); ws.send(JSON.stringify({ id: last, method, params })); });
    // Without this a screenshot could catch icons on their way to a new place.
    await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });

    return {
      open: async (url) => { await call("Page.navigate", { url }); },
      run: async (js) => {
        const r = await call("Runtime.evaluate", { expression: js, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
      },
      resize: async (width, height, deviceScaleFactor) => { await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: false }); },
      png: async () => Buffer.from((await call("Page.captureScreenshot")).data, "base64"),
      close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
