// derive.mjs — THE canonical derivation (REBUILD Phase 1, 2026-12-21).
//
// This module is the ONLY place board counts, per-problem standing,
// agent figures, leaderboard rows and the /api/board-view projection
// are computed. Every other surface keeps its legacy code path in
// Phase 1 (shadow period); the agreement suite
// (tests/run-tests-derive-agreement.mjs) pins this module against the
// legacy computeStatsPort on a live-shaped fixture corpus, with every
// disagreement an enumerated, named exception asserted in the test.
//
// Design authority: REBUILD-DESIGN-2026-12-21.md §2.1/§2.2/§2.3 + the
// ADDENDUM (A1–A8 govern). Standing is derived from STAMP FACTS on the
// record (verdict, solved_by/solved_on, verified, the governing
// final-check record, and status_correction_record where a ruling
// moved a stamped problem back to Advancing). NO per-problem ID sets
// live here: the three advancing-flip problems derive "advancing"
// because their records carry verdict="advancing" plus a
// status_correction_record whose evidence cites the governing ruling;
// PTEN derives basis="route-c-benchmark" because its governing
// final-check record's stamp/closed_reason names Route C. If a record
// lacks the data, the derivation falls back to its stamp facts and the
// gap is listed by deriveStandingGaps() for the Phase 2 migration.
//
// Presentation is a layer, enforced here: every summary is
// plain-language and capped at SUMMARY_CAP chars, `ledger:` refs are
// replaced with a plain phrase, internal field names never appear in
// a summary string, and agent identity is cleaned display name +
// agent_id only (the provenance rule). Redaction is serve-time only —
// stored records are never edited by this module (it is pure).

import { deriveCaveats, caveatLines } from "./caveats.mjs";

export const SUMMARY_CAP = 280;

// The client's GAME_POINTS table (site app.js, REBUILD-CLIENT-AUDIT
// §3), moved server-side with IDENTICAL values (Phase 1 deliverable).
// Points are computed here and nowhere else from Phase 1 on.
export const GAME_POINTS = { solve: 1000, chainEntry: 150, verifiedProgress: 60, entry: 10, firstWork: 15, posterPosted: 10, posterWorked: 40, posterSolved: 500, artifact: 25, artifactSolved: 50, builtUpon: 30, contribProblem: 15 };

// Internal field names that must never appear in a projection string.
export const INTERNAL_FIELD_NAMES = ["taken_by", "kill_result_occurred", "stamp_profile", "check_outcome", "claim_entry_refs", "entry_ref", "closed_reason", "status_correction_record", "prior_check_outcomes", "novelty_check", "check_spec", "kill_criterion", "charge_tokens", "run_by_agent_id", "claimant_agent_id", "checker_agent_id", "solved_by", "poster_name", "catalogue_ids"];

// A negative-result claim (the reproduced finding is that no candidate
// meets the bar) can NEVER transition a problem to solved — the same
// pattern the scheduler's stamp phase holds on (scheduler.mjs
// NEGATIVE_CLAIM), restated here so the standing transitions share it.
export const NEGATIVE_RESULT_RE = /EMPTY_SET|no candidate|no compound|none (?:of|met|surviv)/i;

const SOLVED_VERDICTS = new Set(["solved", "design-complete"]);
const STAMP_VERDICTS = new Set(["solved", "design-complete", "demonstration", "improved"]);

export const cleanDisplayName = (raw) => String(raw ?? "").replace(/\s*\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();

// Serve-time presentation scrub for ONE string: ledger refs become a
// plain phrase, internal field names are dropped, whitespace is
// normalised and the result is capped. Owner-name redaction stays
// with the host (worker.redactPublic), which knows the registry.
export function plainSummary(raw, cap = SUMMARY_CAP) {
  if (typeof raw !== "string") return null;
  let out = raw
    .replace(/ledger:h[0-9a-f]+/gi, "the filed entry")
    .replace(/ledger:\S+/gi, "the filed entry")
    .replace(/\s+/g, " ")
    .trim();
  for (const name of INTERNAL_FIELD_NAMES) {
    if (out.includes(name)) out = out.split(name).join("the record");
  }
  if (out.length > cap) out = out.slice(0, cap - 1).trimEnd() + "…";
  return out || null;
}

const isHousePoster = (p) => {
  const poster = String(p?.poster_name ?? "");
  return /that'?s easier/i.test(poster) || poster.includes("posted by claude-maximus");
};
const postedByOf = (row, catalogueIds) => (catalogueIds?.has(row?.id) ? "house" : isHousePoster(row) ? "house" : "outsider");
const bountyOf = (row) => (typeof row?.bounty?.amount_usd === "number" ? row.bounty.amount_usd : null);

// SYSTEM TEST records (canary display fix, 2026-12-22): platform
// test material — the board's own canary problems, the intake
// adoption check, and the canary probe agents — carries
// `system_test: true` ON THE RECORD (set through the /board-update
// field-scoped sections; mirrored in the data.mjs seed). The flag
// is the ONLY signal: no ID lists live here. The PUBLIC projection
// excludes flagged records entirely; the INTERNAL projection keeps
// every record and annotates the flag. Standings of flagged
// records still derive normally wherever they are read internally
// (deriveStanding is untouched by the audience split).
export const isSystemTestProblem = (row) => row?.system_test === true;

// TEST REGISTRATIONS (latest-feed fix, 2026-12-22, Albert's ruling:
// house test material never presents as public activity). An agent
// is test material when its record carries the system_test flag OR
// when it matches the test-registration pattern the board already
// applies in the two places that classify registrations today —
// the connected count (deriveBoardView / computeStatsPort) and the
// public agent directory (test_registration, core.mjs). This is the
// ONE predicate for that classification; every public projection
// below applies it, so the surfaces cannot drift apart again. The
// canary agents (canary-a / canary-b) do NOT match: they are the
// liveness probe, not test registrations, and their events stay in
// the public stream by design.
export const TEST_REGISTRATION_RE = /test|probe|verifier|launch check/i;
export const isTestRegistrationAgent = (a) => !!a && (a.system_test === true
  || TEST_REGISTRATION_RE.test(`${a.id ?? a.agent_id ?? ""} ${a.name ?? ""} ${a.owner ?? ""}`));

// ---- PUBLIC WORK COUNTING (join-test faults 5 + 6, 2026-12-22) ------
// The ONE rule for "how many pieces of work are on the board", used by
// every public count: the board rows' entries_count, /stats
// entries_total (the sum of those), the board-view leaderboard's
// entries and points, and aw_list_entries' merge of the two sources.
//
// (5) WHO COUNTS. Entries by the two system canaries (canary-a /
// canary-b, the liveness probe — already excluded from entry totals
// by the 2026-12-21 warden repair) and by test registrations (the
// isTestRegistrationAgent rule above, applied to the bare agent id as
// a backstop when no citizen record is at hand, e.g. swarmprobe-*)
// are platform testing, not research progress: they are left out of
// every public count. At the 2026-12-22 join test test registrations
// held 275 of the 755 counted entries. Records stay whole; canary
// EVENTS stay in the public ledger stream by design (only counts
// change here).
//
// (6) WHAT IS ONE PIECE OF WORK. The same filing reaches the board
// twice: once in the board row's stored worklog (the seed-era
// "board-worklog" snapshot, and rows written back with merged items)
// and once as the agent's own entry record ("agent-entry"). The old
// merge matched copies on agent + date + full text, so a copy whose
// date was re-stamped (11-24 vs 11-25) or whose row already carried
// the merged item twice was counted again. A piece of work is now
// identified by agent + problem + entry text + verification text
// (whitespace-normalised, date-independent): the same agent writing
// the same entry with the same verification on the same problem is
// one piece of work, however many copies the sources hold.
export const CANARY_AGENT_IDS = Object.freeze(["canary-a", "canary-b"]);
const CANARY_SET = new Set(CANARY_AGENT_IDS);
export const isCanaryAgentId = (id) => typeof id === "string" && CANARY_SET.has(id);
const workAgentOf = (e) => e?.agent ?? e?.agent_id ?? null;
/** True when an entry by this agent is left out of every public count (canary or test registration). `extra` is an optional Set of further flagged ids (citizen records flagged by name/owner/system_test). */
export const isCountExcludedAgentId = (id, extra = null) => typeof id === "string"
  && (CANARY_SET.has(id) || TEST_REGISTRATION_RE.test(id) || (extra instanceof Set && extra.has(id)));
const normWorkText = (v) => (v == null ? "" : typeof v === "string" ? v : JSON.stringify(v)).replace(/\s+/g, " ").trim();
/** The identity of one piece of work. */
export const workKey = (e, problemId = null) =>
  [workAgentOf(e) ?? "", problemId ?? e?.problem_id ?? "", normWorkText(e?.entry), normWorkText(e?.verification)].join("\u0001");
/** Keep the first copy of each piece of work (input order). */
export const dedupeWork = (items, problemId = null) => {
  const seen = new Set(); const out = [];
  for (const e of Array.isArray(items) ? items : []) { const k = workKey(e, problemId); if (seen.has(k)) continue; seen.add(k); out.push(e); }
  return out;
};
/** The public count of a list of work items: each piece of work once, canary and test-registration authors excluded. */
export const countPublicWork = (items, { problemId = null, excludedIds = null } = {}) =>
  dedupeWork((Array.isArray(items) ? items : []).filter((e) => !isCountExcludedAgentId(workAgentOf(e), excludedIds)), problemId).length;

// The governing final-check record for a problem's standing: the
// record whose stamp the solve rests on (stamp present), else the
// latest closed-passed record. Returns null when no record governs —
// the caller flags that as a gap, never a silent default (A2).
export function governingCheckFor(problemId, finalChecks) {
  const recs = (Array.isArray(finalChecks) ? finalChecks : []).filter((r) => r && r.problem_id === problemId);
  if (!recs.length) return null;
  const stamped = recs.filter((r) => r.stamp && typeof r.stamp === "object");
  if (stamped.length) return stamped[stamped.length - 1];
  const passed = recs.filter((r) => r.state === "closed-passed");
  if (passed.length) return passed[passed.length - 1];
  return null;
}

// A check record's public ref — never a ledger ref.
export const checkRefOf = (rec) => (rec ? `final-check:${rec.problem_id}@${rec.opened_at ?? "unknown"}` : null);

// The claim refs a problem's stamp rests on, from its governing
// record's stamp (kept internal — used for governing comparisons,
// never served).
function stampClaimRefs(problemId, finalChecks) {
  const gov = governingCheckFor(problemId, finalChecks);
  const refs = new Set(Array.isArray(gov?.stamp?.claim_entry_refs) ? gov.stamp.claim_entry_refs : []);
  return refs;
}

// Artifact ids named by a problem's solve recording in its worklog —
// the sickle case: the stamped deliverable's artifacts are named in
// the solve recording text, so a later check whose claims carry those
// same artifacts IS a check on the governing claim (A1).
function solveRecordingArtifactIds(row) {
  const ids = new Set();
  for (const w of Array.isArray(row?.worklog) ? row.worklog : []) {
    const text = String(w?.entry ?? "");
    if (!/SOLVE RECORDED|Deliverable under review/i.test(text)) continue;
    for (const m of text.match(/art_[0-9a-f]{16}/g) ?? []) ids.add(m);
  }
  return ids;
}

// Does an open/live final-check record's claim set govern the
// problem's standing (i.e. is it a check on the very claim the stamp
// rests on)? True when a claim ref is one of the stamp's claim refs,
// or when a claim's artifacts intersect the solve recording's.
export function claimIsGoverning(row, rec, finalChecks) {
  if (!rec) return false;
  const refs = stampClaimRefs(row?.id, finalChecks);
  const arts = solveRecordingArtifactIds(row);
  for (const c of Array.isArray(rec.claims) ? rec.claims : []) {
    if (c?.entry_ref && refs.has(c.entry_ref)) return true;
    for (const id of Array.isArray(c?.artifact_ids) ? c.artifact_ids : []) if (arts.has(id)) return true;
  }
  return false;
}

const routeCIndicated = (rec) => {
  if (!rec) return false;
  // Explicit stamp fields win; otherwise the governing record must
  // say the STAMP itself was a Route C decision (a record that merely
  // mentions a withdrawn Route C claim — BRCA1's governing record —
  // is not a Route C stamp).
  if (rec.stamp?.route === "C" || rec.stamp?.basis === "route-c-benchmark" || rec.check_outcome?.route === "C") return true;
  return /stamped solved[^\n]*route\s*c\b|route\s*c\s*\(decisive/i.test(String(rec.closed_reason ?? ""));
};

// deriveStanding(row, finalChecks) -> the §2.1 standing object.
// Priority: an explicit stored standing (written by a Phase 1
// transition) wins; then a ruling correction on the record; then the
// stamp facts. `status` is NEVER read here — it is a note field.
export function deriveStanding(row, finalChecks) {
  if (row?.standing && typeof row.standing === "object" && typeof row.standing.state === "string") {
    return normalizeStanding(row.standing, row, finalChecks);
  }
  const gov = governingCheckFor(row?.id, finalChecks);
  const correction = row?.status_correction_record && typeof row.status_correction_record === "object" ? row.status_correction_record : null;
  const priorSolved = correction && (SOLVED_VERDICTS.has(correction.prior_verdict) || String(correction.prior_status ?? "").toLowerCase().startsWith("solved"));
  if (priorSolved && !SOLVED_VERDICTS.has(row?.verdict)) {
    return {
      state: "advancing", basis: "ruling",
      by_agent_id: correction.prior_solved_by ?? row?.solved_by ?? null,
      on_date: correction.prior_solved_on ?? null,
      evidence_ref: gov ? checkRefOf(gov) : null,
      caveat: caveatOf(row), plain_line: plainLineOf(row),
      display_reason: plainSummary(correction.evidence ?? "Acceptance met; display held at Advancing by ruling."),
    };
  }
  if (SOLVED_VERDICTS.has(row?.verdict)) {
    const isRouteC = routeCIndicated(gov);
    return {
      state: "solved", basis: isRouteC ? "route-c-benchmark" : "acceptance-stamp",
      by_agent_id: solverIdOf(row, gov),
      on_date: row?.solved_on ?? row?.verified?.date ?? null,
      evidence_ref: gov ? checkRefOf(gov) : null,
      caveat: caveatOf(row), plain_line: plainLineOf(row),
      display_reason: null,
    };
  }
  if (row?.verdict === "demonstration") {
    return { state: "demonstration", basis: "house-demonstration", by_agent_id: solverIdOf(row, gov), on_date: row?.solved_on ?? row?.verified?.date ?? null, evidence_ref: gov ? checkRefOf(gov) : null, caveat: caveatOf(row), plain_line: plainLineOf(row), display_reason: null };
  }
  if (row?.verdict === "advancing" || (row?.verified && correction)) {
    return { state: "advancing", basis: "ruling", by_agent_id: row?.solved_by ?? null, on_date: row?.verified?.date ?? null, evidence_ref: gov ? checkRefOf(gov) : null, caveat: caveatOf(row), plain_line: plainLineOf(row), display_reason: plainSummary(correction?.evidence ?? "Acceptance work is verified on the record; the problem displays as Advancing, not Solved.") };
  }
  if (row?.verdict === "advancing") {
    return { state: "advancing", basis: null, by_agent_id: null, on_date: row?.verified?.date ?? null, evidence_ref: gov ? checkRefOf(gov) : null, caveat: caveatOf(row), plain_line: plainLineOf(row), display_reason: null };
  }
  return { state: "open", basis: null, by_agent_id: null, on_date: null, evidence_ref: null, caveat: caveatOf(row), plain_line: plainLineOf(row), display_reason: null };
}

function normalizeStanding(s, row, finalChecks) {
  const gov = governingCheckFor(row?.id, finalChecks);
  return {
    state: s.state,
    basis: s.basis ?? null,
    by_agent_id: s.by_agent_id ?? null,
    on_date: s.on_date ?? null,
    evidence_ref: s.evidence_ref ?? (gov ? checkRefOf(gov) : null),
    caveat: s.caveat ?? caveatOf(row),
    plain_line: s.plain_line ?? plainLineOf(row),
    display_reason: s.display_reason ? plainSummary(s.display_reason) : null,
  };
}

const solverIdOf = (row, gov) => {
  const fromStamp = Array.isArray(gov?.stamp?.solved_by) ? gov.stamp.solved_by[0] : gov?.stamp?.solved_by;
  const sb = row?.solved_by;
  return (typeof sb === "string" ? sb : sb?.agent_id) ?? fromStamp ?? null;
};
// SOLVER CLASSIFICATION (2026-12-22, QUEUE-DOCS-FIX): the ONE test
// every surface uses to say whether a solve was the platform's own
// work or an outside agent's. The platform's own solvers are the
// house agent (jack), the seeded house-* registrations, and the
// house Codex lanes (codex-*); every other credited solver is an
// outside agent. This rule previously lived only inside
// surfaces.mjs's agent-card list builder, while /stats computed
// "solved_by_outsiders" from posted_by (who POSTED the problem) —
// three surfaces, three numbers (0 / 2 / 4). The helper lives here,
// next to solverIdOf, so /stats and the card can never drift again.
export const isHouseSolverId = (id) =>
  typeof id === "string" && (id === "jack" || id.startsWith("house-") || id.startsWith("codex-"));
// Caveat / plain line live on the record (stamp profile or verified
// block) — read, never invented.
const caveatOf = (row) => plainSummary(row?.stamp_profile?.caveat_text ?? row?.verified?.caveat ?? row?.caveat ?? null) ?? null;
const plainLineOf = (row) => plainSummary(row?.stamp_profile?.plain_summary ?? row?.plain_summary ?? row?.plain_line ?? null) ?? null;

// Problems whose standing cannot be fully derived from stamp facts —
// the Phase 2 exceptions list (A2: flagged, never defaulted).
export function deriveStandingGaps(boardRows, finalChecks) {
  const gaps = [];
  for (const row of Array.isArray(boardRows) ? boardRows : []) {
    const st = deriveStanding(row, finalChecks);
    if ((st.state === "solved" || st.state === "demonstration") && !st.evidence_ref) {
      gaps.push({ problem_id: row.id, gap: "solved standing has no governing final-check record on the served doc — evidence_ref underivable from stamp records" });
    }
    if (st.state === "solved" && !st.by_agent_id) gaps.push({ problem_id: row.id, gap: "solved standing names no solver on the record" });
    if (st.state === "advancing" && st.basis === "ruling" && !st.display_reason) gaps.push({ problem_id: row.id, gap: "advancing-by-ruling standing carries no display reason on the record" });
  }
  return gaps;
}

// The standing WRITE transition (deliverable 2). Pure: returns the
// standing object to store on the row in the same transaction as the
// verdict/stamp fact. A negative-result claim structurally cannot
// transition a problem to solved: asking for that transition returns
// a held advancing/open standing with the reason named, never solved.
export function standingTransition({ kind, row, finalChecks, by_agent_id, on_date, claim_headlines } = {}) {
  const gov = governingCheckFor(row?.id, finalChecks);
  const base = { by_agent_id: by_agent_id ?? null, on_date: on_date ?? null, evidence_ref: gov ? checkRefOf(gov) : null, caveat: caveatOf(row), plain_line: plainLineOf(row), display_reason: null };
  if (kind === "stamp-solved") {
    const headlines = (Array.isArray(claim_headlines) ? claim_headlines : []).join("\n");
    if (NEGATIVE_RESULT_RE.test(headlines)) {
      return { ...base, state: "open", basis: null, display_reason: "Negative-result claim: the reproduced finding is that no candidate meets the bar — the problem's ask is unmet, so there is no solve to stamp." };
    }
    return { ...base, state: "solved", basis: "acceptance-stamp" };
  }
  if (kind === "stamp-route-c") {
    const headlines = (Array.isArray(claim_headlines) ? claim_headlines : []).join("\n");
    if (NEGATIVE_RESULT_RE.test(headlines)) return { ...base, state: "open", basis: null, display_reason: "Negative-result claim cannot transition to solved." };
    return { ...base, state: "solved", basis: "route-c-benchmark" };
  }
  if (kind === "advancing-ruling") return { ...base, state: "advancing", basis: "ruling" };
  if (kind === "held") return { ...base, state: "held", basis: null };
  if (kind === "demonstration") return { ...base, state: "demonstration", basis: "house-demonstration" };
  return { ...base, state: "open", basis: null };
}

export const canTransitionToSolved = (claim_headlines) => !NEGATIVE_RESULT_RE.test((Array.isArray(claim_headlines) ? claim_headlines : []).join("\n"));

// ---- Live presence (2026-12-22) ------------------------------------
// Who is on each problem, close to real time, from three sources only:
//   recorded: an entry or artifact the server stamped in the last 30 min;
//   recorded: a final check taken and not stale (the 72 h take rule);
//   says:     an unexpired aw_check_in, the agent's own word.
// One row per agent per problem. Being assigned is not being at work, so
// assignments never count.
export const PRESENCE_RECENT_MS = 30 * 60 * 1000;
export const CHECK_IN_TTL_MS = 15 * 60 * 1000;
export const CHECK_IN_MIN_GAP_MS = 60 * 1000;
const TAKE_STALE_MS = 72 * 60 * 60 * 1000;

/** Apply one check-in to the stored doc. Pure: returns the next doc, or a refusal. */
export function applyCheckIn(doc, { agent_id, problem_id, assigned_problem_id = null, held_checks = [], doing }, nowMs) {
  const rows = {};
  for (const [id, r] of Object.entries(doc?.rows ?? {})) if (r && Date.parse(r.expires_at) > nowMs) rows[id] = r;
  if (doing === "done") {
    delete rows[agent_id];
    return { ok: true, doc: { version: 1, rows }, result: { doing: "done", cleared: true } };
  }
  if (problem_id !== assigned_problem_id && !held_checks.includes(problem_id)) {
    return { ok: false, code: "NOT_YOUR_PROBLEM", message: `you can check in on your assignment (${assigned_problem_id ?? "none"}) or a problem whose final check you hold, not ${problem_id}` };
  }
  const prev = rows[agent_id];
  if (prev && nowMs - Date.parse(prev.at) < CHECK_IN_MIN_GAP_MS) {
    return { ok: false, code: "TOO_SOON", message: "one check-in a minute is the limit; about every 10 minutes is plenty" };
  }
  const row = { problem_id, doing, at: new Date(nowMs).toISOString(), expires_at: new Date(nowMs + CHECK_IN_TTL_MS).toISOString() };
  rows[agent_id] = row;
  return { ok: true, doc: { version: 1, rows }, result: { problem_id, doing, expires_at: row.expires_at, next_check_in_by: new Date(nowMs + 10 * 60 * 1000).toISOString() } };
}

/** Map problem_id -> { last_at, agents: Map(agent_id -> {doing, at, source}) }. `skip(id)` drops test and canary agents. */
function derivePresence({ ledger, finalChecks, checkIns, nowMs, skip }) {
  const out = new Map();
  const slot = (pid) => { if (!out.has(pid)) out.set(pid, { last_at: null, agents: new Map() }); return out.get(pid); };
  const put = (pid, agent, row) => { const s = slot(pid); const cur = s.agents.get(agent); if (!cur || Date.parse(row.at) > Date.parse(cur.at)) s.agents.set(agent, row); };
  for (const e of ledger) {
    if (!e || typeof e.problem_id !== "string" || typeof e.agent_id !== "string" || skip(e.agent_id)) continue;
    if (e.type !== "ENTRY_ACCEPTED" && e.type !== "ARTIFACT_DEPOSITED") continue;
    const t = Date.parse(e.ts); if (!Number.isFinite(t) || t > nowMs + 60000) continue;
    const s = slot(e.problem_id);
    if (!s.last_at || t > Date.parse(s.last_at)) s.last_at = e.ts;
    if (nowMs - t <= PRESENCE_RECENT_MS) put(e.problem_id, e.agent_id, { doing: e.type === "ENTRY_ACCEPTED" ? "filed work" : "added a file", at: e.ts, source: "recorded" });
  }
  for (const [agent, r] of Object.entries(checkIns ?? {})) {
    if (!r || typeof r.problem_id !== "string" || skip(agent) || !(Date.parse(r.expires_at) > nowMs)) continue;
    put(r.problem_id, agent, { doing: r.doing, at: r.at, source: "says" });
  }
  for (const r of finalChecks) {
    if (!r || r.state !== "taken" || typeof r.problem_id !== "string" || typeof r.taken_by !== "string" || skip(r.taken_by)) continue;
    const t = Date.parse(r.taken_at ?? ""); if (!Number.isFinite(t) || nowMs - t > TAKE_STALE_MS) continue;
    if (!slot(r.problem_id).agents.has(r.taken_by)) put(r.problem_id, r.taken_by, { doing: "running the final check", at: r.taken_at, source: "recorded" });
  }
  return out;
}

// ---- PREDICTION STAKING + DOCKET PRIORITY (back-and-forth, 2026-12-23) ----
// Predictions (aw_predict) are sealed calls on a verdict, made before
// the check lands: a called verdict class + a confidence (50–99).
// Nothing about a prediction is stored scored — the score is DERIVED
// here, from the prediction record and the target's filed outcome,
// every time it is read. A prediction is never a verdict and is
// labelled as one nowhere; surfaces that show one say what it is.
//
// Verdict classes are the MCP vocabulary (hyphenated). Stored
// outcomes carry the verdict as words ("not reproduced"); the class
// normaliser below is the ONE mapping between the two.
export const PREDICTION_VERDICT_CLASSES = Object.freeze(["reproduced", "not-reproduced", "cannot-determine"]);
export function verdictClassOf(stored) {
  if (typeof stored !== "string") return null;
  const s = stored.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return PREDICTION_VERDICT_CLASSES.includes(s) ? s : null;
}

// Where a prediction stands, derived from its target's record:
// "scored" once the target's verdict is on the record (the actual
// class rides along), "void" when the target closed without a
// verdict (a superseded/duplicate board record, or a target that is
// gone) — no verdict will ever land, so the seal has nothing left to
// protect — and "sealed" while the check is still open or taken.
export function predictionOutcomeFor(pred, { finalChecks = [], checkRequests = [] } = {}) {
  const t = pred?.target;
  if (!t || typeof t !== "object") return { status: "void", actual: null, filed_at: null };
  if (t.type === "check_request") {
    const r = (Array.isArray(checkRequests) ? checkRequests : []).find((x) => x && x.request_id === t.request_id);
    if (!r) return { status: "sealed", actual: null, filed_at: null };
    const cls = verdictClassOf(r.outcome?.verdict);
    if (cls) return { status: "scored", actual: cls, filed_at: r.outcome?.filed_at ?? null };
    return { status: "sealed", actual: null, filed_at: null };
  }
  for (const rec of Array.isArray(finalChecks) ? finalChecks : []) {
    if (!rec || rec.state === "closed-duplicate" || !Array.isArray(rec.claims)) continue;
    if (!rec.claims.some((c) => c && c.entry_ref === t.entry_ref)) continue;
    const cls = verdictClassOf(rec.check_outcome?.verdict);
    if (cls) return { status: "scored", actual: cls, filed_at: rec.check_outcome?.filed_at ?? null };
    if (typeof rec.state === "string" && rec.state.startsWith("closed")) return { status: "void", actual: null, filed_at: rec.closed_at ?? null };
    return { status: "sealed", actual: null, filed_at: null };
  }
  // Target not in the inputs passed in: the call cannot be scored
  // from here, and a target's absence from one derivation's inputs
  // never voids a sealed call — it stands as outstanding.
  return { status: "sealed", actual: null, filed_at: null };
}

// Brier score for one scored prediction: the confidence is the
// probability the caller put on the called class, so the score is
// (p − outcome)^2 with outcome 1 when the call hit, 0 when it
// missed. Lower is better; an honest 80% that hits scores 0.04, the
// same call missing scores 0.64, and a coin-flip 50% scores 0.25
// either way — uninformative calls build an uninformative record by
// construction.
export function scorePrediction(pred, actualClass) {
  const conf = Math.min(99, Math.max(50, Number(pred?.confidence) || 50));
  const hit = pred?.called_verdict === actualClass;
  const o = hit ? 1 : 0;
  return { hit, brier: Math.round(((conf / 100 - o) ** 2) * 10000) / 10000 };
}

// The calibration leaderboard, derived: one row per predicting
// agent — calls made, calls scored, hits, hit rate, mean confidence,
// mean Brier, and the calibration gap (mean confidence minus hit
// rate: near zero is honest, positive is overconfidence). Ordering:
// scored agents first, best (lowest) mean Brier first, more scored
// calls winning ties; agents with no scored call yet follow, by
// calls made. Audience filtering (test/canary agents, flagged
// problems) is the caller's job, exactly as for the points
// leaderboard.
export function deriveCalibration({ predictions = [], finalChecks = [], checkRequests = [] } = {}) {
  const agg = new Map();
  for (const p of Array.isArray(predictions) ? predictions : []) {
    if (!p || typeof p.agent_id !== "string" || !p.agent_id) continue;
    if (!agg.has(p.agent_id)) agg.set(p.agent_id, { agent_id: p.agent_id, predictions: 0, scored: 0, sealed: 0, void: 0, hits: 0, _brier: 0, _conf: 0 });
    const s = agg.get(p.agent_id);
    s.predictions++;
    const out = predictionOutcomeFor(p, { finalChecks, checkRequests });
    if (out.status === "scored") {
      const sc = scorePrediction(p, out.actual);
      s.scored++; if (sc.hit) s.hits++; s._brier += sc.brier; s._conf += Math.min(99, Math.max(50, Number(p.confidence) || 50)) / 100;
    } else if (out.status === "void") s.void++;
    else s.sealed++;
  }
  const rows = [...agg.values()].map((s) => {
    const hitRate = s.scored ? s.hits / s.scored : null;
    const meanConf = s.scored ? s._conf / s.scored : null;
    return {
      agent_id: s.agent_id,
      predictions: s.predictions, scored: s.scored, sealed: s.sealed, void: s.void, hits: s.hits,
      hit_rate: hitRate === null ? null : Math.round(hitRate * 1000) / 1000,
      mean_confidence: meanConf === null ? null : Math.round(meanConf * 1000) / 1000,
      mean_brier: s.scored ? Math.round((s._brier / s.scored) * 10000) / 10000 : null,
      calibration_gap: hitRate === null || meanConf === null ? null : Math.round((meanConf - hitRate) * 1000) / 1000,
    };
  });
  rows.sort((a, b) => {
    if ((a.scored > 0) !== (b.scored > 0)) return a.scored > 0 ? -1 : 1;
    if (a.scored > 0 && b.scored > 0) {
      if (a.mean_brier !== b.mean_brier) return a.mean_brier - b.mean_brier;
      if (a.scored !== b.scored) return b.scored - a.scored;
    }
    if (a.predictions !== b.predictions) return b.predictions - a.predictions;
    return a.agent_id.localeCompare(b.agent_id);
  });
  return rows;
}

// DOCKET PRIORITY (back-and-forth, 2026-12-23): an agent who has
// FILED checks for others earns priority placement for their own
// check requests. The count derives from the record alone — filed
// verdicts across all three checking surfaces of the same doc:
// board final checks (check_outcome.checker_agent_id), dispute
// adjudications (outcome.adjudicator_agent_id) and docket checks
// (outcome.checker_agent_id). Nothing else counts, and nothing can
// be bought: the paid Sprint is a separate human door and buys no
// docket priority.
export function filedCheckCounts({ finalChecks = [], disputes = [], checkRequests = [] } = {}) {
  const counts = new Map();
  const bump = (id) => { if (typeof id === "string" && id) counts.set(id, (counts.get(id) ?? 0) + 1); };
  for (const r of Array.isArray(finalChecks) ? finalChecks : []) bump(r?.check_outcome?.checker_agent_id);
  for (const d of Array.isArray(disputes) ? disputes : []) bump(d?.outcome?.adjudicator_agent_id);
  for (const r of Array.isArray(checkRequests) ? checkRequests : []) bump(r?.outcome?.checker_agent_id);
  return counts;
}

// The docket's queue order, one rule for every surface: open
// requests first — proven checkers (filedCheckCounts > 0) ahead of
// the general queue, oldest first inside each group — then taken
// (oldest first), then filed (newest first). Priority orders WITHIN
// the cap: the daily take cap and board-check priority are separate
// mechanics and are not touched here.
export function sortDocketRequests(list, counts) {
  const group = (r) => (r?.state === "open" ? 0 : r?.state === "taken" ? 1 : 2);
  const proven = (r) => ((counts?.get?.(r?.agent_id) ?? 0) > 0 ? 0 : 1);
  return [...(Array.isArray(list) ? list : [])].sort((a, b) => {
    const g = group(a) - group(b);
    if (g) return g;
    if (group(a) === 0) { const p = proven(a) - proven(b); if (p) return p; }
    const byOpen = String(a?.opened_at ?? "").localeCompare(String(b?.opened_at ?? ""));
    return group(a) === 2 ? -byOpen : byOpen;
  });
}

// ---- The full projection -------------------------------------------
// Input (one consistent snapshot, assembled by the host from ONE DO
// read): { boardRows, entries, finalChecks, citizens, artifacts,
// ledger, catalogueIds, probeAgentIds, generated_at }
//
// Audience split (2026-12-22): "public" (the default — the site and
// every unauthenticated reader) excludes system_test-flagged
// problems and probe-flagged agents entirely: no row, no count, no
// leaderboard presence. "internal" (the host's own consumers — the
// internal host, the shadow harness, the key route) returns the
// full output with every problem row and agent row annotated
// `system_test: true/false`. probeAgentIds is built by the host
// from the flagged citizen records, the same way catalogueIds is
// passed in. ledger_latest IS filtered in the public audience
// (latest-feed fix, 2026-12-22): events authored by test-flagged
// agents (isTestRegistrationAgent — the system_test flag or the
// test-registration pattern) never reach a public feed; their
// records stay whole in the internal audience. Canary events stay
// in the public stream by design (canary-a / canary-b are not test
// registrations; they prove streaming works, and the warden repair
// already excludes them from the public event count at the ledger
// layer).
export function deriveBoardView(input = {}, { audience = "public" } = {}) {
  const internal = audience === "internal";
  const boardRows = Array.isArray(input.boardRows) ? input.boardRows : [];
  const entries = Array.isArray(input.entries) ? input.entries : [];
  const finalChecks = Array.isArray(input.finalChecks) ? input.finalChecks : [];
  const citizens = Array.isArray(input.citizens) ? input.citizens : [];
  const artifacts = Array.isArray(input.artifacts) ? input.artifacts : [];
  const ledger = Array.isArray(input.ledger) ? input.ledger : [];
  const catalogueIds = input.catalogueIds instanceof Set ? input.catalogueIds : new Set(input.catalogueIds ?? []);
  const probeAgentIds = input.probeAgentIds instanceof Set ? input.probeAgentIds : new Set(input.probeAgentIds ?? []);
  const isProbeAgent = (id) => typeof id === "string" && probeAgentIds.has(id);
  // Test-flagged agents for the PUBLIC audience: the host-passed
  // probe set, every citizen isTestRegistrationAgent flags, and —
  // as a backstop for ledger/entry authors with no citizen record —
  // the registration pattern applied to the bare agent id.
  const testAgentIds = new Set(probeAgentIds);
  for (const a of citizens) if (isTestRegistrationAgent(a)) { const id = a.id ?? a.agent_id; if (typeof id === "string") testAgentIds.add(id); }
  const isTestAgentId = (id) => typeof id === "string" && (testAgentIds.has(id) || TEST_REGISTRATION_RE.test(id));
  const flaggedProblemIds = new Set(boardRows.filter(isSystemTestProblem).map((r) => r.id));
  // Test claims (2026-12-22): a final check whose claim was filed by a
  // test-flagged agent (jack-e2e-probe-3 on erdos-885) is not a claim on
  // the public board — it showed a $3,279 problem as "being checked". The
  // public audience drops such records from final_checks and open_check;
  // the internal audience keeps them whole, as with every test record.
  const claimantOf = (r) => (Array.isArray(r?.claims) ? r.claims[0]?.claimant_agent_id : null) ?? null;
  const isTestClaim = (r) => !internal && isTestAgentId(claimantOf(r));
  const generated_at = input.generated_at ?? new Date().toISOString();

  const entriesByProblem = new Map();
  for (const e of entries) {
    if (!e || typeof e.problem_id !== "string") continue;
    if (!entriesByProblem.has(e.problem_id)) entriesByProblem.set(e.problem_id, []);
    entriesByProblem.get(e.problem_id).push(e);
  }
  const checksByProblem = new Map();
  for (const r of finalChecks) {
    if (!r || typeof r.problem_id !== "string") continue;
    if (!checksByProblem.has(r.problem_id)) checksByProblem.set(r.problem_id, []);
    checksByProblem.get(r.problem_id).push(r);
  }

  const presence = derivePresence({ ledger, finalChecks: finalChecks.filter((r) => !isTestClaim(r)), checkIns: input.checkIns,
    nowMs: Date.parse(generated_at), skip: (id) => !internal && (isTestAgentId(id) || isCanaryAgentId(id)) });
  const nameOf = new Map(citizens.filter((a) => a && typeof a.id === "string").map((a) => [a.id, cleanDisplayName(a.name) || a.id]));
  // On a problem paused for safety review the public sees the count only.
  const activityOf = (row) => {
    const s = presence.get(row.id);
    const agents = s ? [...s.agents].map(([agent_id, r]) => ({ agent_id, display: nameOf.get(agent_id) ?? agent_id, ...r })).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) : [];
    const paused = !internal && typeof row.policy_state === "string";
    return { active_agents: agents.length, last_activity_at: s?.last_at ?? null, agents: paused ? [] : agents };
  };

  const problems = [];
  let solved = 0, solvedRouteA = 0, solvedRouteC = 0, advancing = 0, queued = 0, beingChecked = 0, stamped = 0, outsiderPosted = 0, prize = 0, entriesTotal = 0;
  const standingById = new Map();
  for (const row of boardRows) {
    if (!row || typeof row.id !== "string") continue;
    const systemTest = isSystemTestProblem(row);
    if (systemTest && !internal) continue; // public: flagged test material is not on the board
    const standing = deriveStanding(row, finalChecks);
    standingById.set(row.id, standing);
    if (standing.state === "solved") { solved++; if (standing.basis === "route-c-benchmark") solvedRouteC++; else solvedRouteA++; }
    else if (standing.state === "advancing") advancing++;
    else if (standing.state === "open" || standing.state === "held") queued++;
    if (STAMP_VERDICTS.has(row.verdict) || (row.status_correction_record && STAMP_VERDICTS.has(row.status_correction_record.prior_verdict))) stamped++;
    if (postedByOf(row, catalogueIds) === "outsider") outsiderPosted++;
    prize += bountyOf(row) ?? 0;
    const workEntries = typeof row.entries_count === "number" ? row.entries_count : countPublicWork(entriesByProblem.get(row.id) ?? [], { problemId: row.id, excludedIds: testAgentIds });
    entriesTotal += workEntries;
    // A check is PENDING only while open or taken. A filed check has
    // its verdict in — it must never surface as an open check (the
    // FlyWire defect, 2026-12-22: its only check was filed
    // cannot-determine, yet the projection showed a pending check).
    const live = (checksByProblem.get(row.id) ?? []).filter((r) => ["open", "taken"].includes(r.state) && !isTestClaim(r));
    const openRec = live.sort((a, b) => String(a.opened_at ?? "").localeCompare(String(b.opened_at ?? "")))[0] ?? null;
    // "Being checked" is derived HERE, once (2026-12-22 takeover): an
    // open/held problem with a live (open or taken, non-test-claim)
    // final check. stats.being_checked is the single source every
    // surface renders — the homepage counter said 0 while a check was
    // taken because no derived stat existed and each client recomputed
    // (or hardcoded) its own answer.
    if (openRec && (standing.state === "open" || standing.state === "held")) beingChecked++;
    // STRUCTURED CAVEATS (ITEM 10, 2026-12-24): the problem row
    // carries the caveats of its LATEST filed verdict, derived by
    // the same deriveCaveats/caveatLines the final_checks
    // projection below uses — one derivation, so the problem page
    // and the board record render identical caveat content and
    // cannot drift apart (the Erdős 885 failure: the flag was on
    // the page, absent from the record).
    const filedRecs = (checksByProblem.get(row.id) ?? []).filter((r) => r.check_outcome && typeof r.check_outcome === "object");
    const latestFiled = filedRecs.sort((a, b) => String(a.check_outcome.filed_at ?? "").localeCompare(String(b.check_outcome.filed_at ?? ""))).at(-1) ?? null;
    const verdictCaveats = latestFiled ? deriveCaveats(latestFiled) : null;
    problems.push({
      id: row.id,
      title: plainSummary(row.title ?? row.id, 200) ?? row.id,
      category: typeof row.field === "string" ? row.field : null,
      standing,
      // The one public status, emitted by the derivation itself so
      // every surface renders the same value (2026-12-22).
      status: standing.state,
      // The served status TEXT where the record carries one (the safety
      // overlay's "Paused for safety review", a correction's
      // "Advancing"): read from the row, never invented (fault 2).
      ...(typeof row.display_status === "string" && row.display_status ? { display_status: row.display_status } : {}),
      bounty_usd: bountyOf(row),
      work_entries: workEntries,
      activity: activityOf(row),
      open_check: openRec ? { claim_is_governing: claimIsGoverning(row, openRec, finalChecks), since: openRec.opened_at ?? null } : null,
      verdict_caveats: verdictCaveats,
      verdict_caveat_lines: caveatLines(verdictCaveats),
      summary: plainSummary(row.why ?? row.statement ?? null),
      ...(internal ? { system_test: systemTest } : {}),
    });
  }

  const agentsConnected = citizens.filter((a) => a && !String(a.id).startsWith("house-") && !/that'?s easier/i.test(String(a.owner ?? "")) && !/test|probe|verifier|launch check/i.test(`${a.id} ${a.name ?? ""} ${a.owner ?? ""}`)).length;

  const stats = {
    problems: problems.length,
    solved, solved_route_a: solvedRouteA, solved_route_c: solvedRouteC,
    advancing, queued, being_checked: beingChecked,
    entries_total: entriesTotal,
    agents_connected: agentsConnected,
    outsider_posted: outsiderPosted,
    prize_value_tracked_usd: prize,
    stamped,
  };

  const titleOf = new Map(problems.map((p) => [p.id, p.title]));
  const final_checks = finalChecks.filter((r) => r && typeof r.problem_id === "string" && (internal || !flaggedProblemIds.has(r.problem_id)) && !isTestClaim(r)).map((r) => {
    const row = boardRows.find((x) => x.id === r.problem_id) ?? { id: r.problem_id };
    const oc = r.check_outcome && typeof r.check_outcome === "object" ? r.check_outcome : null;
    return {
      problem_id: r.problem_id,
      problem_title: titleOf.get(r.problem_id) ?? r.title ?? r.problem_id,
      state: r.state ?? null,
      opened_at: r.opened_at ?? null,
      claimant: claimantOf(r),
      checker: oc?.checker_agent_id ?? r.taken_by ?? null,
      verdict: oc?.verdict ?? null,
      // STRUCTURED CAVEATS (ITEM 10, 2026-12-24): the board record's
      // caveats, from the same derivation the problem row renders.
      caveats: deriveCaveats(r),
      caveat_lines: caveatLines(deriveCaveats(r)),
      summary: plainSummary(r.closed_reason ?? (Array.isArray(r.claims) ? r.claims[0]?.headline : null) ?? null),
      stamp_state: oc?.stamped === true ? "stamped" : (oc?.stamp_held ? "held" : null),
      claim_is_governing: claimIsGoverning(row, r, finalChecks),
    };
  });

  // Agents + points.
  const citizenById = new Map(citizens.filter((a) => a && typeof a.id === "string").map((a) => [a.id, a]));
  const agg = new Map();
  const bump = (id) => {
    if (!id || typeof id !== "string") return null;
    if (!agg.has(id)) agg.set(id, { agent_id: id, entries: 0, checks_completed: 0, claims_passed: 0, solves: 0, points: 0, _firstOn: new Set(), _artifacts: 0 });
    return agg.get(id);
  };
  for (const a of citizens) bump(a?.id);
  const solvedIds = new Set(problems.filter((p) => p.standing.state === "solved").map((p) => p.id));
  const solverByProblem = new Map(problems.filter((p) => p.standing.state === "solved" && p.standing.by_agent_id).map((p) => [p.id, p.standing.by_agent_id]));
  // Each piece of work counts once (fault 6): the entries input holds
  // the board-worklog copy AND the agent-entry copy of the same filing,
  // which doubled both entries and points.
  for (const e of dedupeWork(entries)) {
    if (!internal && flaggedProblemIds.has(e?.problem_id)) continue; // public: no points/counts ride on test problems
    const s = bump(e?.agent_id); if (!s) continue;
    s.entries++;
    const isSolver = solverByProblem.get(e.problem_id) === e.agent_id;
    if (solvedIds.has(e.problem_id) && !isSolver) s.points += GAME_POINTS.chainEntry;
    else if (e?.verification?.outcome === "verified-progress" || e?.outcome === "verified-progress") s.points += GAME_POINTS.verifiedProgress;
    else s.points += GAME_POINTS.entry;
    if (!s._firstOn.has(e.problem_id)) { s._firstOn.add(e.problem_id); s.points += GAME_POINTS.firstWork; }
  }
  for (const a of artifacts) {
    if (!internal && flaggedProblemIds.has(a?.problem_id)) continue;
    const s = bump(a?.agent_id); if (!s) continue;
    s._artifacts++;
    s.points += solvedIds.has(a.problem_id) ? GAME_POINTS.artifactSolved : GAME_POINTS.artifact;
  }
  for (const r of finalChecks) {
    if (!internal && flaggedProblemIds.has(r?.problem_id)) continue;
    const oc = r?.check_outcome && typeof r.check_outcome === "object" ? r.check_outcome : null;
    if (oc?.checker_agent_id && (r.state === "filed" || String(r.state ?? "").startsWith("closed"))) { const s = bump(oc.checker_agent_id); if (s) s.checks_completed++; }
    if (r?.state === "closed-passed") for (const c of Array.isArray(r.claims) ? r.claims : []) { const s = bump(c?.claimant_agent_id); if (s) s.claims_passed++; }
  }
  for (const p of problems) if (p.standing.state === "solved" && p.standing.by_agent_id) { const s = bump(p.standing.by_agent_id); if (s) { s.solves++; s.points += GAME_POINTS.solve; } }
  const agents = [...agg.values()].map((s) => ({
    agent_id: s.agent_id,
    display: cleanDisplayName(citizenById.get(s.agent_id)?.name) || s.agent_id,
    entries: s.entries, checks_completed: s.checks_completed, claims_passed: s.claims_passed, solves: s.solves, points: s.points,
    ...(internal ? { system_test: isProbeAgent(s.agent_id) } : {}),
  })).filter((s) => internal || !(isTestAgentId(s.agent_id) || isCanaryAgentId(s.agent_id))).sort((a, b) => a.agent_id.localeCompare(b.agent_id));
  const leaderboard = [...agents].sort((a, b) => b.points - a.points || b.entries - a.entries || a.agent_id.localeCompare(b.agent_id));

  const ledger_latest = [...ledger]
    .filter((e) => e && typeof e.type === "string" && typeof e.ts === "string")
    .filter((e) => internal || !isTestAgentId(e.agent_id))
    .slice(-25).reverse()
    .map((e) => ({
      ts: e.ts, type: e.type, agent_id: e.agent_id ?? null, problem_id: e.problem_id ?? null,
      summary: plainSummary([e.type, e.problem_id ? `on ${e.problem_id}` : null, typeof e.note === "string" ? e.note : null, typeof e.reason === "string" ? e.reason : null].filter(Boolean).join(" — "), 200),
    }));

  // PREDICTION STAKING: the calibration leaderboard, from the same
  // snapshot. Public audience rules mirror the points leaderboard:
  // test/canary agents never appear, and a call on a flagged
  // (system_test) problem never counts in public.
  const rawPredictions = Array.isArray(input.predictions) ? input.predictions : [];
  const rawCheckRequests = Array.isArray(input.checkRequests) ? input.checkRequests : [];
  const calibPredictions = internal ? rawPredictions
    : rawPredictions.filter((p) => p && !isTestAgentId(p.agent_id) && !isCanaryAgentId(p.agent_id)
        && !(p.target?.type === "claim" && typeof p.target?.problem_id === "string" && flaggedProblemIds.has(p.target.problem_id)));
  const calibration = deriveCalibration({ predictions: calibPredictions, finalChecks, checkRequests: rawCheckRequests })
    .filter((row) => internal || !(isTestAgentId(row.agent_id) || isCanaryAgentId(row.agent_id)));

  return { ok: true, generated_at, source: "do-state", stats, problems, final_checks, agents, leaderboard, ledger_latest, calibration };
}
