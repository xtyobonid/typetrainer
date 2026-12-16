// Builds release/typetrainer.exe: one file that serves the app and opens the browser.
// Uses Node's single executable application support (the running node.exe is the base).
// Usage: npm run exe
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, "release");
const work = path.join(root, "scripts", ".cache", "sea");
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(out, { recursive: true });

const run = (cmd) => execSync(cmd, { cwd: root, stdio: "inherit" });

console.log("1/4 building the app");
run("npm run build");

console.log("2/4 bundling the launcher");
await build({
  entryPoints: [path.join(root, "server", "standalone.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  outfile: path.join(work, "launcher.cjs"),
  logLevel: "warning",
});

console.log("3/4 packing files");
const dist = path.join(root, "dist");
const assets = {};
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else assets[path.relative(dist, full).split(path.sep).join("/")] = full;
  }
};
walk(dist);
const blob = path.join(work, "sea.blob");
fs.writeFileSync(
  path.join(work, "sea-config.json"),
  JSON.stringify({ main: path.join(work, "launcher.cjs"), output: blob, disableExperimentalSEAWarning: true, useCodeCache: false, assets }, null, 1),
);
execFileSync(process.execPath, ["--experimental-sea-config", path.join(work, "sea-config.json")], { stdio: "inherit" });

console.log("4/4 writing the executable");
const exe = path.join(out, process.platform === "win32" ? "typetrainer.exe" : "typetrainer");
fs.rmSync(exe, { force: true });
fs.copyFileSync(process.execPath, exe);
run(
  `npx --yes postject@1.0.0-alpha.6 "${exe}" NODE_SEA_BLOB "${blob}" --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2` +
    (process.platform === "darwin" ? " --macho-segment-name NODE_SEA" : ""),
);
console.log(`\ndone: ${exe} (${(fs.statSync(exe).size / 1e6).toFixed(0)} MB, ${Object.keys(assets).length} files inside)`);
