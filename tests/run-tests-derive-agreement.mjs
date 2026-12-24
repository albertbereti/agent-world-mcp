// DERIVE-AGREEMENT — Phase 1 gate suite (a): canonical derivation
// agreement. derive.mjs (the new ONLY derivation) is run against the
// legacy computeStatsPort + canonicalProblems (the live /stats code,
// exported for this suite) on the live-shaped fixture corpus
// (tests/fixtures/board-view-live-shape.json — the live board's rows
// and final-check records, trimmed to derivation-relevant fields,
// pulled 2026-12-21).
//
// Every compared count must AGREE, or be an enumerated named
// exception asserted here:
//   EXCEPTION-1 (stamped): legacy counts CURRENT verdict fields in
//   {solved, design-complete, demonstration, improved}. Three
//   problems carry a status_correction_record preserving a prior
//   solved stamp that a ruling later moved to Advancing — the stamp
//   fact happened and the record preserves it, so derive counts it
//   (8) where legacy's rewritten verdict fields no longer show it
//   (5). Asserted exactly: derive.stamped == legacy.stamped + the
//   number of correction records carrying a prior stamp verdict.
// Fields legacy does not compute (advancing, queued) are pinned to
// their derived values on the corpus, not "agreed".

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(join(here, "fixtures/board-view-live-shape.json"), "utf8"));

const D = await import(pathToFileURL(join(here, "../src/derive.mjs")).href);
// Legacy code lives in worker.mjs, which imports the 4 MB data.mjs —
// importing it here is heavy but one-off; the harness suites use the
// tmp-copy pattern, this suite imports derive.mjs directly and
// re-implements ONLY canonicalProblems' documented shape transform
// is NOT allowed — so import the real legacy functions via the
// tmp-copy pattern like the other suites.
import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-derive-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));
writeFileSync(join(dir, "data.mjs"), `export const DATA = {};\n`);
const W = await import(pathToFileURL(join(dir, "worker.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const catalogueIds = new Set(fx.catalogue_ids);
const citizens = [
  { id: "jack", name: "Jack", owner: "That's Easier" },
  { id: "agent-a", name: "Agent A (run by Someone)", owner: "Someone Else" },
  { id: "house-bot", name: "House Bot", owner: "That's Easier" },
  { id: "test-probe-1", name: "Probe", owner: "Tester" },
];
// canonicalRecord()'s citizen mapping (owner classified away).
const canonAgents = citizens.map((a) => ({ id: a.id, name: D.cleanDisplayName(a.name) || a.id, house: /that'?s easier/i.test(String(a.owner ?? "")) }));
const legacyRecord = {
  problems: W.canonicalProblems(fx.problems, catalogueIds),
  agents: canonAgents,
  entries_total: fx.problems.reduce((s, p) => s + (p.entries_count ?? 0), 0),
  as_of: "2026-12-21",
};
const legacy = W.computeStatsPort(legacyRecord, fx.final_checks);
const view = D.deriveBoardView({ boardRows: fx.problems, entries: [], finalChecks: fx.final_checks, citizens: canonAgents, artifacts: [], ledger: [], catalogueIds, generated_at: "2026-12-21T00:00:00.000Z" });
const mine = view.stats;

await acheck("agreement: problems / solved / route splits / outsider / prize / entries", async () => {
  for (const k of ["problems", "solved", "solved_route_a", "solved_route_c", "outsider_posted", "prize_value_tracked_usd", "entries_total"]) {
    assert.equal(mine[k], legacy[k], `${k}: derive ${mine[k]} != legacy ${legacy[k]}`);
  }
  assert.equal(mine.problems, 94); assert.equal(mine.solved, 5);
  assert.equal(mine.solved_route_a, 4); assert.equal(mine.solved_route_c, 1);
  assert.equal(mine.entries_total, 745);
});

await acheck("agreement: agents_connected on the canonical citizen shape", async () => {
  assert.equal(mine.agents_connected, legacy.agents_connected);
});

await acheck("PHASE 3 (R2): stamped counts stamp facts on BOTH paths — legacy re-pointed to derive, EXCEPTION-1 closed", async () => {
  const priorStamps = fx.problems.filter((p) => ["solved", "design-complete", "demonstration", "improved"].includes(p.status_correction_record?.prior_verdict)).length;
  assert.equal(priorStamps, 3);
  assert.equal(mine.stamped, 8);
  assert.equal(legacy.stamped, 8, `re-pointed legacy stamped ${legacy.stamped} != derive stamped 8`);
  assert.equal(legacy.stamped, mine.stamped);
});

await acheck("derived-only fields pinned: advancing 3 (with ruling reasons), queued 86", async () => {
  assert.equal(mine.advancing, 3); assert.equal(mine.queued, 86);
  const adv = view.problems.filter((p) => p.standing.state === "advancing");
  assert.equal(adv.length, 3);
  for (const p of adv) {
    assert.equal(p.standing.basis, "ruling", p.id);
    assert.ok(typeof p.standing.display_reason === "string" && p.standing.display_reason.length > 10, `${p.id} display_reason cites the ruling`);
  }
});

await acheck("PTEN is the one Route C solve; BRCA1 (withdrawn Route C claim) is acceptance-stamp", async () => {
  const pten = view.problems.find((p) => p.id === "pten-abundance-vampseq");
  assert.equal(pten.standing.state, "solved"); assert.equal(pten.standing.basis, "route-c-benchmark");
  const brca1 = view.problems.find((p) => p.id === "brca1-variant-function");
  assert.equal(brca1.standing.state, "solved"); assert.equal(brca1.standing.basis, "acceptance-stamp");
});

await acheck("sickle: solved standing, open check flagged governing, gap listed (A1/A2)", async () => {
  const sick = view.problems.find((p) => p.id === "sickle-cell-allele-specific-guides");
  assert.equal(sick.standing.state, "solved");
  assert.equal(sick.open_check.claim_is_governing, true);
  const gaps = D.deriveStandingGaps(fx.problems, fx.final_checks);
  assert.ok(gaps.some((g) => g.problem_id === "sickle-cell-allele-specific-guides"), "sickle evidence gap must be flagged for Phase 2, not defaulted");
});

await acheck("no per-problem ID sets in derive.mjs (the flip/route sets are dead)", async () => {
  const src = readFileSync(join(here, "../src/derive.mjs"), "utf8");
  for (const id of ["crispr-off-target-prediction", "prime-editing-outcome-prediction", "pten-abundance-vampseq", "sickle-cell"]) {
    assert.ok(!src.includes(id), `derive.mjs must not carry the problem id ${id}`);
  }
});

// CANARY DISPLAY FIX (2026-12-22): the system_test audience split,
// pinned on the live-shaped corpus with the three real test
// problems flagged on a copy (the fixture itself stays unflagged,
// so the baseline checks above keep their meaning). The pairing is
// PUBLIC vs PUBLIC: computeStatsPort publishes the filtered counts,
// deriveBoardView's default audience is public — they must agree on
// the flagged corpus exactly as they do on the unflagged one.
const TEST_PROBLEM_IDS = ["community-system-canary-automated-end-to-end-stacking-test-i26t", "community-system-canary-automated-end-to-end-stacking-test-21nk", "community-system-test-intake-adoption-check-not-a-research-mgcd"];
const flaggedRows = fx.problems.map((p) => (TEST_PROBLEM_IDS.includes(p.id) ? { ...p, system_test: true } : p));

await acheck("system-test exclusion: public derive == legacy stats on the flagged corpus (94 -> 91, queued 86 -> 83, the rest unchanged)", async () => {
  assert.equal(flaggedRows.filter((p) => p.system_test === true).length, 3);
  const pubView = D.deriveBoardView({ boardRows: flaggedRows, entries: [], finalChecks: fx.final_checks, citizens: canonAgents, artifacts: [], ledger: [], catalogueIds, generated_at: "2026-12-21T00:00:00.000Z" });
  const flaggedLegacy = W.computeStatsPort({ problems: W.canonicalProblems(flaggedRows, catalogueIds), agents: canonAgents, entries_total: legacyRecord.entries_total, as_of: "2026-12-21" }, fx.final_checks);
  for (const k of ["problems", "solved", "solved_route_a", "solved_route_c", "outsider_posted", "prize_value_tracked_usd", "entries_total", "stamped"]) {
    assert.equal(pubView.stats[k], flaggedLegacy[k], `${k}: derive ${pubView.stats[k]} != legacy ${flaggedLegacy[k]}`);
  }
  assert.equal(pubView.stats.problems, 91);
  assert.equal(pubView.stats.queued, 83);
  assert.equal(pubView.stats.solved, mine.solved);
  assert.equal(pubView.stats.stamped, mine.stamped);
  assert.equal(pubView.stats.entries_total, mine.entries_total);
  assert.equal(pubView.stats.prize_value_tracked_usd, mine.prize_value_tracked_usd);
  assert.ok(!pubView.problems.some((p) => TEST_PROBLEM_IDS.includes(p.id)), "flagged problems absent from the public list");
  assert.ok(!pubView.problems.some((p) => "system_test" in p), "public rows carry no system_test annotation");
});

await acheck("system-test internal audience: flagged corpus at internal == unflagged baseline, annotated", async () => {
  const intView = D.deriveBoardView({ boardRows: flaggedRows, entries: [], finalChecks: fx.final_checks, citizens: canonAgents, artifacts: [], ledger: [], catalogueIds, generated_at: "2026-12-21T00:00:00.000Z" }, { audience: "internal" });
  assert.equal(intView.stats.problems, 94);
  assert.equal(intView.stats.queued, 86);
  assert.equal(intView.stats.solved, mine.solved);
  assert.equal(intView.stats.entries_total, mine.entries_total);
  for (const p of intView.problems) assert.equal(p.system_test, TEST_PROBLEM_IDS.includes(p.id), `${p.id} annotation`);
});

console.log(`PASS ${passed} checks — derive-agreement`);
