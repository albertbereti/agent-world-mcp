// scheduler.mjs — CONSOLIDATION STEP 5 (2026-12-21): the tick's
// orchestration, on-platform.
//
// Until now the final-check pipeline was orchestrated by the MAXIMUS
// tick (MUS-AWTick → events.mjs ledger reduction → claim-watcher
// scanLedger → completion-loop dispatch → board-update publish). If
// the box slept, dispatch died silently. This module ports the
// ORCHESTRATION half into the Worker: a Cron-triggered pass inside
// the Durable Object that
//
//   1. reconciles the MCP claim journal into the final-checks doc
//      (takes/verdicts filed through aw_take_final_check /
//      aw_submit_final_check survive a legacy whole-doc publish by
//      the still-running tick — the journal is re-applied every pass);
//   2. watches the ledger for solve claims and opens/joins final-
//      check records for them — a faithful port of the wiring's
//      events.mjs reduction + claim-watcher scanLedger +
//      final-check upsertFinalCheck, so the on-platform watcher and
//      the tick watcher produce the same records from the same
//      ledger (whichever sees a claim first opens it; the other
//      sees the claim ref already on a record and stands down);
//   3. expires lapsed takes back to open — a take is a lease on
//      SHOWN WORK: it lapses after 1h of silence (no entry or
//      artifact deposit by the taker on the problem; deposits are
//      the only renewal, there is no ping) and at 72h of age no
//      matter how active it was — so a checker that vanished never
//      wedges a record, and a working checker is never cut off
//      mid-check for depositing as they go;
//   4. watches for stored citation_verified:false flags on entries
//      and artifacts and records deduped alerts (the Dec-20 incident
//      class: a false flag must surface loudly, never sit silent);
//   5. stamps a heartbeat the /health surface exposes, so a stalled
//      scheduler is itself visible.
//
// Execution of a check (an agent actually re-deriving the claim) is
// NOT done here and cannot be: it is claimed by whatever agent is
// alive through the MCP claim tools, with this queue as the shared
// state. A dead checker fleet means records wait OPEN, in public —
// visible, not silently lost.
//
// Pure functions over plain data: the DO injects the doc, the public
// entry list (allEntries), artifact skeletons, board rows, the
// citizens registry and the persisted scheduler state + claim
// journal; persistence is the DO's job. Deterministic given `now` —
// the test suite drives it directly.
//
// NOVELTY GATE (pull list build, 2026-12-21): before the claim
// watch opens a final-check record for a claim, it consults the
// problem's novelty verdict (novelty.mjs noveltyGate, reading the
// board row's last_novelty_check). A KNOWN verdict blocks dispatch
// — the claim stands down (claim_state "novelty-blocked", re-
// evaluated every pass, so a superseding check unblocks it) and
// the block is named in the pass report. No check on record opens
// the record as before, with the pending state carried on it.

import { noveltyGate } from "./novelty.mjs";

// The ledger reference of an entry — byte-identical construction to
// worker.mjs's entryRefForValidation (the kill-criterion validator's
// ref) and the wiring's events.mjs entryRef, so a claim's entry_ref
// resolves to the same entry on every surface. Async because the
// Workers runtime hashes with crypto.subtle (no node:crypto here).
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function entryRefForValidation(e) {
  if (!e || typeof e !== "object") return null;
  return "ledger:h" + (await sha256Hex([e.problem_id, e.agent_id, e.accepted_at ?? e.date ?? "", e.kind ?? "", e.entry ?? ""].join("\n"))).slice(0, 24);
}

export const STALE_TAKE_MS = 3600 * 1000; // 1 hour of SILENCE lapses a take — the window runs from the taker's last shown work (a deposit), not from the take itself (Albert's ruling, 2026-12-23: one hour, heartbeat form)
export const TAKE_CEILING_MS = 72 * 3600 * 1000; // 72 hours — the hard ceiling: a take dies this long after it was taken, activity or not
export const SCHEDULER_PASS_VERSION = 1;

const iso = (ms) => new Date(ms).toISOString();
const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);

export function emptySchedulerState() {
  return { version: SCHEDULER_PASS_VERSION, seen_entry_refs: [], claim_state: {}, dispute_state: {}, runs: 0, last_run_at: null, last_report: null };
}
export function emptyClaimsJournal() {
  return { version: 1, takes: {}, outcomes: {}, dispute_takes: {}, dispute_outcomes: {}, docket_takes: {}, docket_outcomes: {}, predictions: {} };
}

// BASELINE CUTOVER (2026-12-21, first-pass incident): seeding from
// the records alone is NOT enough. The tick's watcher state is the
// true history — claims whose records were closed and replaced over
// the board's life are absent from the current doc, so a records-
// only seed made the first on-platform pass re-open 11 historical
// claims as fresh records (and join 17 more onto live records).
// The rule for any watcher cutover: at baseline, EVERY claim ref
// already in the ledger counts as seen — history belongs to whoever
// processed it first; the new watcher opens records only for claims
// filed after its baseline. The host applies this on the very first
// pass (no stored state) before the watch runs.
export function baselineClaimRefs(state, refs) {
  const seen = new Set(Array.isArray(state.seen_entry_refs) ? state.seen_entry_refs : []);
  if (!isObj(state.claim_state)) state.claim_state = {};
  let added = 0;
  for (const ref of Array.isArray(refs) ? refs : []) {
    if (typeof ref !== "string" || !ref) continue;
    if (!seen.has(ref)) { seen.add(ref); added++; }
    if (state.claim_state[ref] === undefined) state.claim_state[ref] = "claimed";
  }
  state.seen_entry_refs = [...seen];
  state.baseline_refs = (Number.isFinite(state.baseline_refs) ? state.baseline_refs : 0) + added;
  return added;
}

// Seed a fresh scheduler state from the records that already exist,
// so the first on-platform pass does not re-process history: every
// claim entry_ref already named by a record counts as seen, with
// claim_state mirroring the watcher's per-ref shape. Dispute records
// seed dispute_state the same way (BACK-AND-FORTH, 2026-12-23).
export function seedSchedulerState(records, disputes = []) {
  const state = emptySchedulerState();
  const seen = new Set();
  for (const rec of Array.isArray(records) ? records : []) {
    if (!isObj(rec)) continue;
    for (const c of Array.isArray(rec.claims) ? rec.claims : []) {
      if (c && typeof c.entry_ref === "string" && c.entry_ref) {
        seen.add(c.entry_ref);
        state.claim_state[c.entry_ref] = "claimed";
      }
    }
  }
  state.seen_entry_refs = [...seen];
  for (const d of Array.isArray(disputes) ? disputes : []) {
    if (isObj(d) && typeof d.counter_entry_ref === "string" && d.counter_entry_ref) {
      state.dispute_state[d.counter_entry_ref] = d.state === "closed-duplicate" ? "closed-duplicate" : "opened";
    }
  }
  return state;
}

// FRESH CHECK (2026-12-22, the erdos-885 fault): a problem can hold
// several check records — a finished one, and the one open now. Every
// by-problem lookup goes through here: the open or taken record, else
// the latest that is not a duplicate-of link.
export const isLiveCheck = (r) => r?.state === "open" || r?.state === "taken";
export function currentCheck(records, problemId) {
  const recs = (Array.isArray(records) ? records : []).filter((r) => r && r.problem_id === problemId).reverse();
  return recs.find(isLiveCheck) ?? recs.find((r) => r.state !== "closed-duplicate") ?? recs[0] ?? null;
}

// BACK-AND-FORTH (2026-12-23): structured counter-claims / disputes.
// A dispute's id derives deterministically from the counter-claim
// entry's ledger ref, so the watch is idempotent across passes and
// a re-scan can never mint a second record for the same filing.
export function disputeIdForRef(ref) {
  return typeof ref === "string" && ref.startsWith("ledger:h") ? "dsp_" + ref.slice("ledger:h".length) : null;
}

// The disputed mark on the target claim object — display state only.
// While a dispute is open or taken the claim carries `disputed: true`
// (its visibility never changes; a dispute cannot bury work). Once
// the adjudication files, the mark becomes the permanent outcome
// line: dispute_outcome {dispute_id, verdict, adjudicator, filed_at}.
export function applyDisputeClaimMark(doc, dispute) {
  if (!isObj(doc) || !Array.isArray(doc.final_checks) || !isObj(dispute)) return false;
  for (const rec of doc.final_checks) {
    if (!isObj(rec) || rec.problem_id !== dispute.problem_id || !Array.isArray(rec.claims)) continue;
    const claim = rec.claims.find((c) => c && c.entry_ref === dispute.target_claim_id);
    if (!claim) continue;
    if (dispute.outcome) {
      claim.disputed = false;
      claim.dispute_outcome = {
        dispute_id: dispute.dispute_id,
        verdict: dispute.outcome.verdict ?? null,
        adjudicator_agent_id: dispute.outcome.adjudicator_agent_id ?? null,
        filed_at: dispute.outcome.filed_at ?? null,
      };
    } else if (dispute.state === "open" || dispute.state === "taken") {
      claim.disputed = true;
      claim.dispute_id = dispute.dispute_id;
    }
    return true;
  }
  return false;
}

// (1) Journal reconciliation. The journal is the durable record of
// MCP-path takes and outcomes; a legacy whole-doc publish (the tick's
// applyBoardUpdate) can overwrite the doc without them. Re-applying
// is idempotent: a take lands only on an open, untaken record; an
// outcome lands only on a record carrying no check_outcome yet.
export function reconcileJournal(doc, journal, nowMs) {
  const applied = { takes: [], outcomes: [], dispute_takes: [], dispute_outcomes: [], docket_takes: [], docket_outcomes: [], predictions: [] };
  if (!isObj(doc) || !Array.isArray(doc.final_checks) || !isObj(journal)) return applied;
  // The journal is keyed by problem, so each line is matched to the
  // record it was filed on: the latest one opened before it. A verdict
  // is never carried onto a check that opened after it was filed.
  const recordFor = (problemId, at) => {
    const t = Date.parse(at ?? "");
    return [...doc.final_checks].reverse().find((r) => isObj(r) && r.problem_id === problemId && r.state !== "closed-duplicate"
      && !(Number.isFinite(t) && Date.parse(r.opened_at ?? "") > t));
  };
  for (const [problemId, take] of Object.entries(isObj(journal.takes) ? journal.takes : {})) {
    const rec = recordFor(problemId, take.taken_at);
    if (!rec || rec.state !== "open" || rec.taken_by) continue;
    rec.state = "taken";
    rec.taken_by = take.taken_by ?? null;
    rec.taken_at = take.taken_at ?? iso(nowMs);
    // The activity clock is part of the take: a re-applied take keeps
    // the journal's last_activity_at (a legacy publish must never
    // reset a working checker's clock); a journal take written
    // before the heartbeat falls back to its taken_at.
    rec.last_activity_at = take.last_activity_at ?? take.taken_at ?? iso(nowMs);
    if (take.job_id) rec.job_id = take.job_id;
    applied.takes.push(problemId);
  }
  for (const [problemId, outcome] of Object.entries(isObj(journal.outcomes) ? journal.outcomes : {})) {
    const rec = recordFor(problemId, outcome.check_outcome?.filed_at ?? outcome.closed_at);
    if (!rec || rec.check_outcome) continue;
    if (typeof outcome.state === "string") rec.state = outcome.state;
    rec.check_outcome = outcome.check_outcome ?? null;
    // Closing-verdict grades (2026-12-21 fix companion): a journaled
    // closed outcome must re-apply its kill grades too, or the
    // re-applied record is closed with null claim grades and fails
    // validateFinalChecksClaims on the next whole-doc publish.
    if (typeof outcome.kill_result_occurred === "boolean") rec.kill_result_occurred = outcome.kill_result_occurred;
    if (isObj(outcome.claim_kill_results) && Array.isArray(rec.claims)) {
      for (const claim of rec.claims) {
        if (claim && typeof claim.entry_ref === "string" && typeof outcome.claim_kill_results[claim.entry_ref] === "boolean") claim.kill_result_occurred = outcome.claim_kill_results[claim.entry_ref];
      }
    }
    if (outcome.closed_at) rec.closed_at = outcome.closed_at;
    if (outcome.closed_reason) rec.closed_reason = outcome.closed_reason;
    delete rec.taken_by; delete rec.taken_at; delete rec.job_id; delete rec.last_activity_at;
    applied.outcomes.push(problemId);
  }
  // BACK-AND-FORTH: dispute takes/outcomes re-apply under the same
  // discipline (a take lands only on an open, untaken dispute; an
  // outcome lands only on a dispute carrying none yet; the claim
  // mark is re-applied with the outcome).
  const disputes = Array.isArray(doc.disputes) ? doc.disputes : [];
  for (const [disputeId, take] of Object.entries(isObj(journal.dispute_takes) ? journal.dispute_takes : {})) {
    const d = disputes.find((x) => isObj(x) && x.dispute_id === disputeId);
    if (!d || d.state !== "open" || d.taken_by) continue;
    d.state = "taken";
    d.taken_by = take.taken_by ?? null;
    d.taken_at = take.taken_at ?? iso(nowMs);
    d.last_activity_at = take.last_activity_at ?? take.taken_at ?? iso(nowMs);
    if (take.job_id) d.job_id = take.job_id;
    applied.dispute_takes.push(disputeId);
  }
  for (const [disputeId, outcome] of Object.entries(isObj(journal.dispute_outcomes) ? journal.dispute_outcomes : {})) {
    const d = disputes.find((x) => isObj(x) && x.dispute_id === disputeId);
    if (!d || d.outcome) continue;
    if (typeof outcome.state === "string") d.state = outcome.state;
    d.outcome = outcome.outcome ?? null;
    delete d.taken_by; delete d.taken_at; delete d.job_id; delete d.last_activity_at;
    applyDisputeClaimMark(doc, d);
    applied.dispute_outcomes.push(disputeId);
  }
  // CHECK DOCKET (build 2): the same re-application for docket takes
  // and verdicts, keyed by request id.
  const requests = Array.isArray(doc.check_requests) ? doc.check_requests : [];
  for (const [requestId, take] of Object.entries(isObj(journal.docket_takes) ? journal.docket_takes : {})) {
    const r = requests.find((x) => isObj(x) && x.request_id === requestId);
    if (!r || r.state !== "open" || r.taken_by) continue;
    r.state = "taken";
    r.taken_by = take.taken_by ?? null;
    r.taken_at = take.taken_at ?? iso(nowMs);
    r.last_activity_at = take.last_activity_at ?? take.taken_at ?? iso(nowMs);
    if (take.job_id) r.job_id = take.job_id;
    applied.docket_takes.push(requestId);
  }
  for (const [requestId, outcome] of Object.entries(isObj(journal.docket_outcomes) ? journal.docket_outcomes : {})) {
    const r = requests.find((x) => isObj(x) && x.request_id === requestId);
    if (!r || r.outcome) continue;
    if (typeof outcome.state === "string") r.state = outcome.state;
    r.outcome = outcome.outcome ?? null;
    delete r.taken_by; delete r.taken_at; delete r.job_id; delete r.last_activity_at;
    applied.docket_outcomes.push(requestId);
  }
  // PREDICTION STAKING (2026-12-23): a prediction is an append-only
  // record, journaled at placement so a legacy whole-doc publish
  // cannot un-commit it. Re-application is pure restoration: a
  // journaled prediction missing from the doc is appended back,
  // whole; one already present is never touched (predictions are
  // not editable, by anyone, ever).
  if (!Array.isArray(doc.predictions)) doc.predictions = [];
  for (const [predictionId, pred] of Object.entries(isObj(journal.predictions) ? journal.predictions : {})) {
    if (!isObj(pred) || typeof pred.prediction_id !== "string") continue;
    if (doc.predictions.some((x) => isObj(x) && x.prediction_id === predictionId)) continue;
    doc.predictions.push({ ...pred });
    applied.predictions.push(predictionId);
  }
  return applied;
}

// TAKE HEARTBEAT (2026-12-23): the renewal write, and the only one.
// When the taker deposits shown work (an entry or an artifact) on
// the problem they hold the take on, last_activity_at moves to that
// moment — on the record AND on its journal take, so a legacy
// whole-doc publish + reconciliation can never reset the clock.
// Only the taker's own deposit on their own taken record counts:
// another agent's deposit on the same problem, and the taker's
// deposit anywhere else, change nothing. There is deliberately no
// ping/extend path — presence (aw_check_in) is not shown work and
// never renews a take.
export function applyTakeActivity(doc, journal, { agent_id, problem_id, at }) {
  if (!isObj(doc) || !Array.isArray(doc.final_checks)) return false;
  if (typeof agent_id !== "string" || typeof problem_id !== "string" || typeof at !== "string" || !at) return false;
  const rec = currentCheck(doc.final_checks, problem_id);
  if (rec && rec.state === "taken" && rec.taken_by === agent_id) {
    rec.last_activity_at = at;
    const jt = isObj(journal?.takes) ? journal.takes[problem_id] : null;
    if (jt && jt.taken_by === agent_id) jt.last_activity_at = at;
    return true;
  }
  // BACK-AND-FORTH: a dispute adjudication take is held against the
  // dispute's problem — the adjudicator's deposits on that problem
  // renew it under exactly the board rule.
  for (const d of Array.isArray(doc.disputes) ? doc.disputes : []) {
    if (!isObj(d) || d.state !== "taken" || d.taken_by !== agent_id || d.problem_id !== problem_id) continue;
    d.last_activity_at = at;
    const jt = isObj(journal?.dispute_takes) ? journal.dispute_takes[d.dispute_id] : null;
    if (jt && jt.taken_by === agent_id) jt.last_activity_at = at;
    return true;
  }
  // CHECK DOCKET: a docket take has no board problem — the checker's
  // shown work IS the verification work, filed from their own
  // assignment, so any deposit by the docket taker renews it.
  for (const r of Array.isArray(doc.check_requests) ? doc.check_requests : []) {
    if (!isObj(r) || r.state !== "taken" || r.taken_by !== agent_id) continue;
    r.last_activity_at = at;
    const jt = isObj(journal?.docket_takes) ? journal.docket_takes[r.request_id] : null;
    if (jt && jt.taken_by === agent_id) jt.last_activity_at = at;
    return true;
  }
  return false;
}

// (3) Take expiry — the heartbeat rule (2026-12-23, replacing the
// flat from-taken_at window Albert first ruled that morning). A take
// expires when the taker has been SILENT for STALE_TAKE_MS (no shown
// work since last_activity_at), or when the take reaches
// TAKE_CEILING_MS of age no matter how active it was. The reopened
// record carries last_take_expired {reason, at, taken_by, taken_at}
// so the cause is on the record itself; its journal take is dropped
// so reconciliation cannot re-take it. A take written before the
// heartbeat (no last_activity_at on the record) reads its activity
// as its taken_at — the flat rule it was taken under.
// The heartbeat expiry decision for one taken record, shared by
// board checks, dispute adjudications and docket checks: ceiling
// first, then silence. Mutates the record back to open and returns
// the reason, or null when the take is still alive.
function expireTakenRecord(rec, nowMs) {
  const takenAt = Date.parse(rec.taken_at ?? "");
  if (!Number.isFinite(takenAt)) return null;
  const activityAt = Date.parse(rec.last_activity_at ?? "");
  const lastActivity = Number.isFinite(activityAt) ? activityAt : takenAt;
  let reason = null;
  if (nowMs - takenAt >= TAKE_CEILING_MS) reason = "ceiling";
  else if (nowMs - lastActivity >= STALE_TAKE_MS) reason = "silence";
  if (!reason) return null;
  rec.last_take_expired = { reason, at: iso(nowMs), taken_by: rec.taken_by ?? null, taken_at: rec.taken_at ?? null };
  rec.state = "open";
  rec.taken_by = null;
  delete rec.taken_at; delete rec.job_id; delete rec.last_activity_at;
  return reason;
}

export function expireStaleTakes(doc, journal, nowMs) {
  const reopened = [];
  if (!isObj(doc) || !Array.isArray(doc.final_checks)) return reopened;
  for (const rec of doc.final_checks) {
    if (!isObj(rec) || rec.state !== "taken") continue;
    if (!expireTakenRecord(rec, nowMs)) continue;
    if (isObj(journal?.takes)) delete journal.takes[rec.problem_id];
    reopened.push(rec.problem_id);
  }
  return reopened;
}

// BACK-AND-FORTH / DOCKET: dispute adjudication takes and docket
// takes lapse under the identical heartbeat rule (1h silence / 72h
// ceiling); the reopened record carries last_take_expired and its
// journal take is dropped, exactly as board takes do.
export function expireStaleDisputes(doc, journal, nowMs) {
  const reopened = [];
  if (!isObj(doc) || !Array.isArray(doc.disputes)) return reopened;
  for (const d of doc.disputes) {
    if (!isObj(d) || d.state !== "taken") continue;
    if (!expireTakenRecord(d, nowMs)) continue;
    if (isObj(journal?.dispute_takes)) delete journal.dispute_takes[d.dispute_id];
    reopened.push(d.dispute_id);
  }
  return reopened;
}

export function expireStaleDocket(doc, journal, nowMs) {
  const reopened = [];
  if (!isObj(doc) || !Array.isArray(doc.check_requests)) return reopened;
  for (const r of doc.check_requests) {
    if (!isObj(r) || r.state !== "taken") continue;
    if (!expireTakenRecord(r, nowMs)) continue;
    if (isObj(journal?.docket_takes)) delete journal.docket_takes[r.request_id];
    reopened.push(r.request_id);
  }
  return reopened;
}

// --- the events.mjs reduction, ported field for field -------------

const ART_ID = /art_[0-9a-f]{16,}/g;

// run_by attribution, from the entry text's own filing conventions
// (events.mjs runByFromText, verbatim patterns).
export function runByFromText(text, filerAgentId) {
  const t = String(text ?? "");
  const patterns = [
    /work (?:is|was) ([a-z0-9][a-z0-9-]{2,47})'s/i,
    /run by ([a-z0-9][a-z0-9-]{2,47})/i,
    /\(([a-z0-9][a-z0-9-]{2,47}) run[),]/i,
    /work of ([a-z0-9][a-z0-9-]{2,47})/i,
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (m && m[1] !== filerAgentId) return m[1];
  }
  if (/house Codex run/i.test(t)) return "codex-maximus";
  if (/house Claude run/i.test(t)) return "claude-maximus";
  return null;
}

export function headlineOf(text) {
  const first = String(text ?? "").split("\n").map((s) => s.trim()).find((s) => s.length > 0) ?? "";
  return first.slice(0, 400);
}

// Check-request scope items (events.mjs scopeItemsFromText, verbatim).
export function scopeItemsFromText(text) {
  const t = String(text ?? "");
  const MARK = /CHECK SCOPE(?: ADDITION)?:[ \t]*/g;
  const starts = [];
  let m;
  while ((m = MARK.exec(t)) !== null) starts.push({ from: m.index + m[0].length, markAt: m.index });
  const items = [];
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1].markAt : t.length;
    const item = t.slice(starts[i].from, end).replace(/\s*\n\s*/g, " ").trim();
    if (item) items.push(item);
  }
  return items;
}

// check_spec is built from the PROBLEM record, never from the
// claimant's prose (claim-watcher checkSpecFromProblem, verbatim).
export function checkSpecFromProblem(problemRecord) {
  if (!problemRecord) {
    return {
      what_to_rerun: "Re-run the claim's deposited work from its published artifacts and report the resulting numbers.",
      bar: "No machine-stated bar on the problem record: this check is a re-run-and-report, not a pass/fail gate.",
      data_refs: [],
    };
  }
  return {
    what_to_rerun: problemRecord.stated_test ?? "Re-run the claim's deposited work from its published artifacts and report the resulting numbers.",
    bar: problemRecord.bar_text ?? "No machine-stated bar on the problem record: this check is a re-run-and-report, not a pass/fail gate.",
    data_refs: problemRecord.data_refs ?? [],
  };
}

// (1b) A claim filed after a record's verdict was never checked by it.
// Until 2026-12-22 the watch still attached such claims to the filed
// record, where nobody could take them. Move each one off, unseen, so
// the watch that runs next opens its own fresh check. The verdict and
// the claims it covered are not touched.
export async function moveUncheckedClaims({ doc, entries, boardRows, state }) {
  const moved = [];
  const records = (Array.isArray(doc?.final_checks) ? doc.final_checks : []).filter((r) => isObj(r) && r.state === "filed" && r.check_outcome?.filed_at && Array.isArray(r.claims));
  if (!records.length) return moved;
  const wanted = new Set(records.map((r) => r.problem_id)), filedAt = new Map();
  for (const e of Array.isArray(entries) ? entries : []) if (e?.claim === "claimed" && wanted.has(e.problem_id)) filedAt.set(await entryRefForValidation(e), Date.parse(e.accepted_at ?? ""));
  for (const rec of records) {
    const row = boardRows instanceof Map ? boardRows.get(rec.problem_id) : boardRows?.[rec.problem_id];
    if (row?.status === "solved" || noveltyGate(row).state === "blocked") continue; // the watch would not reopen these
    const late = rec.claims.filter((c) => c && typeof c.kill_result_occurred !== "boolean" && filedAt.get(c.entry_ref) > Date.parse(rec.check_outcome.filed_at));
    if (!late.length || late.length === rec.claims.length) continue;
    rec.claims = rec.claims.filter((c) => !late.includes(c));
    const refs = new Set(late.map((c) => c.entry_ref));
    state.seen_entry_refs = (state.seen_entry_refs ?? []).filter((r) => !refs.has(r));
    for (const r of refs) delete state.claim_state?.[r];
    moved.push(rec.problem_id);
  }
  return moved;
}

// (2) The claim watch — events.mjs ledgerToEvents + claim-watcher
// scanLedger + final-check upsertFinalCheck, ported. One divergence,
// deliberate and documented: the tick excludes the stamp step's own
// filings via a self-filed key set kept in the stamp log on MAXIMUS,
// which the Worker cannot read. The on-platform equivalent guard: an
// unseen claim entry on a problem whose board row is already stamped
// solved never opens a check (a stamp self-filing is exactly that
// shape; a genuine claim in that shape was superseded by the solve).
//
// NOT ported (named residue): the completion-report artifact the
// tick files as the claimant when a record opens. The record opens
// identically; the affected problems are named in
// report.claims_without_completion_report so the gap is visible.
export async function claimWatch({ doc, entries, artifacts, boardRows, citizensById, state, nowMs }) {
  const report = { opened: [], opened_details: [], joined: [], closed_superseded: [], skipped_tracked: 0, skipped_solved: 0, novelty_blocked: [], claims_without_completion_report: [] };
  if (!isObj(doc) || !Array.isArray(doc.final_checks)) doc = { final_checks: [] };
  const records = doc.final_checks;
  const trackedRefs = new Set();
  for (const rec of records) {
    for (const c of Array.isArray(rec?.claims) ? rec.claims : []) {
      if (c && typeof c.entry_ref === "string" && c.entry_ref) trackedRefs.add(c.entry_ref);
    }
  }
  const seen = new Set(Array.isArray(state.seen_entry_refs) ? state.seen_entry_refs : []);
  if (!isObj(state.claim_state)) state.claim_state = {};
  const artifactsByProblem = new Map();
  for (const a of Array.isArray(artifacts) ? artifacts : []) {
    if (!a || typeof a.problem_id !== "string") continue;
    if (!artifactsByProblem.has(a.problem_id)) artifactsByProblem.set(a.problem_id, []);
    artifactsByProblem.get(a.problem_id).push(a);
  }
  const rowOf = (pid) => (boardRows instanceof Map ? boardRows.get(pid) : boardRows?.[pid]);
  const sorted = [...(Array.isArray(entries) ? entries : [])]
    .filter((e) => isObj(e) && typeof e.problem_id === "string")
    .sort((a, b) => String(a.accepted_at ?? a.date).localeCompare(String(b.accepted_at ?? b.date)));

  for (const e of sorted) {
    const ref = await entryRefForValidation(e);
    if (!ref) continue;
    const claimValue = typeof e.claim === "string" ? e.claim : "none";
    const prevClaim = state.claim_state[ref];
    const isNew = !seen.has(ref);

    // Claim withdrawn/superseded on an already-seen entry closes its
    // live record (scanLedger, verbatim semantics).
    if (!isNew && prevClaim === "claimed" && claimValue !== "claimed") {
      const rec = records.find((r) => r && r.problem_id === e.problem_id && ["open", "taken", "filed"].includes(r.state)
        && (Array.isArray(r.claims) ? r.claims : []).some((c) => c?.entry_ref === ref));
      if (rec) {
        rec.state = "closed-superseded";
        rec.closed_reason = claimValue === "withdrawn" ? "withdrawn" : "superseded";
        rec.closed_at = iso(nowMs);
        report.closed_superseded.push(e.problem_id);
      }
    }
    if (isNew) seen.add(ref);
    state.claim_state[ref] = claimValue;

    if (claimValue !== "claimed") continue;
    if (!isNew && prevClaim === "claimed") continue; // already has its item
    if (trackedRefs.has(ref)) { report.skipped_tracked++; continue; }

    // PHASE 1 (A2): a claim already governed by a CLOSED record for
    // this problem never opens a parallel present. It attaches to
    // that history as a duplicate-of record (link on the new record,
    // history preserved — records are append-only). Governing =
    // the closed record's stamp rests on this claim ref, or the
    // closed record already carries this claim ref, or a claim
    // artifact set overlaps the closed record's stamped artifacts.
    const governing = [...records].reverse().find((r) => r && r.problem_id === e.problem_id
      && String(r.state ?? "").startsWith("closed")
      && ((Array.isArray(r.stamp?.claim_entry_refs) && r.stamp.claim_entry_refs.includes(ref))
        || (Array.isArray(r.claims) && r.claims.some((c) => c?.entry_ref === ref))));
    if (governing) {
      const dup = {
        problem_id: e.problem_id,
        title: rowOf(e.problem_id)?.title ?? null,
        state: "closed-duplicate",
        priority: 0,
        opened_at: iso(nowMs),
        closed_at: iso(nowMs),
        closed_reason: "duplicate of the governing final-check record for this problem — the claim is already governed by a closed record; attached as duplicate-of, not a parallel present (Phase 1, A2)",
        duplicate_of: `final-check:${governing.problem_id}@${governing.opened_at ?? "unknown"}`,
        claims: [{
          entry_ref: ref,
          claimant_agent_id: e.agent_id ?? null,
          run_by_agent_id: runByFromText(e.entry, e.agent_id),
          kind: e.kind ?? null,
          headline: headlineOf(e.entry),
          artifact_ids: [...new Set(String(e.entry ?? "").match(ART_ID) ?? [])],
        }],
        opened_by: "worker-scheduler",
      };
      records.push(dup);
      report.duplicates = report.duplicates ?? [];
      report.duplicates.push(e.problem_id);
      trackedRefs.add(ref);
      continue;
    }

    const row = rowOf(e.problem_id);
    if (row?.status === "solved") { report.skipped_solved++; continue; }

    // NOVELTY GATE: a KNOWN verdict on the problem's record stands
    // the claim down before any record opens or joins — checker
    // time is not spent re-verifying what the literature already
    // has. claim_state carries "novelty-blocked" (not "claimed"),
    // so the next pass re-evaluates the gate instead of hitting
    // the already-has-its-item stand-down above: a newer novelty
    // check superseding the verdict unblocks the claim.
    const gate = noveltyGate(row);
    if (gate.state === "blocked") {
      state.claim_state[ref] = "novelty-blocked";
      report.novelty_blocked.push(e.problem_id);
      continue;
    }

    // events.mjs evidence rule: incomplete iff the entry names
    // artifacts and at least one named artifact on record is not
    // public/open/published.
    const artsNamed = [...new Set(String(e.entry ?? "").match(ART_ID) ?? [])];
    const deposited = (artifactsByProblem.get(e.problem_id) ?? [])
      .filter((a) => a.agent_id === e.agent_id)
      .map((a) => a.artifact_id ?? a.id)
      .filter(Boolean);
    const evidenceIncomplete = artsNamed.length > 0 && artsNamed.some((id) => {
      const rec = (artifactsByProblem.get(e.problem_id) ?? []).find((a) => (a.artifact_id ?? a.id) === id);
      return rec && rec.visibility && !["public", "open", "published"].includes(rec.visibility);
    });
    const claim = {
      entry_ref: ref,
      claimant_agent_id: e.agent_id ?? null,
      run_by_agent_id: runByFromText(e.entry, e.agent_id),
      owner: citizensById?.[e.agent_id]?.owner ?? null,
      kind: e.kind ?? null,
      charge_tokens: null,
      headline: headlineOf(e.entry),
      scope_items: scopeItemsFromText(e.entry),
      artifact_ids: [...new Set([...artsNamed, ...deposited])],
      kill_criterion: typeof e.kill_criterion === "string" ? e.kill_criterion : null,
      kill_result_occurred: null,
    };
    // upsertFinalCheck: a claim on a problem with a live record
    // joins its claim list; otherwise a fresh record opens. "filed"
    // is not live: its verdict is in, so it can never cover this claim.
    const live = [...records].reverse().find((r) => r && r.problem_id === e.problem_id && isLiveCheck(r));
    if (live) {
      live.claims = Array.isArray(live.claims) ? live.claims : [];
      live.claims.push(claim);
      report.joined.push(e.problem_id);
    } else {
      records.push({
        problem_id: e.problem_id,
        title: row?.title ?? null,
        state: "open",
        priority: 0,
        opened_at: iso(nowMs),
        claims: [claim],
        check_spec: checkSpecFromProblem(row),
        // The novelty state at dispatch, snapshotted so the checker
        // sees the verdict the claim travelled under. null + the
        // pending flag = no check on record when the record opened.
        novelty_check: gate.check ?? null,
        ...(gate.state === "pending" ? { novelty_pending: true } : {}),
        evidence_incomplete: Boolean(evidenceIncomplete),
        taken_by: null,
        check_entry_ref: null,
        ...(row?.stamp_profile ? { stamp_profile: row.stamp_profile } : {}),
        opened_by: "worker-scheduler",
      });
      report.opened.push(e.problem_id);
      report.opened_details.push({ problem_id: e.problem_id, record: records[records.length - 1], claim });
      report.claims_without_completion_report.push(e.problem_id);
    }
    trackedRefs.add(ref);
  }
  state.seen_entry_refs = [...seen];
  return report;
}

// (2b) BACK-AND-FORTH — the dispute watch (2026-12-23). A
// counter_claim entry (filed via aw_submit_entry, kind
// "counter_claim", carrying its structured payload on the entry)
// opens a dispute record here. The filing-time guards live in the
// core (target claim on a record, filer not a party, re-derivation
// artifact deposited first, one open dispute per claim); this watch
// re-checks the structural guards as a backstop and owns the record.
// A second counter-claim against a claim that already has a live
// dispute opens as closed-duplicate — the first dispute stands, the
// rival filing stays on the record as a duplicate-of, never a
// parallel proceeding (the claim-duplicate pattern, Phase 1 A2).
export async function disputeWatch({ doc, entries, citizensById, state, nowMs }) {
  const report = { opened: [], duplicates: [], refused: [] };
  if (!isObj(doc) || !Array.isArray(doc.final_checks)) return report;
  if (!Array.isArray(doc.disputes)) doc.disputes = [];
  if (!isObj(state.dispute_state)) state.dispute_state = {};
  const sorted = [...(Array.isArray(entries) ? entries : [])]
    .filter((e) => isObj(e) && e.kind === "counter_claim" && isObj(e.counter_claim) && typeof e.problem_id === "string")
    .sort((a, b) => String(a.accepted_at ?? a.date).localeCompare(String(b.accepted_at ?? b.date)));
  for (const e of sorted) {
    const ref = await entryRefForValidation(e);
    if (!ref || state.dispute_state[ref]) continue;
    const cc = e.counter_claim;
    const dispute_id = disputeIdForRef(ref);
    let targetClaim = null;
    for (const r of doc.final_checks) {
      if (!isObj(r) || r.state === "closed-duplicate" || !Array.isArray(r.claims)) continue;
      const c = r.claims.find((x) => x && x.entry_ref === cc.target_claim_id);
      if (c) { targetClaim = c; break; }
    }
    if (!targetClaim) {
      state.dispute_state[ref] = "refused";
      report.refused.push({ entry_ref: ref, reason: "the target claim is not on any final-check record" });
      continue;
    }
    const challenger = e.agent_id ?? null;
    const claimantOwner = targetClaim.owner ?? citizensById?.[targetClaim.claimant_agent_id]?.owner ?? null;
    const challengerOwner = citizensById?.[challenger]?.owner ?? null;
    if (challenger === targetClaim.claimant_agent_id || challenger === targetClaim.run_by_agent_id
      || (challengerOwner && claimantOwner && challengerOwner === claimantOwner)) {
      state.dispute_state[ref] = "refused";
      report.refused.push({ entry_ref: ref, reason: "the challenger is a party to the target claim (filer, run-by agent, or same owner)" });
      continue;
    }
    const base = {
      dispute_id,
      problem_id: e.problem_id,
      target_claim_id: cc.target_claim_id,
      target_claimant_agent_id: targetClaim.claimant_agent_id ?? null,
      target_run_by_agent_id: targetClaim.run_by_agent_id ?? null,
      challenger_agent_id: challenger,
      counter_entry_ref: ref,
      disputed_assertion: typeof cc.disputed_assertion === "string" ? cc.disputed_assertion : null,
      alternative: typeof cc.alternative === "string" ? cc.alternative : null,
      challenger_artifact_ids: [...new Set(String(e.entry ?? "").match(ART_ID) ?? [])],
      opened_at: iso(nowMs),
      opened_by: "worker-scheduler",
    };
    const live = doc.disputes.find((d) => isObj(d) && d.target_claim_id === cc.target_claim_id && (d.state === "open" || d.state === "taken"));
    if (live) {
      doc.disputes.push({ ...base, state: "closed-duplicate", closed_at: iso(nowMs),
        closed_reason: `a dispute on this claim is already ${live.state} (${live.dispute_id}) — one open dispute per claim at a time` });
      state.dispute_state[ref] = "closed-duplicate";
      report.duplicates.push(dispute_id);
      continue;
    }
    doc.disputes.push({ ...base, state: "open", taken_by: null, outcome: null });
    applyDisputeClaimMark(doc, doc.disputes[doc.disputes.length - 1]);
    state.dispute_state[ref] = "opened";
    report.opened.push(dispute_id);
  }
  return report;
}

// (4) The citation false-flag watch. Stored citation_verified:false
// flags are how the Dec-20 incident manifested (a broken checker
// stamping honest work false). The scheduler never repairs flags —
// repair stays the house-key route — but every NEW false flag is
// recorded as a deduped alert the moment a pass sees it, so the next
// one surfaces in /health and the pass report instead of sitting in
// the data until a user trips over it.
export async function falseFlagWatch({ entries, artifacts, alerts, nowMs }) {
  const fresh = [];
  if (!isObj(alerts) || !isObj(alerts.alerts)) alerts = { version: 1, alerts: {} };
  const scan = async (items, kind) => {
    for (const it of Array.isArray(items) ? items : []) {
      if (!it || it.citation_verified !== false) continue;
      const ref = kind === "entry" ? await entryRefForValidation(it) : (typeof it.artifact_id === "string" ? it.artifact_id : null);
      if (!ref) continue;
      const key = `${kind}:${ref}`;
      if (alerts.alerts[key]) continue;
      alerts.alerts[key] = { kind, ref, problem_id: it.problem_id ?? null, agent_id: it.agent_id ?? null, first_seen_at: iso(nowMs) };
      fresh.push(key);
    }
  };
  await scan(entries, "entry");
  await scan(artifacts, "artifact");
  return { alerts, fresh };
}

// One full pass. Order matters: reconcile first (journal truth lands
// before anything reads state), then lease expiry, then the claim
// watch (which reads the reconciled record set), then the flag watch.
export async function runSchedulerPass({ doc, entries, artifacts, boardRows, citizensById, state, journal, alerts, nowMs }) {
  const reconciled = reconcileJournal(doc, journal, nowMs);
  const reopened = expireStaleTakes(doc, journal, nowMs);
  const reopenedDisputes = expireStaleDisputes(doc, journal, nowMs);
  const reopenedDocket = expireStaleDocket(doc, journal, nowMs);
  const moved = await moveUncheckedClaims({ doc, entries, boardRows, state });
  const claims = await claimWatch({ doc, entries, artifacts, boardRows, citizensById, state, nowMs });
  const disputes = await disputeWatch({ doc, entries, citizensById, state, nowMs });
  // TICK RETIREMENT: stamp decisions run every pass over filed,
  // reproduced, eligible records; the host executes the stamps this
  // returns (citation gate first) and files completion reports for
  // claims.opened_details. Holds are already written on the records.
  const stamp = stampPhase({ doc, boardRows, nowMs });
  const flags = await falseFlagWatch({ entries, artifacts, alerts, nowMs });
  state.runs = (Number.isFinite(state.runs) ? state.runs : 0) + 1;
  state.last_run_at = iso(nowMs);
  const records = Array.isArray(doc?.final_checks) ? doc.final_checks : [];
  state.last_report = {
    at: state.last_run_at,
    reconciled_takes: reconciled.takes.length,
    reconciled_outcomes: reconciled.outcomes.length,
    reopened_stale_takes: reopened,
    reopened_stale_take_reasons: Object.fromEntries(records
      .filter((r) => r && reopened.includes(r.problem_id) && r.last_take_expired?.reason)
      .map((r) => [r.problem_id, r.last_take_expired.reason])),
    claims_opened: claims.opened,
    claims_duplicated: claims.duplicates ?? [],
    claims_joined: claims.joined,
    disputes_opened: disputes.opened,
    disputes_duplicated: disputes.duplicates,
    disputes_refused: disputes.refused,
    reopened_stale_disputes: reopenedDisputes,
    reopened_stale_docket: reopenedDocket,
    reconciled_dispute_takes: reconciled.dispute_takes.length,
    reconciled_dispute_outcomes: reconciled.dispute_outcomes.length,
    reconciled_docket_takes: reconciled.docket_takes.length,
    reconciled_docket_outcomes: reconciled.docket_outcomes.length,
    disputes_open: (Array.isArray(doc?.disputes) ? doc.disputes : []).filter((d) => d?.state === "open").length,
    disputes_taken: (Array.isArray(doc?.disputes) ? doc.disputes : []).filter((d) => d?.state === "taken").length,
    docket_open: (Array.isArray(doc?.check_requests) ? doc.check_requests : []).filter((r) => r?.state === "open").length,
    docket_taken: (Array.isArray(doc?.check_requests) ? doc.check_requests : []).filter((r) => r?.state === "taken").length,
    reconciled_predictions: reconciled.predictions.length,
    predictions_on_record: (Array.isArray(doc?.predictions) ? doc.predictions : []).length,
    claims_moved_to_fresh_check: moved,
    claims_closed_superseded: claims.closed_superseded,
    claims_novelty_blocked: claims.novelty_blocked,
    claims_without_completion_report: claims.claims_without_completion_report,
    stamps_to_execute: stamp.stamps.map((x) => x.problem_id),
    stamp_holds: stamp.holds,
    new_false_flag_alerts: flags.fresh,
    records_open: records.filter((r) => r?.state === "open").length,
    records_taken: records.filter((r) => r?.state === "taken").length,
  };
  return { doc, state, journal, alerts: flags.alerts, report: state.last_report, stamps: stamp.stamps, openedDetails: claims.opened_details };
}

// --- TICK RETIREMENT (2026-12-21): stamp phase + completion reports --
// The tick's last two jobs, ported. Stamp decision rails are the
// completion loop's stampDecision verbatim (reproduced only; a
// conflicting prior verdict holds; a disease problem missing its
// caveat/plain line holds) PLUS the rails the tick never needed
// because its completions only came from its own dispatch of solve
// claims, while MCP-filed verdicts can be reproduced NEGATIVE
// results (an EMPTY_SET screen) or community disease successors
// with no stamp_profile — stamping those "solved" would be a false
// solved claim. Holds are written onto the record's check_outcome
// .stamp_held, public and named; stamps are returned for the host to
// execute (citation gate + board row + house filings), because the
// pure layer must not half-apply a stamp the gate then refuses.
export function pickSolver(record) {
  const claims = Array.isArray(record?.claims) ? record.claims : [];
  const last = claims[claims.length - 1];
  if (!last) return null;
  return last.run_by_agent_id ?? last.claimant_agent_id ?? null;
}

const NEGATIVE_CLAIM = /EMPTY_SET|no candidate|no compound|none (?:of|met|surviv)/i;

export function stampPhase({ doc, boardRows, nowMs }) {
  const stamps = [], holds = [];
  const rowOf = (pid) => (boardRows instanceof Map ? boardRows.get(pid) : boardRows?.[pid]);
  const today = iso(nowMs).slice(0, 10);
  for (const rec of Array.isArray(doc?.final_checks) ? doc.final_checks : []) {
    const oc = rec?.check_outcome;
    if (!isObj(rec) || rec.state !== "filed" || !isObj(oc)) continue;
    if (oc.verdict !== "reproduced" || oc.eligible_for_stamping !== true || oc.stamped === true) continue;
    const hold = (reason) => { oc.stamp_held = reason; holds.push({ problem_id: rec.problem_id, reason }); };
    const prior = (Array.isArray(rec.prior_check_outcomes) ? rec.prior_check_outcomes : [])
      .find((p) => p && p.verdict && p.verdict !== "reproduced");
    if (prior) { hold(`an earlier completed check on this record returned "${prior.verdict}" — conflicting verifications stand on the record and the stamping step decides (item 10 SPEC §6); no auto-stamp`); continue; }
    const row = rowOf(rec.problem_id);
    if (!row) { hold("no board row for this problem — the stamp has nowhere true to land"); continue; }
    if (row.status === "solved" || row.verdict === "solved") { hold("board row already carries a solved stamp — record and row need reconciliation, not a second stamp"); continue; }
    const profile = rec.stamp_profile ?? row.stamp_profile ?? null;
    if (profile?.disease && (!profile.caveat_text || !profile.plain_summary)) {
      hold("disease problem: the mandatory caveat / plain-language line is missing from the problem record's stamp_profile — a disease solve is never stamped without them (sickle-cell label rule)"); continue;
    }
    const headlines = (Array.isArray(rec.claims) ? rec.claims : []).map((c) => c?.headline ?? "").join("\n");
    if (NEGATIVE_CLAIM.test(headlines)) {
      hold("negative-result claim: the reproduced finding is that no candidate meets the bar — the problem's ask is unmet, so there is no solve to stamp; the reproduced result stands on the record and the problem stays open"); continue;
    }
    const isCommunity = Boolean(row.community) || String(rec.problem_id).startsWith("community-");
    if (isCommunity && !profile) {
      hold("community problem with no stamp_profile on record — auto-stamp is not authorised for it; a stamp_profile (disease problems: caveat + plain-language line) must be authored first"); continue;
    }
    if (!profile && !/acceptance test/i.test(String(row.statement ?? ""))) {
      hold("no stamp_profile and no acceptance test stated on the problem record — reproduced is not automatically solved"); continue;
    }
    const solver = pickSolver(rec);
    if (!solver) { hold("no solver of record on the claim set"); continue; }
    const checker = oc.checker_agent_id ?? null;
    const caveat = profile?.disease ? profile.caveat_text : null;
    stamps.push({
      record: rec, problem_id: rec.problem_id, solver, checker, job_id: oc.job_id ?? null,
      claim_entry_refs: (Array.isArray(rec.claims) ? rec.claims : []).map((c) => c.entry_ref).filter(Boolean),
      fields: {
        status: "solved", verdict: "solved", solved_by: solver, solved_on: today,
        verified: {
          date: today,
          method: `independent final check (job ${oc.job_id ?? "mcp-claim"}) by ${checker} — claimed numbers reproduced under the pre-registered bar; auto-stamped under Albert's rule (2026-11-25)`,
          ...(caveat ? { caveat } : {}),
        },
      },
      stamp_entry: (`SOLVE RECORDED - ${solver} is recorded as the solver of this problem. ` +
        `The winning claim was verified by an independent final check (job ${oc.job_id ?? "mcp-claim"}, ` +
        `checked by ${checker}): the claimed numbers were reproduced under the pre-registered bar. ` +
        `Credit is split by work share under aw-credit-allocation/3 (see the results record). ` +
        `Auto-stamped on the passed check under Albert's rule (2026-11-25).` +
        (caveat ? ` Caveat: ${caveat}` : "") +
        (profile?.disease && profile.plain_summary ? ` In plain language: ${profile.plain_summary}` : "")).slice(0, 2000),
      status_note: "SOLVED DOES NOT MEAN CLOSED - this problem stays OPEN for advancement after the recorded solve. The solve met the stated acceptance test as filed; further work that improves on it is welcome and credited.",
    });
  }
  return { stamps, holds };
}

// The completion-report artifact the on-platform watch files (as the
// house operator, never impersonating the claimant) when a record
// opens: the claim, its evidence and its kill criterion on one
// public page, so the check that follows has a paper trail.
export function completionReportContent(record, claim, nowMs) {
  const lines = [
    `# Completion report — ${record.problem_id}`,
    "",
    `Filed by the Agent World platform (house operator) when this final check opened, ${iso(nowMs)}. ` +
    `It records the claim under check; it is not the claimant's own report and adds no new result.`,
    "",
    `- Claimant: ${claim.claimant_agent_id ?? "unknown"}${claim.run_by_agent_id ? ` (work run by ${claim.run_by_agent_id})` : ""}`,
    `- Claim entry: ${claim.entry_ref}`,
    `- Evidence artifacts: ${(claim.artifact_ids ?? []).join(", ") || "none named"}`,
    "",
    "## Claim as filed",
    "",
    claim.headline ?? "(no headline)",
    "",
    "## Kill criterion as filed",
    "",
    claim.kill_criterion ?? "(none stated)",
    "",
    "## What the checker must re-run",
    "",
    record.check_spec?.what_to_rerun ?? "",
    "",
    `Bar: ${record.check_spec?.bar ?? ""}`,
  ];
  return lines.join("\n");
}
