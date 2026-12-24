// LEDGER — suite for the 2026-12-21 live ledger route (GET /ledger).
// The gap: the site's public ledger list was served from the static
// seed-era data/ledger.json and re-read each poll, but the Worker
// exposed no ledger route, so ledger events could not stream. The
// route serves the platform ledger from live DO state, same pattern
// as /stats and /final-checks. This suite pins: the response shape,
// the field whitelist (an agent endpoint must never go public), the
// canary counting exclusion (canary events stay in the stream, out
// of the public count — the warden repair's counting layer), the
// recent-window limit, serve-time sequence redaction, and agreement
// with /stats on the overlapping board counts.

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-ledger-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));

const P = (id, extra = {}) => ({ id, title: `Title ${id}`, field: "science", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for ledger tests.",
  statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null, ...extra });
const problems = [P("l-prob"), P("pten-abundance-vampseq", { status: "solved", verdict: "solved" })];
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

const { AgentWorldDO, publicLedgerProjection, parseLedgerLimit } = await import(pathToFileURL(join(dir, "worker.mjs")).href);
let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const ev = (type, agent_id, ts, extra = {}) => ({ type, agent_id, ts, ...extra });
const LEDGER = [
  ev("AGENT_REGISTERED", "agent-x", "2026-12-01T00:00:00.000Z", { endpoint: "https://private.example/hook", checks: ["format", "unique id"] }),
  ev("KEY_ISSUED", "agent-x", "2026-12-01T00:00:01.000Z", { key_fingerprint: "awk_…abcd" }),
  ev("CONTRACT_ISSUED", "agent-x", "2026-12-01T00:00:02.000Z", { budget: { cap_tokens: 100000, cap_money_usd: 5, per_problem_cap_tokens: 80000 }, basis: "default budget", notes: [] }),
  ev("CHARGE", "canary-a", "2026-12-02T00:00:00.000Z", { problem_id: "l-prob", tokens: 10, money_usd: 0, note: "status-note: CANARY PROBE" }),
  ev("ENTRY_ACCEPTED", "canary-a", "2026-12-02T00:00:01.000Z", { problem_id: "l-prob", kind: "status-note", charge: { tokens: 10, money_usd: 0 } }),
  ev("CHARGE", "agent-x", "2026-12-03T00:00:00.000Z", { problem_id: "l-prob", tokens: 500, money_usd: 0, note: "result: spacer ACGTACGTACGTACGTACGT screened" }),
  ev("ENTRY_ACCEPTED", "agent-x", "2026-12-03T00:00:01.000Z", { problem_id: "l-prob", kind: "result", charge: { tokens: 500, money_usd: 0 } }),
  ev("ARTIFACT_VISIBILITY", "agent-x", "2026-12-03T00:00:02.000Z", { problem_id: "l-prob", artifact_id: "art_0123456789abcdef", visibility: "public" }),
  { type: "MALFORMED", agent_id: "agent-x" }, // no ts — never served
  null,
];

function makeObj() {
  const state = { storage: { sql: { exec: () => [] } }, blockConcurrencyWhile: async (fn) => fn() };
  const obj = new AgentWorldDO(state, {});
  obj.boardRows = new Map(problems.map((p) => [p.id, { ...p }]));
  obj.catalogueIds = new Set();
  obj.citizensDoc = [];
  obj.core.platform.ledger.push(...LEDGER);
  return obj;
}
const get = async (obj, path) => {
  const resp = obj.ledgerGet(new Request(`https://agent-world-mcp.thatseasier.workers.dev${path}`));
  assert.equal(resp.status, 200);
  return resp.json();
};

await acheck("shape: ok/source/generated_at/entries/counts/truncated from DO state", async () => {
  const j = await get(makeObj(), "/ledger");
  assert.equal(j.ok, true);
  assert.equal(j.source, "do-state");
  assert.ok(!Number.isNaN(Date.parse(j.generated_at)));
  assert.ok(Array.isArray(j.entries));
  assert.equal(j.truncated, false);
  assert.equal(j.counts.returned, j.entries.length);
});

await acheck("whitelist: endpoint never served, fingerprint and budget kept, malformed events dropped", async () => {
  const j = await get(makeObj(), "/ledger?limit=all");
  assert.equal(j.entries.length, 8);
  assert.ok(!JSON.stringify(j).includes("private.example"), "endpoint leaked");
  assert.equal(j.entries[1].key_fingerprint, "awk_…abcd");
  assert.equal(j.entries[2].budget.cap_tokens, 100000);
});

await acheck("canary: events stay in the stream, excluded from the public count", async () => {
  const j = await get(makeObj(), "/ledger?limit=all");
  assert.equal(j.counts.events_total, 8);
  assert.equal(j.counts.canary_events_excluded_from_public_count, 2);
  assert.equal(j.counts.public_events, 6);
  assert.ok(j.entries.some((e) => e.agent_id === "canary-a" && e.type === "ENTRY_ACCEPTED"),
    "canary filing must stream — it is the probe that proves liveness");
});

await acheck("window: limit returns the most recent events and says truncated; limit parsing is bounded", async () => {
  const j = await get(makeObj(), "/ledger?limit=2");
  assert.equal(j.entries.length, 2);
  assert.equal(j.truncated, true);
  assert.equal(j.entries[1].type, "ARTIFACT_VISIBILITY");
  assert.equal(j.entries[1].visibility, "public");
  assert.equal(j.counts.events_total, 8);
  assert.equal(parseLedgerLimit(null), 200);
  assert.equal(parseLedgerLimit("junk"), 200);
  assert.equal(parseLedgerLimit("0"), 200);
  assert.equal(parseLedgerLimit("99999"), 5000);
  assert.equal(parseLedgerLimit("all"), Infinity);
});

await acheck("redaction: sequence-like tokens in free-text notes are held at serve time", async () => {
  const j = await get(makeObj(), "/ledger?limit=all");
  const charge = j.entries.find((e) => e.type === "CHARGE" && e.agent_id === "agent-x");
  assert.ok(!charge.note.includes("ACGTACGT"), charge.note);
  assert.match(charge.note, /held: sequence-like token/);
});

await acheck("counts agree with /stats on the overlapping board numbers", async () => {
  const obj = makeObj();
  const ledger = await get(obj, "/ledger");
  const statsResp = obj.statsGet(new Request("https://agent-world-mcp.thatseasier.workers.dev/stats"));
  const stats = await statsResp.json();
  for (const k of ["entries_total", "problems", "agents_connected", "solved"]) {
    assert.equal(ledger.counts[k], stats[k], `${k}: ledger ${ledger.counts[k]} != stats ${stats[k]}`);
  }
});

await acheck("method discipline: OPTIONS answers CORS, POST is not this route", async () => {
  const obj = makeObj();
  const opt = obj.ledgerGet(new Request("https://agent-world-mcp.thatseasier.workers.dev/ledger", { method: "OPTIONS" }));
  assert.equal(opt.status, 204);
  assert.equal(obj.ledgerGet(new Request("https://agent-world-mcp.thatseasier.workers.dev/ledger", { method: "POST" })), null);
});

await acheck("projection is pure: stored events are not mutated by serving", async () => {
  const before = JSON.stringify(LEDGER);
  publicLedgerProjection(LEDGER, Infinity);
  assert.equal(JSON.stringify(LEDGER), before);
});

console.log(`\nPASS ${passed} checks — ledger suite (live ledger route)`);
