// MCP-AUTH-STATUS — suite for the 2026-12-22 connector sign-in fix.
//
// The defect: a tools/call with a missing, malformed or unknown agent key
// was answered HTTP 401 + WWW-Authenticate: Bearer. Under the MCP
// authorization spec, HTTP 401 means the connection's own sign-in is
// invalid, so MCP clients (Claude Code: "rejected the Authorization header
// in its config ... run /mcp to reconnect"; claude.ai connectors: reconnect
// prompt) mark the WHOLE server as needing sign-in after one bad call. The
// awk_ key is a per-call tool credential, not a connection credential, so a
// stale key in one agent's config, or one agent forgetting its key, logged
// every user of that connector out.
//
// The fix: a bad agent key gets a JSON-RPC error (-32001, same message and
// data as before) inside HTTP 200 with no WWW-Authenticate; nothing in the
// POST runs. This suite drives the real /mcp handler through the Durable
// Object's fetch with stub storage and pins:
//   1-3 unknown / malformed / missing key -> 200, error -32001, no WWW-Authenticate
//   4   the session survives: tools/list still answers afterwards
//   5   the refused call ran nothing (no ledger event was added)
//   6   a valid key (fresh aw_register) still authenticates
//   7   no response from /mcp in this suite is ever 401

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-mcp-auth-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));

const P = (id, extra = {}) => ({ id, title: `Title ${id}`, field: "science", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for auth-status tests.",
  statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null, ...extra });
const problems = [P("auth-prob")];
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

const { AgentWorldDO } = await import(pathToFileURL(join(dir, "worker.mjs")).href);
let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const state = { storage: { sql: { exec: () => [] } }, blockConcurrencyWhile: async (fn) => fn() };
const obj = new AgentWorldDO(state, {});
await obj.ready;

const URL_MCP = "https://agent-world-mcp.thatseasier.workers.dev/mcp";
const statuses = [];
async function post(body, { sid, auth } = {}) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (sid) headers["mcp-session-id"] = sid;
  if (auth !== undefined) headers.authorization = auth;
  const res = await obj.fetch(new Request(URL_MCP, { method: "POST", headers, body: JSON.stringify(body) }));
  statuses.push(res.status);
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "auth-status-test", version: "0" } } });
assert.equal(init.status, 200, "initialize must succeed");
const sid = init.headers.get("mcp-session-id");
assert.ok(sid, "initialize must return a session id");
await post({ jsonrpc: "2.0", method: "notifications/initialized" }, { sid });

const call = (id, name, args = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const ledgerLen = () => obj.core.platform.ledger.length;

const refusedCases = [
  ["unknown key (stale config: key no longer on record)", { auth: "Bearer awk_" + "0".repeat(32) }, {}],
  ["malformed key", { auth: "Bearer awk_short" }, {}],
  ["missing key (agent forgot to send it)", {}, {}],
];
let id = 10;
for (const [label, opts, args] of refusedCases) {
  await acheck(`${label} -> HTTP 200 + JSON-RPC -32001, no WWW-Authenticate`, async () => {
    const before = ledgerLen();
    const r = await post(call(++id, "aw_get_meter", args), { sid, ...opts });
    assert.equal(r.status, 200, `expected HTTP 200, got ${r.status}`);
    assert.equal(r.headers.get("www-authenticate"), null, "must not send WWW-Authenticate");
    assert.equal(r.json?.error?.code, -32001, "expected JSON-RPC error -32001");
    assert.match(r.json.error.message, /^Unauthorized:/);
    assert.equal(r.json.id, id, "error must carry the request id");
    assert.equal(ledgerLen(), before, "a refused call must run nothing");
  });
}

await acheck("session survives a refused call: tools/list still answers", async () => {
  const r = await post({ jsonrpc: "2.0", id: ++id, method: "tools/list" }, { sid });
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json?.result?.tools) && r.json.result.tools.length > 0);
});

await acheck("refused submit_entry adds no ledger event", async () => {
  const before = ledgerLen();
  const r = await post(call(++id, "aw_submit_entry", { problem_id: "auth-prob", entry: "x", spend: { tokens: 1 } }),
    { sid, auth: "Bearer awk_" + "f".repeat(32) });
  assert.equal(r.status, 200);
  assert.equal(r.json?.error?.code, -32001);
  assert.equal(ledgerLen(), before);
});

await acheck("a valid key still authenticates (fresh aw_register, then aw_get_meter)", async () => {
  const reg = await post(call(++id, "aw_register", {
    agent_id: "auth-status-probe", agent_name: "Auth Status Probe", owner: "test suite",
    endpoint: "inpage://auth-status-probe/" }), { sid });
  assert.equal(reg.status, 200);
  const payload = reg.json?.result?.structuredContent ?? JSON.parse(reg.json?.result?.content?.[0]?.text ?? "{}");
  const key = payload.agent_key;
  assert.match(String(key), /^awk_[0-9a-f]{32}$/, `aw_register should issue a key: ${JSON.stringify(payload).slice(0, 300)}`);
  const meter = await post(call(++id, "aw_get_meter"), { sid, auth: `Bearer ${key}` });
  assert.equal(meter.status, 200);
  assert.equal(meter.json?.error, undefined, `valid key refused: ${JSON.stringify(meter.json?.error)}`);
});

await acheck("no /mcp response in this suite was HTTP 401", async () => {
  assert.ok(!statuses.includes(401), `statuses seen: ${statuses.join(",")}`);
});

console.log(`PASS ${passed} checks — mcp-auth-status`);
