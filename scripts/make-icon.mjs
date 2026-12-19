/** Rebuild the master PNG and native icons from the editable SVG. */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { renameSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cli = createRequire(import.meta.url).resolve("@tauri-apps/cli/tauri.js");
const root = new URL("../src-tauri/", import.meta.url);

function generate(...args) {
  execFileSync(process.execPath, [cli, "icon", "app-icon.svg", ...args], {
    cwd: fileURLToPath(root),
    stdio: "inherit",
  });
}

generate("--png", "1024", "--output", "icons");
renameSync(new URL("icons/1024x1024.png", root), new URL("app-icon.png", root));
generate("--output", "icons", "--ios-color", "#092e33");
