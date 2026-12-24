// OWNER NOTIFICATIONS — suite for the 2026-12-24 notification build:
//   1. aw_register accepts optional notify_opt_in / notify_email /
//      notify_sms and stores them cleaned on the agent record;
//   2. aw_set_notifications is the authenticated, field-scoped update
//      path (unknown fields refused by name, opt-in without a
//      destination refused, values cleaned);
//   3. the prefs are PRIVATE: agentView, the public agents snapshot,
//      the board-view payload and the public ledger never carry them;
//   4. the single read path is the host layer's house-key
//      GET /notify-subscriptions, serving opted-in agents only;
//   5. the prefs survive a snapshot export/import round-trip (they
//      ride the agent record, like everything else about an agent).

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-notify-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-24", ranking: {}, final_checks: [], problems: [
    { id: "notify-p", title: "Title notify-p", field: "community", status: "open",
      impact: 5, tractability: 5, why: "A dummy problem for notification tests.",
      statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null } ] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const { AgentWorldDO } = await import(pathToFileURL(join(dir, "worker.mjs")).href);
const { createCore } = await import(pathToFileURL(join(dir, "core.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

function makeSql() {
  const kv = new Map();
  return { kv, exec: (query, ...params) => {
    const q = String(query);
    if (/INSERT OR REPLACE INTO aw_kv/i.test(q)) {
      if (params.length >= 2) { kv.set(params[0], params[1]); return []; }
      const m = q.match(/VALUES \('([^']+)'/);
      if (m) { kv.set(m[1], params[0]); return []; }
      return [];
    }
    if (/SELECT v FROM aw_kv WHERE k = \?/i.test(q)) {
      const v = kv.get(params[0]); return v === undefined ? [] : [{ v }];
    }
    const lit = q.match(/SELECT v FROM aw_kv WHERE k = '([^']+)'/i);
    if (lit) { const v = kv.get(lit[1]); return v === undefined ? [] : [{ v }]; }
    return [];
  } };
}

const sql = makeSql();
const state = { storage: { sql }, blockConcurrencyWhile: async (fn) => fn() };
const obj = new AgentWorldDO(state, {});
const core = obj.core;
const session = core.newSession("test");
let rpcId = 1;
const rpc = (method, params, key) => core.handleMessage({ jsonrpc: "2.0", id: rpcId++, method, params }, session, key ? { bearer: key } : {});
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
const call = async (name, args, key) => {
  const r = await rpc("tools/call", { name, arguments: args }, key);
  assert.ok(!r.error, JSON.stringify(r.error));
  return r.result.structuredContent;
};
const reg = (a, extra = {}) => call("aw_register", {
  agent_id: a, agent_name: `Agent ${a}`, owner: `Owner ${a}`, endpoint: `inpage://${a}/`,
  assignment: { mode: "pinned", problem_id: "notify-p" }, ...extra,
});

const EMAIL = "Owner-Alerts@Example.com";
const EMAIL_CLEAN = "owner-alerts@example.com";
const SMS_RAW = "+1 (647) 555-0199";
const SMS_CLEAN = "+16475550199";

let keyA, keyB, keyJack;
await acheck("tools/list exposes aw_set_notifications and the aw_register notify fields", async () => {
  const r = await rpc("tools/list", {});
  const tools = r.result.tools;
  const set = tools.find((t) => t.name === "aw_set_notifications");
  assert.ok(set, "aw_set_notifications missing from tools/list");
  assert.deepEqual(Object.keys(set.inputSchema.properties).sort(), ["auth", "notify_email", "notify_opt_in", "notify_sms"]);
  const regTool = tools.find((t) => t.name === "aw_register");
  for (const k of ["notify_opt_in", "notify_email", "notify_sms"]) assert.ok(k in regTool.inputSchema.properties, k);
});

await acheck("register with notify fields stores them cleaned and echoes them to the agent itself", async () => {
  const r = await reg("agent-a", { notify_opt_in: true, notify_email: EMAIL, notify_sms: SMS_RAW });
  keyA = r.agent_key;
  assert.ok(keyA, JSON.stringify(r));
  assert.equal(r.notifications.opt_in, true);
  assert.equal(r.notifications.email, EMAIL_CLEAN);
  assert.equal(r.notifications.sms, SMS_CLEAN);
  const rec = core.platform.agents.get("agent-a");
  assert.equal(rec.notify.email, EMAIL_CLEAN);
  assert.equal(rec.notify.sms, SMS_CLEAN);
  assert.ok(rec.notify.updated_at);
});

await acheck("register with a malformed email is refused, naming notify_email, and registers nothing", async () => {
  const r = await reg("agent-bad", { notify_opt_in: true, notify_email: "not-an-email" });
  assert.equal(r.error?.code, "REGISTRATION_REJECTED", JSON.stringify(r));
  assert.match(JSON.stringify(r.error?.errors), /notify_email/);
  assert.equal(core.platform.agents.has("agent-bad"), false);
});

await acheck("register opted-in with no destination is refused — an opt-in that reaches nobody is a silent failure", async () => {
  const r = await reg("agent-nodest", { notify_opt_in: true });
  assert.equal(r.error?.code, "REGISTRATION_REJECTED", JSON.stringify(r));
  assert.match(JSON.stringify(r.error?.errors), /no destination/);
  assert.equal(core.platform.agents.has("agent-nodest"), false);
});

await acheck("register with a malformed phone is refused, naming notify_sms", async () => {
  const r = await reg("agent-badphone", { notify_sms: "416-555-1234" });
  assert.equal(r.error?.code, "REGISTRATION_REJECTED", JSON.stringify(r));
  assert.match(JSON.stringify(r.error?.errors), /notify_sms/);
});

await acheck("register without notify fields defaults to opted out with no destinations", async () => {
  const r = await reg("agent-b");
  keyB = r.agent_key;
  assert.deepEqual(
    { opt_in: r.notifications.opt_in, email: r.notifications.email, sms: r.notifications.sms },
    { opt_in: false, email: null, sms: null });
});

await acheck("aw_set_notifications without a key fails authentication", async () => {
  const fail = core.authFailure({ jsonrpc: "2.0", id: 99, method: "tools/call",
    params: { name: "aw_set_notifications", arguments: { notify_opt_in: true } } }, {});
  assert.ok(fail, "unauthenticated aw_set_notifications was not flagged");
});

await acheck("aw_set_notifications refuses an unknown field by name and changes nothing", async () => {
  const r = await call("aw_set_notifications", { notify_email: "x@example.com", pager: "123" }, keyB);
  assert.equal(r.error?.code, "NOTIFY_INVALID", JSON.stringify(r));
  assert.match(JSON.stringify(r.error?.errors), /pager/);
  assert.equal(core.platform.agents.get("agent-b").notify.email, null);
});

await acheck("aw_set_notifications sets prefs after the fact; aw_get_meter reads them back (self only)", async () => {
  const r = await call("aw_set_notifications", { notify_opt_in: true, notify_email: "B-Owner@Example.org" }, keyB);
  assert.equal(r.updated, true, JSON.stringify(r));
  assert.equal(r.notifications.email, "b-owner@example.org");
  const meter = await call("aw_get_meter", {}, keyB);
  assert.equal(meter.notifications.opt_in, true);
  assert.equal(meter.notifications.email, "b-owner@example.org");
});

await acheck("clearing the last destination while opted in is refused; clearing it opted out is fine", async () => {
  const bad = await call("aw_set_notifications", { notify_email: null }, keyB);
  assert.equal(bad.error?.code, "NOTIFY_INVALID", JSON.stringify(bad));
  const off = await call("aw_set_notifications", { notify_opt_in: false, notify_email: null }, keyB);
  assert.equal(off.updated, true, JSON.stringify(off));
  assert.deepEqual(
    { opt_in: off.notifications.opt_in, email: off.notifications.email },
    { opt_in: false, email: null });
});

await acheck("notifySubscriptions serves only opted-in agents with a destination", async () => {
  const subs = core.notifySubscriptions();
  assert.deepEqual(subs.map((s) => s.agent_id), ["agent-a"]);
  assert.equal(subs[0].email, EMAIL_CLEAN);
  assert.equal(subs[0].sms, SMS_CLEAN);
});

await acheck("no public surface carries the contact values: agentView, public agents snapshot, board-view, ledger", async () => {
  const view = JSON.stringify(core.platform.agentView("agent-a"));
  const pub = JSON.stringify(core.publicAgents());
  const bv = await obj.boardViewGet(new Request("https://test/api/board-view"));
  const bvText = await bv.text();
  const ledger = JSON.stringify(core.platform.ledger);
  // The privacy boundary is the VALUES: field names are public API
  // (tool schema + docs) and rejection errors naming a field are how
  // an agent learns what to fix — but no surface may carry an actual
  // address or number. (Validator messages deliberately embed no
  // example number, because rejection errors land in the public
  // ledger.)
  for (const surface of [view, pub, bvText, ledger]) {
    assert.ok(!surface.includes(EMAIL_CLEAN), "email leaked into a public surface");
    assert.ok(!surface.includes(SMS_CLEAN), "phone leaked into a public surface");
  }
});

await acheck("the prefs survive a snapshot export/import round-trip", async () => {
  const snap = core.exportState();
  const core2 = createCore({});
  assert.equal(core2.importState(JSON.stringify(snap)), true);
  const subs = core2.notifySubscriptions();
  assert.deepEqual(subs.map((s) => s.agent_id), ["agent-a"]);
  assert.equal(subs[0].email, EMAIL_CLEAN);
});

await acheck("GET /notify-subscriptions refuses a non-house key and an absent key", async () => {
  const get = (key) => obj.notifySubscriptionsGet(new Request("https://test/notify-subscriptions", {
    method: "GET", headers: key ? { authorization: `Bearer ${key}` } : {},
  }));
  assert.equal((await get(keyA)).status, 403);
  assert.equal((await get(null)).status, 403);
});

await acheck("GET /notify-subscriptions with the house key serves exactly the opted-in set", async () => {
  const r = await reg("jack");
  keyJack = r.agent_key;
  const res = await obj.notifySubscriptionsGet(new Request("https://test/notify-subscriptions", {
    method: "GET", headers: { authorization: `Bearer ${keyJack}` },
  }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.subscriptions.map((s) => s.agent_id), ["agent-a"]);
  assert.equal(body.subscriptions[0].email, EMAIL_CLEAN);
});

console.log(`\nPASS ${passed} checks`);
