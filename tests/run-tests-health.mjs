// HEALTH — suite for the 2026-12-21 consolidation step 6
// (failure = alarm). The defect class: failures were recorded
// honestly but nothing ANNOUNCED them — a dead tick, a stale
// catalogue, a drifted card source were each found by a human
// reading a log. The fix: the Worker evaluates its own health from
// live DO state (computeHealthChecks), serves it at GET
// /health/deep, records a full evaluation on a Cron heartbeat, and
// the tick posts a heartbeat whose ABSENCE is the dead-tick alarm.
//
// This suite pins the evaluation logic and its thresholds against
// a stub board: a stale tick timestamp must come back fail, a
// fresh one ok, a 40-day-old open check must fail the queue check,
// the drift §4 prose fold must catch a wrong basis, and the §5/§8
// display-model fold must catch an unstamped flip id. The surfaces
// RENDER itself is covered by the step-4 suites; here
// surfacesRendered is stubbed to a well-formed render so the
// evaluation's agreement check is what is exercised. The heartbeat
// write path (aw_kv) needs real DO storage and is proven live.

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-health-test-"));
// Copy the whole src module graph (worker.mjs imports core,
// citations, budget, autoconnect, surfaces, scheduler, data stub).
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));

const P = (id, extra = {}) => ({ id, title: `Title ${id}`, field: "science", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for health tests.",
  statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null, ...extra });
const problems = [
  P("h-prob"),
  P("crispr-off-target-prediction", { status: "solved", verdict: "solved" }),
  P("community-predict-on-target-editing-efficiency-at-a-new-si-36on", { status: "solved", verdict: "solved" }),
  P("prime-editing-outcome-prediction", { status: "solved", verdict: "solved" }),
  P("pten-abundance-vampseq", { status: "solved", verdict: "solved" }),
];
const today = new Date().toISOString().slice(0, 10);
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: today, ranking: {}, final_checks: [], problems },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const { AgentWorldDO } = await import(pathToFileURL(join(dir, "worker.mjs")).href);
let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const MIN = 60000, DAY = 86400000;

function makeObj() {
  // A no-row sql stub: the storage probe succeeds, every kv read
  // misses (so loadTickHeartbeat/loadHealthRecord are monkey-patched
  // per case below), and the load paths no-op on empty results.
  const state = { storage: { sql: { exec: () => [] } }, blockConcurrencyWhile: async (fn) => fn() };
  const obj = new AgentWorldDO(state, {});
  obj.boardRows = new Map(problems.map((p) => [p.id, { ...p }]));
  obj.catalogueIds = new Set();
  obj.citizensDoc = [];
  obj.progressDoc = { problems: {
    "pten-abundance-vampseq": { basis: "The independent check PASSED on 2026-12-01." },
    "brca1-variant-function": { basis: "The determination was withdrawn on re-examination." },
    "crispr-off-target-prediction": { basis: "Best verified AUROC 0.964261 (R11)." },
  } };
  obj.finalChecksDoc = { final_checks: [
    { problem_id: "h-prob", state: "open", opened_at: iso(2 * DAY), claims: [], check_spec: "x" },
    { problem_id: "pten-abundance-vampseq", state: "closed-passed", opened_at: iso(20 * DAY), claims: [], check_spec: "x",
      check_outcome: { verdict: "reproduced", filed_at: iso(1 * DAY) } },
  ] };
  // No canary filings in the stub ledger; the canary check reads
  // them through allEntries — feed it one fresh canary entry.
  obj.allEntries = () => [{ agent: "canary-a", problem_id: "h-prob", date: iso(0).slice(0, 10),
    entry: `CANARY PROBE - run at ${iso(10 * MIN)} done` }];
  // The render itself is step-4's concern; the evaluation's
  // agreement check is what is exercised here.
  obj.surfacesRendered = () => new Map([
    ["/llms.txt", "x"], ["/llms-full.txt", "x"], ["/agent-world.json", JSON.stringify({ board: { problems: 5 } })],
    ["/.well-known/agent-world.json", "{}"], ["/.well-known/agent-card.json", "{}"], ["/mcp.json", "{}"],
  ]);
  obj.kvJson = (k) => (k === "recorded-save-proof-v1" ? { saves_ok: 3, last_recorded_save_at: iso(5 * MIN) } : null);
  obj.loadTickHeartbeat = () => ({ at: iso(5 * MIN), outcome: "ok", actions: 3 });
  obj.schedulerStateLoad = () => ({ last_run_at: iso(5 * MIN), runs: 10 });
  return obj;
}
const checkOf = (evaluation, name) => evaluation.checks.find((c) => c.name === name);

await acheck("healthy stub board: every cheap check ok, evaluation ok", async () => {
  const ev = await makeObj().computeHealthChecks({ deep: false });
  assert.equal(ev.ok, true, JSON.stringify(ev.checks.filter((c) => c.status !== "ok"), null, 1));
  assert.deepEqual(ev.alerts, []);
});

await acheck("tick retired (Phase 4): no tick_heartbeat check is served at all", async () => {
  const obj = makeObj();
  obj.loadTickHeartbeat = () => ({ at: iso(10000 * MIN), outcome: "ok", actions: 0 });
  const ev = await obj.computeHealthChecks({ deep: false });
  assert.ok(!ev.checks.some((c) => c.name === "tick_heartbeat"), "tick_heartbeat check must be gone (Phase 4)");
  assert.equal(ev.ok, true);
  assert.ok(!ev.alerts.includes("tick_heartbeat"));
});

await acheck("stale scheduler heartbeat (200 min) fails the scheduler check and the evaluation", async () => {
  const obj = makeObj();
  obj.schedulerStateLoad = () => ({ last_run_at: iso(200 * MIN), runs: 10 });
  const ev = await obj.computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev, "scheduler_heartbeat").status, "fail");
  assert.equal(ev.ok, false);
  assert.ok(ev.alerts.includes("scheduler_heartbeat"));
});

await acheck("scheduler heartbeat at 60 min warns but does not fail", async () => {
  const obj = makeObj();
  obj.schedulerStateLoad = () => ({ last_run_at: iso(60 * MIN), runs: 10 });
  const ev = await obj.computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev, "scheduler_heartbeat").status, "warn");
  assert.equal(ev.ok, true);
});

await acheck("no scheduler pass on record: unknown, not a false alarm", async () => {
  const obj = makeObj();
  obj.schedulerStateLoad = () => ({ last_run_at: null, runs: 0 });
  const ev = await obj.computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev, "scheduler_heartbeat").status, "unknown");
});

await acheck("oldest open check at 40 days fails the queue check; at 20 days it warns", async () => {
  const obj = makeObj();
  obj.finalChecksDoc.final_checks[0].opened_at = iso(40 * DAY);
  let ev = await obj.computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev, "queue").status, "fail");
  obj.finalChecksDoc.final_checks[0].opened_at = iso(20 * DAY);
  ev = await obj.computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev, "queue").status, "warn");
});

await acheck("last final check 40 days ago with checks open fails; none filed ever warns", async () => {
  const obj = makeObj();
  obj.finalChecksDoc.final_checks[1].check_outcome.filed_at = iso(40 * DAY);
  let ev = await obj.computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev, "last_final_check").status, "fail");
  delete obj.finalChecksDoc.final_checks[1].check_outcome;
  ev = await obj.computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev, "last_final_check").status, "warn");
});

await acheck("missing final-checks doc fails loudly", async () => {
  const obj = makeObj();
  obj.finalChecksDoc = null;
  const ev = await obj.computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev, "final_checks_doc").status, "fail");
  assert.equal(ev.ok, false);
});

await acheck("drift §4 fold: a basis that loses the R11 figure fails progress_prose", async () => {
  const obj = makeObj();
  obj.progressDoc.problems["crispr-off-target-prediction"].basis = "Best verified AUROC 0.961704 (R10).";
  const ev = await obj.computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev, "progress_prose").status, "fail");
});

await acheck("§2.5 invariants: healthy stub passes derivation_invariants; a governing open check on a solved problem fails it", async () => {
  const ev = await makeObj().computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev, "derivation_invariants").status, "ok", JSON.stringify(checkOf(ev, "derivation_invariants")));
  assert.equal(checkOf(ev, "display_model"), undefined, "client-coupled display_model check must be gone");
  const obj = makeObj();
  obj.boardRows.set("h-prob", { id: "h-prob", title: "Title h-prob", field: "science", status: "solved", verdict: "solved",
    worklog: [{ agent: "a", date: today, entry: "SOLVE RECORDED. Deliverable under review: art_0123456789abcdef" }], parts: null, bounty: null });
  obj.finalChecksDoc = { final_checks: [
    { problem_id: "h-prob", state: "open", opened_at: iso(1 * DAY), claims: [{ claimant_agent_id: "a", artifact_ids: ["art_0123456789abcdef"] }], check_spec: "x" },
  ] };
  const ev2 = await obj.computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev2, "derivation_invariants").status, "fail", JSON.stringify(checkOf(ev2, "derivation_invariants")));
  assert.match(checkOf(ev2, "derivation_invariants").detail, /governing/);
});

await acheck("canary silent past two daily cycles fails; one missed cycle warns", async () => {
  const obj = makeObj();
  obj.allEntries = () => [{ agent: "canary-a", problem_id: "h-prob", date: iso(3 * DAY).slice(0, 10),
    entry: `CANARY PROBE - run at ${iso(3 * DAY)} done` }];
  let ev = await obj.computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev, "canary").status, "fail");
  obj.allEntries = () => [{ agent: "canary-a", problem_id: "h-prob", date: iso(30 * 3600000).slice(0, 10),
    entry: `CANARY PROBE - run at ${iso(30 * 3600000)} done` }];
  ev = await obj.computeHealthChecks({ deep: false });
  assert.equal(checkOf(ev, "canary").status, "warn");
});

await acheck("GET /health/deep serves the evaluation with the heartbeat check unknown before any heartbeat", async () => {
  const obj = makeObj();
  const resp = await obj.healthDeepGet(new Request("https://agent-world-mcp.thatseasier.workers.dev/health/deep"));
  assert.equal(resp.status, 200);
  const j = await resp.json();
  assert.equal(typeof j.ok, "boolean");
  assert.ok(Array.isArray(j.checks) && !j.checks.some((c) => c.name === "tick_heartbeat"), "tick_heartbeat check removed in Phase 4");
  assert.equal(j.checks.find((c) => c.name === "health_heartbeat").status, "unknown");
  assert.equal(j.heartbeat, null);
});

console.log(`\nPASS ${passed} checks — health suite (consolidation step 6)`);
