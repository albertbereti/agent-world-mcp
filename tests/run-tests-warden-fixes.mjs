// WARDEN FIXES — gate suite for the 2026-12-22 Site Warden repairs.
//
// Defect 2 (public counts disagree): /board served every board row
// (94) to unauthenticated callers while /stats and the public
// /api/board-view projection excluded system_test-flagged test
// problems (91). Pin: boardGet applies the SAME audience rule as
// boardViewGet (boardAudience) — public callers get the public
// board (flagged rows excluded, count = rows served); the internal
// audience (?shadow=1 / internal host / board-view key) keeps every
// row; catalogue_ids is served whole in both audiences (the
// automation tick reads it from this route).
//
// Defect 3 (count drift, 2026-12-23): /stats entries_total counted
// the entries ON system_test-flagged problems (canonicalRecord's sum
// ran over every DO board row) while the public projection excludes
// flagged problems entirely — the back-and-forth live proofs filed 6
// entries on the canary problem and /stats read 380 against the
// projection's 374, blocking the payload deploy on its §2.5(1) count
// agreement. Pin: with canary entries present, /stats entries_total
// == the public board-view entries_total, and the internal audience
// still counts the flagged rows' work whole.
//
// Defect 1 (stale solved claim): /community-problems served the
// frozen intake snapshot, whose text can contradict the canonical
// board record (the N4OT record claimed off-target "is solved" long
// after the board text was corrected). Pin: for a problem the board
// holds, the served community record IS the canonical board record
// (mergeCanonicalBoardRecord), with intake-only fields (logo_data,
// verification_note, category_declaration) preserved; a posting with
// no board row serves as submitted.

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-warden-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));

const P = (id, extra = {}) => ({ id, title: `Title ${id}`, field: "maths", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for warden-fixes tests.",
  statement: "Solve this dummy combinatorial problem exactly.", worklog: [], parts: null, bounty: null, ...extra });
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-22", ranking: {}, final_checks: [], problems: [P("wf-seed")] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const W = await import(pathToFileURL(join(dir, "worker.mjs")).href);
const { AgentWorldDO, mergeCanonicalBoardRecord } = W;

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const state = { storage: {}, blockConcurrencyWhile: async (fn) => fn() };
const obj = new AgentWorldDO(state, {});
await obj.ready; obj.lastSiteSyncAt = Date.now();

// Board rows: one real, one system-test flagged.
obj.boardRows.set("wf-real", P("wf-real"));
obj.boardRows.set("wf-canary", P("wf-canary", { system_test: true, title: "SYSTEM CANARY — test (not a research problem)" }));
obj.catalogueIds = new Set(["wf-real", "wf-canary"]);
const getJson = async (path) => {
  const res = await obj.fetch(new Request(`https://example.invalid${path}`));
  assert.equal(res.status, 200, `${path} status`);
  return res.json();
};

await acheck("/board public audience: flagged rows excluded, count = rows served", async () => {
  const board = await getJson("/board");
  assert.equal(board.count, 1);
  assert.deepEqual(board.problems.map((p) => p.id), ["wf-real"]);
});

await acheck("/board public audience: catalogue_ids served whole (the tick reads them here)", async () => {
  const board = await getJson("/board");
  assert.deepEqual([...board.catalogue_ids].sort(), ["wf-canary", "wf-real"]);
});

await acheck("/board internal audience (?shadow=1): every row served", async () => {
  const board = await getJson("/board?shadow=1");
  assert.equal(board.count, 2);
  assert.deepEqual(board.problems.map((p) => p.id).sort(), ["wf-canary", "wf-real"]);
});

await acheck("mergeCanonicalBoardRecord: canonical fields win", async () => {
  const intake = { id: "x", why: "stale intake why", statement: "stale intake statement", status: "open — community posting" };
  const canon = { id: "x", why: "corrected canonical why", statement: "canonical statement", status: "open — community posting", entries_count: 3 };
  const m = mergeCanonicalBoardRecord(intake, canon);
  assert.equal(m.why, "corrected canonical why");
  assert.equal(m.statement, "canonical statement");
  assert.equal(m.entries_count, 3);
});

await acheck("mergeCanonicalBoardRecord: intake-only fields survive; null canonical is a no-op", async () => {
  const intake = { id: "x", why: "intake why", logo_data: "data:image/png;base64,iVBORw0KGgo=", verification_note: "intake note" };
  const m = mergeCanonicalBoardRecord(intake, { id: "x", why: "canonical why" });
  assert.equal(m.why, "canonical why");
  assert.equal(m.logo_data, intake.logo_data);
  assert.equal(m.verification_note, "intake note");
  assert.equal(mergeCanonicalBoardRecord(intake, null), intake);
  assert.equal(mergeCanonicalBoardRecord(intake, undefined), intake);
});

// Intake: two published postings; only the first gets a board row.
const LOGO = "data:image/png;base64,iVBORw0KGgo=";
const submit = (n, title) => obj.core.submitProblem({
  title, statement: "Count exact dummy combinatorial objects with a checker, precisely and completely.",
  why: `Original intake why number ${n}, frozen at submission time.`, field: "maths",
  poster_name: "Warden Test", poster_email: `warden${n}@example.invalid`, logo_data: LOGO,
}, { rate_key: `wf-${n}` });
const sub1 = submit(1, "Warden dummy problem one");
const sub2 = submit(2, "Warden dummy problem two");
assert.equal(sub1.published, true, JSON.stringify(sub1));
assert.equal(sub2.published, true, JSON.stringify(sub2));
obj.boardRows.set(sub1.problem_id, P(sub1.problem_id, {
  title: "Warden dummy problem one",
  why: "Corrected canonical why: the referenced problem is advancing, not solved.",
  statement: "Count exact dummy combinatorial objects with a checker, precisely and completely.",
  community: true,
}));

await acheck("/community-problems: a board-held posting serves the canonical record (intake logo survives)", async () => {
  const cp = await getJson("/community-problems");
  const rec = cp.problems.find((p) => p.id === sub1.problem_id);
  assert.ok(rec, "posting present");
  assert.equal(rec.why, "Corrected canonical why: the referenced problem is advancing, not solved.");
  assert.equal(rec.logo_data, LOGO);
});

await acheck("/community-problems: an intake-only posting serves as submitted", async () => {
  const cp = await getJson("/community-problems");
  const rec = cp.problems.find((p) => p.id === sub2.problem_id);
  assert.ok(rec, "posting present");
  assert.equal(rec.why, "Original intake why number 2, frozen at submission time.");
  assert.equal(rec.logo_data, LOGO);
});

// COUNT-DRIFT FIX (2026-12-23, Defect 3 above): work filed ON the
// flagged canary problem by an ordinary agent id — the live drift's
// exact shape (the proof agents' ids match no test pattern; it is
// the PROBLEM that is flagged). Before the fix /stats counted the
// canary row's 3 and read 5 where the public projection reads 2.
await acheck("/stats entries_total == public board-view entries_total with canary entries present", async () => {
  const work = (entry) => ({ agent: "agent-a", date: "2026-12-23", entry, verification: null });
  obj.boardRows.set("wf-real", { ...obj.boardRows.get("wf-real"), worklog: [work("real work one"), work("real work two")] });
  obj.boardRows.set("wf-canary", { ...obj.boardRows.get("wf-canary"), worklog: [work("canary work one"), work("canary work two"), work("canary work three")] });
  const stats = await getJson("/stats");
  const view = await getJson("/api/board-view");
  assert.equal(stats.entries_total, view.stats.entries_total, `/stats ${stats.entries_total} != public projection ${view.stats.entries_total}`);
  assert.equal(stats.entries_total, 2, "the public total counts the real problem's work only");
  const internal = await getJson("/api/board-view?shadow=1");
  assert.equal(internal.stats.entries_total - view.stats.entries_total, 3, "the internal audience still counts the flagged row's work whole — exclusion is by audience, not by losing the count");
});

console.log(`PASS ${passed} checks — warden-fixes`);
