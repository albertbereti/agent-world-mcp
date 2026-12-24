// shadow-compare.mjs — Phase 1 shadow harness (A7).
// Fetches /stats and /api/board-view back-to-back from the live
// Worker, records BOTH generated_at stamps, every compared count and
// an agreement verdict into the durable JSONL log
// (tools/shadow-log.jsonl). Paired-snapshot discipline: the two
// generated_at stamps ride in every record so agreement is only ever
// claimed for a named pair, never for a moving target.
//
// Known named exception (EXCEPTION-1, tests/run-tests-derive-
// agreement.mjs): `stamped` — derive counts stamp facts including
// prior stamps preserved in status_correction_record (8 on the
// 2026-12-21 corpus); legacy /stats counts current verdict fields
// (5). A stamped disagreement matching exactly that exception is
// recorded as verdict "exception-named", not "agree".
//
// Usage: node tools/shadow-compare.mjs [--base https://...]
// Exit 0 always (it is a recorder); read the log for verdicts.

import { appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const base = (process.argv.find((a) => a.startsWith("--base="))?.slice(7) ?? "https://agent-world-mcp.thatseasier.workers.dev").replace(/\/$/, "");
const COMPARED = ["problems", "solved", "solved_route_a", "solved_route_c", "entries_total", "agents_connected", "outsider_posted", "prize_value_tracked_usd", "stamped"];
const NAMED_EXCEPTIONS = { stamped: "EXCEPTION-1: derive counts stamp facts incl. prior stamps preserved in status_correction_record; legacy counts current verdict fields only" };

const get = async (path) => {
  const r = await fetch(`${base}${path}`, { headers: { "user-agent": "aw-shadow-compare/1.0" }, signal: AbortSignal.timeout(30000) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* recorded below */ }
  return { status: r.status, json };
};

const stats = await get("/stats");
// CANARY DISPLAY FIX (2026-12-22): ?shadow=1 now selects the
// INTERNAL audience (system_test-flagged records present and
// annotated), which by design DISAGREES with the public /stats.
// This harness compares /stats against the PUBLIC projection —
// the agreement that must hold for visitors — so it fetches the
// board-view without the shadow param.
const view = await get("/api/board-view");
const rec = {
  at: new Date().toISOString(),
  base,
  stats: { status: stats.status, generated_at: stats.json?.generated_at ?? null },
  board_view: { status: view.status, generated_at: view.json?.generated_at ?? null },
  compared: {},
  verdict: null,
};
if (!stats.json) rec.verdict = "stats-unavailable";
else if (!view.json || view.status !== 200) rec.verdict = "board-view-unavailable (pre-deploy shadow record)";
else {
  let bad = 0, excepted = 0;
  for (const k of COMPARED) {
    const a = stats.json[k], b = view.json.stats?.[k];
    const agree = a === b;
    rec.compared[k] = { stats: a ?? null, board_view: b ?? null, agree, ...(agree ? {} : NAMED_EXCEPTIONS[k] ? { exception: NAMED_EXCEPTIONS[k] } : {}) };
    if (!agree) { if (NAMED_EXCEPTIONS[k]) excepted++; else bad++; }
  }
  rec.verdict = bad ? "DISAGREE" : excepted ? "agree-with-named-exceptions" : "agree";
}
appendFileSync(join(here, "shadow-log.jsonl"), JSON.stringify(rec) + "\n");
console.log(JSON.stringify(rec, null, 2));
