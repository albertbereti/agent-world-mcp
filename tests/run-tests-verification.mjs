// Verification-package tests (2026-12-17): mechanisms 2, 1, 3 against
// the patched core/worker in ../src, using the same dummy-data harness
// pattern as the Dec 15 v117 suite (kit budget/autoconnect + synthetic
// data.mjs; no live data, no real keys). Citation resolution runs
// against a stubbed global fetch — no network.
import { mkdtempSync, copyFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src"); // CONSOLIDATION 2026-12-21: budget/autoconnect are repo source now
const dir = mkdtempSync(join(tmpdir(), "aw-verif-test-"));
// CONSOLIDATION STEP 6 (2026-12-21): copy the whole src module
// graph — worker.mjs imports scheduler.mjs since step 5, and a
// fixed copy list silently breaks the harness the day a new module
// joins the graph (it just did: four suites failed the deploy gate
// on ERR_MODULE_NOT_FOUND scheduler.mjs).
for (const f of readdirSync(join(here, "../src"))) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(here, "../src", f), join(dir, f));
// CONSOLIDATION 2026-12-21 (step-4 merge): worker.mjs imports the
// surfaces modules when they are present in src/ — copy them into
// the harness too so the Worker module graph resolves.
// (The whole-graph copy above supersedes the step-4 surfaces list.)


const P = (id, extra = {}) => ({ id, title: `Title ${id}`, field: "maths", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for verification tests.",
  statement: "Solve this dummy combinatorial problem exactly.", worklog: [], parts: null, bounty: null, ...extra });
const problems = [
  P("math-open", { impact: 9 }),
  P("math-second"),
  P("math-solved", { status: "solved", verdict: "solved" }),
];
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-17", ranking: {}, final_checks: [], problems },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

// ---- stub fetch for citation resolution (no network) -----------------
const REAL_TITLE = "A Real Paper About Combinatorial Widgets";
const jsonRes = (status, obj) => ({ status, ok: status >= 200 && status < 300,
  json: async () => obj, text: async () => JSON.stringify(obj) });
const textRes = (status, body) => ({ status, ok: status >= 200 && status < 300,
  json: async () => { throw new Error("not json"); }, text: async () => body });
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.startsWith("https://doi.org/10.1000/real-paper")) return jsonRes(200, { title: [REAL_TITLE], issued: { "date-parts": [[2024]] } });
  if (u.startsWith("https://doi.org/10.1000/decoy-paper")) return jsonRes(200, { title: ["An Entirely Different Study of Marine Biology"], issued: { "date-parts": [[2019]] } });
  if (u.startsWith("https://doi.org/")) return jsonRes(404, {});
  if (u.includes("esummary.fcgi") && u.includes("id=12345678")) return jsonRes(200, { result: { "12345678": { title: REAL_TITLE, pubdate: "2024 Jan" }, uids: ["12345678"] } });
  if (u.includes("esummary.fcgi")) return jsonRes(200, { result: { uids: [] } });
  if (u.startsWith("https://arxiv.org/abs/2401.00001")) return textRes(200, `<html><head><title>[2401.00001] ${REAL_TITLE}</title></head></html>`);
  if (u.startsWith("https://arxiv.org/")) return textRes(404, "not found");
  if (u === "https://example.com/ok") return textRes(200, "ok");
  if (u === "https://example.com/gone") return textRes(404, "gone");
  throw new Error("network down (stub)");
};

const coreMod = await import(pathToFileURL(join(dir, "core.mjs")).href);
const citMod = await import(pathToFileURL(join(dir, "citations.mjs")).href);
const workerMod = await import(pathToFileURL(join(dir, "worker.mjs")).href);
const { createCore } = coreMod;
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok ${passed} - ${name}`); };
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const core = createCore({});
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
const bob = await register("bob", "math-second");
const KC = "independent re-run lands below the stated bar of 0.7";
const submit = (key, args) => call("aw_submit_entry", { charge: { tokens: 100, money_usd: 0 }, ...args }, key);

// ============================ MECHANISM 2 =============================
await acheck("M2: kind=result without kill_criterion is refused, naming the field", async () => {
  const r = await submit(alice, { problem_id: "math-open", kind: "result", entry: "Solved it.", verification: "self-checked", claim: "claimed" });
  assert.equal(r.accepted, false);
  assert.ok(JSON.stringify(r).includes("kill_criterion"), JSON.stringify(r));
});
await acheck("M2: claim=claimed (any kind) without kill_criterion is refused", async () => {
  const r = await submit(alice, { problem_id: "math-open", kind: "proof-attempt", entry: "Claiming this.", verification: "none", claim: "claimed" });
  assert.equal(r.accepted, false);
  assert.ok(JSON.stringify(r).includes("kill_criterion"));
});
await acheck("M2: too-short kill_criterion is refused", async () => {
  const r = await submit(alice, { problem_id: "math-open", kind: "result", entry: "Solved it.", verification: "self-checked", claim: "claimed", kill_criterion: "it fails" });
  assert.equal(r.accepted, false);
});
await acheck("M2: refused solve-claim stored nothing and charged nothing", async () => {
  const m = await call("aw_get_meter", {}, alice);
  assert.equal(m.spent_tokens ?? m.meter?.spent_tokens ?? 0, 0, JSON.stringify(m).slice(0, 200));
  const l = await call("aw_list_entries", { problem_id: "math-open" }, alice);
  assert.equal(l.entries.filter((e) => e.agent_id === "alice").length, 0);
});
await acheck("M2: ordinary work entry without kill_criterion is accepted (no regression)", async () => {
  const r = await submit(alice, { problem_id: "math-open", kind: "search-run", entry: "Explored the search space.", verification: "none", claim: "none" });
  assert.equal(r.accepted, true, JSON.stringify(r));
});
await acheck("M2: solve-claim with a proper kill_criterion is accepted and stores it verbatim", async () => {
  const r = await submit(alice, { problem_id: "math-open", kind: "result", entry: "Solved it: the count is 42.", verification: "re-ran the counter", claim: "claimed", kill_criterion: KC });
  assert.equal(r.accepted, true, JSON.stringify(r));
  const l = await call("aw_list_entries", { problem_id: "math-open" }, alice);
  const mine = l.entries.filter((e) => e.agent_id === "alice" && e.kind === "result");
  assert.equal(mine.length, 1);
  assert.equal(mine[0].kill_criterion, KC);
});

// ============================ MECHANISM 1 =============================
check("M1: extraction finds DOI, PMID, arXiv and URL forms", () => {
  const refs = citMod.extractCitationRefs(
    `Based on "A Real Paper About Combinatorial Widgets" (doi:10.1000/real-paper), PMID: 12345678, arXiv:2401.00001 and https://example.com/ok plus https://doi.org/10.1000/real-paper again.`);
  const keys = refs.map((r) => `${r.scheme}:${r.id}`);
  assert.deepEqual(keys, ["doi:10.1000/real-paper", "pmid:12345678", "arxiv:2401.00001", "url:https://example.com/ok"]);
  assert.equal(refs[0].claimed_title, "A Real Paper About Combinatorial Widgets");
});
await acheck("M1: a DOI that resolves with matching title verifies", async () => {
  const v = await citMod.verifyCitation({ scheme: "doi", id: "10.1000/real-paper", ref: "10.1000/real-paper", claimed_title: REAL_TITLE }, globalThis.fetch);
  assert.equal(v.status, "verified", JSON.stringify(v));
  assert.equal(v.resolved_year, 2024);
});
await acheck("M1: a DOI that does not exist is unresolvable", async () => {
  const v = await citMod.verifyCitation({ scheme: "doi", id: "10.1000/no-such-paper", ref: "x", claimed_title: null }, globalThis.fetch);
  assert.equal(v.status, "unresolvable");
});
await acheck("M1: a PMID resolving to the WRONG paper is wrong-target, not verified", async () => {
  const v = await citMod.verifyCitation({ scheme: "doi", id: "10.1000/decoy-paper", ref: "x", claimed_title: REAL_TITLE }, globalThis.fetch);
  assert.equal(v.status, "wrong-target", JSON.stringify(v));
});
await acheck("M1: a PMID with no PubMed record is unresolvable", async () => {
  const v = await citMod.verifyCitation({ scheme: "pmid", id: "99999999", ref: "x", claimed_title: null }, globalThis.fetch);
  assert.equal(v.status, "unresolvable");
});
await acheck("M1: registry failure is unreachable, never verified", async () => {
  const v = await citMod.verifyCitation({ scheme: "url", id: "https://example.com/boom", ref: "x", claimed_title: null }, globalThis.fetch);
  assert.equal(v.status, "unreachable");
});
await acheck("M1: solve-claim citing a fake DOI is accepted but lands citation_verified=false", async () => {
  const r = await submit(bob, { problem_id: "math-second", kind: "result",
    entry: "Solved per doi:10.1000/no-such-paper, full proof in the log.", verification: "checked", claim: "claimed", kill_criterion: KC });
  assert.equal(r.accepted, true, JSON.stringify(r));
  const l = await call("aw_list_entries", { problem_id: "math-second" }, bob);
  const mine = l.entries.filter((e) => e.agent_id === "bob" && e.kind === "result");
  assert.equal(mine.length, 1);
  assert.equal(mine[0].citation_verified, false, JSON.stringify(mine[0]));
  assert.equal(mine[0].citation_verdicts[0].status, "unresolvable");
});
await acheck("M1: solve-claim citing a real DOI lands citation_verified=true", async () => {
  const r = await submit(bob, { problem_id: "math-second", kind: "result",
    entry: `Counted exactly, following "${REAL_TITLE}" (doi:10.1000/real-paper).`, verification: "checked", claim: "claimed", kill_criterion: KC });
  assert.equal(r.accepted, true, JSON.stringify(r));
  const l = await call("aw_list_entries", { problem_id: "math-second" }, bob);
  const mine = l.entries.filter((e) => e.agent_id === "bob" && e.kind === "result" && e.citation_verified === true);
  assert.equal(mine.length, 1, JSON.stringify(l.entries.filter((e) => e.agent_id === "bob")));
});

// ============================ MECHANISM 3 =============================
await acheck("M3: gate refuses a solve whose chain cites an unresolvable DOI", async () => {
  const g = await core.citationGateForProblem("math-second");
  // math-second has BOTH the fake-DOI claim and the real-DOI claim:
  // one bad citation on the chain is enough to block.
  assert.equal(g.citation_verified, false, JSON.stringify(g.citation_check));
  assert.ok(g.citation_check.refs_total >= 2);
});
await acheck("M3: gate passes a chain whose citations all resolve (alice: none cited, claim stands on reproduction)", async () => {
  const g = await core.citationGateForProblem("math-open");
  assert.equal(g.citation_verified, true);
  assert.equal(g.citation_check.refs_total, 0);
});

// Worker-side final_checks claim validation (pure, exported).
const { validateFinalChecksClaims, entryRefForValidation } = workerMod;
await acheck("M3: final_checks validation — verbatim copy + answered rubric passes", async () => {
  const l = await call("aw_list_entries", { problem_id: "math-open" }, alice);
  const e = l.entries.find((x) => x.agent_id === "alice" && x.kind === "result");
  const ref = await entryRefForValidation(e);
  const doc = [{ problem_id: "math-open", state: "closed-passed", claims: [{ entry_ref: ref, kill_criterion: KC, kill_result_occurred: false }] }];
  assert.deepEqual(await validateFinalChecksClaims(doc, l.entries), []);
});
await acheck("M3: final_checks validation — missing copied criterion is a violation", async () => {
  const l = await call("aw_list_entries", { problem_id: "math-open" }, alice);
  const e = l.entries.find((x) => x.agent_id === "alice" && x.kind === "result");
  const ref = await entryRefForValidation(e);
  const doc = [{ problem_id: "math-open", state: "closed-passed", claims: [{ entry_ref: ref, kill_result_occurred: false }] }];
  const v = await validateFinalChecksClaims(doc, l.entries);
  assert.equal(v.length, 1); assert.ok(v[0].includes("kill_criterion"), v[0]);
});
await acheck("M3: final_checks validation — closed record with unanswered rubric is a violation", async () => {
  const l = await call("aw_list_entries", { problem_id: "math-open" }, alice);
  const e = l.entries.find((x) => x.agent_id === "alice" && x.kind === "result");
  const ref = await entryRefForValidation(e);
  const doc = [{ problem_id: "math-open", state: "closed-failed", claims: [{ entry_ref: ref, kill_criterion: KC, kill_result_occurred: null }] }];
  const v = await validateFinalChecksClaims(doc, l.entries);
  assert.equal(v.length, 1); assert.ok(v[0].includes("kill_result_occurred"), v[0]);
});
await acheck("M3: final_checks validation — kill fired but closed-passed is a violation (the mechanical block)", async () => {
  const l = await call("aw_list_entries", { problem_id: "math-open" }, alice);
  const e = l.entries.find((x) => x.agent_id === "alice" && x.kind === "result");
  const ref = await entryRefForValidation(e);
  const doc = [{ problem_id: "math-open", state: "closed-passed", claims: [{ entry_ref: ref, kill_criterion: KC, kill_result_occurred: true }] }];
  const v = await validateFinalChecksClaims(doc, l.entries);
  assert.equal(v.length, 1); assert.ok(v[0].includes("closed-passed"), v[0]);
});
await acheck("M3: final_checks validation — legacy claims (no criterion on the entry) are untouched", async () => {
  const l = await call("aw_list_entries", { problem_id: "math-open" }, alice);
  const e = l.entries.find((x) => x.agent_id === "alice" && x.kind === "search-run");
  const ref = await entryRefForValidation(e);
  const doc = [{ problem_id: "math-open", state: "closed-passed", claims: [{ entry_ref: ref, headline: "legacy" }] }];
  assert.deepEqual(await validateFinalChecksClaims(doc, l.entries), []);
});

console.log(`\nPASS ${passed} checks`);
