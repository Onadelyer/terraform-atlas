/** The diagram in a browser, without VS Code: npm run preview -- examples/shop */
import { serve } from "./serve.ts";

const [dir = "examples/shop", port = "4173"] = process.argv.slice(2);
console.log((await serve(dir, Number(port))).url);
