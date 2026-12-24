// GOLDEN CORPUS — standing regression suite for the citation checker
// (added 2026-12-20 after the Andy false-flag incident). Every case is
// a REAL board submission text (see golden-corpus/*.json for sources),
// never a synthetic paraphrase. The suite must pass before any change
// to src/citations.mjs or the citation flag logic in src/core.mjs is
// considered done.
//
// What it pins:
//  1. Extraction on real texts is byte-stable (golden-corpus/
//     expected-refs.json). If an extractor change alters what real
//     submissions yield, this fails until the golden file is
//     deliberately regenerated and the diff reviewed.
//  2. Extraction hygiene: no extracted id/ref may contain a backtick
//     or end in markdown/sentence delimiters. (The incident: a
//     backticked Open Targets URL extracted WITH its backtick, 404'd,
//     and convicted a real submission as "unresolvable".)
//  3. Fail-open: when a registry is unreachable (NCBI 429, network
//     down), verdicts are "unreachable" and the flag roll-up — entry,
//     artifact, and the solve-chain gate — is null (not-checked),
//     NEVER false. False is reserved for proven-bad citations, and
//     check 8 proves a genuinely fake citation still earns it.
import { mkdtempSync, copyFileSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src"); // CONSOLIDATION 2026-12-21: budget/autoconnect are repo source now
const dir = mkdtempSync(join(tmpdir(), "aw-golden-test-"));
// CONSOLIDATION STEP 6 (2026-12-21): copy the whole src module
// graph — worker.mjs imports scheduler.mjs since step 5, and a
// fixed copy list silently breaks the harness the day a new module
// joins the graph (it just did: three suites failed the deploy gate
// on ERR_MODULE_NOT_FOUND scheduler.mjs).
for (const f of readdirSync(join(here, "../src"))) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(here, "../src", f), join(dir, f));

const P = (id) => ({ id, title: `Title ${id}`, field: "science", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for golden-corpus tests.",
  statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null });
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-20", ranking: {}, final_checks: [],
    problems: [P("gc-entry"), P("gc-gate-ok"), P("gc-gate-bad")] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

// ---- stub fetch: deterministic, offline, two registry modes --------
let mode = "healthy"; // "healthy" | "ncbi429" | "down"
const jsonRes = (status, obj) => ({ status, ok: status >= 200 && status < 300,
  json: async () => obj, text: async () => JSON.stringify(obj) });
const textRes = (status, body) => ({ status, ok: status >= 200 && status < 300,
  json: async () => { throw new Error("not json"); }, text: async () => body });
globalThis.fetch = async (url) => {
  const u = String(url);
  if (mode === "down") throw new Error("network down (stub)");
  if (u.includes("`")) return textRes(404, "not found"); // what the live API did with the malformed URL
  if (u.startsWith("https://doi.org/10.1000/real-paper")) return jsonRes(200, { title: ["A Real Paper About Combinatorial Widgets"], issued: { "date-parts": [[2024]] } });
  if (u.startsWith("https://doi.org/")) return jsonRes(404, {});
  if (u.includes("esummary.fcgi")) {
    if (mode === "ncbi429") return jsonRes(429, {});
    const id = new URL(u).searchParams.get("id");
    return jsonRes(200, { result: { [id]: { title: `Paper ${id}`, pubdate: "2024 Jan" }, uids: [id] } });
  }
  if (u.startsWith("https://arxiv.org/abs/2401.00001")) return textRes(200, `<html><head><title>[2401.00001] A Real Paper</title></head></html>`);
  if (u.startsWith("https://arxiv.org/abs/1903.08370")) return textRes(200, `<html><head><title>[1903.08370] Explicit Bounds For The Diophantine Equation A!B! = C!</title></head></html>`);
  if (u.startsWith("https://arxiv.org/")) return textRes(404, "not found");
  if (u === "https://example.com/gone") return textRes(404, "gone");
  return textRes(200, "ok");
};

const coreMod = await import(pathToFileURL(join(dir, "core.mjs")).href);
const citMod = await import(pathToFileURL(join(dir, "citations.mjs")).href);
const { createCore } = coreMod;
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok ${passed} - ${name}`); };
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

// ---- load the corpus ------------------------------------------------
const corpusDir = join(here, "golden-corpus");
const caseFiles = readdirSync(corpusDir).filter((f) => f.startsWith("case-") && f.endsWith(".json")).sort();
const cases = Object.fromEntries(caseFiles.map((f) => [f, JSON.parse(readFileSync(join(corpusDir, f), "utf8"))]));
const expected = JSON.parse(readFileSync(join(corpusDir, "expected-refs.json"), "utf8"));
const dedupRefs = (texts) => {
  const seen = new Map();
  for (const t of texts) for (const r of citMod.extractCitationRefs(t)) {
    const k = `${r.scheme}:${r.id}`;
    if (!seen.has(k)) seen.set(k, r);
  }
  return [...seen.values()];
};

// ---- 1+2: golden extraction + hygiene -------------------------------
for (const f of caseFiles) {
  check(`golden extraction is stable: ${f}`, () => {
    const got = dedupRefs(cases[f].texts).map((r) => ({ scheme: r.scheme, id: r.id, ref: r.ref }));
    assert.deepEqual(got, expected[f]);
  });
  check(`extraction hygiene (no delimiters captured): ${f}`, () => {
    for (const r of dedupRefs(cases[f].texts)) {
      assert.ok(!r.id.includes("`") && !r.ref.includes("`"), `backtick captured in ${r.scheme}:${r.id}`);
      assert.ok(!/[.,;:!?`*]$/.test(r.id), `trailing delimiter captured in ${r.scheme}:${r.id}`);
    }
  });
}

// ---- 3: Andy's preregistration under a healthy registry -------------
await acheck("case 01 (Andy's preregistration): the backticked Open Targets URL verifies, nothing is unresolvable", async () => {
  mode = "healthy";
  const audit = await citMod.auditCitations(cases["case-01-andy-preregistration.json"].texts, globalThis.fetch);
  assert.equal(audit.refs_total, 1, JSON.stringify(audit.refs));
  assert.equal(audit.refs[0].id, "https://api.platform.opentargets.org/api/v4/graphql");
  assert.equal(audit.refs[0].status, "verified", JSON.stringify(audit.refs[0]));
  assert.equal(audit.all_verified, true);
});

// ---- 3b: parenthesised DOIs survive extraction (case 08) ------------
check("case 08: a DOI containing parentheses extracts in full, not truncated at the '('", () => {
  const ids = dedupRefs(cases["case-08-sens-artifact-paren-doi.json"].texts).map((r) => `${r.scheme}:${r.id}`);
  assert.ok(ids.includes("doi:10.1016/0047-6374(81)90080-4"), ids.filter((x) => x.includes("0047-6374")).join(","));
  assert.ok(!ids.includes("doi:10.1016/0047-6374"));
});

// ---- 3c: DEFECT #3, FIXED 2026-12-22 (flip of the pinned check) -------
// Case 07 (a real literature-check entry) cites arXiv:1903.08370. The
// entry text quotes a sentence fragment ("elementary bounding plus a
// finite check could close it.") near the reference; the OLD
// claimed-title heuristic treated ANY quoted string >=12 chars
// within 260 chars before a ref as its claimed title and convicted
// the citation "wrong-target" although the entry never claims that
// fragment as the paper's title. The same mechanism produced 19/19
// wrong-target verdicts on two real deposits (quoted data labels in
// code tuples, e.g. "concordant_decline", were read as titles). This
// check previously PINNED that defective behaviour, with instructions
// to flip it when the attribution fix landed. The fix landed
// 2026-12-22 (STAMP-RULINGS §5): attribution now requires a
// structural bond (title-shaped quote, clean citation-apparatus gap,
// exclusive one-to-one pairing), so the fragment is no longer
// attributed to the citation and the citation verifies on its
// resolution. Flipped deliberately, in review, per the pin's terms.
await acheck("defect #3 fixed: case 07's arXiv citation verifies — the quoted prose fragment is not attributed as its title", async () => {
  mode = "healthy";
  const audit = await citMod.auditCitations(cases["case-07-erdos-litcheck-entry.json"].texts, globalThis.fetch);
  const v = audit.refs.find((r) => r.scheme === "arxiv");
  assert.ok(v, JSON.stringify(audit.refs));
  assert.equal(v.status, "verified", JSON.stringify(v));
  assert.equal(v.claimed_title, null, JSON.stringify(v));
});

// ---- core harness for end-to-end flag checks ------------------------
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
const KC = "independent re-run lands below the stated bar";
const andy = await register("gc-andy", "gc-entry");
const gateOk = await register("gc-gate-ok-agent", "gc-gate-ok");
const gateBad = await register("gc-gate-bad-agent", "gc-gate-bad");
const submit = (key, args) => call("aw_submit_entry", { charge: { tokens: 100, money_usd: 0 }, ...args }, key);
const myEntries = async (key, problem_id, agent_id) =>
  (await call("aw_list_entries", { problem_id }, key)).entries.filter((e) => e.agent_id === agent_id);

// ---- 4: Andy's entry 1 with a healthy registry verifies -------------
await acheck("case 02 (Andy's result entry 1): healthy registry -> citation_verified=true", async () => {
  mode = "healthy";
  const c = cases["case-02-andy-result-entry-1.json"];
  const r = await submit(andy, { problem_id: "gc-entry", kind: "result", entry: c.texts[0], verification: c.texts[1], claim: "claimed", kill_criterion: KC });
  assert.equal(r.accepted, true, JSON.stringify(r).slice(0, 300));
  const mine = (await myEntries(andy, "gc-entry", "gc-andy")).filter((e) => e.entry === c.texts[0]);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].citation_verified, true, JSON.stringify(mine[0].citation_verdicts));
  assert.ok(mine[0].citation_verdicts.every((v) => v.status === "verified"));
});

// ---- 5: FAIL-OPEN — NCBI 429 leaves the flag null, never false ------
await acheck("case 03 (Andy's result entry 2): NCBI answers 429 -> verdicts unreachable, citation_verified=null (not false)", async () => {
  mode = "ncbi429";
  const c = cases["case-03-andy-result-entry-2.json"];
  const r = await submit(andy, { problem_id: "gc-entry", kind: "result", entry: c.texts[0], verification: c.texts[1], claim: "claimed", kill_criterion: KC });
  assert.equal(r.accepted, true, JSON.stringify(r).slice(0, 300));
  const mine = (await myEntries(andy, "gc-entry", "gc-andy")).filter((e) => e.entry === c.texts[0]);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].citation_verified, null, JSON.stringify(mine[0].citation_verdicts));
  assert.ok(mine[0].citation_verdicts.length > 0);
  assert.ok(mine[0].citation_verdicts.every((v) => v.status === "unreachable"), JSON.stringify(mine[0].citation_verdicts));
});

// ---- 6: FAIL-OPEN — total network failure also stays neutral --------
await acheck("network fully down: an entry citing a URL lands citation_verified=null, never false", async () => {
  mode = "down";
  const r = await submit(andy, { problem_id: "gc-entry", kind: "search-run", entry: "Cross-checked against https://example.com/ok during the run.", verification: "none", claim: "none" });
  assert.equal(r.accepted, true, JSON.stringify(r).slice(0, 300));
  const mine = (await myEntries(andy, "gc-entry", "gc-andy")).filter((e) => e.kind === "search-run");
  assert.equal(mine.length, 1);
  assert.equal(mine[0].citation_verified, null, JSON.stringify(mine[0].citation_verdicts));
  assert.equal(mine[0].citation_verdicts[0].status, "unreachable");
  mode = "healthy";
});

// ---- 7: deposits roll up the same way --------------------------------
await acheck("case 01 deposit (healthy): Andy's preregistration artifact lands citation_verified=true", async () => {
  mode = "healthy";
  const c = cases["case-01-andy-preregistration.json"];
  const r = await call("aw_deposit_artifact", { problem_id: "gc-entry", kind: "preregistration", description: c.texts[0], content: c.texts[1], visibility: "public" }, andy);
  assert.equal(r.deposited, true, JSON.stringify(r).slice(0, 300));
  assert.equal(r.artifact.citation_verified, true, JSON.stringify(r.artifact));
});
await acheck("deposit under NCBI 429: a PMID-citing artifact gets NO false flag (flag absent/null)", async () => {
  mode = "ncbi429";
  const c = cases["case-03-andy-result-entry-2.json"];
  const r = await call("aw_deposit_artifact", { problem_id: "gc-entry", kind: "note", description: "PMID-citing note (golden fail-open case)", content: c.texts[0], visibility: "public" }, andy);
  assert.equal(r.deposited, true, JSON.stringify(r).slice(0, 300));
  assert.ok(r.artifact.citation_verified === undefined || r.artifact.citation_verified === null,
    `expected no false flag, got ${JSON.stringify(r.artifact.citation_verified)}`);
  mode = "healthy";
});

// ---- 8: the gate is three-state --------------------------------------
await acheck("gate: chain whose citations all verify -> citation_verified=true", async () => {
  mode = "healthy";
  const r = await submit(gateOk, { problem_id: "gc-gate-ok", kind: "result", entry: "Result built on PMID: 39024449.", verification: "checked", claim: "claimed", kill_criterion: KC });
  assert.equal(r.accepted, true, JSON.stringify(r).slice(0, 300));
  const g = await core.citationGateForProblem("gc-gate-ok");
  assert.equal(g.citation_verified, true, JSON.stringify(g.citation_check));
});
await acheck("gate: same chain with NCBI unreachable -> citation_verified=null (not false), stamp still blocked by truthiness", async () => {
  mode = "ncbi429";
  const g = await core.citationGateForProblem("gc-gate-ok");
  assert.equal(g.citation_verified, null, JSON.stringify(g.citation_check));
  assert.ok(!g.citation_verified); // the stamp route refuses on anything but true
  mode = "healthy";
});
await acheck("gate: chain citing a proven-nonexistent DOI -> citation_verified=false", async () => {
  mode = "healthy";
  const r = await submit(gateBad, { problem_id: "gc-gate-bad", kind: "result", entry: "Result per doi:10.1000/no-such-paper.", verification: "checked", claim: "claimed", kill_criterion: KC });
  assert.equal(r.accepted, true, JSON.stringify(r).slice(0, 300));
  const g = await core.citationGateForProblem("gc-gate-bad");
  assert.equal(g.citation_verified, false, JSON.stringify(g.citation_check));
});

// ---- 9: overcorrection guard — a fake citation still convicts --------
await acheck("entry citing a nonexistent DOI still lands citation_verified=false with an unresolvable verdict", async () => {
  mode = "healthy";
  const r = await submit(andy, { problem_id: "gc-entry", kind: "result", entry: "Solved per doi:10.1000/no-such-paper, see log.", verification: "checked", claim: "claimed", kill_criterion: KC });
  assert.equal(r.accepted, true, JSON.stringify(r).slice(0, 300));
  const mine = (await myEntries(andy, "gc-entry", "gc-andy")).filter((e) => e.entry.includes("no-such-paper"));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].citation_verified, false);
  assert.equal(mine[0].citation_verdicts[0].status, "unresolvable");
});

console.log(`\nPASS ${passed} checks`);
