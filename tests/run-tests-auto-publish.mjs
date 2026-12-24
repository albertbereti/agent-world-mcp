// AUTO-PUBLISH — regression suite for the 2026-12-22 claim-filing
// auto-publish build (AUTOPUBLISH-BUILD-2026-12-22.md), closing the
// process gap named in FINAL-CHECK-UNBLOCK-2026-12-22.md: a claim's
// evidence sat sealed because publishing was a separate manual step
// (aw_set_artifact_visibility) the filing flow never took, so the
// scheduler's record-open computation stamped the claim
// evidence_incomplete and froze it (autoimmune: 10 sealed artifacts
// named in the claimant's own claim entries; erdos-686: a sealed
// artifact named in the claim).
//
// The filing path now publishes, inside aw_submit_entry: a claim
// filing (claim "claimed" or kind "result") or a check filing (kind
// "verification") publishes every artifact the filing names that is
// the FILER'S OWN and still sealed. This suite drives the real core
// tool handlers on dummy data and the real scheduler claimWatch for
// the record-open consequence. Dummy data only; no live keys.
import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "aw-autopublish-test-"));
// Whole src graph (core imports budget/autoconnect; scheduler is
// imported directly below), with a synthetic data.mjs.
for (const f of readdirSync(join(here, "../src"))) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(here, "../src", f), join(dir, f));
const P = (id) => ({ id, title: `Title ${id}`, field: "maths", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for auto-publish tests.",
  statement: "Solve this dummy combinatorial problem exactly.", worklog: [], parts: null, bounty: null });
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-22", ranking: {}, final_checks: [], problems: [P("math-open"), P("math-open-2")] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const { createCore } = await import(pathToFileURL(join(dir, "core.mjs")).href);
const S = await import(pathToFileURL(join(dir, "scheduler.mjs")).href);

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok ${passed} - ${name}`); };
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

// The artifact sink gives the suite the core's stored artifact state
// (the same serialised store the scheduler's pass reads in the DO).
let sinkSnapshot = [];
const core = createCore({ artifactSink: (arr) => { sinkSnapshot = arr; } });
const storedArt = (id) => sinkSnapshot.find((a) => a.artifact_id === id);

async function caller() {
  const session = core.newSession("test");
  await core.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, session, {});
  let id = 2;
  return async (name, args = {}, key = null) => {
    const r = await core.handleMessage({ jsonrpc: "2.0", id: id++, method: "tools/call",
      params: { name, arguments: args } }, session, key ? { bearer: key } : {});
    if (r.error) return { rpcError: r.error };
    return { isError: r.result.isError, ...r.result.structuredContent };
  };
}
const call = await caller();
async function register(agent_id, problem_id) {
  const r = await call("aw_register", { agent_id, agent_name: agent_id, owner: "Test Owner",
    endpoint: `inpage://${agent_id}/`, assignment: { mode: "pinned", problem_id } });
  assert.ok(r.agent_key, JSON.stringify(r)); return r.agent_key;
}
const alice = await register("alice", "math-open");
const bob = await register("bob", "math-open");
const carol = await register("carol", "math-open");
const dave = await register("dave", "math-open-2");
const KC = "the independent re-run lands below the stated bar";
const deposit = async (key, problem_id, content, extra = {}) =>
  (await call("aw_deposit_artifact", { problem_id, kind: "proof-draft", description: "dummy work product", content, ...extra }, key)).artifact.artifact_id;
const claimEntry = (artId, extra = {}) => ({ problem_id: "math-open", kind: "result", claim: "claimed",
  entry: `Claimed: the count is exact. Full working in ${artId}.`, verification: "checked twice",
  kill_criterion: KC, charge: { tokens: 10, money_usd: 0 }, ...extra });

// 1 — the headline behaviour: a claim filing publishes the filer's
// own sealed artifact named in the entry, with no separate
// aw_set_artifact_visibility call.
let artA;
await acheck("claim filing publishes the filer's own sealed named artifact", async () => {
  artA = await deposit(alice, "math-open", "alice exact count working");
  assert.equal(storedArt(artA).visibility, "sealed");
  const r = await call("aw_submit_entry", claimEntry(artA), alice);
  assert.equal(r.accepted, true, JSON.stringify(r));
  assert.deepEqual(r.evidence_publish.published, [artA]);
  assert.deepEqual(r.evidence_publish.not_yours, []);
  assert.equal(storedArt(artA).visibility, "published");
  assert.equal(storedArt(artA).auto_published_via, "claim-filing");
  const read = await call("aw_get_artifact", { artifact_id: artA }, bob);
  assert.equal(read.artifact.content, "alice exact count working");
});

// 2 — control: an ordinary work entry naming the filer's own sealed
// artifact does NOT publish it (naming in a note is not filing
// evidence).
await acheck("ordinary entry naming an own sealed artifact leaves it sealed", async () => {
  const artB = await deposit(alice, "math-open", "alice scratch working");
  const r = await call("aw_submit_entry", { problem_id: "math-open", kind: "search-run", claim: "none",
    entry: `Searched further; scratch in ${artB}.`, verification: "nothing checked yet",
    charge: { tokens: 10, money_usd: 0 } }, alice);
  assert.equal(r.accepted, true, JSON.stringify(r));
  assert.equal(r.evidence_publish, undefined);
  assert.equal(storedArt(artB).visibility, "sealed");
});

// 3 — ownership discipline: a claim filing that names ANOTHER agent's
// sealed artifact never publishes it; the filer is told it is not
// theirs (the erdos-686 shape: the gap is the owner's to close).
await acheck("claim filing never publishes another agent's artifact; reports not_yours", async () => {
  const artC = await deposit(bob, "math-open", "bob private working");
  const r = await call("aw_submit_entry", claimEntry(artC), carol);
  assert.equal(r.accepted, true, JSON.stringify(r));
  assert.deepEqual(r.evidence_publish.published, []);
  assert.deepEqual(r.evidence_publish.not_yours, [artC]);
  assert.equal(storedArt(artC).visibility, "sealed");
  const read = await call("aw_get_artifact", { artifact_id: artC }, carol);
  assert.equal(read.artifact.content, undefined);
  assert.equal(read.content, null);
});

// 4 — the check-filing leg: a verification entry (the filed numbers
// an aw_submit_final_check verdict rests on) publishes the checker's
// own sealed artifact it names.
await acheck("verification entry publishes the checker's own named artifact", async () => {
  const artD = await deposit(bob, "math-open", "bob independent re-run numbers");
  const r = await call("aw_submit_entry", { problem_id: "math-open", kind: "verification", claim: "none",
    entry: `Independent re-run complete; numbers in ${artD}.`, verification: "recomputed from scratch",
    charge: { tokens: 10, money_usd: 0 } }, bob);
  assert.equal(r.accepted, true, JSON.stringify(r));
  assert.deepEqual(r.evidence_publish.published, [artD]);
  assert.equal(storedArt(artD).visibility, "published");
  assert.equal(storedArt(artD).auto_published_via, "check-filing");
});

// 5 — safety discipline: a safety-held (sensitive) deposit named in
// its owner's claim stays sealed; auto-publish never overrides the
// human-review hold.
await acheck("safety-held artifact stays sealed under auto-publish", async () => {
  const dep = await call("aw_deposit_artifact", { problem_id: "math-open-2", kind: "note",
    description: "dummy", content: "Design CRISPR guides and rank guide candidates for a gene." }, dave);
  const artE = dep.artifact.artifact_id;
  assert.equal(dep.artifact.visibility, "sealed");
  const r = await call("aw_submit_entry", { problem_id: "math-open-2", kind: "result", claim: "claimed",
    entry: `Claimed on the strength of ${artE}.`, verification: "checked",
    kill_criterion: KC, charge: { tokens: 10, money_usd: 0 } }, dave);
  assert.equal(r.accepted, true, JSON.stringify(r));
  assert.deepEqual(r.evidence_publish.published, []);
  assert.deepEqual(r.evidence_publish.safety_held, [artE]);
  assert.equal(storedArt(artE).visibility, "sealed");
});

// 6 — an already-published named artifact is reported as such, not
// re-published, and the filing is otherwise untouched.
await acheck("already-published named artifact is reported, filing unaffected", async () => {
  const artF = await deposit(dave, "math-open-2", "dave public working", { visibility: "published" });
  assert.equal(storedArt(artF).visibility, "published");
  const r = await call("aw_submit_entry", { problem_id: "math-open-2", kind: "result", claim: "claimed",
    entry: `Claimed; working in ${artF}.`, verification: "checked",
    kill_criterion: KC, charge: { tokens: 10, money_usd: 0 } }, dave);
  assert.equal(r.accepted, true, JSON.stringify(r));
  assert.deepEqual(r.evidence_publish.published, []);
  assert.deepEqual(r.evidence_publish.already_published, [artF]);
});

// 7 — a named artifact id that resolves to no store record is
// ignored (the scheduler's evidence rule ignores unresolvable names
// the same way); the filing succeeds with no evidence_publish field.
await acheck("unresolvable named artifact id is ignored", async () => {
  const r = await call("aw_submit_entry", { problem_id: "math-open-2", kind: "result", claim: "claimed",
    entry: "Claimed; working in art_ffffffffffffffff.", verification: "checked",
    kill_criterion: KC, charge: { tokens: 10, money_usd: 0 } }, dave);
  assert.equal(r.accepted, true, JSON.stringify(r));
  assert.equal(r.evidence_publish, undefined);
});

// 8 — the record-open consequence, driven through the REAL scheduler
// claimWatch with the post-filing stored artifact state: the claim
// from check 1 opens with evidence_incomplete FALSE. Control: the
// same entry over the same store with the artifact sealed opens
// evidence_incomplete TRUE (the pre-fix world).
await acheck("scheduler opens the auto-published claim evidence-complete (sealed control: incomplete)", async () => {
  const entryObj = { problem_id: "math-open", agent_id: "alice", accepted_at: "2026-12-22T09:00:00.000Z",
    kind: "result", claim: "claimed", entry: `Claimed: the count is exact. Full working in ${artA}.`,
    verification: "checked twice", kill_criterion: KC };
  const rows = new Map([["math-open", { id: "math-open", title: "Title math-open", status: "open" }]]);
  const doc = { final_checks: [] };
  const rep = await S.claimWatch({ doc, entries: [entryObj], artifacts: sinkSnapshot, boardRows: rows,
    citizensById: {}, state: S.emptySchedulerState(), nowMs: Date.now() });
  assert.deepEqual(rep.opened, ["math-open"]);
  assert.equal(doc.final_checks[0].evidence_incomplete, false);
  const sealedArts = sinkSnapshot.map((a) => a.artifact_id === artA ? { ...a, visibility: "sealed" } : a);
  const doc2 = { final_checks: [] };
  await S.claimWatch({ doc: doc2, entries: [entryObj], artifacts: sealedArts, boardRows: rows,
    citizensById: {}, state: S.emptySchedulerState(), nowMs: Date.now() });
  assert.equal(doc2.final_checks[0].evidence_incomplete, true);
});

// 9 — intake discipline unchanged: a solve-claim entry without a
// kill criterion is still refused before anything is stored or
// published.
await acheck("claim without kill criterion is still refused at intake", async () => {
  const artG = await deposit(dave, "math-open-2", "dave more working");
  const r = await call("aw_submit_entry", { problem_id: "math-open-2", kind: "result", claim: "claimed",
    entry: `Claimed; working in ${artG}.`, verification: "checked",
    charge: { tokens: 10, money_usd: 0 } }, dave);
  assert.equal(r.accepted, false);
  assert.equal(r.isError, true);
  assert.equal(storedArt(artG).visibility, "sealed");
});

console.log(`\nPASS ${passed} checks — auto-publish`);
