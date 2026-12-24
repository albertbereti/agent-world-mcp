// deploy.mjs — CONSOLIDATION 2026-12-21, steps 1–3: THE deploy
// command for the agent-world-mcp Worker. One route, from a clean
// checkout of this repo:
//
//   npm ci            (installs the pinned wrangler from the lockfile)
//   npm run deploy    (this script)
//
// The script, in order:
//   1. GATE on the full test suite (scripts/test-all.mjs). Any red
//      suite makes the deploy impossible, not merely discouraged.
//   2. Syntax-check every src module, wrangler dry-run, then deploy.
// PHASE 4 (2026-12-21): the regen step and tools/regen-data.mjs are
// DELETED — deploys are --no-regen by construction. src/data.mjs is a
// frozen, documented construction seed (see its header); it is no
// longer rewritten from live state at deploy time. The legacy
// --no-regen flag is still accepted (and ignored) for compatibility.
//
// Wrangler resolution: the repo-local install from `npm ci`
// (node_modules/.bin/wrangler, pinned 4.166.0 in package.json +
// package-lock.json). On MAXIMUS, if the local install is absent,
// falls back to the durable D:\tools\wrangler install (same version).
// Auth: wrangler's existing OAuth session on the deploying machine
// (thatseasier@gmail.com) — no tokens live in this repo.
//
// Usage: node scripts/deploy.mjs [--dry-run] [--no-regen] [--allow-dirty]

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dryRun = process.argv.includes("--dry-run");
const noRegen = process.argv.includes("--no-regen");
// Item 4 (2026-12-22): a dirty working tree BLOCKS the deploy -- uncommitted
// changes must never ship silently. Override: --allow-dirty (loud on console;
// the payload path's override is written to deploy-overrides.log by deploy.cmd).
const allowDirty = process.argv.includes("--allow-dirty");
{
  const g = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  if (g.status !== 0) { console.error("\ndeploy: BLOCKED -- git status failed; cannot verify the tree is clean -- nothing deployed"); process.exit(1); }
  const dirty = (g.stdout || "").trim();
  if (dirty) {
    if (!allowDirty) {
      console.error("\ndeploy: BLOCKED -- working tree is DIRTY; these uncommitted changes would ship:");
      console.error(dirty);
      console.error("Commit them first, or re-run with --allow-dirty if the override is intentional.");
      process.exit(1);
    }
    console.error("\n*** OVERRIDE --allow-dirty: shipping uncommitted changes: ***");
    console.error(dirty);
  } else {
    console.log("\n=== 0/3 working tree clean -- no uncommitted changes");
  }
}

const step = (label, cmd, argv, opts = {}) => {
  console.log(`\n=== ${label}`);
  console.log(`$ ${cmd} ${argv.join(" ")}`);
  const r = spawnSync(cmd, argv, { stdio: "inherit", timeout: 900000, ...opts });
  if (r.status !== 0) { console.error(`\ndeploy: FAILED at "${label}" (exit ${r.status}) — nothing deployed`); process.exit(1); }
};

console.log("\n=== 1/3 regenerate — REMOVED (Phase 4: deploys never regen; data.mjs is a frozen seed)");

step("2/3 test gate (all suites)", process.execPath, [join(root, "scripts/test-all.mjs")], { cwd: root });

for (const f of readdirSync(join(root, "src")).filter((x) => x.endsWith(".mjs")).sort()) {
  const r = spawnSync(process.execPath, ["--check", join(root, "src", f)], { encoding: "utf8" });
  if (r.status !== 0) { console.error(`deploy: src/${f} fails node --check — nothing deployed`); process.exit(1); }
}
console.log("\n=== 3/3 wrangler deploy — src syntax OK");

const localWrangler = join(root, "node_modules", ".bin", process.platform === "win32" ? "wrangler.cmd" : "wrangler");
const maximusWrangler = "D:\\tools\\wrangler\\node_modules\\.bin\\wrangler.cmd";
const wrangler = existsSync(localWrangler) ? localWrangler : (process.platform === "win32" && existsSync(maximusWrangler) ? maximusWrangler : null);
if (!wrangler) { console.error("deploy: no wrangler found — run `npm ci` first (pins wrangler 4.166.0)"); process.exit(1); }
console.log(`wrangler: ${wrangler}`);

step("wrangler dry-run", wrangler, ["deploy", "--dry-run"], { cwd: root, shell: process.platform === "win32" });
if (dryRun) { console.log("\ndeploy: --dry-run — gate passed, nothing deployed"); process.exit(0); }
step("wrangler deploy", wrangler, ["deploy"], { cwd: root, shell: process.platform === "win32" });
console.log("\ndeploy: DONE — verify /health, /board and the MCP queue against the live Worker");
