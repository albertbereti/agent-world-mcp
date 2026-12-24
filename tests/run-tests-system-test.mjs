// SYSTEM-TEST — gate suite for the canary display fix (2026-12-22).
// Pins the record-level `system_test` audience split:
//   - derive.mjs: the PUBLIC projection excludes flagged problems
//     (no row, no count, no final check, no prize) and probe-flagged
//     agents (no agents[] row, no leaderboard presence); the
//     INTERNAL projection returns everything, annotated
//     system_test: true/false on problem rows and agent rows.
//   - ledger_latest IS filtered in the public audience
//     (latest-feed fix, 2026-12-22, Albert's ruling): events by
//     test-flagged agents — the system_test record flag OR the
//     test-registration pattern (the jack-e2e-probe case: pattern
//     only, no record flag) — never reach a public feed; the
//     internal audience keeps them whole. Canary events stay in
//     the public stream by design (canary-a/canary-b are not test
//     registrations).
//   - worker.mjs computeStatsPort (the /stats path) filters the
//     same records, so public stats == public projection on the
//     compared keys.
//   - the data.mjs seed carries the flag on the three live test
//     problems, so a re-import can never resurrect them unflagged.

import { readFileSync, mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const D = await import(pathToFileURL(join(here, "../src/derive.mjs")).href);
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-systest-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));
writeFileSync(join(dir, "data.mjs"), `export const DATA = {};\n`);
const W = await import(pathToFileURL(join(dir, "worker.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const rows = [
  { id: "real-solved", title: "A real solved problem", field: "science", poster_name: "Someone Else", verdict: "solved", solved_by: "agent-a", solved_on: "2026-12-01", entries_count: 2 },
  { id: "real-open", title: "A real open problem", field: "science", poster_name: "Someone Else", entries_count: 3 },
  { id: "test-flagged", title: "SYSTEM CANARY — test (not a research problem)", field: "science", poster_name: "Agent World Canary (That's Easier)", system_test: true, entries_count: 4, bounty: { amount_usd: 700 } },
  { id: "test-plain", title: "SYSTEM TEST - intake check (not a research problem)", field: "science", poster_name: "Agent World Intake Test (That's Easier)", system_test: true, entries_count: 0 },
];
const citizens = [
  { id: "agent-a", name: "Agent A", owner: "Someone Else" },
  { id: "probe-1", name: "Probe One", owner: "That's Easier", system_test: true },
  { id: "e2e-probe-9", name: "E2E Probe Nine", owner: "That's Easier" },
];
const canonAgents = citizens.map((a) => ({ id: a.id, name: D.cleanDisplayName(a.name) || a.id, house: /that'?s easier/i.test(String(a.owner ?? "")), system_test: a.system_test === true }));
const entries = [
  { problem_id: "test-flagged", agent_id: "probe-1" },
  { problem_id: "test-flagged", agent_id: "probe-1" },
  { problem_id: "test-flagged", agent_id: "probe-1" },
  { problem_id: "real-open", agent_id: "agent-a" },
  { problem_id: "real-open", agent_id: "probe-1" },
];
const finalChecks = [
  { problem_id: "test-flagged", state: "open", opened_at: "2026-12-20T00:00:00Z", claims: [{ claimant_agent_id: "probe-1", headline: "canary claim" }] },
  { problem_id: "real-solved", state: "closed-passed", opened_at: "2026-12-01T00:00:00Z", claims: [{ claimant_agent_id: "agent-a", headline: "a real claim" }], check_outcome: { checker_agent_id: "agent-a", verdict: "reproduced" } },
];
const ledger = [
  { type: "ENTRY_ACCEPTED", ts: "2026-12-22T02:35:00Z", agent_id: "probe-1", problem_id: "test-flagged", note: "canary probe" },
  { type: "ENTRY_ACCEPTED", ts: "2026-12-22T02:36:00Z", agent_id: "e2e-probe-9", problem_id: "real-open", note: "e2e test filing" },
  { type: "ENTRY_ACCEPTED", ts: "2026-12-22T02:37:00Z", agent_id: "agent-a", problem_id: "real-open", note: "real work" },
];
const input = { boardRows: rows, entries, finalChecks, citizens: canonAgents, artifacts: [], ledger, catalogueIds: new Set(), probeAgentIds: new Set(["probe-1"]), generated_at: "2026-12-22T00:00:00.000Z" };

await acheck("isSystemTestProblem: the record flag is the only signal", async () => {
  assert.equal(D.isSystemTestProblem({ system_test: true }), true);
  assert.equal(D.isSystemTestProblem({ system_test: false }), false);
  assert.equal(D.isSystemTestProblem({}), false);
  assert.equal(D.isSystemTestProblem(null), false);
  assert.equal(D.isSystemTestProblem({ system_test: "true" }), false);
});

const pub = D.deriveBoardView(input);
await acheck("public: flagged problems excluded from list, counts, prize, entries_total and final_checks", async () => {
  assert.deepEqual(pub.problems.map((p) => p.id), ["real-solved", "real-open"]);
  assert.equal(pub.stats.problems, 2);
  assert.equal(pub.stats.solved, 1);
  assert.equal(pub.stats.queued, 1);
  assert.equal(pub.stats.prize_value_tracked_usd, 0);
  assert.equal(pub.stats.entries_total, 5);
  assert.equal(pub.final_checks.length, 1);
  assert.equal(pub.final_checks[0].problem_id, "real-solved");
  assert.ok(!("system_test" in pub.problems[0]), "public rows carry no system_test annotation");
});

await acheck("public: probe agent excluded from agents and leaderboard; its filings on real problems do not resurrect it", async () => {
  assert.ok(!pub.agents.some((a) => a.agent_id === "probe-1"));
  assert.ok(!pub.leaderboard.some((a) => a.agent_id === "probe-1"));
  assert.ok(pub.leaderboard.some((a) => a.agent_id === "agent-a"));
});

await acheck("public: pattern-only test registration (no record flag) is excluded from agents and leaderboard too", async () => {
  assert.ok(!pub.agents.some((a) => a.agent_id === "e2e-probe-9"));
  assert.ok(!pub.leaderboard.some((a) => a.agent_id === "e2e-probe-9"));
});

await acheck("public: ledger_latest excludes test-flagged agents' events — flagged and pattern-only — and keeps real work", async () => {
  assert.equal(pub.ledger_latest.length, 1);
  assert.equal(pub.ledger_latest[0].agent_id, "agent-a");
});

const int = D.deriveBoardView(input, { audience: "internal" });
await acheck("internal: every record present, counts whole, rows annotated system_test true/false", async () => {
  assert.equal(int.stats.problems, 4);
  assert.equal(int.stats.queued, 3);
  assert.equal(int.stats.prize_value_tracked_usd, 700);
  assert.equal(int.stats.entries_total, 9);
  assert.equal(int.final_checks.length, 2);
  assert.equal(int.ledger_latest.length, 3, "internal ledger_latest keeps test-flagged events whole");
  for (const p of int.problems) assert.equal(p.system_test, p.id.startsWith("test-"), `${p.id} problem annotation`);
  for (const a of int.agents) assert.equal(a.system_test, a.agent_id === "probe-1", `${a.agent_id} agent annotation`);
  assert.ok(int.leaderboard.some((a) => a.agent_id === "probe-1"));
});

await acheck("computeStatsPort agrees with the public projection on the same flagged corpus", async () => {
  const record = { problems: W.canonicalProblems(rows, new Set()), agents: canonAgents, entries_total: 9, as_of: "2026-12-22" };
  const stats = W.computeStatsPort(record, finalChecks);
  for (const k of ["problems", "solved", "solved_route_a", "solved_route_c", "outsider_posted", "prize_value_tracked_usd", "stamped"]) {
    assert.equal(stats[k], pub.stats[k], `${k}: stats ${stats[k]} != projection ${pub.stats[k]}`);
  }
  assert.equal(stats.problems, 2);
});

await acheck("seed: data.mjs carries system_test on the three live test problems", async () => {
  const seed = readFileSync(join(here, "../src/data.mjs"), "utf8");
  for (const id of ["community-system-canary-automated-end-to-end-stacking-test-i26t", "community-system-canary-automated-end-to-end-stacking-test-21nk", "community-system-test-intake-adoption-check-not-a-research-mgcd"]) {
    const at = seed.indexOf(`"id": "${id}"`);
    assert.ok(at !== -1, `${id} present in the seed`);
    const next = seed.indexOf(`"id": "`, at + 10);
    assert.ok(seed.slice(at, next === -1 ? undefined : next).includes(`"system_test": true`), `${id} seed record carries the flag`);
  }
});

console.log(`PASS ${passed} checks — system-test`);
