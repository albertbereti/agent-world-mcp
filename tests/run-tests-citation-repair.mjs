// Offline test for the citation-flag repair (2026-12-20): the patched
// core's repairCitationFlags method, exercised against a throwaway
// harness (synthetic data.mjs, stub fetch — no network, no live data).
// Manufactures two false-stamped records the way the defective
// checker did (an unresolvable DOI), repairs them, and checks the
// guard rails + snapshot round-trip.
import { mkdtempSync, copyFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
// CONSOLIDATION 2026-12-21: ported into the repo from the citation-flag repair lane's
// staging test. The original copied the lane's staging copies of core/worker/citations
// and took budget/autoconnect from a /tmp staging dir that no longer exists -- the suite
// was silently unrunnable. The repair shipped and was synced into the repo source,
// so all five modules now come from the repo's own src/.
const dir = mkdtempSync(join(tmpdir(), "aw-repair-test-"));
for (const f of ["core.mjs", "worker.mjs", "citations.mjs", "budget.mjs", "autoconnect.mjs", "caveats.mjs"]) copyFileSync(join(here, "../src", f), join(dir, f));

const P = (id, extra = {}) => ({ id, title: `Title ${id}`, field: "maths", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for repair tests.",
  statement: "Solve this dummy combinatorial problem exactly.", worklog: [], parts: null, bounty: null, ...extra });
const problems = [P("math-open", { impact: 9 }), P("math-second")];
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-20", ranking: {}, final_checks: [], problems },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const jsonRes = (status, obj) => ({ status, ok: status >= 200 && status < 300,
  json: async () => obj, text: async () => JSON.stringify(obj) });
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.startsWith("https://doi.org/")) return jsonRes(404, {}); // every DOI unresolvable in this harness
  throw new Error("network down (stub)");
};

const coreMod = await import(pathToFileURL(join(dir, "core.mjs")).href);
const { createCore } = coreMod;
let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const core = createCore({});
const session = core.newSession("test");
await core.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, session, {});
let seq = 2;
const call = async (name, args = {}, key = null) => {
  const r = await core.handleMessage({ jsonrpc: "2.0", id: seq++, method: "tools/call",
    params: { name, arguments: args } }, session, key ? { bearer: key } : {});
  if (r.error) return { rpcError: r.error };
  return { isError: r.result.isError, ...r.result.structuredContent };
};

const reg = await call("aw_register", { agent_id: "alice", agent_name: "alice", owner: "Test Owner",
  endpoint: "inpage://alice/", assignment: { mode: "pinned", problem_id: "math-open" } });
assert.ok(reg.agent_key, JSON.stringify(reg));
const alice = reg.agent_key;

let artId, entryAt, verdictsBefore;
await acheck("setup: deposit citing an unresolvable DOI lands citation_verified=false", async () => {
  const d = await call("aw_deposit_artifact", { problem_id: "math-open", kind: "note",
    description: "Worked per doi:10.1000/no-such-paper in full.", content: "Body citing doi:10.1000/no-such-paper.",
    visibility: "sealed" }, alice);
  assert.equal(d.deposited, true, JSON.stringify(d));
  artId = d.artifact.artifact_id;
  assert.equal(d.artifact.citation_verified, false, JSON.stringify(d.artifact));
});
await acheck("setup: solve-claim entry citing it lands citation_verified=false", async () => {
  const r = await call("aw_submit_entry", { problem_id: "math-open", kind: "result",
    entry: "Solved per doi:10.1000/no-such-paper.", verification: "checked", claim: "claimed",
    kill_criterion: "independent re-run lands below the stated bar",
    charge: { tokens: 100, money_usd: 0 } }, alice);
  assert.equal(r.accepted, true, JSON.stringify(r));
  const l = await call("aw_list_entries", { problem_id: "math-open" }, alice);
  const mine = l.entries.filter((e) => e.agent_id === "alice" && e.kind === "result");
  assert.equal(mine.length, 1);
  assert.equal(mine[0].citation_verified, false);
  entryAt = mine[0].accepted_at;
  verdictsBefore = JSON.stringify(mine[0].citation_verdicts);
});

await acheck("repair: artifact false->true applies with previous_value reported", async () => {
  const [r] = core.repairCitationFlags([{ kind: "artifact", artifact_id: artId, expected_from: false, new_value: true }]);
  assert.equal(r.applied, true, JSON.stringify(r));
  assert.equal(r.previous_value, false);
  assert.equal(r.new_value, true);
  const g = await call("aw_get_artifact", { artifact_id: artId }, alice);
  assert.equal(g.artifact.citation_verified, true, JSON.stringify(g.artifact));
});
await acheck("repair: entry false->null applies; stored verdicts untouched", async () => {
  const [r] = core.repairCitationFlags([{ kind: "entry", agent_id: "alice", problem_id: "math-open", accepted_at: entryAt, expected_from: false, new_value: null }]);
  assert.equal(r.applied, true, JSON.stringify(r));
  const l = await call("aw_list_entries", { problem_id: "math-open" }, alice);
  const mine = l.entries.filter((e) => e.agent_id === "alice" && e.kind === "result");
  assert.equal(mine[0].citation_verified, null, JSON.stringify(mine[0]));
  assert.equal(JSON.stringify(mine[0].citation_verdicts), verdictsBefore);
});
await acheck("guard: stale expected_from refuses and writes nothing", async () => {
  const [r] = core.repairCitationFlags([{ kind: "artifact", artifact_id: artId, expected_from: false, new_value: null }]);
  assert.equal(r.applied, false);
  assert.equal(r.error, "previous_value_mismatch");
  assert.equal(r.previous_value, true);
  const g = await call("aw_get_artifact", { artifact_id: artId }, alice);
  assert.equal(g.artifact.citation_verified, true);
});
await acheck("guard: unknown artifact / unknown entry / bad value are refused per item", async () => {
  const rs = core.repairCitationFlags([
    { kind: "artifact", artifact_id: "art_0000000000000000", expected_from: false, new_value: true },
    { kind: "entry", agent_id: "alice", problem_id: "math-open", accepted_at: "1999-01-01T00:00:00.000Z", expected_from: false, new_value: null },
    { kind: "artifact", artifact_id: artId, expected_from: true, new_value: "yes" },
    { kind: "nonsense", expected_from: false, new_value: true },
  ]);
  assert.deepEqual(rs.map((r) => r.error), ["artifact_not_found", "entry_not_found", "invalid_new_value", "invalid_item"], JSON.stringify(rs));
});
await acheck("round-trip: export -> import preserves repaired values (true and null)", async () => {
  const snap = JSON.stringify(core.exportState());
  const core2 = createCore({});
  assert.equal(core2.importState(snap), true);
  const st = core2.exportState();
  const a = st.artifacts.find((x) => x.artifact_id === artId);
  assert.equal(a.citation_verified, true);
  const agent = st.agents.find(([id]) => id === "alice")[1];
  const e = agent.entries.find((x) => x.kind === "result");
  assert.equal(e.citation_verified, null);
  assert.equal(JSON.stringify(e.citation_verdicts), verdictsBefore);
});

// ---- SUPERSESSION AT THE GATE (2026-12-22, XenonT repair) -------
// The stamp gate (core.citationGateForProblem) is computed live
// over the chain's texts, so a stored-flag repair cannot move it;
// the gate instead takes the problem's house-logged supersessions
// (the host reads them from the citation-corrections log). Bob's
// chain on math-second is the XenonT shape: the formalism's paper
// cited and resolving, the authors' repo cited and dead.
const textRes = (status, body) => ({ status, ok: status >= 200 && status < 300,
  json: async () => { throw new Error("not json"); }, text: async () => body });
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes("github.com/simonemanti/collapse")) return textRes(404, "not found");
  if (u.startsWith("https://arxiv.org/")) return textRes(200, "<html><head><title>[2608.07205] Atomic correlation effects in collapse-induced spontaneous radiation</title></head></html>");
  if (u.startsWith("https://doi.org/")) return jsonRes(404, {});
  throw new Error("network down (stub)");
};
let bob;
await acheck("setup: a XenonT-shaped chain files on math-second (paper cited, repo dead)", async () => {
  const regB = await call("aw_register", { agent_id: "bob", agent_name: "bob", owner: "Test Owner",
    endpoint: "inpage://bob/", assignment: { mode: "pinned", problem_id: "math-second" } });
  assert.ok(regB.agent_key, JSON.stringify(regB));
  bob = regB.agent_key;
  const r = await call("aw_submit_entry", { problem_id: "math-second", kind: "result",
    entry: "Re-derived per Manti et al. (arXiv:2608.07205); the authors' stated code at https://github.com/simonemanti/collapse returns 404, so the formalism was implemented from the paper.",
    verification: "re-ran end to end", claim: "claimed",
    kill_criterion: "an independent re-run that misses the stated numbers kills this",
    charge: { tokens: 100, money_usd: 0 } }, bob);
  assert.equal(r.accepted, true, JSON.stringify(r));
});
await acheck("gate: without a supersession the dead repo holds the stamp gate (citation_verified=false)", async () => {
  const gate = await core.citationGateForProblem("math-second");
  assert.equal(gate.citation_verified, false, JSON.stringify(gate.citation_check));
  const repo = gate.citation_check.refs.find((v) => v.scheme === "url");
  assert.equal(repo.status, "unresolvable", JSON.stringify(repo));
});
await acheck("gate: a house supersession to the in-chain paper passes the gate, with the trail on the check", async () => {
  const supersessions = new Map([["url:https://github.com/simonemanti/collapse", {
    replacement: { scheme: "arxiv", id: "2608.07205", ref: "arXiv:2608.07205" },
    batch: "xenont-citation-repair-test", reason: "repo deleted by its owner; the paper is the citation of record" }]]);
  const gate = await core.citationGateForProblem("math-second", { supersessions });
  assert.equal(gate.citation_verified, true, JSON.stringify(gate.citation_check));
  const repo = gate.citation_check.refs.find((v) => v.scheme === "url");
  assert.equal(repo.status, "superseded", JSON.stringify(repo));
  assert.match(gate.basis, /supersession applied/);
});

console.log(`\nPASS ${passed} checks`);
