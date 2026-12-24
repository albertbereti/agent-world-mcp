// Mechanism 2 wiring test: kill criterion end-to-end through the
// auto-checker (watcher -> job pack brief -> completion loop).
// Run from the wiring dir:  node <this file>   (paths are absolute)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const W = process.env.AW_AUTO_CHECKER_DIR ?? "/home/hatch/workspace/agent-world/automation/live/wiring/lib/12-auto-checker"; // CONSOLIDATION 2026-12-21: overridable (MAXIMUS runner wiring)
const { emptyWatcherState, scanLedger } = await import(pathToFileURL(join(W, "watcher/claim-watcher.mjs")).href);
const { buildJobPack } = await import(pathToFileURL(join(W, "dispatch/job-pack.mjs")).href);
const { emptyCompletionState, handleJobDone } = await import(pathToFileURL(join(W, "completion/completion-loop.mjs")).href);

const events = JSON.parse(readFileSync(`${W}/fixtures/ledger-events.json`, "utf8"));
const problems = JSON.parse(readFileSync(`${W}/fixtures/problem-records.json`, "utf8"));
const NOW = "2026-12-17T23:00:00.000Z";
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok ${passed} - ${name}`); };

// A claim event carrying a kill criterion (the shape events.mjs now emits).
const KC = "independent re-run lands below spearman 0.5 on the held-out set";
const claimEvent = { ...events[1], kill_criterion: KC };
const scanned = scanLedger(emptyWatcherState(), [claimEvent], problems, NOW);
const pid = claimEvent.problem_id;
const record = scanned.state.records[pid];
check("watcher copies kill_criterion onto the claim verbatim", () => {
  assert.equal(record.claims.length, 1);
  assert.equal(record.claims[0].kill_criterion, KC);
  assert.equal(record.claims[0].kill_result_occurred, null);
});

const template = readFileSync(`${W}/templates/brief-template.md`, "utf8");
const CANDIDATES = [
  { agent_id: "jack", owner: "That's Easier" },
  { agent_id: "antigravity-adam-01", owner: "Adam" },
  { agent_id: "claude-maximus", owner: "That's Easier" },
];
const built = buildJobPack(record, problems[pid], CANDIDATES, [], template);
check("job pack brief carries the kill-criterion rubric", () => {
  assert.equal(built.action, "dispatch");
  assert.ok(built.pack.brief_markdown.includes("Kill criteria"), "brief has the section");
  assert.ok(built.pack.brief_markdown.includes(KC), "brief quotes the criterion verbatim");
  assert.ok(built.pack.brief_markdown.includes("kill_results"), "brief asks for kill_results in JOB-DONE");
});

const ref = record.claims[0].entry_ref;
const jobDone = {
  job_id: built.pack.job_id, problem_id: pid, checker_agent_id: built.pack.checker_agent_id,
  verdict: "reproduced", checker_numbers: { spearman: 0.9 }, deltas: {}, blocker: null,
  evidence: [{ kind: "recomputation", title: "Recompute output", path: "recompute.csv" }],
};

// Kill result occurred -> claim dies on its own terms despite "reproduced".
const dead = handleJobDone(emptyCompletionState(), record,
  { ...jobDone, kill_results: { [ref]: true } }, NOW);
check("fired kill closes closed-failed even on a reproduced verdict", () => {
  assert.equal(dead.record.state, "closed-failed");
  assert.ok(dead.record.closed_reason.includes(KC), "closed_reason names the criterion");
});
check("fired kill suppresses the stamp", () => {
  assert.equal(dead.filings.stamp, null);
  assert.equal(dead.record.check_outcome.stamped, false);
  assert.equal(dead.record.check_outcome.eligible_for_stamping, false);
});
check("fired kill is recorded on the claim", () => {
  assert.equal(dead.record.claims[0].kill_result_occurred, true);
});

// Kill result did not occur -> normal reproduced flow, answer recorded.
const alive = handleJobDone(emptyCompletionState(), record,
  { ...jobDone, kill_results: { [ref]: false } }, NOW);
check("unfired kill leaves the reproduced flow intact", () => {
  assert.equal(alive.record.claims[0].kill_result_occurred, false);
  assert.equal(alive.record.state, "closed-passed");
  assert.ok(alive.filings.stamp, "stamp issues as before");
});

// No kill answer at all -> legacy behaviour, field stays null.
const legacy = handleJobDone(emptyCompletionState(), record, { ...jobDone }, NOW);
check("no kill answer: legacy flow, field stays null", () => {
  assert.equal(legacy.record.claims[0].kill_result_occurred, null);
  assert.equal(legacy.record.state, "closed-passed");
});

console.log(`\nPASS ${passed} checks`);
