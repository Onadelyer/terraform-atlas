/**
 * Compares the pictures of two versions and writes a comment for the pull request.
 *   node scripts/compare-images.ts <before> <after> <out>
 * The environment gives PICTURES_URL, where <out> will be published, RUN_URL, where the pictures are approved, and SHA.
 */
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { openChrome, type Page } from "./chrome.ts";

const [before, after, out] = process.argv.slice(2);
if (!before || !after || !out) throw new Error("Usage: node scripts/compare-images.ts <before> <after> <out>");
const { PICTURES_URL = ".", RUN_URL = "", SHA = "" } = process.env;

const pictures = async (dir: string) => (await readdir(dir).catch(() => [])).filter((f) => f.endsWith(".png")).sort((a, b) => path.parse(a).name.localeCompare(path.parse(b).name));

/** Two drawings of the same diagram can differ by a shade that nobody sees. */
async function looksSame(page: Page, a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([readFile(a), readFile(b)]);
  if (x.equals(y)) return true;
  return page.run<boolean>(`(async () => {
    const read = async (data) => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height), context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, image.width, image.height);
    };
    const a = await read("${x.toString("base64")}"), b = await read("${y.toString("base64")}");
    return a.width === b.width && a.height === b.height && a.data.every((v, i) => Math.abs(v - b.data[i]) <= 8);
  })()`);
}

const old = await pictures(before), now = await pictures(after);
if (!now.length) throw new Error(`No pictures in ${after}`);
const changed: string[] = [], added = now.filter((f) => !old.includes(f)), removed = old.filter((f) => !now.includes(f));
const page = await openChrome();
try {
  for (const f of now) if (old.includes(f) && !await looksSame(page, path.join(before, f), path.join(after, f))) changed.push(f);
} finally { await page.close(); }

await mkdir(path.join(out, "before"), { recursive: true });
await mkdir(path.join(out, "after"), { recursive: true });
for (const f of now) await copyFile(path.join(after, f), path.join(out, "after", f));
for (const f of [...changed, ...removed]) await copyFile(path.join(before, f), path.join(out, "before", f));

const url = (side: "before" | "after", file: string) => `${PICTURES_URL}/${side}/${file}`;
const picture = (side: "before" | "after", file: string) => `<a href="${url(side, file)}"><img src="${url(side, file)}" alt="${file}"></a>`;
const isTerraform = (f: string) => f.endsWith("-terraform.png"), title = (f: string) => `${f.replace(/(-terraform)?\.png$/, "")}, ${isTerraform(f) ? "Terraform" : "AWS"} tab`;
const section = (name: string, files: string[], body: (f: string) => string) => files.length ? `\n### ${name}\n${files.map((f) => `\n**${title(f)}**\n\n${body(f)}\n`).join("")}` : "";
const counts = [[changed, "changed"], [added, "new"], [removed, "removed"]].filter(([l]) => l!.length).map(([l, word]) => `${l!.length} ${word}`).join(", ");

const comment = `<!-- diagrams -->
## Diagrams

**${counts || "No diagram changed"}**, ${now.length} pictures in total${SHA && `, drawn from ${SHA}`}.

This pull request can be merged only after the diagrams are approved: [open the run](${RUN_URL}) → **Review deployments** → **diagram-review** → **Approve and deploy**. After a new push they have to be approved again.
${section("Changed", changed, (f) => `| Before | After |\n|---|---|\n| ${picture("before", f)} | ${picture("after", f)} |`)}${section("New", added, (f) => picture("after", f))}${section("Removed", removed, (f) => picture("before", f))}
`;
const all = `<details><summary><b>All diagrams</b></summary>
${now.filter((f) => !isTerraform(f)).map((f) => {
  const terraform = f.replace(".png", "-terraform.png");
  return `\n**${f.replace(".png", "")}**${now.includes(terraform) ? ` · [Terraform tab](${url("after", terraform)})` : ""}\n\n${picture("after", f)}\n`;
}).join("")}
</details>
`;
// GitHub does not accept a comment longer than 65536 characters.
await writeFile(path.join(out, "comment.md"), comment.length + all.length < 65000 ? comment + all : `${comment}All pictures are in the "diagrams" artifact of the run.\n`);
console.log(counts || "No diagram changed");
