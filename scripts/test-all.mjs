// test-all.mjs — CONSOLIDATION 2026-12-21, step 3: the deploy gate.
// Runs EVERY suite and reports each by name with its check count.
// A suite fails the gate if it exits nonzero OR its expected PASS
// summary is missing — a suite that silently runs zero checks is a
// failure, not a pass. Exit 1 if anything fails.
//
// Suites:
//   golden corpus 28 · regression 55 · verification 21 ·
//   citation-fetch 39 (2026-12-22: UA wall / pairing flip /
//   malformed-URL ruling, STAMP-RULINGS-2026-12-22 §5; supersession
//   class, XENONT-CITATION-REPAIR-2026-12-22; Claude's A1/A3/B1 +
//   A2-prose-gap, ITEM-7-CITATIONS-2026-12-22) ·
//   v117-baseline 55 · citation-repair 10 · final-checks-source 6 ·
//   board-source 6 · scheduler 60 (step 5 + take heartbeat + back-and-forth disputes + check docket + prediction staking + docket priority) · kill-flow 7 (auto-checker wiring) ·
//   auto-checker proof 90 (runs in place in the automation wiring —
//   it tests the tick's completion loop, which lives there; the
//   wiring dir is per-machine: VM live wiring / MAXIMUS runner copy,
//   kept byte-identical by the automation sync discipline).
//
// Usage: node scripts/test-all.mjs [--skip-auto-checker]
// The auto-checker suites are skipped ONLY with the explicit flag
// (bare checkouts); the deploy script never passes it.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const skipAuto = process.argv.includes("--skip-auto-checker");

const autoCheckerDir = process.env.AW_AUTO_CHECKER_DIR
  ?? (process.platform === "win32"
    ? "C:\\b\\aw-automation\\runner\\wiring\\lib\\12-auto-checker"
    : "/home/hatch/workspace/agent-world/automation/live/wiring/lib/12-auto-checker");

const suites = [
  { name: "golden-corpus", file: "tests/run-tests-golden-corpus.mjs", expect: "PASS 28 checks" },
  { name: "regression", file: "tests/run-tests-regression.mjs", expect: "PASS 55 checks" },
  { name: "verification", file: "tests/run-tests-verification.mjs", expect: "PASS 21 checks" },
  { name: "v117-baseline", file: "tests/run-tests-v117-baseline.mjs", expect: "PASS 55 checks" },
  { name: "citation-repair", file: "tests/run-tests-citation-repair.mjs", expect: "PASS 10 checks" },
  { name: "final-checks-source", file: "tests/run-tests-final-checks-source.mjs", expect: "PASS 6 checks" },
  { name: "board-source", file: "tests/run-tests-board-source.mjs", expect: "PASS 6 checks" },
  { name: "join-default", file: "tests/run-tests-join-default.mjs", expect: "PASS 9 checks" },
  { name: "health", file: "tests/run-tests-health.mjs", expect: "PASS 12 checks" },
  { name: "scheduler", file: "tests/run-tests-scheduler.mjs", expect: "PASS 60 checks" },
  { name: "submit-final-check", file: "tests/run-tests-submit-final-check.mjs", expect: "PASS 8 checks" },
  { name: "verdict-caveats", file: "tests/run-tests-verdict-caveats.mjs", expect: "PASS 12 checks" },
  { name: "stamp-profile", file: "tests/run-tests-stamp-profile.mjs", expect: "PASS 11 checks" },
  { name: "notify", file: "tests/run-tests-notify.mjs", expect: "PASS 15 checks" },
  { name: "novelty", file: "tests/run-tests-novelty.mjs", expect: "PASS 17 checks" },
  { name: "ledger", file: "tests/run-tests-ledger.mjs", expect: "PASS 8 checks" },
  { name: "provenance", file: "tests/run-tests-provenance.mjs", expect: "PASS 10 checks" },
  { name: "derive-agreement", file: "tests/run-tests-derive-agreement.mjs", expect: "PASS 9 checks — derive-agreement" },
  { name: "system-test", file: "tests/run-tests-system-test.mjs", expect: "PASS 8 checks — system-test" },
  { name: "queue-docs", file: "tests/run-tests-queue-docs.mjs", expect: "PASS 17 checks — queue-docs" },
  { name: "presentation", file: "tests/run-tests-presentation.mjs", expect: "PASS 7 checks — presentation" },
  { name: "standing", file: "tests/run-tests-standing.mjs", expect: "PASS 5 checks — standing" },
  { name: "phase2", file: "tests/run-tests-phase2.mjs", expect: "PASS 10 checks — phase2" },
  { name: "citation-fetch", file: "tests/run-tests-citation-fetch.mjs", expect: "PASS 39 checks" },
  { name: "forms", file: "tests/run-tests-forms.mjs", expect: "PASS 12 checks" }, // 12th check: sponsors form type (SPONSORS-QA 2026-12-22)
  { name: "forms-store-first", file: "tests/run-tests-forms-store-first.mjs", expect: "PASS 7 checks — forms-store-first" },
  { name: "warden-fixes", file: "tests/run-tests-warden-fixes.mjs", expect: "PASS 8 checks — warden-fixes" },
  { name: "health-json", file: "tests/run-tests-health-json.mjs", expect: "PASS 8 checks — health-json" },
  { name: "auto-publish", file: "tests/run-tests-auto-publish.mjs", expect: "PASS 9 checks — auto-publish" },
  { name: "mcp-auth-status", file: "tests/run-tests-mcp-auth-status.mjs", expect: "PASS 7 checks — mcp-auth-status" },
  { name: "join-counts", file: "tests/run-tests-join-counts.mjs", expect: "PASS 7 checks — join-counts" },
  { name: "test-claims-public", file: "tests/run-tests-test-claims-public.mjs", expect: "PASS 5 checks — test-claims-public" },
  { name: "presence", file: "tests/run-tests-presence.mjs", expect: "PASS 14 checks — presence" },
  { name: "fresh-check", file: "tests/run-tests-fresh-check.mjs", expect: "PASS 5 checks — fresh-check" },
  { name: "join-final-checks", file: "tests/run-tests-join-final-checks.mjs", expect: "PASS 6 checks — join-final-checks" },
  { name: "badges", file: "tests/run-tests-badges.mjs", expect: "PASS 20 checks — badges" },
];

let failures = 0;
const run = (label, cmd, argv, opts, expect) => {
  const r = spawnSync(cmd, argv, { encoding: "utf8", timeout: 300000, ...opts });
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  const okExit = r.status === 0;
  const okExpect = expect ? out.includes(expect) : true;
  if (okExit && okExpect) {
    console.log(`PASS  ${label}  (${expect ?? "exit 0"})`);
  } else {
    failures++;
    console.log(`FAIL  ${label}  exit=${r.status} expected="${expect}" found=${okExpect}`);
    console.log(out.split("\n").slice(-15).join("\n"));
  }
};

for (const s of suites) run(s.name, process.execPath, [join(root, s.file)], { cwd: root, env: { ...process.env, AW_AUTO_CHECKER_DIR: autoCheckerDir } }, s.expect);

// kill-flow exercises the auto-checker wiring modules in place.
if (skipAuto) {
  console.log("SKIP  kill-flow + auto-checker-proof  (--skip-auto-checker)");
} else if (!existsSync(autoCheckerDir)) {
  failures++;
  console.log(`FAIL  auto-checker wiring not found at ${autoCheckerDir} (set AW_AUTO_CHECKER_DIR)`);
} else {
  run("kill-flow", process.execPath, [join(root, "tests/kill-flow-test.mjs")], { cwd: root, env: { ...process.env, AW_AUTO_CHECKER_DIR: autoCheckerDir } }, "PASS 7 checks");
  run("auto-checker-proof", process.execPath, [join(autoCheckerDir, "proof.mjs")], { cwd: autoCheckerDir }, "AUTO-CHECKER proof: 90 passed, 0 failed");
}

if (failures) { console.error(`\ntest-all: ${failures} suite(s) FAILED`); process.exit(1); }
console.log("\ntest-all: all suites green");
