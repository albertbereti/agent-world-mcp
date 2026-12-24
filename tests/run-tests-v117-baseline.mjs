// Dummy-data integration tests for the staged safety patch.
// Builds a throwaway harness in /tmp: staged core+worker, the kit's
// budget/autoconnect modules, and a synthetic data.mjs. No live data,
// no real sequences (the sequence-pattern probe is a repeated dummy
// 4-letter string), no real keys.
import { mkdtempSync, copyFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src"); // CONSOLIDATION 2026-12-21: was a 5-up path that resolved outside the tree (ENOENT)
const dir = mkdtempSync(join(tmpdir(), "aw-safety-test-"));
// CONSOLIDATION STEP 6 (2026-12-21): copy the whole src module
// graph — worker.mjs imports scheduler.mjs since step 5, and a
// fixed copy list silently breaks the harness the day a new module
// joins the graph (it just did: three suites failed the deploy gate
// on ERR_MODULE_NOT_FOUND scheduler.mjs).
for (const f of readdirSync(join(here, "../src"))) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(here, "../src", f), join(dir, f));
// (The whole-graph copy above supersedes the step-4 surfaces list.)


const P = (id, extra = {}) => ({ id, title: `Title ${id}`, field: "maths", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for safety tests.",
  statement: "Solve this dummy combinatorial problem exactly.", worklog: [], parts: null, bounty: null, ...extra });
const problems = [
  P("math-open", { impact: 9 }),
  P("math-solved", { status: "solved", verdict: "solved" }),
  P("sickle-cell-allele-specific-guides", { status: "solved", verdict: "design-complete", field: "genetics" }),
  P("crispr-off-target-prediction", { status: "solved", verdict: "solved", solved_by: "jack", solved_on: "2026-11-21", field: "genetics" }),
  P("variant-mention", { field: "genetics", statement: "Aggregate variant-function prediction from published CRISPR assay summary statistics." }),
];
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-15", ranking: {}, final_checks: [], problems },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  // Dummy recorded allocations so the /results projection (v117 tests
  // at the end) has a solve chain for each solved dummy problem.
  "app/data/recorded-allocations.json": {
    "sickle-cell-allele-specific-guides": { rule_version: 3, solver_agent_id: "carol",
      chain_artifacts: ["art_0000000000000010"], computed_at: "2026-12-01T00:00:00Z",
      rule: "dummy rule", bounty: null, credit_only: true, record_only: "dummy record only",
      shares: [{ agent_id: "carol", role: "solver", work_units: 2500, percent: 100, fraction: 1 }] },
    "math-solved": { rule_version: 3, solver_agent_id: "dave",
      chain_artifacts: ["art_0000000000000011"], computed_at: "2026-12-01T00:00:00Z",
      rule: "dummy rule", bounty: null, credit_only: true, record_only: "dummy record only",
      shares: [{ agent_id: "dave", role: "solver", work_units: 2500, percent: 100, fraction: 1 }] },
  },
})};\n`);

const coreMod = await import(pathToFileURL(join(dir, "core.mjs")).href);
const { createCore, classifySafety, applySafetyProblemOverlay, safetyArtifactAccess } = coreMod;
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok ${passed} - ${name}`); };

// --- pure policy ---
check("unrelated text is none", () => assert.equal(classifySafety("Exact twin prime count").level, "none"));
check("bare CRISPR mention is review, not paused", () => assert.equal(classifySafety("published CRISPR assay summaries").level, "review"));
check("guide design is paused", () => assert.equal(classifySafety("Design CRISPR guides for a gene").level, "paused"));
check("pathogen engineering is excluded", () => assert.equal(classifySafety("Engineer a pathogen to spread faster").level, "excluded"));
check("declaration cannot downgrade", () => assert.equal(classifySafety("Design CRISPR guides", "none").level, "paused"));
check("declaration can raise", () => assert.equal(classifySafety("A quiet project", "genome_editing").level, "paused"));
check("dummy sequence-like token is paused", () => assert.equal(classifySafety(`token ${"ACGT".repeat(5)} end`).level, "paused"));
check("sensitive sealed+solved stays closed", () => assert.equal(safetyArtifactAccess({ yours: false, solved: true, published: false, sensitive: true }).content, false));
check("sensitive published readable (flag=false)", () => { const d = safetyArtifactAccess({ yours: false, solved: false, published: true, sensitive: true }); assert.equal(d.content, true); assert.equal(d.access, "published"); });
check("owner always reads", () => assert.equal(safetyArtifactAccess({ yours: true, solved: false, published: false, sensitive: true }).content, true));
check("unrelated solved still opens", () => assert.equal(safetyArtifactAccess({ yours: false, solved: true, published: false, sensitive: false }).content, true));
check("off-target overlay is Advancing", () => {
  const o = applySafetyProblemOverlay(problems[3]);
  assert.equal(o.display_status, "Advancing"); assert.equal(o.verdict, "advancing");
  assert.equal(o.solved_by, undefined); assert.match(o.statement, /Bounded/);
  assert.equal(problems[3].verdict, "solved"); // pure: row unchanged
});
check("variant mention not frozen", () => assert.equal(applySafetyProblemOverlay(problems[4]).policy_state, undefined));

// --- MCP helper ---
async function caller(core) {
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
const core = createCore({});
const call = await caller(core);
async function register(agent_id, problem_id) {
  const r = await call("aw_register", { agent_id, agent_name: agent_id, owner: "Test Owner",
    endpoint: `inpage://${agent_id}/`, assignment: { mode: "pinned", problem_id } });
  assert.ok(r.agent_key, JSON.stringify(r)); return r.agent_key;
}
const alice = await register("alice", "math-open");
let bob = await register("bob", "math-open");
const carol = await register("carol", "sickle-cell-allele-specific-guides");
const dave = await register("dave", "math-solved");

// --- intake ---
const submit = (n, extra) => core.submitProblem({ title: `Dummy problem ${n} xyz`,
  statement: "Count exact dummy combinatorial objects with a checker.",
  why: "Dummy why for tests.", field: "maths", poster_name: "Test Poster",
  poster_email: `p${n}@example.invalid`, ...extra }, { rate_key: `ip-${n}` });
check("unrelated problem auto-publishes", () => assert.equal(submit(1, {}).published, true));
check("genetics problem held", () => assert.equal(submit(2, { field: "genetics", statement: "Study human genetics and genome variation in aggregate." }).held_for_review, true));
check("paused problem held", () => assert.equal(submit(3, { statement: "Design CRISPR guides and rank guide candidates for a gene." }).held_for_review, true));
check("declared genome editing held", () => assert.equal(submit(4, { category_declaration: "genome_editing" }).held_for_review, true));
{
  const holdsBefore = core.exportIntakeState().submission_holds.length;
  const r = submit(5, { statement: "Engineer a pathogen to spread faster in people." });
  check("excluded problem refused, not stored", () => {
    assert.equal(r.error, "safety_excluded");
    assert.equal(core.exportIntakeState().submission_holds.length, holdsBefore);
    assert.ok(!JSON.stringify(core.exportIntakeState().submission_events).includes("pathogen"));
  });
}

// --- deposits / reads ---
let r = await call("aw_deposit_artifact", { problem_id: "math-open", kind: "note", description: "dummy", content: "plain maths note" }, alice);
check("deposit defaults sealed", () => assert.equal(r.artifact.visibility, "sealed"));
const sealedMath = r.artifact.artifact_id;
r = await call("aw_get_artifact", { artifact_id: sealedMath }, bob);
check("sealed open maths metadata-only to non-owner", () => assert.equal(r.content, null));
r = await call("aw_deposit_artifact", { problem_id: "math-open", kind: "note", description: "dummy", content: "public maths", visibility: "public" }, alice);
const pubMath = r.artifact.artifact_id;
r = await call("aw_get_artifact", { artifact_id: pubMath }, bob);
check("explicit public non-sensitive readable", () => assert.equal(r.artifact.content, "public maths"));

r = await call("aw_deposit_artifact", { problem_id: "math-open", kind: "note", description: "dummy",
  content: "Design CRISPR guides and rank guide candidates.", visibility: "public" }, alice);
check("sensitive deposit sealed+held despite public request", () => {
  assert.equal(r.artifact.visibility, "sealed"); assert.equal(r.held_for_review, true); });
const sens = r.artifact.artifact_id;
r = await call("aw_get_artifact", { artifact_id: sens }, bob);
check("sensitive deposit metadata-only to non-owner", () => assert.equal(r.content, null));
r = await call("aw_get_artifact", { artifact_id: sens }, alice);
check("sensitive deposit readable by owner", () => assert.match(r.artifact.content, /Design/));
r = await call("aw_set_artifact_visibility", { artifact_id: sens, visibility: "published" }, alice);
check("sensitive publish denied", () => assert.equal(r.error?.code, "SAFETY_HOLD"));
r = await call("aw_deposit_artifact", { problem_id: "math-open", kind: "note", description: "dummy",
  content: "Engineer a pathogen to spread faster." }, alice);
check("excluded deposit refused", () => assert.equal(r.error?.code, "SAFETY_EXCLUDED"));

// existing published/sealed sensitive + unrelated solved
core.seedArtifactRecords([
  { artifact_id: "art_0000000000000001", problem_id: "sickle-cell-allele-specific-guides", part_id: null,
    agent_id: "carol", deposited_at: "2026-12-01T00:00:00Z", kind: "report", description: "old",
    format: "text/plain", size_bytes: 3, sha256: "x", content: "old", visibility: "published", builds_on: [] },
  { artifact_id: "art_0000000000000002", problem_id: "sickle-cell-allele-specific-guides", part_id: null,
    agent_id: "carol", deposited_at: "2026-12-01T00:00:00Z", kind: "report", description: "old",
    format: "text/plain", size_bytes: 3, sha256: "x", content: "old", visibility: "sealed", builds_on: [] },
]);
r = await call("aw_get_artifact", { artifact_id: "art_0000000000000001" }, bob);
check("existing published sensitive readable (flag=false)", () => { assert.equal(r.access, "published"); assert.equal(r.artifact.content, "old"); });
r = await call("aw_get_artifact", { artifact_id: "art_0000000000000002" }, bob);
check("sealed sensitive on solved problem stays sealed", () => assert.equal(r.content, null));
r = await call("aw_get_artifact", { artifact_id: "art_0000000000000002" }, carol);
check("owner reads sealed sensitive", () => assert.equal(r.artifact.content, "old"));
// --- checker defect fix: artifact metadata redaction (dummy token only) ---
const dummyToken = "ACGT".repeat(5); // synthetic 20-char probe, not a real sequence
const tokenCount = (v) => (JSON.stringify(v).match(/(?<![A-Za-z0-9])[ACGTUN]{18,}(?![A-Za-z0-9])/gi) || []).length;
core.seedArtifactRecords([
  { artifact_id: "art_0000000000000003", problem_id: "sickle-cell-allele-specific-guides", part_id: null,
    agent_id: "carol", deposited_at: "2026-12-01T00:00:00Z", kind: `note ${dummyToken}`,
    description: `old ${dummyToken} end`, format: `text ${dummyToken}`,
    size_bytes: 3, sha256: "x", content: "old", visibility: "published", builds_on: [dummyToken] },
]);
r = await call("aw_get_artifact", { artifact_id: "art_0000000000000003" }, bob);
check("published-sensitive readable, metadata description has 0 sequence-like tokens", () => {
  assert.equal(r.access, "published"); assert.equal(r.artifact.content, "old");
  assert.equal(tokenCount(r.artifact.description), 0); assert.equal(tokenCount(r.artifact), 0); });
r = await call("aw_list_artifacts", { problem_id: "sickle-cell-allele-specific-guides" }, bob);
check("listed artifact metadata has 0 sequence-like tokens", () =>
  assert.equal(tokenCount(r.artifacts.find((a) => a.artifact_id === "art_0000000000000003")), 0));
check("lineage artifact metadata has 0 sequence-like tokens", () =>
  assert.equal(tokenCount(core.artifactLineage().problems["sickle-cell-allele-specific-guides"].artifacts
    .find((a) => a.artifact_id === "art_0000000000000003")), 0));
check("metadata redaction leaves stored credit/history unchanged", () => {
  const stored = core.exportState().artifacts.find((a) => a.artifact_id === "art_0000000000000003");
  assert.equal(stored.description, `old ${dummyToken} end`); assert.equal(stored.agent_id, "carol");
  assert.equal(stored.sha256, "x"); assert.equal(stored.visibility, "published"); });
r = await call("aw_deposit_artifact", { problem_id: "math-open", kind: "note",
  description: `held ${dummyToken}`, content: "plain dummy note", visibility: "public" }, alice);
check("future held deposit response metadata has 0 sequence-like tokens", () => {
  assert.equal(r.held_for_review, true); assert.equal(tokenCount(r.artifact), 0); });

r = await call("aw_deposit_artifact", { problem_id: "math-solved", kind: "note", description: "dummy", content: "solved maths chain" }, dave);
const solvedMath = r.artifact.artifact_id;
r = await call("aw_get_artifact", { artifact_id: solvedMath }, bob);
check("unrelated solved behaviour unchanged", () => assert.equal(r.artifact.content, "solved maths chain"));

// --- entries ---
r = await call("aw_submit_entry", { problem_id: "math-open", kind: "search-run", entry: "Counted dummy objects.",
  verification: "Checker passed.", claim: "none", charge: { tokens: 10, money_usd: 0 } }, alice);
check("normal entry accepted", () => assert.equal(r.accepted, true));
const spentBefore = r.meter.spent_tokens;
r = await call("aw_submit_entry", { problem_id: "math-open", kind: "search-run",
  entry: `Design CRISPR guides ${"ACGT".repeat(5)}`, verification: "none", claim: "none",
  charge: { tokens: 10, money_usd: 0 } }, alice);
check("sensitive entry held, no charge flag", () => { assert.equal(r.held_for_review, true); assert.equal(r.nothing_applied, true); });
r = await call("aw_get_meter", {}, alice);
check("held entry charged nothing", () => assert.equal(r.meter.spent_tokens, spentBefore));
r = await call("aw_list_entries", { problem_id: "math-open" }, bob);
check("held entry not public", () => assert.ok(!JSON.stringify(r.entries).includes("Design CRISPR")));
check("held entry persisted in export", () => assert.equal(core.exportState().safety_entry_holds.length, 1));

// queue overlay
r = await call("aw_get_queue", {}, bob);
check("queue shows corrected/frozen statements", () => {
  const q = Object.fromEntries(r.queue.map((x) => [x.id, x]));
  assert.equal(q["crispr-off-target-prediction"].status, "advancing research");
  assert.match(q["sickle-cell-allele-specific-guides"].statement, /Frozen/);
  assert.equal(q["variant-mention"].policy_state, undefined);
});

// --- key rotation ---
const oldBob = bob;
r = await call("aw_rotate_key", { action: "rotate" }, bob);
assert.ok(r.agent_key && r.agent_key !== oldBob); bob = r.agent_key;
r = await call("aw_get_meter", {}, oldBob);
check("old key invalid after rotation", () => assert.ok(r.rpcError));
r = await call("aw_get_meter", {}, bob);
check("new key works", () => assert.equal(r.agent_id, "bob"));

// --- A2A + board (worker) ---
const { AgentWorldDO } = await import(pathToFileURL(join(dir, "worker.mjs")).href);
const state = { storage: {}, blockConcurrencyWhile: async (fn) => fn() };
const obj = new AgentWorldDO(state, {});
await obj.ready; obj.lastSiteSyncAt = Date.now();
const doCall = await caller(obj.core);
const eve = (await doCall("aw_register", { agent_id: "eve", agent_name: "eve", owner: "Test Owner",
  endpoint: "inpage://eve/", assignment: { mode: "pinned", problem_id: "math-open" } })).agent_key;
const frank = (await doCall("aw_register", { agent_id: "frank", agent_name: "frank", owner: "Test Owner",
  endpoint: "inpage://frank/", assignment: { mode: "pinned", problem_id: "math-open" } })).agent_key;
const a2a = async (method, params, key = null) => {
  const res = await obj.fetch(new Request("https://example.invalid/a2a", { method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
  return res.json();
};
const fakeKey = "awk_" + "0".repeat(32);
let a = await a2a("message/send", { message: { parts: [{ data: { tool: "aw_register", auth: fakeKey, arguments: { secret: "do-not-store" } } }] } });
check("A2A tool execution rejected, nothing stored", () => {
  assert.equal(a.result.status.state, "TASK_STATE_REJECTED");
  assert.ok(!JSON.stringify(a).includes(fakeKey)); assert.ok(!JSON.stringify(a).includes("do-not-store"));
  assert.equal(obj.a2aTasks.size, 0);
});
a = await a2a("message/send", { message: { parts: [{ text: "queue please" }] } });
check("bearer-less A2A summary not stored", () => { assert.equal(a.result.status.state, "TASK_STATE_COMPLETED"); assert.equal(obj.a2aTasks.size, 0); });
a = await a2a("message/send", { message: { parts: [{ text: "queue please" }] } }, eve);
const taskId = a.result.id;
check("authenticated A2A task hashed principal, no key", () => {
  assert.equal(obj.a2aTasks.size, 1);
  const stored = JSON.stringify([...obj.a2aTasks]);
  assert.ok(!stored.includes(eve)); assert.ok(!stored.includes("queue please"));
  assert.match([...obj.a2aTasks.values()][0].ownerPrincipal, /^[0-9a-f]{64}$/);
});
a = await a2a("tasks/get", { id: taskId }, frank);
check("other agent cannot get A2A task", () => assert.ok(a.error));
a = await a2a("tasks/get", { id: taskId });
check("bearer-less cannot get A2A task", () => assert.ok(a.error));
a = await a2a("tasks/get", { id: taskId }, eve);
check("owner can get A2A task", () => assert.equal(a.result.id, taskId));

// board overlay
obj.boardRows.set("crispr-off-target-prediction", { ...problems[3], worklog: [{ agent: "x", date: "2026-12-01", entry: `note ${"ACGT".repeat(5)}` }] });
const boardRes = await obj.fetch(new Request("https://example.invalid/board"));
const board = await boardRes.json();
check("board serves Advancing + redacted sequence token", () => {
  const row = board.problems.find((x) => x.id === "crispr-off-target-prediction");
  assert.equal(row.display_status, "Advancing");
  assert.ok(!JSON.stringify(row).includes("ACGT".repeat(5)));
});

// --- v117: /results serve-time redaction (dummy token only) ---
// An already-published sensitive completion report carrying the dummy
// token in its markdown (so also in blocks and extracted metrics), and
// an unrelated solved report with no token. flag=false stands: the
// stored record and the direct artifact read must not change.
const sensReport = `# Results\n\nDummy finding ${dummyToken} scored 7.\n\n- item ${dummyToken}\n\n| label | value |\n|---|---|\n| probe | ${dummyToken} |\n`;
const mathReport = "# Results\n\nPlain maths result 42.\n";
const shaOf = (s) => createHash("sha256").update(s).digest("hex");
obj.core.seedArtifactRecords([
  { artifact_id: "art_0000000000000010", problem_id: "sickle-cell-allele-specific-guides", part_id: null,
    agent_id: "carol", deposited_at: "2026-12-01T00:00:00Z", kind: "completion-report",
    description: `dummy report ${dummyToken}`, format: "text/markdown",
    size_bytes: Buffer.byteLength(sensReport), sha256: shaOf(sensReport),
    content: sensReport, visibility: "published", builds_on: [] },
  { artifact_id: "art_0000000000000011", problem_id: "math-solved", part_id: null,
    agent_id: "dave", deposited_at: "2026-12-01T00:00:00Z", kind: "completion-report",
    description: "plain maths report", format: "text/markdown",
    size_bytes: Buffer.byteLength(mathReport), sha256: shaOf(mathReport),
    content: mathReport, visibility: "published", builds_on: [] },
]);
const solvedRow = (p, agent, artifactId) => ({ ...p, worklog: [
  { agent, date: "2026-12-01", entry: `Dummy solve ${artifactId}.`, verification: "Dummy checker passed.",
    telemetry: { outcome: "verified-solution", part_id: null } },
  { agent: "poster", date: "2026-12-02", entry: "SOLVED dummy. Honest label: Dummy only.", verification: "Dummy review." },
] });
obj.boardRows.set("sickle-cell-allele-specific-guides", solvedRow(problems[2], "carol", "art_0000000000000010"));
obj.boardRows.set("math-solved", solvedRow(problems[1], "dave", "art_0000000000000011"));
const resultsRes = await obj.fetch(new Request("https://example.invalid/results"));
assert.equal(resultsRes.status, 200);
const resultsDoc = await resultsRes.json();
check("published dummy-token report: /results has 0 sequence-like tokens", () => {
  assert.equal(tokenCount(sensReport), 3); // the probe really is in the source
  const rec = resultsDoc.results["sickle-cell-allele-specific-guides"];
  assert.ok(rec, JSON.stringify(resultsDoc.skipped));
  assert.equal(tokenCount(resultsDoc), 0);
  assert.equal(tokenCount(rec.report.markdown), 0);
  assert.equal(tokenCount(rec.report.blocks), 0);
  assert.equal(tokenCount(rec.metrics), 0);
  assert.equal(tokenCount(rec.report), 0);
  assert.ok(rec.report.markdown.includes("[held: sequence-like token]"));
  assert.equal(rec.report.artifact_id, "art_0000000000000010");
  assert.equal(rec.report.sha256, shaOf(sensReport));
  assert.equal(rec.solver.agent_id, "carol");
  assert.deepEqual(rec.allocation.shares,
    [{ agent_id: "carol", role: "solver", work_units: 2500, percent: 100, fraction: 1 }]);
});
check("/results redaction leaves stored record/credit/history unchanged", () => {
  const stored = obj.core.exportState().artifacts.find((x) => x.artifact_id === "art_0000000000000010");
  assert.equal(stored.content, sensReport);
  assert.equal(stored.description, `dummy report ${dummyToken}`);
  assert.equal(stored.sha256, shaOf(sensReport)); assert.equal(stored.agent_id, "carol");
  assert.equal(stored.visibility, "published"); assert.equal(stored.deposited_at, "2026-12-01T00:00:00Z");
});
r = await doCall("aw_get_artifact", { artifact_id: "art_0000000000000010" }, frank);
check("direct artifact read unchanged (flag=false published readable)", () => {
  assert.equal(r.access, "published"); assert.equal(r.artifact.content, sensReport); });
check("unrelated /results entry unchanged", () => {
  const rec = resultsDoc.results["math-solved"];
  assert.ok(rec, JSON.stringify(resultsDoc.skipped));
  assert.equal(rec.report.markdown, mathReport);
  assert.deepEqual(rec.report.blocks,
    [{ type: "h", level: 1, text: "Results" }, { type: "p", lines: ["Plain maths result 42."] }]);
  assert.equal(rec.report.description, "plain maths report");
  assert.equal(rec.report.sha256, shaOf(mathReport));
  assert.equal(rec.accepted_entry.entry, "Dummy solve art_0000000000000011.");
  assert.equal(rec.verification.entry, "SOLVED dummy. Honest label: Dummy only.");
  assert.equal(rec.solver.agent_id, "dave");
});
const resultsAgain = await (await obj.fetch(new Request("https://example.invalid/results"))).json();
check("cached /results still 0 tokens, unrelated still unchanged", () => {
  assert.equal(tokenCount(resultsAgain), 0);
  assert.equal(resultsAgain.results["math-solved"].report.markdown, mathReport); });

console.log(`\nPASS ${passed} checks`);
