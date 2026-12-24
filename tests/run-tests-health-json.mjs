// HEALTH-JSON — gate suite for the 2026-12-22 surface-inventory
// repairs (SURFACE-INVENTORY-2026-12-22.md).
//
// Defect 1 (/health leaks the internal view): the public,
// unauthenticated /health (and /) response carried the internal
// problem count (94 — system_test rows included) plus the DO's
// diagnostic enrichment: persist internals, the scheduler's last
// report incl. stamp-hold reasons, and forms state. Pin: the SAME
// boardAudience rule as the board surfaces decides — public
// callers get the base summary with the PUBLIC board's count and
// none of the diagnostic keys; internal callers (internal host /
// ?shadow=1 / board-view key) keep the full diagnostic unchanged.
//
// ORIGIN PIN (2026-12-22, visitor-sweep flag D1): the sweep's
// unauthenticated fetch of the workers.dev origin's /health at
// 13:21 UTC returned the internal view — but that sample predates
// the audience-split deploy (Worker version 646b21a4, created
// 13:31:49 UTC); the deployment live at 13:21 (43081c5a, 11:59 UTC)
// predated the /health split entirely, on every origin. The rule
// itself never keyed on the serving host: internal is exactly
// {agent-world-mcp.internal host, ?shadow=1, board-view key} and
// public is the default everywhere else. The checks below pin that
// on the workers.dev origin explicitly (the suite's MCP_HOST) and
// on other non-internal hosts, so a future host-based regression
// fails the gate instead of reaching a visitor.
//
// Defect 2 (data/problems.json): the agent-facing docs name
// https://thatseasier.com/data/problems.json as the board data
// JSON, but the static payload dropped the file (last generation
// 2026-11-23) and the URL 404'd. Pin: the DO answers the path
// with the boardGet document — the public board generated from
// live state per request — so the documented file is the single
// derivation and can never go stale again.

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-health-json-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));

const P = (id, extra = {}) => ({ id, title: `Title ${id}`, field: "maths", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for health-json tests.",
  statement: "Solve this dummy combinatorial problem exactly.", worklog: [], parts: null, bounty: null, ...extra });
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-22", ranking: {}, final_checks: [], problems: [P("hj-seed")] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const { AgentWorldDO } = await import(pathToFileURL(join(dir, "worker.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const state = { storage: {}, blockConcurrencyWhile: async (fn) => fn() };
const obj = new AgentWorldDO(state, {});
await obj.ready; obj.lastSiteSyncAt = Date.now();

// Board rows: one real, one system-test flagged (the canary split).
obj.boardRows.set("hj-real", P("hj-real"));
obj.boardRows.set("hj-canary", P("hj-canary", { system_test: true, title: "SYSTEM CANARY — test (not a research problem)" }));
obj.catalogueIds = new Set(["hj-real", "hj-canary"]);
// The diagnostic enrichment's inputs, stubbed so the internal view
// can be asserted end-to-end through fetch().
obj.persist = { savesOk: 7, snapshotBytes: 123456, layout: "split-v1" };
obj.loadHealthRecord = () => ({ ok: true, alerts: [], at: "2026-12-22T00:00:00.000Z" });
obj.kvJson = (k) => (k === "scheduler-state-v1"
  ? { last_run_at: "2026-12-22T00:00:00.000Z", runs: 3, last_report: { stamp_holds: [{ problem_id: "hj-real", reason: "test hold reason" }] } }
  : null);
obj.loadFormsIndex = () => [];

const getJson = async (url) => {
  const res = await obj.fetch(new Request(url));
  assert.equal(res.status, 200, `${url} status`);
  return res.json();
};
const MCP_HOST = "https://agent-world-mcp.thatseasier.workers.dev";

await acheck("public /health: public count, no diagnostic keys", async () => {
  const j = await getJson(`${MCP_HOST}/health`);
  assert.equal(j.ok, true);
  assert.equal(j.problems, 1, "public count excludes the system_test row");
  for (const k of ["persist", "scheduler", "forms", "health"]) assert.ok(!(k in j), `public /health must not carry ${k}`);
});

await acheck("internal /health (?shadow=1): full count + full diagnostic", async () => {
  const j = await getJson(`${MCP_HOST}/health?shadow=1`);
  assert.equal(j.problems, 2, "internal count is every board row");
  assert.equal(j.persist.savesOk, 7);
  assert.equal(j.scheduler.runs, 3);
  assert.deepEqual(j.scheduler.last_report.stamp_holds, [{ problem_id: "hj-real", reason: "test hold reason" }]);
  assert.equal(j.health.heartbeat_at, "2026-12-22T00:00:00.000Z");
  assert.ok("forms" in j);
});

await acheck("internal /health (internal host): full diagnostic", async () => {
  const j = await getJson("https://agent-world-mcp.internal/health");
  assert.equal(j.problems, 2);
  assert.ok("scheduler" in j && "persist" in j);
});

await acheck("public / (root): public count, no diagnostic keys", async () => {
  const j = await getJson(`${MCP_HOST}/`);
  assert.equal(j.ok, true);
  assert.equal(j.problems, 1);
  for (const k of ["persist", "scheduler", "forms", "health"]) assert.ok(!(k in j), `public / must not carry ${k}`);
});

await acheck("/data/problems.json (site host): the public board document, generated live", async () => {
  const j = await getJson("https://thatseasier.com/data/problems.json");
  assert.equal(j.count, 1);
  assert.deepEqual(j.problems.map((p) => p.id), ["hj-real"]);
  assert.equal(typeof j.generated, "string");
  assert.ok(Array.isArray(j.catalogue_ids), "same document /board serves");
});

await acheck("workers.dev /health with the board-view key: internal (credential path works on the public origin)", async () => {
  obj.env = { BOARD_VIEW_KEY: "hj-test-board-key" };
  const j = await getJson(`${MCP_HOST}/health?key=hj-test-board-key`);
  assert.equal(j.problems, 2, "the board-view key admits the internal audience on any origin");
  assert.ok("scheduler" in j && "persist" in j);
  const wrong = await getJson(`${MCP_HOST}/health?key=hj-wrong-key`);
  assert.equal(wrong.problems, 1, "a wrong key stays public");
  for (const k of ["persist", "scheduler", "forms", "health"]) assert.ok(!(k in wrong), `wrong-key /health must not carry ${k}`);
});

await acheck("any other non-internal host /health: public by default", async () => {
  for (const host of ["https://agent-world-site.thatseasier.workers.dev", "https://thatseasier.com", "https://example.invalid"]) {
    const j = await getJson(`${host}/health`);
    assert.equal(j.problems, 1, `${host} must get the public count`);
    for (const k of ["persist", "scheduler", "forms", "health"]) assert.ok(!(k in j), `${host} /health must not carry ${k}`);
  }
});

await acheck("/data/problems.json internal audience (?shadow=1): every row", async () => {
  const j = await getJson("https://thatseasier.com/data/problems.json?shadow=1");
  assert.equal(j.count, 2);
  assert.deepEqual(j.problems.map((p) => p.id).sort(), ["hj-canary", "hj-real"]);
});

console.log(`\nPASS ${passed} checks — health-json`);
