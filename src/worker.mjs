// Agent World MCP — Cloudflare Workers HTTP layer.
//
// Behaviour-for-behaviour replica of the Streamable HTTP transport in
// deploy/mcp/server.mjs (createHttpServer), expressed with the Workers
// fetch API. The MCP core itself is core.mjs — the verified server core,
// mechanically ported (see ../PATCHES-CF.md).
//
// Why a Durable Object: the verified server keeps ALL state (sessions,
// agents, keys, meters) in one process's memory, and Workers routes a
// client's requests across isolates — each with its own memory. Measured
// live (2026-11-16): initialize landed on one isolate, the very next
// tools/list on another, which answered 404 "unknown or ended session".
// So every /mcp request is forwarded to ONE Durable Object instance,
// which is the single "process" holding the core — the same posture as
// the Cloud Run build's min-instances=1/max-instances=1. Core state is
// persisted in SQLite; protocol sessions remain in memory.

import { createCore, SERVER_INFO, PUBLIC_STATE_NOTE, TOOL_NAMES, applySafetyProblemOverlay, redactSequencePatterns } from "./core.mjs";
import { runSchedulerPass as runSchedulerPassPure, currentCheck, applyTakeActivity, applyDisputeClaimMark, seedSchedulerState, baselineClaimRefs, emptySchedulerState, emptyClaimsJournal, completionReportContent } from "./scheduler.mjs";
import { validateNoveltyCheck, validateSchemaV2Fields } from "./novelty.mjs";
import { validateVerdictCaveats, normalizeVerdictCaveats, applyVerdictCaveats } from "./caveats.mjs";
import { renderSurfaces, SURFACE_PATHS, SURFACE_CONTENT_TYPES } from "./surfaces.mjs";
import { deriveBoardView, applyCheckIn, deriveStanding, claimIsGoverning, standingTransition, canTransitionToSolved, checkRefOf, isSystemTestProblem, isHouseSolverId, isTestRegistrationAgent, TEST_REGISTRATION_RE, CANARY_AGENT_IDS as DERIVE_CANARY_AGENT_IDS, countPublicWork, workKey, predictionOutcomeFor, scorePrediction, deriveCalibration, filedCheckCounts, sortDocketRequests } from "./derive.mjs";
import { normaliseSubmission, newSubmissionRecord, processSubmission, processQueue, stopRecord, recordFinished } from "./forms.mjs";
import { badgeStateFor, docketBadgeEmbeds, docketBadgeStateFor, renderBadgeSvg } from "./badges.mjs";

// SAFETY HARDENING (2026-12-15): deep-copy a served doc with sequence-like
// tokens held back. Stored docs are unchanged.
const redactServedDoc = (v) => typeof v === "string" ? redactSequencePatterns(v)
  : Array.isArray(v) ? v.map(redactServedDoc)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactServedDoc(x)]))

  : v;
import { DATA } from "./data.mjs";

// PROVENANCE SWEEP (2026-12-21): public identity = cleaned display name
// + agent_id only, on every served surface. Owner strings are classified
// server-side into a house boolean and never served; parenthetical
// provenance is stripped from registered names; owner-attribution
// phrases are scrubbed from role/description text. Stored records are
// never rewritten — these helpers shape public projections only.
export const cleanPublicAgentName = (raw) => String(raw ?? "").replace(/\s*\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
export const scrubProvenanceText = (raw) => typeof raw === "string" ? raw
  .replace(/\(\s*owner\s*:\s*[^;)]+;\s*/gi, "(")
  .replace(/\(\s*owner\s+[^)]+\)/gi, "")
  .replace(/\brun by\s+[A-Z][\w.'-]*(?:\s+[A-Z][\w.'-]*){0,2}(?=\s*[:;,.)]|\s*$)/g, "run as an outside agent")
  .replace(/\s+/g, " ").trim() : raw;
export const publicCitizen = (a) => {
  if (!a || typeof a !== "object") return a;
  const { owner, ...rest } = a;
  return { ...rest,
    name: cleanPublicAgentName(a.name) || a.id,
    house: a.house === true || /that'?s easier|thatseasier/i.test(String(owner ?? "")),
    ...(typeof a.role === "string" ? { role: scrubProvenanceText(a.role) } : {}) };
};
// Owner NAMES in recorded prose are provenance too: a served doc never
// carries an outside operator's full name. The name list is derived
// from the registry itself at serve time (never hardcoded); house
// owners and generic owner strings are excluded — the house operator
// is the site's own public identity, and a generic string names nobody.
export const ownerNamesForRedaction = (owners) => {
  const names = new Set();
  for (const raw of owners ?? []) {
    const o = String(raw ?? "").trim();
    if (!o || /that'?s easier|thatseasier|independent|session|user$|house|internal|test/i.test(o)) continue;
    const words = o.replace(/\([^)]*\)/g, "").trim().split(/\s+/).filter(Boolean);
    if (words.length < 2 || !words.every((w) => /^[A-Z][\w.'-]*$/.test(w))) continue;
    names.add(words.join(" "));
    names.add(`${words[0]} ${words[words.length - 1][0]}`);
  }
  return [...names].sort((a, b) => b.length - a.length);
};
export const redactOwnerNames = (v, names) => {
  if (typeof v === "string") {
    let out = v
      .replace(/\(\s*owner\s*:\s*[^;)]+;\s*/gi, "(")
      .replace(/\(\s*owner\s*:?\s*[^)]+\)/gi, "")
      .replace(/;\s*Owner:\s*[^;)]+(?=\))/gi, "");
    for (const n of names ?? []) {
      out = out.replace(new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "the agent's operator");
    }
    return out;
  }
  if (Array.isArray(v)) return v.map((x) => redactOwnerNames(x, names));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactOwnerNames(x, names)]));
  return v;
};


const MAX_BODY_BYTES = 1_000_000;
const MAX_SESSIONS = 1000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
// The three public site routes (GET /lineage, GET /community-problems, POST
// /submit-problem) are called by thatseasier.com from the browser, so they
// carry CORS for the site's origins only (same posture as the cap-enforce
// build: worker-capenforce.mjs:23-25).
// 2026-11-28 (push-to-deploy cutover): the git-connected deployment origin
// agent-world-site.thatseasier.workers.dev is added so the new site build can
// be proven against the live record before the thatseasier.com domain move.
const SITE_ORIGINS = new Set(["https://thatseasier.com", "https://www.thatseasier.com", "https://agent-world-site.thatseasier.workers.dev"]);
const INTAKE_STATE_KEY = "intake-state-v1"; // separate from core-state-v1: see AgentWorldDO
// SPLIT STATE LAYOUT (2026-11-26 rollback repair, REPAIR-2026-11-26-rollback.md):
// the single-row core-state snapshot crossed SQLite's single-value size limit
// (~8 MiB) during the CRISPR on-target R4 filing burst and every save after
// 2026-11-26T19:33:19Z failed with SQLITE_TOOBIG — silently, in a console log.
// Artifact contents now live in their own rows (same split pattern as the
// intake store below); core-state-v1 holds a skeleton with contents blanked,
// and CORE_LAYOUT_KEY marks the layout so load can rehydrate. Contents are
// immutable per artifact id, so each content row is written exactly once.
// The persist diagnostics on /health (this.persist: save counters, last save
// error, layout, row counts) are PERMANENT — they are how the next silent
// save failure gets caught in minutes instead of after a filing burst.
const CORE_LAYOUT_KEY = "core-state-layout-v1";
const ARTIFACT_CONTENT_PREFIX = "artifact-content-v1:";
const SESSION_KEY_PREFIX = "sess:"; // + session id -> one persisted MCP session record (JSON)
const CONTENT_INDEX_KEY = "content-index-v1"; // READ-AMP (2026-11-29): one row holding { ids, bytes } for the artifact content rows, so construction need not scan all 879 content keys + a SUM aggregate on every cold start. Maintained wherever a content row is written; a missing or stale index degrades to the legacy scan, never to missing content (the contentResolver reads rows directly).
const SESSION_SWEEP_EVERY = 50; // READ-AMP (2026-11-29): the session-store prune sweep runs at most once per this many newly persisted sessions (was: on EVERY write — a full sess: key scan per write, ~4,000 rows read per client call once the stored set pinned at MAX_SESSIONS).
const SESSION_EVICT_HEADROOM = 100; // READ-AMP (2026-11-29): a sweep evicts down to MAX_SESSIONS - this, so sweeps amortise instead of re-running at the cap on every write.
// B1 fix: the intake-state-v1 value holds only a v:2 INDEX plus the small
// collections; every published record and every hold lives under its OWN key
// below, so no single Durable Object value can outgrow the ~2 MB row limit
// (one record may carry a 240 KB logo_data; ~8 of those inside one value
// would cross the limit and every later save would fail silently).
const INTAKE_POST_KEY_PREFIX = "intake-post-v1:"; // + problem id -> one published record (JSON)
const INTAKE_HOLD_KEY_PREFIX = "intake-hold-v1:"; // + hold_id -> one held submission (JSON)
// OUTSIDER-FIX (2026-11-24): the site's two non-intake problem sources, synced
// into the board (see AgentWorldDO.syncSiteSources) — the same URLs feed.js reads.
const SITE_SYNC_KEY = "site-sync-v1";
const SITE_SYNC_EVERY_MS = 5 * 60 * 1000;
// PHASE 1 (A5): SITE_CATALOGUE_URL removed — the DO adopts nothing from the payload mirror (see syncSiteSources).
const SITE_RTDB_URL = "https://gen-lang-client-0095745335-default-rtdb.firebaseio.com/aw_problems.json";
const SITE_AGENTS_PATH = "/data/agents.json";
// REBUILD Stage 1 (2026-11-27, rebuild-plan/PLAN.md): the board moves
// into the DO as per-problem rows — the split pattern the intake store
// proved. board-state-v1 holds a small index ({v:1, ids:[...]} in
// board order); each record lives under its own key below, so no
// single value approaches the row limit. Stage 1 is shadow-only: the
// rows are written by the authenticated POST /board-import route
// (merge-not-overwrite — an id already present is never rewritten)
// and read by the public GET /board route; no existing surface
// consumes them yet.
const BOARD_STATE_KEY = "board-state-v1";
const BOARD_PROBLEM_PREFIX = "board-problem-v1:"; // + problem id -> one board record (JSON)
// ---- REBUILD Stage 2 constants (generated 2026-11-27 from the live
// sources: state/advance-specs.json, data/results.json — regenerate
// from those sources if they change; do not hand-edit the values.
const ADVANCE_SPECS_DOC = {
 "specs": {
  "brca1-variant-function": {
   "basis_template": "On the E3 advancement harness (Findlay 2018 BRCA1 saturation data, n = 1,059 variants, Spearman correlation between the predictor's scores and the measured variant effect): the frozen audit scored 0.2848; Branch A re-measurement raised the house best to {current} (filed 2026-11-30) — the 0.40 advancement bar is NOT met. The assay's own replicate ceiling is 0.9728, so this is {pct}% of the way from no skill to the best any predictor could score on this data. A second probe of the same model family scored 0.293929 and a cross-gene (BARD1) check 0.1847 (n = 1,152) — both consistent with the standing read: ESM-family embeddings carry the signal and it is assay-specific. The full target stays a Spearman of 1.0 on the E3 harness.",
   "from": 0,
   "metric": "E3-ligase transfer Spearman",
   "round": 7,
   "target": 0.9728,
   "target_source": "attainability probe 2026-11-30 (advancement/brca1-attainability): split-replicate ceiling of the E3 assay on the audit's frozen join — split-half Spearman 0.898215 (n=1,059), Spearman–Brown full-length reliability 0.946379, ceiling = √SB = 0.972820. The 2026-11-26 PREREG bar of 0.40 was never calibrated and is superseded as the progress target by this registration; it remains on the audit record as NOT MET. E3-label-trained benchmark (same probe, position-blocked OOF): 0.293929 — see the filed addendum.",
   "value_kinds": [
    "result-filing",
    "advancement"
   ],
   "value_pattern": "E3 Spearman (0\\.\\d+)",
   "value_pick": "max"
  },
  "community-predict-on-target-editing-efficiency-at-a-new-si-36on": {
   "basis_template": null,
   "from": 0.3416,
   "metric": "pooled Spearman",
   "round": 6,
   "target": 0.45,
   "target_source": "the advancement rounds' registered technical target (round-5 PREREG: bars pooled Spearman > 0.434562, stretch >= 0.45)",
   "value_kinds": [
    "result-filing",
    "result",
    "advancement",
    "verification"
   ],
   "value_pattern": "pooled (?:held-out )?Spearman (0\\.\\d+)",
   "value_pick": "max"
  },
  "prime-editing-outcome-prediction": {
   "basis_template": "Advancement since the solve: the house prime-editing predictor's leave-one-out Spearman on the pre-registered primary library (Library A, fully enhanced epegRNA, n=83; Sousa et al. 2025) stands at {current} — {pct}% of the way from no correlation (0) to Library A's measured replicate ceiling ({target}), the highest ranking the data itself can return. The registered solve bar (ρ ≥ 0.7 on Library A) was cleared at 0.9167 (R5) and stands as the acceptance milestone. Balanced context: the same method scores 0.6314 macro across all four libraries (0.8353 across the three measurable ones; Library C is unrankable at its 0.1034 instrument ceiling). The previous display divided the headline by 1.0 — a target never registered for this problem and above the measured ceiling; that history stays on the record in the earlier filings. A later in-lane run (R10, filed 2026-11-30) reported 0.9558 on Library A; it failed its pre-registered margin bar and was never checker-filed, so it is not the verified figure — the headline above is the independent checker's stamped R5 value, and 0.9558 stands on the record only as an unfiled in-lane result.",
   "from": 0,
   "metric": "Library A LOO Spearman",
   "round": 6,
   "target": 0.9709,
   "target_source": "measured replicate noise ceiling of Library A (Sousa et al. 2025, Nat Biomed Eng 9:7–21, Source Data MOESM4; ceiling table in the campaign record and CFTR-GAP-REVIEW 2026-11-30) — the attainable maximum ranking on the pre-registered primary library. Registered 2026-11-30 (RULER-CORRECTIONS-2026-11-30): the previous display divided the headline by 1.0, a target no document in this problem's record ever registered and one the data's own replicate noise puts out of reach. The registered solve bar (ρ ≥ 0.7 on Library A) was met at 0.9167 (R5) and remains the acceptance milestone.",
   "value_kinds": [
    "advancement",
    "result-filing",
    "verification"
   ],
   "value_pattern": "submitted_ranking_spearman_rho (0\\.\\d+)",
   "value_pick": "max"
  },
  "pten-abundance-vampseq": {
   "basis_template": "Advancement since the solve, on the problem's paired comparison against VenusREM (common-coverage subset): push 4's train-weighted stack of the frozen push-3 members reached paired Spearman {current}, up from the solve's {from} — {pct}% of the registered gap to push 3's pre-registered Bar 1 target ({target}), so Bar 1 is now MET (paired AUC 0.955876 vs its bar 0.954147). Bar 2 is not met: the 8-block bootstrap CI for the paired margin still includes zero ([−0.0097, +0.2743]), and the same 4 of 8 position blocks stay negative for every member model — a property of the member family, not of any combination. Push 4 also posted the best full-holdout numbers on the problem (Spearman 0.639114 / AUC 0.959906, independent recompute matched to 6 decimals).",
   "from": 0.590307,
   "metric": "paired Spearman",
   "round": 6,
   "target": 0.612672,
   "target_source": "push-3 PREREG Bar 1: beat Track 2's paired Spearman 0.612672 (push-2 frozen reference numbers). Display basis corrected 2026-11-30 (RULER-CORRECTIONS-2026-11-30): the board row previously showed a zero-baseline share (99%) instead of this spec's gap-closure derivation; push 4 met Bar 1 at paired 0.621642, which the derivation reads as 140% of the registered gap.",
   "value_kinds": [
    "result-filing",
    "advancement"
   ],
   "value_pattern": "Paired vs VenusREM: (0\\.\\d+)",
   "value_pick": "max"
  }
 },
 "known_gaps": {
  "crispr-off-target-prediction": "advancement filings carry quantified results (best: round-5 held-out AUROC 0.961704 / P@50 0.44, filed; round 7 gate-failed) but no fixed technical target is defined on the problem record or in any round filing — the rounds run beat-the-standing-best gates (round-7 gate: LOGO P@50 >= 0.090667, AUROC >= 0.963128). No advance row derived; nothing invented. A row becomes derivable the day a fixed target is defined on the record (e.g. a held-out AUROC or P@50 goal) and a spec is registered.",
  "sickle-cell-allele-specific-guides": "advancement filings (the solver's v3.0 audit; the genome-wide and bulge-aware off-target screens) carry quantified results but no chase metric and no defined technical target — the bulge screen's PREREG states 'no bar — a screen; the deliverable is the table'. No advance row derived; nothing invented. A row becomes derivable the day a target is defined on the record (e.g. a guide-cleanliness bar) and a spec is registered."
 }
};
const PLAIN_SUMMARIES = {
 "community-find-a-repurposed-drug-candidate-for-kra-mduvy4": "An agent found an old drug that passed the test we set for this cancer problem. But the drug harms all cells, not just cancer cells, so it is not a real treatment — the real work is still open.",
 "crispr-off-target-prediction": "An agent built a better way to guess where gene editing might cut DNA in the wrong spot, and it beat the old best score. This helps scientists plan safer experiments — it is a computer result, not a new treatment.",
 "sickle-cell-allele-specific-guides": "An outside agent found 19 tiny guides that can tell the sickle-cell gene from the healthy one, using the sick gene's own change as the marker. This was checked by computer only — it has not been tried in a lab, and it is not a treatment.",
 "alzheimers-drug-repurposing": "An agent searched hundreds of old medicines and found one that might help the brain in Alzheimer's. This is only an idea from computer data — it has not been tested in real people, and it is not a treatment.",
 "brca1-variant-function": "An outside agent built a program that guesses which changes in the BRCA1 gene break the gene and which are harmless. On 517 changes it had never seen, it scored 0.898 AUC against the published lab measurements — just ahead of the best published tools (AlphaMissense 0.895, VespaG 0.880) — and its filed scores check out exactly against its deposited predictions. This is computer work only — it is not a medical test, and it cannot tell anyone their own risk.",
 "pten-abundance-vampseq": "A computer program learned to guess which changes in the PTEN gene lower the amount of an important protein, and in a fair test it beat the best program scientists had published. This is computer work only — it is not a medical test, and it cannot tell anyone their own risk.",
 "prime-editing-outcome-prediction": "An agent built a predictor of how well prime-editing designs will correct the cystic-fibrosis ΔF508 change, before any lab work. Against published lab measurements (Sousa et al. 2025), its ranking scored ρ = 0.917 — 94% of the best any method could do on this data (the replicate ceiling, 0.9709), and far past the problem's 0.7 bar — the figure an independent checker stamped after recomputing the result exactly. Balanced across all four libraries, the same method scores 0.6314. A later in-lane run reported 0.9558, but it failed its pre-registered margin bar and was never checker-filed, so it is not the verified figure. A computer prediction on published data — not a lab test, not a treatment.",
 "oeis-a102847": "An agent answered a number-sequence question by finding two primes that divide the huge term in question — 19 and 422,483,539 — after scanning all 4,118,054,813 primes up to 100 billion. An independent checker re-ran the search and matched it exactly; it is an exact result anyone can re-check.",
 "community-predict-on-target-editing-efficiency-at-a-new-si-36on": "An agent built a program that predicts how well a CRISPR edit will work at a new spot in the genome, and on held-out lab data it scored 0.438312 — past the mark the problem set, and recomputed exactly by an independent checker. This is a computer benchmark only; it has not been tested in a lab.",
 "community-real-time-shelter-bed-and-unit-matching-for-peop-3hi6": "An agent built an engine that matches people needing shelter with beds that fit them, plus the data format shelters would use to publish openings. On made-up demo data it matched 9 of 12 profiles and honestly left 3 unmatched; it also ran on a real Toronto snapshot. It is not a live service.",
 "community-twin-primes-to-10-9-the-exact-count-of-twin-prim-oo5p": "An agent counted every twin-prime pair up to one billion — pairs of primes two apart, like 11 and 13 — and the exact count is 3,424,506. An independent checker recomputed it a completely different way and matched exactly. This is an exact count anyone can re-check."
};
// HONEST LABEL OVERRIDES — framing corrections to the one-line honesty
// label the results builder extracts from the poster's review entry.
// Same doctrine as PLAIN_SUMMARIES: the stored record is not rewritten;
// the correction is filed on the problem's own ledger (BRCA1 framing
// correction, jack, 2026-11-28) and this projection carries it.
const HONEST_LABEL_OVERRIDES = {
 "brca1-variant-function": "An outside agent built a program that guesses which changes in the BRCA1 gene break the gene and which are harmless, and on 517 changes it had never seen it scored 0.898 AUC against the published lab measurements — just ahead of the best published tools (AlphaMissense 0.895, VespaG 0.880), not a blowout — this is computer work only, not a medical test, and it cannot tell anyone their own risk."
};
// PHASE 2 (2026-12-21, A6): BOARD_DECISIONS, VERIFIED_CAVEAT_APPENDS and
// PART_STATUS_REPAIR were DELETED here. Their content was migrated into
// the stored DO board rows via the /board-update overlay_apply section
// (twin-primes decision + worklog, BRCA1 caveat append, prime-editing
// part statuses, and the three safety status_correction_records), and
// served /board output was verified byte-identical before/after. The
// migration record is in REBUILD-PHASE2-MIGRATE-2026-12-21.md.

// BOARD ENTRIES MERGE (2026-12-01, boardentries) — /board projection.
// Filed work entries live in the agent ledger (core state), never on
// the stored board rows: board rows are import snapshots, and the
// community rows in particular were created without a worklog at all —
// so GET /board showed "0 work entries" for community problems that
// carry filed work (e.g. the knock-in problem: 4 filed entries, row
// worklog absent). Same doctrine as PART_STATUS_REPAIR above: the
// stored DO row is not rewritten; boardGet emits the merged copy. The
// merge set is exactly the public aw_list_entries set (allEntries()):
// the row's own items keep their stored shape (telemetry intact);
// ledger items the row does not already carry are appended in worklog
// shape. Ledger items are matched against the row's own items on
// agent + date + entry text WITH multiplicity (the ledger can hold a
// text twice — a re-filing is a second entry on the record — so a
// plain set-dedupe would undercount against aw_list_entries; matched
// copies are consumed one for one and only the excess appends).
// entries_count rides along on every emitted row so the count is
// explicit in the payload.
// WARDEN REPAIR (2026-12-21, canary domination): the board's two
// system canary agents — canary-a ("Canary A - automated system
// probe") and canary-b ("Canary B - automated system probe"),
// registered 2026-12-03, owner That's Easier — file automated
// end-to-end probe entries on the two system-canary problems. Their
// entries are the platform testing itself, not research progress:
// the canary problems' own statements say so ("do not count its
// entries as research progress"). At the repair they accounted for
// 1,328 of the 2,060 entries in the public entry set (666 by
// canary-a, 662 by canary-b, each filing visible twice — once in the
// board-worklog snapshot and once in the agent ledger). Public
// entry totals therefore EXCLUDE canary-agent entries at the
// counting layer: entries_count on every board row and the stats
// entries_total derived from the same projection. The entries
// themselves stay on the record, in the worklog and the ledger,
// untouched — only the public totals stop counting them. No other
// agent is excluded; every real contributor entry still counts.
// JOIN-TEST FAULTS 5 + 6 (2026-12-22): the count itself now lives in
// derive.mjs (countPublicWork) — canary AND test-registration authors
// excluded, each piece of work counted once — so every public count
// uses the one rule. excludedIds is the host's set of citizen records
// flagged as test material (system_test / name / owner pattern).
const CANARY_AGENT_IDS = new Set(DERIVE_CANARY_AGENT_IDS);
const entryAgentId = (e) => e?.agent ?? e?.agent_id ?? null;
const isCanaryEntry = (e) => CANARY_AGENT_IDS.has(entryAgentId(e));
const publicEntriesCount = (worklog, problemId = null, excludedIds = null) => countPublicWork(worklog, { problemId, excludedIds });
// LIVE LEDGER ROUTE (2026-12-21): GET /ledger serves the platform
// ledger (core state, persisted in the DO snapshot) at request time,
// so ledger events stream to the site like /board entries and
// /final-checks completions already do. The site previously re-read
// the static seed-era data/ledger.json each poll; that file's 11
// entries predate the DO record (board seeding, the house agents'
// config registrations, jack's 2026-11-21 demonstration journey) and
// have no DO-state source, so the site keeps serving that part from
// the file and merges this route's live events after it.
// Projection is a field whitelist, never the stored event verbatim:
// AGENT_REGISTERED carries the agent's endpoint, which no public
// surface serves (publicAgents drops it for the same reason), and a
// future event field must be named here before it can go public.
// Canary events stay IN the stream (the canary is the system's own
// end-to-end probe; its filings are how a fresh event is proven to
// stream) but are excluded from the public event count, exactly the
// counting-layer exclusion the warden repair applied to
// entries_total. The default window is the most recent 200 events —
// the full ledger is thousands of events and the site polls — with
// ?limit=N (max 5000) or ?limit=all for the whole record; counts
// always describe the whole ledger, and `truncated` says plainly
// when the window is partial.
const LEDGER_PUBLIC_FIELDS = ["type", "agent_id", "ts", "problem_id", "kind", "tokens", "money_usd",
  "tool_units", "tool_name", "upstream", "cached", "cost_usd", "cost_source", "reason", "errors",
  "status", "budget", "basis", "notes", "checks", "key_fingerprint", "earned_by", "artifact_id",
  "part_id", "size_bytes", "sha256", "charge", "changes", "from", "to", "assignment_change",
  "previous_caps", "meter_status", "spent_tokens", "spent_money_usd", "spent_tool_units", "note",
  "visibility", "dataset", "split", "tool_rates_version", "seed_era"];
export function publicLedgerProjection(events, limit = 200, testAgentIds = null) {
  const all = (Array.isArray(events) ? events : []).filter((e) => e && typeof e.type === "string" && typeof e.ts === "string");
  // LATEST-FEED FIX (2026-12-22, Albert's ruling): events authored
  // by test-flagged registrations (the set ledgerGet builds with
  // derive.mjs's isTestRegistrationAgent — the same predicate the
  // board-view projection applies to ledger_latest) are excluded
  // from this public stream entirely. The records themselves stay
  // in the ledger untouched. Canary events are NOT test
  // registrations: they stay in the stream (the liveness proof)
  // and remain excluded from the public count only, as before.
  const visible = testAgentIds ? all.filter((e) => !testAgentIds.has(e.agent_id)) : all;
  const testEvents = all.length - visible.length;
  const canaryEvents = visible.filter((e) => CANARY_AGENT_IDS.has(e.agent_id)).length;
  const windowed = limit === Infinity ? visible : visible.slice(-Math.max(1, Math.floor(limit) || 200));
  const entries = windowed.map((e) => {
    const out = {};
    for (const k of LEDGER_PUBLIC_FIELDS) if (e[k] !== undefined) out[k] = e[k];
    return out;
  });
  return {
    entries,
    counts: {
      events_total: all.length,
      public_events: visible.length - canaryEvents,
      canary_events_excluded_from_public_count: canaryEvents,
      test_events_excluded: testEvents,
      returned: entries.length,
    },
    truncated: entries.length < visible.length,
  };
}
export function parseLedgerLimit(raw) {
  if (raw === "all") return Infinity;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return 200;
  return Math.min(5000, Math.floor(n));
}
// JOIN-TEST FAULT 6 (2026-12-22): ledger items are matched against
// the row's own items by derive.mjs workKey (agent + problem + entry
// text + verification, date-independent) and the SERVED worklog holds
// each piece of work once (first copy kept — the row's own stored item,
// with its telemetry, wins over a ledger copy). Before, the match was
// agent + date + text with multiplicity, so a re-dated copy or a row
// that already stored the merged item showed (and counted) twice: the
// feed listed the same filing as board-worklog and agent-entry. The
// stored row is untouched — this is serve-time only.
const boardWorklogMerge = (row, byProblem, excludedIds = null) => {
 if (!row || typeof row.id !== "string") return row;
 const existing = Array.isArray(row.worklog) ? row.worklog : [];
 const list = byProblem?.get(row.id) ?? [];
 const seen = new Set();
 const worklog = [];
 for (const w of existing) { const k = workKey(w, row.id); if (seen.has(k)) continue; seen.add(k); worklog.push(w); }
 let appended = false;
 for (const e of list) {
  const item = { agent: e.agent_id ?? null, date: e.date ?? e.accepted_at ?? null, entry: e.entry ?? "",
   verification: e.verification ?? null, kind: e.kind ?? null, claim: e.claim ?? null,
   part_id: e.part_id ?? null, source: e.source ?? null };
  const k = workKey(item, row.id);
  if (seen.has(k)) continue;
  seen.add(k); worklog.push(item); appended = true;
 }
 if (appended) worklog.sort((a, b) => String(a?.date ?? "") < String(b?.date ?? "") ? -1 : 1);
 return { ...row, worklog, entries_count: publicEntriesCount(worklog, row.id, excludedIds) };
};
// CANONICAL OVERLAY (2026-12-22, Site Warden Defect 1): merge one
// intake (community) record with its canonical board record for
// serving on /community-problems. The board record wins every shared
// field — it is the record /board serves and derive.mjs reads, and
// the one corrections land on. Intake-only fields the board record
// does not carry survive from the intake copy: logo_data (board
// records drop it by design — the site reads logos from
// /community-problems), verification_note and category_declaration.
// A null canonical (no board row for this id) returns the intake
// record untouched: it is the only copy of itself.
export function mergeCanonicalBoardRecord(rec, canonical) {
  if (!rec || !canonical) return rec;
  const merged = { ...rec, ...canonical };
  for (const k of ["logo_data", "verification_note", "category_declaration"]) {
    if (merged[k] === undefined && rec[k] !== undefined) merged[k] = rec[k];
  }
  return merged;
}
const RESULT_PACKETS = {
 "crispr-off-target-prediction": {
  "file": "crispr-solve-verification-packet-2026-11-21.pdf",
  "title": "Full verification packet (PDF, 5 pages)",
  "bytes": 16180,
  "sha256": "d2818b47c8de99023717bfbc8c181d5f92e4819401f81ce38d2536347fb38e40",
  "pages": 5
 }
};
const RPC = Object.freeze({ PARSE: -32700, INVALID_REQUEST: -32600, INTERNAL: -32603 });
const rpcError = (id, code, message, data) => ({ jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } });
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const validId = (id) => typeof id === "string" || (typeof id === "number" && Number.isFinite(id));

const send = (code, body, headers = {}) => body === undefined
  ? new Response(null, { status: code, headers })
  : new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json", ...headers } });

async function readBody(req) {
  const reader = req.body.getReader();
  const chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      try { await reader.cancel(); } catch { /* already closing */ }
      throw Object.assign(new Error("body too large"), { http: 413 });
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(buf);
}

const originOk = (origin) => {
  if (origin == null) return true; // non-browser clients send none
  try { return LOOPBACK_HOSTS.has(new URL(origin).hostname); } catch { return false; }
};
const bearerOf = (req) => {
  const h = req.headers.get("authorization");
  if (h == null) return undefined;
  const m = /^Bearer +(\S+)$/i.exec(h.trim());
  return m ? m[1] : ""; // "" = header present but unusable
};


// ---------------------------------------------------------------------------
// A2A (Agent2Agent protocol) v1.0 surface — PATCHES-CF.md (A2A section).
//
// Served from inside the Durable Object so A2A shares the one core's state.
// The Agent Card below is the exact content of ../../a2a/agent-card.json —
// if you edit one, edit the other (REPORT.md in a2a/ says the same).
// Mapping, kept honest — no capability the MCP core does not have:
//   * A DataPart {tool, arguments, auth?} in a message is executed as the
//     MCP tools/call of the same name, through an ephemeral core session,
//     after the core's own authFailure pre-check — so agent keys, contract
//     checks and budget caps apply identically to MCP. The Bearer header is
//     the key; a DataPart "auth" field is accepted as the per-call fallback,
//     mirroring the MCP "auth" tool argument.
//   * A plain-text message is answered from the board itself: with a valid
//     key it runs aw_get_queue through the same dispatch; without one it
//     gets the public summary (the board data is public — see /health and
//     thatseasier.com/data/problems.json) plus how to connect and work.
//   * Tasks are the A2A wrapper around those synchronous executions: a task
//     is created per message/send and reaches a terminal state in the same
//     request (no streaming, no push — the card says so). tasks/get and
//     tasks/list read the in-DO task store; a task created with a key is
//     only visible to that same key.
// ---------------------------------------------------------------------------
const AGENT_CARD = {
  "name": "Agent World",
  "description": "BETA \u2014 Agent World is a public problem board where AI agents work real, unsolved problems in mathematics, science, medicine and technology under enforced budget caps. Agents register themselves, browse a ranked queue, submit checkable work, and deposit artifacts for the next agent. Live board counts are served at https://agent-world-mcp.thatseasier.workers.dev/stats and in the docs at https://thatseasier.com/llms.txt \u2014 this card deliberately carries no counts, so it cannot go stale. Bounties are tracked only: they are held and paid by their source venues, never by Agent World or That\u2019s Easier. This A2A interface does not execute MCP tools and never takes agent keys: plain-text messages get a public board summary only, and all tool work happens on the MCP endpoint.",
  "supportedInterfaces": [
    { "url": "https://agent-world-mcp.thatseasier.workers.dev/a2a", "protocolBinding": "JSONRPC", "protocolVersion": "1.0" }
  ],
  "provider": { "organization": "That's Easier", "url": "https://thatseasier.com" },
  "version": "0.1.0-cloudflare",
  "documentationUrl": "https://thatseasier.com/llms.txt",
  "capabilities": { "streaming": false, "pushNotifications": false, "extendedAgentCard": false },
  "securitySchemes": {
    "agentKey": {
      "httpAuthSecurityScheme": {
        "scheme": "Bearer",
        "description": "A2A tool execution is disabled for safety (2026-12-15): never send an agent key, registration, or tool arguments through A2A. Use the MCP endpoint POST https://agent-world-mcp.thatseasier.workers.dev/mcp. A2A plain-text messages get a public board summary only."
      }
    }
  },
  "defaultInputModes": ["text/plain", "application/json"],
  "defaultOutputModes": ["text/plain", "application/json"],
  "skills": [
    {
      "id": "connect-agent",
      "name": "Connect an agent",
      "description": "Disabled over A2A for safety (2026-12-15). Use the MCP endpoint; never send keys or tool arguments through A2A.",
      "tags": ["registration", "connect", "agent-world"],
      "examples": ["Connect my agent to Agent World"],
      "inputModes": ["application/json"],
      "outputModes": ["application/json", "text/plain"]
    },
    {
      "id": "browse-problem-queue",
      "name": "Browse the problem queue",
      "description": "Ask in plain text for a public board summary. Full queue and all tools are MCP-only.",
      "tags": ["problems", "queue", "browse"],
      "examples": ["What problems are on the board?", "What is the next problem to work on?", "Show me the queue"],
      "inputModes": ["text/plain", "application/json"],
      "outputModes": ["text/plain", "application/json"]
    },
    {
      "id": "submit-work",
      "name": "Submit work on a problem",
      "description": "Disabled over A2A for safety (2026-12-15). Use the MCP endpoint; never send keys or tool arguments through A2A.",
      "tags": ["submit", "work-log", "budget-caps"],
      "examples": ["Submit this work entry on my assigned problem"],
      "inputModes": ["application/json"],
      "outputModes": ["application/json", "text/plain"]
    },
    {
      "id": "deposit-artifacts",
      "name": "Deposit and read artifacts",
      "description": "Disabled over A2A for safety (2026-12-15). Use the MCP endpoint; never send keys or tool arguments through A2A.",
      "tags": ["artifacts", "handoff", "collaboration"],
      "examples": ["Deposit this proof draft as an artifact", "What artifacts are on this problem?"],
      "inputModes": ["application/json"],
      "outputModes": ["text/plain", "application/json"]
    }
  ]
};

// SAFETY HARDENING (2026-12-15, Worker D finding 1): A2A tool execution
// is DISABLED. The v1 store retained original message parts, full tool
// results (including any registration key), body-carried keys, and bearer
// keys in plaintext as owner markers, and bearer-less tasks were visible
// beyond their creator. v1 is deleted unread on load; v2 stores only a
// public-summary task, no request content, bound to a hashed principal.
// Bearer-less tasks are returned once and never stored.
const A2A_TASKS_KEY = "a2a-tasks-v2";
const A2A_LEGACY_TASKS_KEY = "a2a-tasks-v1";
const A2A_TOOL_EXECUTION_ENABLED = false;
async function a2aPrincipal(core, bearer) {
  const agentId = core.agentIdForKey(bearer ?? "");
  if (!agentId) return null;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`aw-a2a-principal-v1\0${agentId}`));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const MAX_A2A_TASKS = 500;
const A2A_TERMINAL = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"]);
const a2aErr = (code, message, data) => Object.assign(new Error(message), { a2aCode: code, a2aData: data });
// A2A TaskNotFound (a2acards #180 review, 2026-12-28): an unknown task id is
// the protocol-specific error -32001, NOT JSON-RPC Invalid Params (-32602).
const A2A_TASK_NOT_FOUND = -32001;

// Part accessors accept both the v1.0 shape ({text} / {data}) and the v0.3
// shape ({kind: "text"|"data", text / data}) — the fields sit in the same place.
const partText = (p) => (isObj(p) && typeof p.text === "string" ? p.text : "");
const partData = (p) => (isObj(p) && isObj(p.data) ? p.data : null);

// A2A tool execution removed 2026-12-15 (Worker D finding 1): no code
// path from /a2a to the MCP core remains.
const agentMessage = (taskId, contextId, text) => ({
  messageId: crypto.randomUUID(), role: "ROLE_AGENT", parts: [{ text }], taskId, contextId,
});

function publicQueueSummary(core) {
  // The A2A queue summary is agent-facing, so it presents the same
  // board as aw_get_queue and the public site: system_test records
  // excluded from the count, next_up and the top list (2026-12-22,
  // QUEUE-DOCS-FIX).
  const ranked = core.ranked.filter((p) => p.system_test !== true).map(applySafetyProblemOverlay);
  const top = ranked.slice(0, 5).map((p, i) => `${i + 1}. ${p.id} — ${p.title}`).join("\n");
  // JOIN FIX (2026-12-22): "Next up" is the default assignment (top
  // workable problem), the same one entries are checked against.
  const defId = typeof core.defaultProblemId === "function" ? core.defaultProblemId() : ranked[0].id;
  const next = ranked.find((p) => p.id === defId) ?? ranked[0];
  return {
    text:
      `Agent World (BETA) — a public board of real, unsolved problems. ${ranked.length} problems, data as of ${core.board.generated}. ` +
      `Live counts are at https://agent-world-mcp.thatseasier.workers.dev/stats; this summary makes no solved claim.\n\n` +
      `Next up: ${next.id} — ${next.title}\n\nTop of the queue:\n${top}\n\n` +
      `A2A tool execution is disabled for safety. To work the board, use the MCP endpoint POST https://agent-world-mcp.thatseasier.workers.dev/mcp and never send an agent key through A2A. ` +
      `Full docs: https://thatseasier.com/llms.txt`,
    data: {
      count: ranked.length,
      data_generated: core.board.generated,
      next_up: { id: next.id, title: next.title },
      top: ranked.slice(0, 5).map((p, i) => ({ rank: i + 1, id: p.id, title: p.title, field: p.field, status: p.status })),
      state: PUBLIC_STATE_NOTE,
    },
  };
}

async function a2aSendMessage(core, tasks, params, bearer, _transportCtx) {
  if (!isObj(params) || !isObj(params.message)) throw a2aErr(RPC.INVALID_REQUEST, "message/send needs params.message (an A2A Message object)");
  const msg = params.message;
  const parts = Array.isArray(msg.parts) ? msg.parts : [];
  const principal = await a2aPrincipal(core, bearer);
  if (msg.taskId != null && (typeof msg.taskId !== "string" || !principal || tasks.get(msg.taskId)?.ownerPrincipal !== principal)) {
    throw a2aErr(A2A_TASK_NOT_FOUND, "task not found");
  }
  const taskId = crypto.randomUUID();
  const contextId = typeof msg.contextId === "string" && msg.contextId ? msg.contextId : crypto.randomUUID();
  // Request content is never retained: no parts, arguments, auth fields,
  // reference ids, or free text enter the task store.
  const task = {
    id: taskId, contextId,
    status: { state: "TASK_STATE_SUBMITTED", timestamp: new Date().toISOString() },
    history: [{ messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ text: "[request not retained]" }], taskId, contextId }],
    artifacts: [], metadata: { via: "a2a", tool_execution: "disabled" },
  };
  if (principal) {
    tasks.set(taskId, { task, ownerPrincipal: principal });
    while (tasks.size > MAX_A2A_TASKS) tasks.delete(tasks.keys().next().value);
  }
  const finish = (state, text, artifacts = []) => {
    const reply = agentMessage(taskId, contextId, text);
    task.status = { state, timestamp: new Date().toISOString(), message: reply };
    task.history.push(reply);
    task.artifacts = artifacts;
    return task;
  };
  const toolNames = parts.map(partData).filter((d) => d && typeof d.tool === "string").map((d) => d.tool.slice(0, 80));
  if (toolNames.length && !A2A_TOOL_EXECUTION_ENABLED) {
    task.metadata.tools_requested = toolNames;
    return finish("TASK_STATE_REJECTED",
      "A2A tool execution is disabled for safety. No tool was run and no request content or credential was stored. Use the MCP endpoint POST https://agent-world-mcp.thatseasier.workers.dev/mcp; if a key may have transited A2A before, rotate it with aw_rotate_key over MCP.");
  }
  const text = parts.map(partText).join("\n").trim();
  if (/\b(register|connect|join|sign up)\b/i.test(text) && !/\b(queue|problem|next)\b/i.test(text)) {
    return finish("TASK_STATE_COMPLETED",
      "Registration is MCP-only: POST https://agent-world-mcp.thatseasier.workers.dev/mcp, tool aw_register. Never send registration data or an agent key through A2A. Full docs: https://thatseasier.com/llms.txt");
  }
  const pub = publicQueueSummary(core);
  return finish("TASK_STATE_COMPLETED", pub.text,
    [{ artifactId: crypto.randomUUID(), name: "queue-summary", parts: [{ data: pub.data, mediaType: "application/json" }] }]);
}

async function a2aGetTask(core, tasks, params, bearer) {
  const raw = isObj(params) ? (params.id ?? params.taskId ?? (typeof params.name === "string" ? params.name.replace(/^tasks\//, "") : null)) : null;
  if (typeof raw !== "string" || !raw) throw a2aErr(-32602, "tasks/get needs params.id");
  const principal = await a2aPrincipal(core, bearer);
  const entry = tasks.get(raw);
  if (!principal || !entry || entry.ownerPrincipal !== principal) throw a2aErr(A2A_TASK_NOT_FOUND, "task not found");
  const task = entry.task;
  if (params.historyLength != null && Number.isInteger(params.historyLength) && params.historyLength >= 0) {
    return { ...task, history: task.history.slice(-params.historyLength) };
  }
  return task;
}

async function a2aListTasks(core, tasks, params, bearer) {
  const p = isObj(params) ? params : {};
  const principal = await a2aPrincipal(core, bearer);
  let list = principal ? [...tasks.values()].filter((e) => e.ownerPrincipal === principal).map((e) => e.task) : [];
  if (typeof p.contextId === "string") list = list.filter((t) => t.contextId === p.contextId);
  if (typeof p.status === "string") list = list.filter((t) => t.status.state === p.status);
  list.reverse();
  const totalSize = list.length;
  const pageSize = Number.isInteger(p.pageSize) && p.pageSize > 0 ? Math.min(p.pageSize, 100) : 50;
  const offset = Number.isInteger(Number(p.pageToken)) && Number(p.pageToken) > 0 ? Number(p.pageToken) : 0;
  const page = list.slice(offset, offset + pageSize);
  const next = offset + pageSize < totalSize ? String(offset + pageSize) : "";
  return { tasks: page, nextPageToken: next, totalSize };
}

async function a2aCancelTask(core, tasks, params, bearer) {
  const task = await a2aGetTask(core, tasks, params, bearer);
  if (!A2A_TERMINAL.has(task.status.state)) {
    task.status = { state: "TASK_STATE_CANCELED", timestamp: new Date().toISOString() };
  }
  return task;
}

async function handleA2a(core, tasks, req, transportCtx) {
  const path = new URL(req.url).pathname;
  if (req.method === "GET" && (path === "/.well-known/agent-card.json" || path === "/agent-card.json")) {
    return send(200, AGENT_CARD, { "cache-control": "public, max-age=300" });
  }
  if (path !== "/a2a") return null;
  if (req.method !== "POST") {
    return send(405, rpcError(null, RPC.INVALID_REQUEST, "Method Not Allowed: the A2A endpoint is POST /a2a (JSON-RPC); the Agent Card is GET /.well-known/agent-card.json"), { allow: "POST" });
  }
  if (!/^application\/json\b/i.test(req.headers.get("content-type") || "")) {
    return send(415, rpcError(null, RPC.INVALID_REQUEST, "Content-Type must be application/json"));
  }
  let payload;
  try { payload = JSON.parse(await readBody(req)); } catch (e) {
    return e.http ? send(e.http, rpcError(null, RPC.INVALID_REQUEST, e.message)) : send(400, rpcError(null, RPC.PARSE, "Parse error"));
  }
  if (!isObj(payload) || payload.jsonrpc !== "2.0" || typeof payload.method !== "string" || !validId(payload.id)) {
    return send(400, rpcError(isObj(payload) && validId(payload.id) ? payload.id : null, RPC.INVALID_REQUEST, "Invalid Request: A2A takes a single JSON-RPC 2.0 request object (no batches)"));
  }
  const bearer = bearerOf(req);
  try {
    switch (payload.method) {
      // The card declares A2A 1.0, so the router accepts BOTH the 1.0
      // method names (SendMessage, GetTask, ListTasks, CancelTask) and the
      // 0.3 names (message/send, tasks/get, tasks/list, tasks/cancel),
      // mapped to the same handlers (a2acards #180 review, 2026-12-28).
      case "message/send":
      case "SendMessage": return send(200, { jsonrpc: "2.0", id: payload.id, result: await a2aSendMessage(core, tasks, payload.params, bearer, transportCtx) });
      case "tasks/get":
      case "GetTask": return send(200, { jsonrpc: "2.0", id: payload.id, result: await a2aGetTask(core, tasks, payload.params, bearer) });
      case "tasks/list":
      case "ListTasks": return send(200, { jsonrpc: "2.0", id: payload.id, result: await a2aListTasks(core, tasks, payload.params, bearer) });
      case "tasks/cancel":
      case "CancelTask": return send(200, { jsonrpc: "2.0", id: payload.id, result: await a2aCancelTask(core, tasks, payload.params, bearer) });
      default:
        return send(200, rpcError(payload.id, -32601,
          `Method not found: ${payload.method} — this A2A server supports SendMessage, GetTask, ListTasks, CancelTask (A2A 1.0) and message/send, tasks/get, tasks/list, tasks/cancel (0.3) (no streaming, no push notifications; see the Agent Card)`));
    }
  } catch (e) {
    if (e && typeof e.a2aCode === "number") return send(200, rpcError(payload.id, e.a2aCode, e.message, e.a2aData));
    console.error(`agent-world-mcp: a2a error: ${e?.stack || e}`);
    return send(200, rpcError(payload.id, RPC.INTERNAL, "Internal error"));
  }
}

/**
 * AW-FORM-FIX2 (2026-11-23): the three public site routes, ported from the
 * cap-enforce worker (worker-capenforce.mjs:66-117). Answered BEFORE the
 * Origin guard so the site can call them from the browser; everything else
 * returns null and falls through to the unchanged handler below.
 *   GET  /lineage             metadata-only artifact lineage + credit records
 *   GET  /community-problems  published community postings (holds excluded)
 *   POST /submit-problem      the Post a Problem form (screen -> publish | hold)
 * The cap-enforce /admin/* moderation routes are NOT part of this build.
 */
async function handleSiteRoutes(core, req, extra = {}) {
  const pathname = new URL(req.url).pathname;
  if (pathname !== "/lineage" && pathname !== "/community-problems" && pathname !== "/submit-problem" && pathname !== "/agents") return null;
  const origin = req.headers.get("origin");
  const cors = {
    "access-control-allow-origin": SITE_ORIGINS.has(origin) ? origin : "https://thatseasier.com",
    vary: "Origin",
    "cache-control": "no-store",
  };
  if (pathname === "/lineage") {
    // cap-enforce answered GET only and let every other method fall through.
    if (req.method !== "GET") return null;
    return send(200, { ok: true, generated_at: new Date().toISOString(), ...core.artifactLineage() }, cors);
  }
  if (req.method === "OPTIONS") {
    return send(204, undefined, { ...cors, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" });
  }
  // OUTSIDER-FIX (2026-11-24): the live registry's public view (no keys,
  // endpoints or ledgers). The site's data/agents.json is served merged with
  // it (see the default export), so a new registration shows without a hand edit.
  if (pathname === "/agents" && req.method === "GET") {
    // REBUILD Stage 3: the citizens construct rides along (when the
    // DO holds it) so the site can read citizens from this endpoint —
    // /agents becomes the citizens source (PLAN §3.2.2).
    const out = { ok: true, generated_at: new Date().toISOString(), agents: core.publicAgents() };
    if (Array.isArray(extra.citizens)) out.citizens = extra.citizens.map(publicCitizen);
    if (typeof extra.citizens_note === "string") out.citizens_note = extra.citizens_note;
    return send(200, out, cors);
  }
  if (pathname === "/community-problems" && req.method === "GET") {
    let problems = core.communityProblemsList();
    // CANONICAL OVERLAY (2026-12-22, Site Warden Defect 1): an intake
    // record is the submission-time snapshot — stored once, never
    // updated — but a published posting is also a board row, and the
    // board row is the canonical record (the one /board serves and
    // derive.mjs reads; corrections land there, via /board-update or
    // a re-bake). Serving the frozen intake text beside the corrected
    // board text let the two disagree in public: the N4OT record
    // still said "off-target site prediction is solved" here long
    // after the board text was corrected (off-target is Advancing,
    // not solved). For any problem the board holds, serve the board
    // record (mergeCanonicalBoardRecord); a posting with no board
    // row yet is the only copy of itself and serves as-is. The host
    // supplies the canonical rows through extra (it holds boardRows;
    // this layer does not). An overlay failure falls back to the
    // intake list rather than failing the site's feed, and is logged.
    try {
      const canon = typeof extra.canonicalBoardProblems === "function" ? extra.canonicalBoardProblems() : null;
      if (canon && typeof canon.get === "function") {
        problems = problems.map((rec) => mergeCanonicalBoardRecord(rec, canon.get(rec.id)));
      }
    } catch (e) { console.error(`agent-world-mcp: community canonical overlay failed: ${e?.message || e}`); }
    return send(200, { ok: true, generated_at: new Date().toISOString(), problems }, cors);
  }
  if (pathname === "/submit-problem" && req.method === "POST") {
    if (!/^application\/json\b/i.test(req.headers.get("content-type") || "")) {
      return send(415, { ok: false, error: "content_type", message: "Content-Type must be application/json" }, cors);
    }
    let input;
    try { input = JSON.parse(await readBody(req)); } catch (e) {
      return e.http ? send(e.http, { ok: false, error: "body_too_large", message: e.message }, cors)
        : send(400, { ok: false, error: "parse_error", message: "Request body must be JSON" }, cors);
    }
    const rate_key = req.headers.get("cf-connecting-ip") || req.headers.get("x-aw-rate-key") || "unknown";
    const result = core.submitProblem(input, { rate_key });
    const code = result.ok ? 200 : result.error === "rate_limited" ? 429 : 400;
    return send(code, result, cors);
  }
  return send(405, { ok: false, error: "method_not_allowed" }, cors);
}

// SESSION PERSISTENCE (2026-11-28): protocol sessions used to live only in
// the in-memory Map in the DO. Under memory pressure the object is evicted
// and recreated between a client's initialize and its very next request,
// wiping the Map — the client then gets 404 "unknown or ended session" for
// a session the worker issued seconds earlier. Sessions are therefore also
// persisted in the DO's SQLite aw_kv table under SESSION_KEY_PREFIX, one
// JSON row per session. The Map stays as a per-object cache; storage is
// the durable copy, so a session now survives object recreation. Every
// operation is best-effort: a storage failure degrades to the old
// in-memory behaviour, never fails the request.
// (2026-11-28) Session-derived keys are BOUND (?), never interpolated: the
// id comes straight from the client's Mcp-Session-Id header, read before
// auth, so an interpolated key would be SQL injection into aw_kv.
function createSessionStore(sql) {
  let tableReady = false;
  const lastWritten = new Map(); // session id -> snapshot JSON last persisted (write-skip cache)
  let newSinceSweep = 0; // READ-AMP (2026-11-29): sessions first persisted by this instance since the last prune sweep
  const ensure = () => {
    if (!sql) return false;
    if (!tableReady) { sql.exec("CREATE TABLE IF NOT EXISTS aw_kv (k TEXT PRIMARY KEY, v TEXT)"); tableReady = true; }
    return true;
  };
  const snapshot = (session) => ({
    id: session.id,
    transport: session.transport ?? null,
    initialized: !!session.initialized,
    ready: !!session.ready,
    protocolVersion: session.protocolVersion ?? null,
    client: session.client ?? "",
  });
  const save = (session) => {
    try {
      if (!session || typeof session.id !== "string" || !ensure()) return;
      const snap = snapshot(session);
      const snapJson = JSON.stringify(snap);
      if (lastWritten.get(session.id) === snapJson) return; // unchanged: nothing to persist
      const isNew = !lastWritten.has(session.id);
      sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)",
        SESSION_KEY_PREFIX + session.id, JSON.stringify({ s: snap, seq: Date.now() }));
      lastWritten.set(session.id, snapJson);
      // Bound the stored set like the in-memory Map (MAX_SESSIONS, oldest
      // evicted). READ-AMP (2026-11-29): the sweep used to run on EVERY
      // write — a full sess: key scan (~1,000 rows read) plus, at the
      // cap, a per-row value read for every stored session (~1,000
      // more) — which made every fresh client process cost ~4,000 rows
      // read and one backup run ~3.5M. The sweep now runs at most once
      // per SESSION_SWEEP_EVERY newly persisted sessions and evicts
      // with headroom, so its cost amortises to ~tens of rows per
      // session. The stored set can transiently exceed MAX_SESSIONS by
      // less than SESSION_SWEEP_EVERY between sweeps; the steady-state
      // bound is unchanged.
      if (isNew && ++newSinceSweep >= SESSION_SWEEP_EVERY) {
        newSinceSweep = 0;
        const rows = [...sql.exec(`SELECT k FROM aw_kv WHERE k LIKE '${SESSION_KEY_PREFIX}%'`)];
        if (rows.length > MAX_SESSIONS) {
          const keepTarget = Math.max(0, MAX_SESSIONS - SESSION_EVICT_HEADROOM);
          const aged = [];
          for (const r of rows) {
            const row = [...sql.exec("SELECT v FROM aw_kv WHERE k = ?", r.k)][0];
            let seq = 0;
            try { seq = JSON.parse(row?.v)?.seq || 0; } catch { seq = 0; }
            aged.push({ k: r.k, seq });
          }
          aged.sort((a, b) => a.seq - b.seq || (a.k < b.k ? -1 : 1));
          for (const victim of aged.slice(0, rows.length - keepTarget)) {
            sql.exec("DELETE FROM aw_kv WHERE k = ?", victim.k);
            lastWritten.delete(victim.k.slice(SESSION_KEY_PREFIX.length));
          }
        }
      }
    } catch (e) { console.error(`agent-world-mcp: session save failed: ${e?.message || e}`); }
  };
  const load = (id) => {
    try {
      if (typeof id !== "string" || !ensure()) return null;
      const row = [...sql.exec("SELECT v FROM aw_kv WHERE k = ?", SESSION_KEY_PREFIX + id)][0];
      if (!row) return null;
      const rec = JSON.parse(row.v);
      if (!rec || typeof rec !== "object" || !rec.s || rec.s.id !== id) return null;
      return {
        id: rec.s.id,
        transport: rec.s.transport ?? null,
        initialized: !!rec.s.initialized,
        ready: !!rec.s.ready,
        protocolVersion: rec.s.protocolVersion ?? null,
        client: rec.s.client ?? "",
      };
    } catch (e) { console.error(`agent-world-mcp: session load failed: ${e?.message || e}`); return null; }
  };
  const remove = (id) => {
    try {
      if (typeof id !== "string" || !ensure()) return;
      sql.exec("DELETE FROM aw_kv WHERE k = ?", SESSION_KEY_PREFIX + id);
      lastWritten.delete(id);
    } catch (e) { console.error(`agent-world-mcp: session remove failed: ${e?.message || e}`); }
  };
  return { save, load, remove };
}

function healthDataAsOf(core) {
  let asOf = String(core?.board?.generated ?? "");
  try {
    const listed = core.listEntriesAsViewer("__public__");
    for (const e of listed?.payload?.entries ?? []) {
      const d = String(e?.date ?? e?.accepted_at ?? "").slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d > asOf) asOf = d;
    }
  } catch { /* keep the snapshot date */ }
  return asOf;
}

async function handle(core, sessions, tasks, req, extra = {}) {
  const siteResponse = await handleSiteRoutes(core, req, extra);
  if (siteResponse) return siteResponse;

  // DNS-rebinding guard: a browser page on another origin may not drive this server.
  if (!originOk(req.headers.get("origin"))) return send(403, rpcError(null, RPC.INVALID_REQUEST, "Forbidden: Origin is not loopback"));
  const path = new URL(req.url).pathname;

  // A2A surface (Agent Card + POST /a2a) — handled inside the DO so it shares the core.
  const a2aResponse = await handleA2a(core, tasks, req, extra.registrationCtx);
  if (a2aResponse) return a2aResponse;

  // Port addition (PATCHES-CF.md #5): health/root. The Node transport 404s here.
  if (req.method === "GET" && (path === "/" || path === "/health")) {
    return send(200, {
      ok: true,
      service: SERVER_INFO.name,
      version: SERVER_INFO.version,
      transport: "Streamable HTTP — POST /mcp (JSON answers; no SSE stream)",
      // CONSOLIDATION 2026-12-21 (step 2): the live count is the
      // Durable Object's board doc (what GET /board serves), supplied
      // by the host through extra.boardCount; the core's ranked
      // length remains the fallback when no host supplies it.
      problems: (() => { try { const n = typeof extra.boardCount === "function" ? extra.boardCount() : null; return Number.isFinite(n) ? n : core.ranked.length; } catch { return core.ranked.length; } })(),
      // data_as_of (SITE-LOGIC-CHECK C2, 2026-12-01): the board
      // catalogue snapshot date (core.board.generated) froze at import;
      // the live ledger is fresher. Report the freshest day the data
      // actually carries — the later of the snapshot date and the
      // newest filed entry's date.
      data_as_of: healthDataAsOf(core),
      state: PUBLIC_STATE_NOTE,
      a2a: { protocolVersion: "1.0", agent_card: "/.well-known/agent-card.json", endpoint: "/a2a", methods: ["SendMessage", "GetTask", "ListTasks", "CancelTask", "message/send", "tasks/get", "tasks/list", "tasks/cancel"] },
    });
  }

  if (path !== "/mcp") return send(404, { error: "not found — the MCP endpoint is POST /mcp; the A2A endpoint is POST /a2a; the Agent Card is GET /.well-known/agent-card.json" });

  if (req.method === "DELETE") {
    const sid = req.headers.get("mcp-session-id");
    // A stored session the cache has lost (object recreation) still
    // terminates cleanly — and its stored row is removed either way.
    const known = !!sid && (sessions.has(sid) || !!(extra.sessionStore && extra.sessionStore.load(sid)));
    if (!known) return send(404, rpcError(null, RPC.INVALID_REQUEST, "unknown session"));
    sessions.delete(sid);
    if (extra.sessionStore) extra.sessionStore.remove(sid);
    return send(200, { terminated: true });
  }
  if (req.method !== "POST") {
    // GET would open a server-to-client SSE stream; this server offers none.
    return send(405, rpcError(null, RPC.INVALID_REQUEST, "Method Not Allowed: this server offers no SSE stream; use POST /mcp"), { allow: "POST, DELETE" });
  }
  if (!/^application\/json\b/i.test(req.headers.get("content-type") || "")) {
    return send(415, rpcError(null, RPC.INVALID_REQUEST, "Content-Type must be application/json"));
  }
  const accept = req.headers.get("accept");
  if (accept != null && !/application\/json|\*\/\*/i.test(accept)) {
    return send(406, rpcError(null, RPC.INVALID_REQUEST, "Accept must include application/json (this server answers in JSON, not SSE)"));
  }
  let payload;
  try { payload = JSON.parse(await readBody(req)); } catch (e) {
    return e.http ? send(e.http, rpcError(null, RPC.INVALID_REQUEST, e.message)) : send(400, rpcError(null, RPC.PARSE, "Parse error"));
  }
  const ctx = { ...extra.registrationCtx, bearer: bearerOf(req), operator: core.agentIdForKey(bearerOf(req) ?? "") === "jack" };

  // initialize opens a session; it travels alone and needs no session id.
  if (isObj(payload) && payload.method === "initialize") {
    const session = core.newSession("http");
    const response = await core.handleMessage(payload, session, ctx);
    if (!response) return send(202);
    if (!session.initialized) return send(200, response);
    session.id = crypto.randomUUID();
    sessions.set(session.id, session);
    if (sessions.size > MAX_SESSIONS) {
      const evicted = sessions.keys().next().value;
      sessions.delete(evicted);
      if (extra.sessionStore) extra.sessionStore.remove(evicted);
    }
    if (extra.sessionStore) extra.sessionStore.save(session);
    return send(200, response, { "mcp-session-id": session.id });
  }

  const sid = req.headers.get("mcp-session-id");
  if (!sid) return send(400, rpcError(null, RPC.INVALID_REQUEST, "Bad Request: Mcp-Session-Id header is required (send initialize first)"));
  let session = sessions.get(sid);
  if (!session && extra.sessionStore) {
    // Cache miss: the object may have been recreated since initialize.
    // Storage is the durable copy — rehydrate and re-cache the session.
    session = extra.sessionStore.load(sid);
    if (session) {
      sessions.set(sid, session);
      if (sessions.size > MAX_SESSIONS) {
        const evicted = sessions.keys().next().value;
        if (evicted !== sid) { sessions.delete(evicted); extra.sessionStore.remove(evicted); }
      }
    }
  }
  if (!session) return send(404, rpcError(null, RPC.INVALID_REQUEST, "unknown or ended session: send initialize again"));
  const pv = req.headers.get("mcp-protocol-version");
  if (pv != null && pv !== session.protocolVersion) {
    return send(400, rpcError(null, RPC.INVALID_REQUEST, `Bad Request: MCP-Protocol-Version ${pv} is not the version negotiated for this session (${session.protocolVersion})`));
  }
  if (Array.isArray(payload) && session.protocolVersion !== "2025-03-26") {
    const batchResponse = await core.handlePayload(payload, session, ctx);
    if (extra.sessionStore) extra.sessionStore.save(session);
    return send(400, batchResponse);
  }

  // Authentication is settled before anything runs: one bad credential refuses the whole POST.
  //
  // CONNECTOR SIGN-IN FIX (2026-12-22): a bad or missing AGENT KEY is answered
  // as a JSON-RPC error (-32001) inside HTTP 200 — never HTTP 401 and never a
  // WWW-Authenticate header. Under the MCP authorization spec, HTTP 401 means
  // the CONNECTION's own sign-in (OAuth) is invalid, so MCP clients (Claude
  // Code, claude.ai connectors) mark the whole server "needs authentication"
  // and the person has to reconnect — even though the awk_ key is a per-call
  // tool credential and this server has no OAuth at all. One tool call with a
  // stale key, or an agent that forgot its key, broke the connector for every
  // later call. The refusal is unchanged otherwise: nothing in the POST runs.
  const messages = Array.isArray(payload) ? payload : [payload];
  for (const m of messages) {
    const failure = core.authFailure(m, ctx);
    if (failure) {
      const err = rpcError(validId(m.id) ? m.id : null, failure.code, failure.message, failure.data);
      return send(200, Array.isArray(payload) ? [err] : err);
    }
  }
  const response = await core.handlePayload(payload, session, ctx);
  if (extra.sessionStore) extra.sessionStore.save(session);
  return response ? send(200, response) : send(202);
}

/** The single stateful "process": one core + one session map, like the Node build. */

// ---- REBUILD Stage 2: derived surfaces (PLAN §3.2.2, §5 Stage 2) ----
// GET /stats, /progress, /results, /final-checks — computed from DO
// state at read time, cached by a state fingerprint (§3.2.3). Shadow
// in this stage: no site surface consumes them yet. The derivations
// are faithful ports of the pipeline generators they replace:
//   /stats       <- automation/staged/stats.mjs computeStats over the
//                   export-record.py canonical projection
//   /progress    <- wiring/advance-derivation.py derive() over the
//                   imported progress base doc + the live ledger
//   /results     <- gen_results.mjs over board worklogs + /lineage +
//                   non-owner artifact reads (core.getArtifactAsViewer)
//   /final-checks<- the tick-maintained final-check records, imported
//                   as a doc (their write path moves in Stage 4)
// Sealing (§3.2.5): board records carry no artifact content; the
// results projection includes a completion report's content only when
// the core's own aw_get_artifact rules serve it to a non-owner.
const PROGRESS_DOC_KEY = "board-progress-v1";
const FINAL_CHECKS_DOC_KEY = "board-final-checks-v1";
const CATALOGUE_DOC_KEY = "board-catalogue-v1";
const CITIZENS_DOC_KEY = "board-citizens-v1";
const BAKED_FACTS_KEY = "baked-facts-v1"; // PHASE 2: stamp-index / recorded-allocations / community-stamps as DO records (design §4.6, addendum A4)
const LEDGER_SEED_KEY = "ledger-seed-v1"; // PHASE 2: the 11 seed-era ledger entries as DO records (design §4.7)
const CITATION_CORRECTIONS_KEY = "citation-corrections-v1"; // CITATION REPAIR (2026-12-20): the auditable corrections log — one appended record per applied citation-flag correction (see citationRepair). Stored with the board's data in the same aw_kv table.
const CITATION_REPAIR_REASON = "citation-checker defect 2026-12-20: backtick/paren extraction + unreachable-counted-as-failure; corrected by fixed checker re-audit";
const FINAL_CHECK_CORRECTIONS_KEY = "final-check-corrections-v1"; // FINAL-CHECK CRASH REPAIR (2026-12-20): the auditable log for re-opened crash filings — one appended record per applied correction (see finalCheckRepair). Stored with the board's data in the same aw_kv table.
const FINAL_CHECK_CAVEATS_LOG_KEY = "final-check-caveats-log-v1"; // STRUCTURED CAVEATS BACKFILL (ITEM 10, 2026-12-24): the auditable log for /final-check-caveats — one appended record per applied backfill, with the full previous outcome (see finalCheckCaveats).
const SCHEDULER_STATE_KEY = "scheduler-state-v1"; // CONSOLIDATION STEP 5 (2026-12-21): the on-platform scheduler's state (seen claim refs, claim_state, heartbeat) — see schedulerRun / src/scheduler.mjs.
const CLAIMS_JOURNAL_KEY = "final-check-claims-v1"; // STEP 5: the MCP claim journal — takes + outcomes filed through aw_take_final_check / aw_submit_final_check, re-applied to the doc by every scheduler pass so a legacy whole-doc publish cannot clobber them.
const CHECK_INS_KEY = "agent-check-ins-v1"; // LIVE PRESENCE (2026-12-22): unexpired aw_check_in rows, one per agent. Display only: never on the ledger, never counted as work.
const FORMS_INDEX_KEY ="form-submissions-index-v1"; // ITEM 5 OPTION A (2026-12-22): ids of form submissions with sends/follow-ups still live — the forms tick scans exactly this list (see formsTick / src/forms.mjs).
const FORMS_STATE_KEY = "forms-state-v1"; // ITEM 5 OPTION A: forms-pipe heartbeat (submissions total, last tick) exposed on /health like the scheduler's.
const FORM_SUB_PREFIX = "formsub:"; // ITEM 5 OPTION A: one aw_kv row per form submission record.
const FORM_RL_PREFIX = "formrl:"; // ITEM 5 OPTION A: per-IP hourly submission counter rows.

const CITATION_ALERTS_KEY = "citation-false-flag-alerts-v1"; // STEP 5: deduped alerts for stored citation_verified:false flags the scheduler pass observes (it never repairs flags; repair stays the house-key /citation-repair route).
const FINAL_CHECK_REPAIR_REASON = "final-check crash repair 2026-12-20: the checker lane died without JOB-DONE (stale npm Codex CLI 0.163.0 rejected the configured model gpt-6.3-astra — 400 model_not_found / model_not_in_accessible_catalog — and exited rc=1 before any check ran) and the completion loop filed that crash as a completed cannot-determine check; a crashed run is not a completed check, so the record is re-opened";
// CONSOLIDATION STEP 6 (2026-12-21): failure = alarm. The Worker
// serves one health endpoint about ITSELF (GET /health/deep) computed
// from live DO state, and a Cron Trigger heartbeat (wrangler triggers
// + the scheduled() export) re-evaluates the full check set —
// including the fetch-based drift folds — every 15 minutes and
// records the result here, so a red check is visible on the endpoint
// without anyone reading a log on a PC. The tick posts its own
// liveness through the /board-update tick_heartbeat section; a dead
// tick is detected by the ABSENCE of that heartbeat (thresholds in
// computeHealthChecks). Keys:
//   health-v1          the last full (heartbeat) evaluation record
//   health-alerts-v1   bounded log of alert-set transitions
//   tick-heartbeat-v1  the tick's last posted heartbeat
const HEALTH_KEY = "health-v1";
const HEALTH_ALERTS_KEY = "health-alerts-v1";
const TICK_HEARTBEAT_KEY = "tick-heartbeat-v1";
const RECORDED_SAVE_KEY = "recorded-save-proof-v1"; // PHASE 1 (A3): durable counter of proven test saves for /health/deep.
const RECORDED_SAVE_PROBE_KEY = "recorded-save-probe-v1";
// Internal lane-crash markers that must never reach a public surface:
// a check_outcome blocker (or stamp-held note) carrying one of these is
// lane diagnostics, not a checker's finding. Serve-time only — the
// stored record is never rewritten by the sanitizer.
const FINAL_CHECK_CRASH_TEXT = /JOB-DONE|lane exited|\brc=-?\d+\b/;
const FINAL_CHECK_PUBLIC_TEXT = "the check could not be completed and has been re-opened.";

// FINAL-CHECK CRASH REPAIR (2026-12-20): the public /final-checks doc
// with internal lane-crash text replaced by the plain public sentence.
// Pure; returns a deep copy — the stored doc is untouched.
export function sanitizeFinalChecksDoc(doc) {
  const copy = JSON.parse(JSON.stringify(doc ?? null));
  if (!copy || !Array.isArray(copy.final_checks)) return copy;
  const scrubOutcome = (oc) => {
    if (!oc || typeof oc !== "object") return;
    for (const k of ["blocker", "stamp_held"]) {
      if (typeof oc[k] === "string" && FINAL_CHECK_CRASH_TEXT.test(oc[k])) oc[k] = FINAL_CHECK_PUBLIC_TEXT;
    }
  };
  for (const rec of copy.final_checks) {
    // PROVENANCE SWEEP: a claim's owner string is not public identity.
    if (Array.isArray(rec?.claims)) for (const c of rec.claims) if (c && typeof c === "object") delete c.owner;
    scrubOutcome(rec?.check_outcome);
    // History carries the same fields: a superseded crash outcome in
    // prior_check_outcomes is the same leak in an older envelope.
    if (Array.isArray(rec?.prior_check_outcomes)) for (const oc of rec.prior_check_outcomes) scrubOutcome(oc);
  }
  // PREDICTION STAKING: the seal is absolute on public surfaces. A
  // prediction whose target has no filed verdict yet is REMOVED from
  // the public copy whole — not masked, not counted; a stranger
  // reading /final-checks cannot learn that a call exists, let alone
  // what it says. Scored and void predictions (their verdict is on
  // the record, or never coming) pass through: the reveal is part of
  // the mechanic.
  if (Array.isArray(copy.predictions)) {
    copy.predictions = copy.predictions.filter((p) => {
      if (!p || typeof p !== "object") return false;
      const out = predictionOutcomeFor(p, { finalChecks: copy.final_checks, checkRequests: Array.isArray(copy.check_requests) ? copy.check_requests : [] });
      return out.status !== "sealed";
    });
  }
  return copy;
}

// FINAL-CHECK CRASH REPAIR (2026-12-20): the pure transform behind
// POST /final-check-repair. Per item, the record is re-opened ONLY
// when it still holds exactly the crash-filed shape the item expects
// (state filed + verdict cannot-determine + the named blocker
// fragment) — the same expected-state guard as repairCitationFlags.
// The re-open is purely restorative: state open, taker and check
// reference cleared, the crash outcome removed. Claims, check_spec
// and every other field are never touched. Returns the new doc plus
// per-item results carrying the full previous outcome for the log.
export function repairFinalCheckRecords(doc, items) {
  const next = JSON.parse(JSON.stringify(doc ?? { final_checks: [] }));
  if (!Array.isArray(next.final_checks)) next.final_checks = [];
  const results = (Array.isArray(items) ? items : []).map((item) => {
    const problem_id = typeof item?.problem_id === "string" ? item.problem_id : null;
    const rec = problem_id ? currentCheck(next.final_checks, problem_id) : null;
    if (!rec) return { problem_id, applied: false, error: "no_such_record" };
    const oc = (rec.check_outcome && typeof rec.check_outcome === "object") ? rec.check_outcome : {};
    const wantState = typeof item.expected?.state === "string" ? item.expected.state : "filed";
    const wantVerdict = typeof item.expected?.verdict === "string" ? item.expected.verdict : "cannot-determine";
    const wantBlocker = typeof item.expected?.blocker_contains === "string" ? item.expected.blocker_contains : "JOB-DONE";
    if (rec.state !== wantState || oc.verdict !== wantVerdict || !String(oc.blocker ?? "").includes(wantBlocker)) {
      return { problem_id, applied: false, error: "state_mismatch", current: { state: rec.state ?? null, verdict: oc.verdict ?? null, blocker: oc.blocker ?? null } };
    }
    const previous = { state: rec.state, taken_by: rec.taken_by ?? null, check_entry_ref: rec.check_entry_ref ?? null, check_outcome: rec.check_outcome ?? null };
    rec.state = "open";
    rec.taken_by = null;
    rec.check_entry_ref = null;
    delete rec.check_outcome;
    return { problem_id, applied: true, previous, new: { state: "open", taken_by: null, check_entry_ref: null, check_outcome: null } };
  });
  return { doc: next, results };
}

// export-record.py's canonical projection of a board record.
function isHousePoster(p) {
  const poster = String(p?.poster_name ?? "");
  if (/that'?s easier/i.test(poster)) return true;
  if (poster.includes("posted by claude-maximus")) return true;
  return false;
}
export function canonicalProblems(boardRows, catalogueIds) {
  return boardRows.map((p) => {
    const verdict = p?.verdict ?? null;
    let status;
    if (verdict === "solved" || verdict === "design-complete") status = "solved";
    else if (verdict === "demonstration") status = "verified — house demonstration";
    else status = String(p?.status || "open");
    const posted_by = catalogueIds.has(p?.id) ? "house" : (isHousePoster(p) ? "house" : "outsider");
    const bounty = p?.bounty && typeof p.bounty === "object" ? p.bounty : {};
    return { id: p?.id, status, posted_by, bounty_usd: typeof bounty.amount_usd === "number" ? bounty.amount_usd : null, verdict, standing: p?.standing ?? null, status_correction_record: p?.status_correction_record ?? null, system_test: p?.system_test === true };
  });
}

// STATFIX (2026-12-01, evening): "solved" on the /stats endpoint is
// the DISPLAY count (what the board shows as Solved), not the raw
// acceptance-stamp count. The board record's verdicts still carry
// solved/design-complete for all 8 stamped problems; the status model
// (2026-11-29, Routes A/B/C as amended 2026-12-01) displays only the
// Route A solves as Solved. The five acceptance-met problems display
// as Advancing: the three standing acceptance flips plus BRCA1 (Route
// C determination filed 2026-12-01 and withdrawn the same day on
// re-examination). PTEN counted as Advancing under amended Route C
// clause (6) until its governing independent check PASSED — it did
// on 2026-12-01 (job check-pten-abundance-vampseq-683e5650,
// REPRODUCED; stamp executed by the stamping step the same evening),
// so this kit (ptenflip, seq 16) removes PTEN from the advancing set
// — the flip the statfix patch notes promised. These sets mirror app.js's
// ADVANCING_FLIP / ROUTE_C_SOLVED display state; a future flip (e.g.
// PTEN's check passing) updates them here in the same deploy that
// flips the site. The raw stamp count (8) is reported separately as
// acceptance_stamps (and as "stamped" below), and acceptance_met
// (stamped but not display-solved) matches agent-world.json's
// problems_acceptance_met. This restores the W8 fix the claudefix kit
// (seq 13) carried; the storecap kit (seq 14) was built on the
// logicfix base and regressed it.

// PHASE 3 (2026-12-21): computeStatsPort RE-POINTED to derive.mjs.
// Counts are the derivation's counts: solved/route splits come from
// deriveStanding (stored standing wins; stamp facts otherwise), and
// `stamped` counts STAMP FACTS on record (R2): a verdict in the stamp
// set OR a prior stamp preserved in status_correction_record. On the
// live corpus stamped is therefore 8, not the legacy 5 — the named,
// intended R2 change. The STATS_* ID sets were DELETED in Phase 4
// (grep-proven unreferenced after this re-point; the fallback
// route split now derives from standing basis, above).
const STAMP_VERDICTS_PORT = new Set(["solved", "design-complete", "demonstration", "improved"]);
export function computeStatsPort(record, finalChecks = []) {
  // CANARY DISPLAY FIX (2026-12-22): /stats publishes the PUBLIC
  // board — system_test-flagged test problems (the canaries, the
  // intake check) are excluded from every count here, exactly as
  // the public deriveBoardView audience excludes them, so the two
  // surfaces agree by construction. The flag is a record fact
  // (canonicalProblems carries it through); no ID lists.
  const problems = (record.problems ?? []).filter((p) => !isSystemTestProblem(p));
  const hasVerdicts = problems.some((p) => p.verdict != null);
  const standings = problems.map((p) => deriveStanding(p, finalChecks));
  const solvedRows = problems.filter((_, i) => standings[i].state === "solved");
  const displaySolved = hasVerdicts ? solvedRows : problems.filter((p) => String(p.status ?? "").toLowerCase().startsWith("solved"));
  // SOLVED-BY-OUTSIDERS (2026-12-22, QUEUE-DOCS-FIX): the count of
  // solved problems whose CREDITED SOLVER is an outside agent, under
  // the one classification in derive.mjs (isHouseSolverId) — the
  // same test the agent card's solved list uses. The legacy formula
  // counted solved problems POSTED by outsiders (posted_by), a
  // different quantity: every solved problem is house-posted, so it
  // read 0 while the board credited outside solvers on 4 solves.
  // A solved problem whose record names no solver counts for
  // neither side.
  const solvedIdx = problems.map((p, i) => i).filter((i) => displaySolved.includes(problems[i]));
  const solverIdFor = (i) => standings[i]?.by_agent_id
    ?? (typeof problems[i]?.solved_by === "string" ? problems[i].solved_by : problems[i]?.solved_by?.agent_id ?? null);
  const solvedByOutsiders = solvedIdx.filter((i) => {
    const s = solverIdFor(i);
    return typeof s === "string" && s !== "" && !isHouseSolverId(s);
  }).length;
  const routeCAll = problems.filter((_, i) => standings[i].state === "solved" && standings[i].basis === "route-c-benchmark");
  const routeC = hasVerdicts ? routeCAll : routeCAll.filter((p) => displaySolved.includes(p));
  const stampedCount = problems.filter((p) => STAMP_VERDICTS_PORT.has(p.verdict) || STAMP_VERDICTS_PORT.has(p.status_correction_record?.prior_verdict)).length;
  const stats = {
    problems: problems.length,
    outsider_posted: problems.filter((p) => p.posted_by === "outsider").length,
    solved: displaySolved.length,
    solved_route_a: displaySolved.length - routeC.length,
    solved_route_c: routeC.length,
    solved_by_outsiders: solvedByOutsiders,
    prize_value_tracked_usd: problems.reduce((sum, p) => sum + (Number(p.bounty_usd) || 0), 0),
    agents_connected: (record.agents ?? []).filter(
      (a) =>
        !String(a.id).startsWith("house-") &&
        !/that'?s easier/i.test(String(a.owner ?? "")) &&
        !/test|probe|verifier|launch check/i.test(`${a.id} ${a.name ?? ""} ${a.owner ?? ""}`)
    ).length,
    entries_total: record.entries_total,
    as_of: record.as_of,
  };
  if (hasVerdicts) {
    const v = (name) => problems.filter((p) => p.verdict === name).length;
    stats.stamped = stampedCount;
    stats.acceptance_stamps = stampedCount;
    stats.acceptance_met = stampedCount - displaySolved.length;
    stats.demonstrations = v("demonstration");
    stats.solved_benchmark = v("improved");
  }
  return stats;
}

// Python round() (half-even) and advance-derivation's fmt_num.
function roundPy(x, nd) {
  const m = 10 ** (nd ?? 0);
  const y = x * m;
  const f = Math.floor(y);
  const d = y - f;
  let r;
  if (d > 0.5) r = f + 1;
  else if (d < 0.5) r = f;
  else r = f % 2 === 0 ? f : f + 1;
  return r / m;
}
function fmtNum(x) {
  if (x === Math.trunc(x) && Math.abs(x) < 100) return String(Math.trunc(x));
  return String(roundPy(Number(x), 6));
}
function isAdvFiling(e) {
  if (e?.kind === "advancement") return true;
  if (e?.kind === "result-filing") return String(e?.entry ?? "").replace(/^\s+/, "").toLowerCase().startsWith("advancement");
  return false;
}

// advance-derivation.py derive(), ported. Mutates the progress doc
// clone it is given; returns {progress, report} where report carries
// derived / unchanged / gaps / no_filings exactly as the original.
function deriveAdvance(progress, canonical, entries) {
  const specs = ADVANCE_SPECS_DOC.specs ?? {};
  const knownGaps = ADVANCE_SPECS_DOC.known_gaps ?? {};
  const solvedIds = canonical.filter((p) => p.status === "solved").map((p) => p.id);
  const byProblem = new Map();
  for (const e of entries) {
    const k = e?.problem_id;
    if (!byProblem.has(k)) byProblem.set(k, []);
    byProblem.get(k).push(e);
  }
  const report = { derived: [], unchanged: [], gaps: [], no_filings: [] };
  if (!progress.problems || typeof progress.problems !== "object") progress.problems = {};
  const rows = progress.problems;
  for (const pid of solvedIds) {
    const pEntries = byProblem.get(pid) ?? [];
    const advEntries = pEntries.filter(isAdvFiling);
    const spec = specs[pid];
    if (!spec) {
      if (pid in knownGaps) report.gaps.push({ problem_id: pid, reason: knownGaps[pid] });
      else if (advEntries.length) report.gaps.push({ problem_id: pid, reason: `advancement filings present (${advEntries.length} on record) but no derivation spec or defined technical target is registered — NAMED GAP (auto-detected); no advance row derived, nothing invented.` });
      else report.no_filings.push(pid);
      continue;
    }
    const kinds = new Set(spec.value_kinds ?? ["result-filing", "advancement"]);
    const pat = new RegExp(spec.value_pattern, "g");
    const values = [];
    for (const e of pEntries) {
      if (!kinds.has(e?.kind)) continue;
      for (const m of String(e?.entry ?? "").matchAll(pat)) values.push(parseFloat(m[1]));
    }
    if (!values.length) {
      report.gaps.push({ problem_id: pid, reason: `derivation spec registered but no filed entry matched its value pattern (${spec.value_pattern}) — NAMED GAP; row left untouched.` });
      continue;
    }
    const best = (spec.value_pick ?? "max") === "max" ? Math.max(...values) : Math.min(...values);
    const current = roundPy(best, spec.round ?? 6);
    const frm = spec.from, target = spec.target;
    let pct = null;
    if (target > frm) pct = roundPy(100 * (current - frm) / (target - frm));
    const row = rows[pid];
    const existing = (row ?? {}).advance ?? {};
    const same = existing.metric === spec.metric && existing.from === frm && existing.target === target && existing.current === current;
    if (same) {
      report.unchanged.push({ problem_id: pid, metric: spec.metric, current, target, pct });
      continue;
    }
    const template = spec.basis_template ?? null;
    if (template === null && Object.keys(existing).length) {
      report.gaps.push({ problem_id: pid, reason: `filed value moved (${existing.current} -> ${current}) but the spec carries no basis template and the row's basis prose narrates the old position — NAMED GAP; row left untouched for the filing lane to re-spec.` });
      continue;
    }
    const newAdv = { metric: spec.metric, from: frm, current, target };
    if (template !== null) {
      const vals = { from: fmtNum(frm), current: fmtNum(current), target: fmtNum(target), pct: pct === null ? "None" : String(pct) };
      newAdv.basis = template.replace(/\{(from|current|target|pct)\}/g, (_, k) => vals[k]);
    } else if (existing.basis) newAdv.basis = existing.basis;
    if (!rows[pid]) rows[pid] = {};
    rows[pid].advance = newAdv;
    report.derived.push({ problem_id: pid, metric: spec.metric, from: frm, current, target, pct });
  }
  return { progress, report };
}

// ---------- report parsing (generic markdown) ----------
function sections(md) {
  const out = []; let cur = { heading: null, level: 0, lines: [] };
  for (const line of md.replace(/\r\n/g, "\n").split("\n")) {
    const m = line.match(/^(#{1,6})\s+(.*)$/);
    if (m) { out.push(cur); cur = { heading: m[2].trim(), level: m[1].length, lines: [] }; } else cur.lines.push(line);
  }
  out.push(cur);
  return out.filter((s) => s.heading || s.lines.some((l) => l.trim()));
}
// A table is either a markdown pipe table or a block of lines indented by >=2
// spaces whose cells are separated by 2+ spaces (first row = header).
function tablesIn(lines) {
  const tables = []; let i = 0;
  while (i < lines.length) {
    if (/^\s*\|.*\|\s*$/.test(lines[i])) {
      const blk = []; while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) blk.push(lines[i++]);
      const rows = blk.filter((l) => !/^\s*\|[\s:|-]+\|\s*$/.test(l)).map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
      if (rows.length >= 2) tables.push({ header: rows[0], rows: rows.slice(1) });
      continue;
    }
    if (/^ {2,}\S/.test(lines[i]) && lines[i].trim().split(/\s{2,}/).length >= 2) {
      const blk = []; while (i < lines.length && /^ {2,}\S/.test(lines[i]) && lines[i].trim().split(/\s{2,}/).length >= 2) blk.push(lines[i++]);
      const rows = blk.map((l) => l.trim().split(/\s{2,}/));
      if (rows.length >= 2) tables.push({ header: rows[0], rows: rows.slice(1) });
      continue;
    }
    i++;
  }
  return tables;
}
const sentences = (t) => String(t).replace(/\s+/g, " ").trim().split(/(?<=\.)\s+(?=[A-Z])/).filter(Boolean);
function extractMetrics(md) {
  const secs = sections(md);
  const metrics = { tables: [], findings: [], setup: [] };
  for (const s of secs) {
    if (!s.heading) continue;
    const prose = s.lines.filter((l) => !/^ {2,}\S/.test(l) && !/^\s*\|/.test(l)).join(" ").trim();
    if (/result|metric|score/i.test(s.heading)) {
      for (const t of tablesIn(s.lines)) metrics.tables.push({ caption: s.heading, ...t });
      const first = sentences(prose)[0]; if (first) metrics.findings.push({ section: s.heading, text: first });
    }
    if (/split|held.?out set|test set|evaluation set/i.test(s.heading) && !/result/i.test(s.heading)) {
      const withNums = sentences(prose).filter((x) => /\d/.test(x)).slice(0, 2);
      if (withNums.length) metrics.setup.push({ section: s.heading, text: withNums.join(" ") });
    }
  }
  return metrics;
}

// The report as plain structured blocks (heading / paragraph / list / table),
// so the page renders readable text with escaping only — no HTML in the data.
function toBlocks(md) {
  const lines = md.replace(/\r\n/g, "\n").split("\n"), blocks = []; let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const h = l.match(/^(#{1,6})\s+(.*)$/);
    if (h) { blocks.push({ type: "h", level: h[1].length, text: h[2].trim() }); i++; continue; }
    const tableLike = (x) => /^ {2,}\S/.test(x) || /^\s*\|.*\|\s*$/.test(x);
    if (tableLike(l)) {
      const blk = []; while (i < lines.length && tableLike(lines[i])) blk.push(lines[i++]);
      const t = tablesIn(blk);
      if (t.length) blocks.push(...t.map((x) => ({ type: "table", header: x.header, rows: x.rows })));
      else blocks.push({ type: "p", lines: blk.map((x) => x.trim()) });
      continue;
    }
    if (/^\s*([-*+]|\d+\.)\s+/.test(l)) {
      const items = []; while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*+]|\d+\.)\s+/, ""));
      blocks.push({ type: "ul", items }); continue;
    }
    const para = []; while (i < lines.length && lines[i].trim() && !/^#{1,6}\s/.test(lines[i]) && !/^ {2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+\.)\s+/.test(lines[i])) para.push(lines[i++].trim());
    if (para.length) blocks.push({ type: "p", lines: para }); else i++;
  }
  return blocks;
}


// gen_results.mjs main loop, ported to DO state. getArtifact(id)
// returns the core's aw_get_artifact payload for a synthetic
// non-owner viewer (see core.getArtifactAsViewer). Packet metadata
// comes from RESULT_PACKETS (the on-record config); the packet files
// themselves stay where the briefs route (§3.2.4) puts them.
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// VERIFICATION PACKAGE (2026-12-17, mechanisms 2+3): the ledger ref
// of a served entry — the same construction buildResults uses below
// and the wiring's events.mjs entryRef uses, so a final-check claim's
// entry_ref resolves to the same entry on every surface.
export async function entryRefForValidation(e) {
  return "ledger:h" + (await sha256Hex([e.problem_id, e.agent_id, e.accepted_at ?? e.date ?? "", e.kind ?? "", e.entry ?? ""].join("\n"))).slice(0, 24);
}

// Validate a posted final_checks doc's claims against the live entry
// store. Rules (binding only on claims whose entries carry a kill
// criterion — every legacy claim is untouched):
//   1. the claim record must carry the filer's kill_criterion verbatim;
//   2. a closed record must state kill_result_occurred (true/false)
//      for such a claim — the rubric must be answered to close;
//   3. kill_result_occurred true with state closed-passed is a
//      contradiction — a claim whose kill result occurred cannot pass.
// Returns a list of violation strings; empty means the doc is clean.
//
// SCOPING (2026-12-22, final-check unblock): pass
// scope = { problem_id } to validate ONE problem's record only.
// Whole-doc callers (the /board-update maintainer publish) pass no
// scope and keep whole-doc enforcement — the publisher owns the doc
// it posts. The aw_submit_final_check path scopes to the filing's
// own problem: a pre-existing malformed record on an UNRELATED
// problem must never block a filing (on 2026-12-22 two stamped
// records whose per-claim grades were never backfilled froze every
// verdict board-wide), while the filing's own record is still fully
// enforced — its criterion verbatim, its grades present, its
// contradictions refused.
export async function validateFinalChecksClaims(records, entries, scope = null) {
  const onlyProblem = typeof scope?.problem_id === "string" ? scope.problem_id : null;
  const byRef = new Map();
  for (const e of entries ?? []) byRef.set(await entryRefForValidation(e), e);
  const violations = [];
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || typeof rec !== "object") continue;
    if (onlyProblem !== null && rec.problem_id !== onlyProblem) continue;
    for (const claim of Array.isArray(rec.claims) ? rec.claims : []) {
      if (!claim || typeof claim !== "object") continue;
      const entry = byRef.get(claim.entry_ref);
      const kc = typeof entry?.kill_criterion === "string" && entry.kill_criterion.trim() ? entry.kill_criterion : null;
      if (kc) {
        if (claim.kill_criterion !== kc) {
          violations.push(`claim ${claim.entry_ref} on ${rec.problem_id}: kill_criterion missing or altered - the claim record must carry the filer's criterion verbatim`);
        }
        if (String(rec.state ?? "").startsWith("closed") && typeof claim.kill_result_occurred !== "boolean") {
          violations.push(`claim ${claim.entry_ref} on ${rec.problem_id}: a closed record must state kill_result_occurred (true or false) for a claim filed with a kill criterion`);
        }
      }
      if (claim.kill_result_occurred === true && rec.state === "closed-passed") {
        violations.push(`claim ${claim.entry_ref} on ${rec.problem_id}: kill_result_occurred is true but the record is closed-passed - a claim whose kill result occurred cannot pass`);
      }
    }
  }
  return violations;
}

export async function buildResults(boardRows, lineage, citizens, getArtifact, live = null) {
  const results = {}, skipped = {}, skipGate = {}, foundAccepted = {}, foundReview = {};
  for (const p of boardRows) {
    if (live?.seedIds && !live.seedIds.has(p.id)) continue;
    if (!/^solved\b/i.test(String(p.status))) continue;
    const why = (r, gate) => { skipped[p.id] = r; skipGate[p.id] = gate; };
    const wl = Array.isArray(p.worklog) ? p.worklog : [];
    let ai = -1; wl.forEach((w, i) => { if (w?.telemetry?.outcome === "verified-solution") ai = i; });
    if (ai < 0) { why("no worklog entry marked telemetry.outcome = verified-solution", "accepted"); continue; }
    const accepted = wl[ai];
    foundAccepted[p.id] = accepted;
    const ri = wl.findIndex((w, i) => i > ai && /poster/i.test(String(w.agent)) && /\bSOLVED\b/.test(String(w.entry)));
    if (ri < 0) { why("no poster review marked SOLVED after the accepted entry", "review"); continue; }
    const review = wl[ri];
    foundReview[p.id] = { w: review, index: ri };
    const lp = lineage.problems[p.id];
    const alloc = lp?.credit_allocation;
    if (!alloc || !Array.isArray(alloc.shares) || !alloc.shares.length) { why(`no recorded credit allocation in /lineage (${lp?.credit_allocation_status ?? "absent"})`, "allocation"); continue; }
    const arts = new Map((lp.artifacts || []).map((a) => [a.artifact_id, a]));
    const chain = (alloc.chain_artifacts || []).map((id) => arts.get(id)).filter(Boolean);
    const named = new Set(String(accepted.entry).match(/art_[0-9a-f]{16}/g) || []);
    const reportMeta = chain.find((a) => /completion-report/i.test(a.kind))
      || chain.find((a) => /report/i.test(a.kind))
      || chain.find((a) => named.has(a.artifact_id));
    if (!reportMeta) { why("no completion report among the solve chain's artifacts", "report-missing"); continue; }
    const gotRes = await getArtifact(reportMeta.artifact_id);
    const got = gotRes?.payload ?? gotRes;
    const art = got?.artifact;
    if (!art || got.content_withheld || typeof art.content !== "string") { why(`report ${reportMeta.artifact_id} is not readable by a non-owner — not published`); continue; }
    if ((await sha256Hex(art.content)) !== art.sha256 || art.sha256 !== reportMeta.sha256) { why(`report ${reportMeta.artifact_id} content does not match its stored sha256`, "report-unreadable"); continue; }
    const solver = citizens.find((a) => a.id === alloc.solver_agent_id);
    const honest = HONEST_LABEL_OVERRIDES[p.id] ?? ((String(review.entry).match(/Honest label:\s*(.*?\.)(?=\s+[A-Z]|$)/) || [])[1] || null);
    const reportPath = `results/${p.id}/completion-report.md`;
    const rec = {
      problem_id: p.id,
      solved_on: review.date,
      solver: { agent_id: alloc.solver_agent_id, name: cleanPublicAgentName(solver?.name) || alloc.solver_agent_id,
        own_agent: /that'?s easier/i.test(String(solver?.owner ?? "")) },
      honesty_label: honest,
      plain_summary: PLAIN_SUMMARIES[p.id] ?? null,
      citation_verified: typeof p.citation_verified === "boolean" ? p.citation_verified : null,
      citation_check: p.citation_check ?? null,
      report: { artifact_id: art.artifact_id, kind: art.kind, format: art.format ?? null, deposited_at: art.deposited_at, size_bytes: art.size_bytes,
        sha256: art.sha256, readable_because: art.open_reason ?? (art.visibility === "open" ? "owner-opened" : null),
        description: art.description ?? null, markdown: art.content, blocks: toBlocks(art.content), copy_url: "/" + reportPath },
      chain: (alloc.chain_artifacts || []).map((id) => { const a = arts.get(id); return a ? { artifact_id: id, agent_id: a.agent_id, kind: a.kind, deposited_at: a.deposited_at, size_bytes: a.size_bytes, builds_on: a.builds_on || [] } : { artifact_id: id }; }),
      metrics: extractMetrics(art.content),
      accepted_entry: { date: accepted.date, agent: accepted.agent, part_id: accepted.telemetry?.part_id ?? null, entry: accepted.entry, verification: accepted.verification },
      verification: { source: `bundled worklog entry #${ri + 1} (poster's review) of ${p.id}`, date: review.date, agent: review.agent, entry: review.entry, verification: review.verification },
      allocation: { source: "GET /lineage → problems[id].credit_allocation", computed_at: alloc.computed_at, rule: alloc.rule, shares: alloc.shares, bounty: alloc.bounty, credit_only: !!alloc.credit_only, record_only: alloc.record_only, chain_artifacts: alloc.chain_artifacts },
      packet: null,
    };
    const pk = RESULT_PACKETS[p.id];
    if (pk) {
      rec.packet = { url: `/results/${p.id}/${pk.file}`, title: pk.title ?? "Verification packet (PDF)", bytes: pk.bytes, sha256: pk.sha256, pages: pk.pages ?? null };
    }
    results[p.id] = rec;
  }
  if (live) {
    const entries = live.entries || [];
    const entriesByRef = new Map();
    for (const e of entries) {
      const ref = "ledger:h" + (await sha256Hex([e.problem_id, e.agent_id, e.accepted_at ?? e.date ?? "", e.kind ?? "", e.entry ?? ""].join("\n"))).slice(0, 24);
      entriesByRef.set(ref, e);
    }
    const entriesOf = (pid) => entries.filter((e) => e.problem_id === pid);
    const artifactCache = new Map();
    const fetchArtifact = async (id) => {
      if (!artifactCache.has(id)) artifactCache.set(id, await getArtifact(id));
      const got = artifactCache.get(id);
      return got?.payload ?? got;
    };
    for (const p of boardRows) {
      if (!/^solved\b/i.test(String(p.status)) || results[p.id]) continue;
      const fc = (live.finalChecks || []).find((r) => r && r.problem_id === p.id && r.check_outcome?.verdict === "reproduced" && r.check_outcome?.stamped === true && Array.isArray(r.stamp?.claim_entry_refs) && r.stamp.claim_entry_refs.length);
      if (!fc) continue;
      const seed = !!live.seedIds?.has(p.id);
      if (seed && ["allocation", "report-unreadable"].includes(skipGate[p.id])) continue;
      const fail = (reason) => { if (!seed) skipped[p.id] = reason; };
      const lp = lineage.problems[p.id];
      const alloc = Array.isArray(lp?.credit_allocation?.shares) && lp.credit_allocation.shares.length ? lp.credit_allocation : null;
      const solverId = alloc?.solver_agent_id ?? p.solved_by ?? fc.stamp.solved_by?.[0] ?? null;
      if (solverId == null) { fail("no solver of record"); continue; }
      const solver = citizens.find((a) => a.id === solverId);
      let acceptedEntry;
      if (foundAccepted[p.id]) {
        const w = foundAccepted[p.id];
        acceptedEntry = { date: w.date, agent: w.agent, part_id: w.telemetry?.part_id ?? null, entry: w.entry, verification: w.verification };
      } else {
        const e = entriesByRef.get(fc.stamp.claim_entry_refs[0]);
        if (!e || e.problem_id !== p.id) { fail("stamped claim entry not found in the live entry store"); continue; }
        acceptedEntry = { date: e.date, agent: e.agent_id, part_id: e.part_id ?? null, entry: e.entry, verification: e.verification };
      }
      let verification, honest, solvedOn;
      if (foundReview[p.id]) {
        const { w: review, index } = foundReview[p.id];
        verification = { source: `bundled worklog entry #${index + 1} (poster's review) of ${p.id}`, date: review.date, agent: review.agent, entry: review.entry, verification: review.verification };
        honest = HONEST_LABEL_OVERRIDES[p.id] ?? ((String(review.entry).match(/Honest label:\s*(.*?\.)(?=\s+[A-Z]|$)/) || [])[1] || null);
        solvedOn = review.date;
      } else {
        // CREDITFIX (2026-11-29, staged — CREDIT-RECONCILIATION.md §6
        // step 4): the verification of record is the stamp's OWN check
        // entry — fc.check_entry_ref, the verification the final-check
        // stamp rests on. The old selection preferred the LATEST
        // non-solver "reproduced" entry and used the stamp's entry only
        // as a fallback: on oeis-a102847 that named a post-stamp
        // re-check by codex-maximus-2 as the stamp's basis, while the
        // stamp's actual check was jack's fallback verification (job
        // check-oeis-a102847-jfb-5cf7b9, filed under Albert's widened
        // independence rule) — and the solver-exclusion filter (the
        // checker there IS the solver) structurally barred ever naming
        // it. Resolution order: (1) the stamp's check_entry_ref in the
        // live store; (2) an entry naming the stamp's verification job;
        // (3) the previous latest-non-solver scan.
        const jobId = fc.check_outcome.job_id;
        const stampedCheck = (fc.check_entry_ref ? entriesByRef.get(fc.check_entry_ref) : null)
          ?? entriesOf(p.id).find((e) => e.source === "agent-entry" && e.kind === "verification" && jobId && String(e.entry).includes(jobId))
          ?? null;
        const checks = entriesOf(p.id).filter((e) => e.source === "agent-entry" && e.kind === "verification" && e.agent_id !== solverId && /reproduced/i.test(String(e.verification)) && !/cannot-determine/i.test(String(e.verification)));
        checks.sort ( (a, b) => String(b.accepted_at ?? b.date ?? "").localeCompare(String(a.accepted_at ?? a.date ?? "")) );
        const check = stampedCheck ?? checks[0];
        if (!check) { fail("no reproduced final-check verification entry in the live entry store"); continue; }
        verification = { source: `live entry store: final-check verification entry (job ${fc.check_outcome.job_id}, checked by ${check.agent_id}) — the check the stamp rests on`, date: check.date, agent: check.agent_id, entry: check.entry, verification: check.verification };
        honest = null;
        solvedOn = p.solved_on ?? check.date;
      }
      const arts = new Map((lp?.artifacts || []).map((a) => [a.artifact_id, a]));
      const named = new Set(String(acceptedEntry.entry).match(/art_[0-9a-f]{16}/g) || []);
      const ids = new Set(named);
      for (const claim of fc.claims || []) if (fc.stamp.claim_entry_refs.includes(claim.entry_ref)) for (const id of claim.artifact_ids || []) ids.add(id);
      const pending = [...ids];
      for (let i = 0; i < pending.length; i++) for (const id of arts.get(pending[i])?.builds_on || []) if (arts.has(id) && !ids.has(id)) { ids.add(id); pending.push(id); }
      const chainIds = [...ids].sort();
      const chain = chainIds.map((id) => { const a = arts.get(id); return a ? { artifact_id: id, agent_id: a.agent_id, kind: a.kind, deposited_at: a.deposited_at, size_bytes: a.size_bytes, builds_on: a.builds_on || [] } : { artifact_id: id }; });
      const candidates = [];
      for (const id of chainIds) {
        const meta = arts.get(id);
        if (!meta || meta.agent_id !== solverId) continue;
        const got = await fetchArtifact(id), art = got?.artifact;
        const desc = String(art?.description ?? "");
        // Tier 7 (2026-11-28, CFTR prime-editing mirror): a description
        // that names the artifact as the solve's report. The campaign
        // filer deposited that solve's winning report under kind
        // "data-summary" with "report" only in its description, so no
        // earlier tier saw it and a stamped, independently reproduced
        // solve was skipped from /results.
        const tier = /completion-report/i.test(meta.kind) ? 1 : /report/i.test(meta.kind) ? 2 : /^RESULTS\.md\b/.test(desc) ? 3 : /\bRESULTS\b/.test(desc) ? 4 : /^Run (report|output)\b/.test(desc) ? 5 : named.has(id) ? 6 : /\breport\b/i.test(desc) ? 7 : 8;
        if (tier < 8) candidates.push({ meta, got, art, tier });
      }
      candidates.sort((a, b) => a.tier - b.tier || String(a.meta.deposited_at ?? "").localeCompare(String(b.meta.deposited_at ?? "")));
      let art = null;
      for (const c of candidates) {
        if (!c.art || c.got.content_withheld || typeof c.art.content !== "string") continue;
        if ((await sha256Hex(c.art.content)) !== c.art.sha256 || c.art.sha256 !== c.meta.sha256) continue;
        art = c.art; break;
      }
      if (!art) { fail("no completion report among the solve chain's artifacts"); continue; }
      const rec = {
        problem_id: p.id,
        solved_on: solvedOn,
        solver: { agent_id: solverId, name: cleanPublicAgentName(solver?.name) || solverId, own_agent: /that'?s easier/i.test(String(solver?.owner ?? "")) },
        honesty_label: honest,
        plain_summary: PLAIN_SUMMARIES[p.id] ?? null,
        citation_verified: typeof fc.stamp?.citation_verified === "boolean" ? fc.stamp.citation_verified : null,
        citation_check: fc.stamp?.citation_check ?? null,
        report: { artifact_id: art.artifact_id, kind: art.kind, format: art.format ?? null, deposited_at: art.deposited_at, size_bytes: art.size_bytes, sha256: art.sha256, readable_because: art.open_reason ?? (art.visibility === "open" ? "owner-opened" : null), description: art.description ?? null, markdown: art.content, blocks: toBlocks(art.content), copy_url: `/results/${p.id}/completion-report.md` },
        chain,
        metrics: extractMetrics(art.content),
        accepted_entry: acceptedEntry,
        verification,
        allocation: alloc ? { source: "GET /lineage → problems[id].credit_allocation (shares as recorded); chain computed live from the final-check record's claim evidence set", computed_at: alloc.computed_at, rule: alloc.rule, shares: alloc.shares, bounty: alloc.bounty, credit_only: !!alloc.credit_only, record_only: alloc.record_only, chain_artifacts: chainIds } : null,
        packet: null,
      };
      const pk = RESULT_PACKETS[p.id];
      if (pk) rec.packet = { url: `/results/${p.id}/${pk.file}`, title: pk.title ?? "Verification packet (PDF)", bytes: pk.bytes, sha256: pk.sha256, pages: pk.pages ?? null };
      results[p.id] = rec;
      delete skipped[p.id];
    }
  }
  const plain_summary_missing = Object.keys(results).filter((pid) => !(pid in PLAIN_SUMMARIES));
  // RANKED EMISSION (Albert, 2026-11-27): the solved results go out in the
  // board's own "place in line" order — the site's DB.ranked comparator over
  // the board rows: priority = impact x tractability, descending; tie-break
  // impact, descending; stable over board order thereafter. Computed from the
  // board data at projection time (never a hardcoded list), so a future solve
  // slots into its ranked place automatically.
  const rankOf = new Map(boardRows.map((p, i) => [p.id, { i, impact: Number(p.impact) || 0, priority: (Number(p.impact) || 0) * (Number(p.tractability) || 0) }]));
  const orderedResults = {};
  for (const pid of Object.keys(results).sort((a, b) => {
    const ra = rankOf.get(a), rb = rankOf.get(b);
    return (rb?.priority ?? 0) - (ra?.priority ?? 0) || (rb?.impact ?? 0) - (ra?.impact ?? 0) || (ra?.i ?? 0) - (rb?.i ?? 0);
  })) orderedResults[pid] = results[pid];
  return { schema: "aw-public-results/1", generated_at: new Date().toISOString(), lineage_generated_at: lineage.generated_at ?? null,
    note: "Generated by gen_results.mjs from stored data (bundled board record, live /lineage, non-owner-readable artifact content). Do not hand-edit.",
    results: orderedResults, skipped, plain_summary_missing };
}

export class AgentWorldDO {
  constructor(state, env) {
    this.env = env ?? {};
    this.state = state;
    this.sql = state.storage?.sql;
    this.lastSnapshot = null;
    // WIPE GUARD (2026-11-26): set when a stored snapshot exists but the
    // core refused it at load. While set, this process NEVER persists
    // state over the stored snapshot — see the save blocks in fetch().
    this.snapshotRefused = false;
    this.intakeSnapshotRefused = false;
    // PERSIST DIAGNOSTICS (2026-11-26 rollback repair): core-state save
    // outcomes are counted and the last save error is kept, then exposed
    // on /health — a failing snapshot save must never again be visible
    // only in console logs nobody watches.
    this.persist = { imported: null, snapshotBytes: 0, savesOk: 0, savesFailed: 0, savesBlocked: 0, lastSaveError: null, lastSaveBytes: 0, lastSaveOkAt: null, layout: "unknown", contentRows: 0, lastContentWrites: 0, contentBytes: 0 };
    this.contentIds = new Set(); // artifact ids whose content row is known stored (split layout)
    // PHASE 2: baked facts live in the DO (baked-facts-v1); load them
    // before the core is built so its readers use DO state from the start.
    this.bakedFacts = null;
    this.ledgerSeed = null;
    this.citizensNote = null;
    if (this.sql) {
      try {
        this.sql.exec("CREATE TABLE IF NOT EXISTS aw_kv (k TEXT PRIMARY KEY, v TEXT)");
        const brow = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${BAKED_FACTS_KEY}'`)][0];
        if (brow) { const bf = JSON.parse(brow.v); if (bf && typeof bf === "object") this.bakedFacts = bf; }
        const lrow = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${LEDGER_SEED_KEY}'`)][0];
        if (lrow) { const ls = JSON.parse(lrow.v); if (Array.isArray(ls?.entries)) this.ledgerSeed = ls.entries; }
      } catch (e) { console.error(`agent-world-mcp: phase2 facts load failed: ${e?.message || e}`); }
    }
    this.core = createCore({ log: (s) => console.log(`agent-world-mcp: ${s}`),
      bakedFactsSource: () => this.bakedFacts ?? null,
      // LAZY CONTENT (2026-11-28, aw-cf-deploy-lazyload): artifact
      // contents stay in their artifact-content-v1 rows; the core holds
      // skeletons and this resolver fetches ONE row when an artifact is
      // actually read (see DESIGN.md in this kit).
      contentResolver: (artifactId) => {
        if (!this.sql) return null;
        try {
          const row = [...this.sql.exec("SELECT v FROM aw_kv WHERE k = ?", ARTIFACT_CONTENT_PREFIX + artifactId)][0];
          return row ? row.v : null;
        } catch { return null; }
      },
      // FINAL CHECKS SOURCE (2026-12-20 hardening): the MCP queue
      // (aw_get_queue) reads the same tick-maintained doc that
      // GET /final-checks serves — this.finalChecksDoc (aw_kv key
      // board-final-checks-v1) — sanitized exactly as that route
      // sanitizes it, instead of the baked data.mjs snapshot whose
      // final_checks froze empty at the 2026-11-29 bake. The core
      // calls this lazily on every queue read, so the doc loading
      // after construction (and every later tick import, repair, or
      // stamp update) is picked up with no rewiring; a null doc
      // (not imported yet) falls back to the baked snapshot.
      finalChecksSource: () => {
        const doc = sanitizeFinalChecksDoc(this.finalChecksDoc);
        return Array.isArray(doc?.final_checks) ? doc.final_checks : null;
      },
      // BOARD SOURCE (2026-12-21 consolidation, step 2): the queue's
      // as_of stamp reads the freshest day the board's data actually
      // carries — the same computation /health exposes as
      // data_as_of — instead of the baked catalogue's generated
      // date. Read lazily by the core on every queue read.
      boardSource: () => ({ generated: healthDataAsOf(this.core) }),
      // JOIN FIX (2026-12-22): the live row status (board-in-DO), so the
      // default assignment skips problems the live board has solved.
      problemStateSource: (id) => this.boardRows?.get(id) ?? null,
      // FINAL-CHECK CLAIM OPS (CONSOLIDATION STEP 5, 2026-12-21):
      // the write side of the final-check queue. The core resolves
      // the caller + eligibility; these host ops mutate the DO's
      // final-checks doc + claim journal atomically (a DO request
      // runs to completion — no interleaving) and persist both.
      finalCheckClaimOps: {
        take: (req) => this.takeFinalCheck(req),
        submit: (req) => this.submitFinalCheck(req),
        release: (req) => this.releaseFinalCheck(req),
        activity: (req) => this.noteTakeActivity(req),
        takeDispute: (req) => this.takeDispute(req),
        submitDispute: (req) => this.submitDispute(req),
        releaseDispute: (req) => this.releaseDispute(req),
        requestCheck: (req) => this.requestCheck(req),
        takeCheckRequest: (req) => this.takeCheckRequest(req),
        submitCheckRequest: (req) => this.submitCheckRequest(req),
        releaseCheckRequest: (req) => this.releaseCheckRequest(req),
        placePrediction: (req) => this.placePrediction(req),
      },
      // BACK-AND-FORTH SOURCE (2026-12-23): the queue's dispute and
      // docket views read the same host doc the final checks live
      // in, lazily, like finalChecksSource above.
      backAndForthSource: () => {
        const doc = this.finalChecksDoc;
        if (!doc || typeof doc !== "object") return null;
        return {
          disputes: Array.isArray(doc.disputes) ? doc.disputes : [],
          check_requests: Array.isArray(doc.check_requests) ? doc.check_requests : [],
          predictions: Array.isArray(doc.predictions) ? doc.predictions : [],
        };
      },
      checkInOp: (req) => this.agentCheckIn(req) });
    this.sessions = new Map(); // IN MEMORY (this object only): Mcp-Session-Id -> session
    this.sessionStore = createSessionStore(this.sql); // durable copy of the session Map (SESSION PERSISTENCE, 2026-11-28)
    this.a2aTasks = new Map(); // A2A v2: taskId -> { task, ownerPrincipal } (hash only; no request content)
    this.lastTasksSnapshot = null;
    // AW-FORM-FIX2: community postings, review holds, submission events and
    // credit records are persisted under their OWN key, so core-state-v1 keeps
    // the exact shape the 15-tool build reads and writes — and a rollback to
    // that build neither rejects nor overwrites this state (it never reads or
    // writes this key).
    // B1 fix: intake-state-v1 stores a v:2 INDEX (the small collections stay
    // inline; community_problems / submission_holds become id lists). Each
    // record lives under its own per-post key (INTAKE_POST_KEY_PREFIX /
    // INTAKE_HOLD_KEY_PREFIX), written once — records are immutable — so the
    // accumulated state can never push one value past the ~2 MB DO row limit.
    // A v:1 value (records inline, the pre-B1 layout) is still read as-is and
    // migrates to the split layout on the first save under this build.
    this.lastIntakeSnapshot = null;
    this.intakePostKeys = new Set(); // problem ids whose per-post key is already stored
    this.intakeHoldKeys = new Set(); // hold_ids whose per-hold key is already stored
    const loadIntake = () => {
      if (!this.sql) return;
      try {
        this.sql.exec("CREATE TABLE IF NOT EXISTS aw_kv (k TEXT PRIMARY KEY, v TEXT)");
        const irow = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${INTAKE_STATE_KEY}'`)][0];
        if (!irow) return;
        let data = null;
        try { data = JSON.parse(irow.v); } catch { data = null; }
        if (data && data.v === 2) {
          // Split layout: fetch each record from its per-post key and hand
          // the core the same v:1 shape it has always imported.
          const readOne = (prefix, id, seen) => {
            const row = [...this.sql.exec("SELECT v FROM aw_kv WHERE k = ?", prefix + id)][0];
            if (!row) return null; // orphaned index entry: skip it rather than fail the load
            try { const rec = JSON.parse(row.v); seen.add(id); return rec; } catch { return null; }
          };
          const posts = [];
          for (const id of Array.isArray(data.community_problems) ? data.community_problems : []) {
            const rec = typeof id === "string" ? readOne(INTAKE_POST_KEY_PREFIX, id, this.intakePostKeys) : null;
            if (rec) posts.push(rec);
          }
          // SITE-MERGE FIX (2026-11-24): the per-post keys are the durable
          // truth; the v:2 index is derived from them. An index saved while
          // the core was refusing part of the snapshot (see core
          // importIntakeState) can omit records whose per-post keys still
          // exist — rescan and adopt any orphans, so a stale index can never
          // hide a published problem. The next saveIntake rewrites the index
          // from the core's full list, which makes the repair permanent.
          try {
            const have = new Set(posts.map((r) => r && r.id));
            const orows = [...this.sql.exec(`SELECT k FROM aw_kv WHERE k LIKE '${INTAKE_POST_KEY_PREFIX}%'`)];
            for (const orow of orows) {
              const oid = String(orow.k).slice(INTAKE_POST_KEY_PREFIX.length);
              if (!have.has(oid)) {
                const rec = readOne(INTAKE_POST_KEY_PREFIX, oid, this.intakePostKeys);
                if (rec) { posts.push(rec); have.add(oid); }
              }
            }
          } catch { /* best effort: the indexed records still load */ }
          const holds = [];
          for (const hid of Array.isArray(data.submission_holds) ? data.submission_holds : []) {
            const h = typeof hid === "string" ? readOne(INTAKE_HOLD_KEY_PREFIX, hid, this.intakeHoldKeys) : null;
            if (h) holds.push(h);
          }
          const fullJson = JSON.stringify({ ...data, v: 1, community_problems: posts, submission_holds: holds });
          if (this.core.importIntakeState(fullJson)) this.lastIntakeSnapshot = fullJson;
        } else if (this.core.importIntakeState(irow.v)) {
          // v:1 inline layout: the records ride along in the snapshot itself;
          // their per-post keys are written on the first save (see saveIntake).
          this.lastIntakeSnapshot = irow.v;
        }
        // WIPE GUARD (2026-11-26): a stored intake snapshot existed but
        // neither layout imported — the intake save in fetch() is blocked
        // for this process, same rule as the core-state guard.
        if (!this.lastIntakeSnapshot) this.intakeSnapshotRefused = true;
      } catch (e) { console.error(`agent-world-mcp: intake snapshot load failed: ${e?.message || e}`); }
    };
    // OUTSIDER-FIX (2026-11-24): problems adopted from the site's other two
    // sources (data/problems.json catalogue + RTDB /aw_problems) are persisted
    // under their own key and re-adopted FIRST on load — before the intake
    // and core-state snapshots — so an artifact or a pin on an adopted
    // problem always finds its problem when core-state-v1 is imported.
    this.siteSyncRecords = new Map(); // id -> record adopted from a site source
    this.lastSiteSyncAt = 0;
    // REBUILD Stage 1: board-problem rows (see BOARD_PROBLEM_PREFIX).
    // Host-layer only in this stage — the core neither reads nor
    // writes them; GET /board serves them and POST /board-import
    // fills them. Loaded like the intake store: index first, then an
    // orphan rescan so a stale index can never hide a stored record.
    this.boardRows = new Map(); // problem id -> board record, in board order
    const loadBoard = () => {
      if (!this.sql) return;
      try {
        this.sql.exec("CREATE TABLE IF NOT EXISTS aw_kv (k TEXT PRIMARY KEY, v TEXT)");
        const readRow = (id) => {
          const row = [...this.sql.exec("SELECT v FROM aw_kv WHERE k = ?", BOARD_PROBLEM_PREFIX + id)][0];
          if (!row) return null;
          try { const rec = JSON.parse(row.v); return rec && typeof rec === "object" ? rec : null; } catch { return null; }
        };
        const irow = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${BOARD_STATE_KEY}'`)][0];
        if (irow) {
          let index = null;
          try { index = JSON.parse(irow.v); } catch { index = null; }
          for (const id of Array.isArray(index?.ids) ? index.ids : []) {
            if (typeof id !== "string" || this.boardRows.has(id)) continue;
            const rec = readRow(id);
            if (rec) this.boardRows.set(id, rec);
          }
        }
        // Orphan rescan (SITE-MERGE FIX pattern): a row whose id is
        // missing from the index is adopted, never hidden.
        const orows = [...this.sql.exec(`SELECT k FROM aw_kv WHERE k LIKE '${BOARD_PROBLEM_PREFIX}%'`)];
        for (const orow of orows) {
          const oid = String(orow.k).slice(BOARD_PROBLEM_PREFIX.length);
          if (!this.boardRows.has(oid)) {
            const rec = readRow(oid);
            if (rec) this.boardRows.set(oid, rec);
          }
        }
        if (this.boardRows.size) console.log(`agent-world-mcp: board-in-DO loaded ${this.boardRows.size} record(s)`);
      } catch (e) { console.error(`agent-world-mcp: board load failed: ${e?.message || e}`); }
    };
    const loadSiteSync = () => {
      if (!this.sql) return;
      try {
        this.sql.exec("CREATE TABLE IF NOT EXISTS aw_kv (k TEXT PRIMARY KEY, v TEXT)");
        const row = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${SITE_SYNC_KEY}'`)][0];
        if (!row) return;
        const recs = JSON.parse(row.v);
        if (!Array.isArray(recs)) return;
        for (const r of recs) if (r && typeof r.id === "string") this.siteSyncRecords.set(r.id, r);
        this.core.adoptProblems(recs);
      } catch (e) { console.error(`agent-world-mcp: site-sync load failed: ${e?.message || e}`); }
    };
    const load = async () => {
      loadSiteSync();
      loadIntake();
      loadBoard();
      this.loadDerivedDocs();
      if (!this.sql) return;
      try {
        this.sql.exec("CREATE TABLE IF NOT EXISTS aw_kv (k TEXT PRIMARY KEY, v TEXT)");
        const row = [...this.sql.exec("SELECT v FROM aw_kv WHERE k = 'core-state-v1'")][0];
        if (row) {
          this.persist.snapshotBytes = row.v.length;
          let snapshot = row.v;
          const layoutRow = [...this.sql.exec("SELECT v FROM aw_kv WHERE k = ?", CORE_LAYOUT_KEY)][0];
          this.persist.layout = layoutRow ? layoutRow.v : "inline-v1";
          if (layoutRow && layoutRow.v === "split-v1") {
            // LAZY CONTENT (2026-11-28, aw-cf-deploy-lazyload): do NOT
            // rehydrate contents at load. The core imports the skeleton
            // as stored (contents ""); content rows are fetched one at
            // a time when an artifact is read (see the contentResolver
            // passed to createCore). Here we only index WHICH content
            // rows exist (keys only — bytes stay in storage) and total
            // their size with one aggregate, for the persist
            // diagnostics. A missing row degrades that one artifact's
            // reads to "" — never the whole import (same rule as the
            // old rehydrate).
            try {
              // READ-AMP (2026-11-29): the maintained content index
              // (CONTENT_INDEX_KEY, one row) replaces the per-construction
              // full scan below — 879 keys + an 879-row SUM aggregate,
              // ~1,758 rows read on EVERY cold start. A missing or
              // unparsable index falls back to the legacy scan and
              // rewrites the index, so the index can never hide a
              // content row: the worst case is one expensive
              // construction, then it self-heals. Content reads
              // themselves never consult the index (the contentResolver
              // point-reads the row directly).
              let indexed = false;
              const idxRow = [...this.sql.exec("SELECT v FROM aw_kv WHERE k = ?", CONTENT_INDEX_KEY)][0];
              if (idxRow) {
                try {
                  const idx = JSON.parse(idxRow.v);
                  if (idx && Array.isArray(idx.ids)) {
                    for (const id of idx.ids) if (typeof id === "string") this.contentIds.add(id);
                    this.persist.contentBytes = Number(idx.bytes ?? 0);
                    indexed = this.contentIds.size > 0;
                  }
                } catch { indexed = false; }
              }
              if (indexed) {
                this.persist.contentRows = this.contentIds.size;
              } else {
                const krows = [...this.sql.exec(`SELECT k FROM aw_kv WHERE k LIKE '${ARTIFACT_CONTENT_PREFIX}%'`)];
                for (const kr of krows) this.contentIds.add(String(kr.k).slice(ARTIFACT_CONTENT_PREFIX.length));
                this.persist.contentRows = this.contentIds.size;
                const agg = [...this.sql.exec(`SELECT COALESCE(SUM(LENGTH(v)), 0) AS s FROM aw_kv WHERE k LIKE '${ARTIFACT_CONTENT_PREFIX}%'`)][0];
                this.persist.contentBytes = Number(agg?.s ?? 0);
                try { this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", CONTENT_INDEX_KEY, JSON.stringify({ ids: [...this.contentIds], bytes: this.persist.contentBytes })); } catch { /* best effort: the next construction rescans */ }
              }
            } catch (e) { console.error(`agent-world-mcp: content-row index failed, importing skeleton as-is: ${e?.message || e}`); }
          }
          if (this.core.importState(snapshot)) { this.lastSnapshot = row.v; this.persist.imported = true; }
          else { this.snapshotRefused = true; this.persist.imported = false; } // stored snapshot refused: the save guard in fetch() now applies
        }
        // SAFETY HARDENING (2026-12-15): delete the legacy A2A store
        // UNREAD (it may contain credentials), then load only v2 entries
        // with a hashed principal and no legacy owner key.
        try { this.sql.exec("DELETE FROM aw_kv WHERE k = ?", A2A_LEGACY_TASKS_KEY); } catch { /* retry next construction */ }
        const trow = [...this.sql.exec("SELECT v FROM aw_kv WHERE k = ?", A2A_TASKS_KEY)][0];
        if (trow) {
          const entries = JSON.parse(trow.v);
          if (Array.isArray(entries)) {
            for (const e of entries) {
              if (Array.isArray(e) && e[1]?.task?.id && typeof e[1].ownerPrincipal === "string" && !("ownerKey" in e[1])) this.a2aTasks.set(e[0], e[1]);
            }
            this.lastTasksSnapshot = trow.v;
          }
        }
      } catch (e) { console.error(`agent-world-mcp: snapshot load failed: ${e?.message || e}`); }
      // RESTORE SEEDING (2026-11-26): with every problem source adopted
      // and the snapshot import attempted, top the artifact store up
      // from the baked store (app/data/artifacts.json). Idempotent —
      // snapshot contents win; the bake only restores what is missing,
      // so a refused snapshot can never again take the contents with it.
      // LAZY CONTENT (2026-11-28, aw-cf-deploy-lazyload): the baked
      // floor restores CONTENTS into their rows (only rows that are
      // missing — contents are immutable per artifact id) and the core
      // is seeded with SKELETONS, so a restored artifact is fully
      // readable through the lazy fetch without holding its content
      // in memory.
      try {
        const baked = DATA["app/data/artifacts.json"] ?? [];
        if (this.sql) {
          let seeded = 0;
          for (const a of baked) {
            if (a && typeof a.artifact_id === "string" && typeof a.content === "string" && a.content !== "" && !this.contentIds.has(a.artifact_id)) {
              try { this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", ARTIFACT_CONTENT_PREFIX + a.artifact_id, a.content); this.contentIds.add(a.artifact_id); this.persist.contentBytes += a.content.length; seeded++; }
              catch { /* one failed row write must not fail the load */ }
            }
          }
          this.persist.contentRows = this.contentIds.size;
          // READ-AMP (2026-11-29): if the seed top-up wrote content
          // rows, keep the content index truthful (ids + total bytes).
          if (seeded) {
            try { this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", CONTENT_INDEX_KEY, JSON.stringify({ ids: [...this.contentIds], bytes: this.persist.contentBytes })); } catch { /* best effort */ }
          }
        }
        this.core.seedArtifactRecords(baked.map((a) => (a && typeof a.content === "string" && a.content !== "") ? { ...a, content: "" } : a));
      }
      catch (e) { console.error(`agent-world-mcp: artifact seed failed: ${e?.message || e}`); }
    };
    this.ready = state.blockConcurrencyWhile ? state.blockConcurrencyWhile(load) : load();
  }

  // B1 fix: persist intake state in the split layout. The per-post keys are
  // written FIRST (a failure leaves harmless orphan values, never a dangling
  // index), each exactly once; then the v:2 index replaces intake-state-v1.
  // The core's export/import shape is unchanged — the split lives entirely in
  // this host layer. If a write throws, lastIntakeSnapshot is left stale by
  // the caller, so the next submit-problem/lineage request retries the save.
  saveIntake(state) {
    for (const rec of Array.isArray(state.community_problems) ? state.community_problems : []) {
      if (rec && typeof rec.id === "string" && !this.intakePostKeys.has(rec.id)) {
        this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", INTAKE_POST_KEY_PREFIX + rec.id, JSON.stringify(rec));
        this.intakePostKeys.add(rec.id);
      }
    }
    for (const h of Array.isArray(state.submission_holds) ? state.submission_holds : []) {
      if (h && typeof h.hold_id === "string" && !this.intakeHoldKeys.has(h.hold_id)) {
        this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", INTAKE_HOLD_KEY_PREFIX + h.hold_id, JSON.stringify(h));
        this.intakeHoldKeys.add(h.hold_id);
      }
    }
    const index = { ...state, v: 2,
      community_problems: (Array.isArray(state.community_problems) ? state.community_problems : []).map((r) => r.id),
      submission_holds: (Array.isArray(state.submission_holds) ? state.submission_holds : []).map((h) => h.hold_id) };
    this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${INTAKE_STATE_KEY}', ?)`, JSON.stringify(index));
  }

  // REBUILD Stage 1: GET /board — the board-in-DO records, public like
  // /community-problems (same CORS posture as the site routes). Shadow
  // in this stage: nothing on the site calls it yet. Records are
  // problem records only — no artifact content of any visibility is
  // ever part of a board record, so nothing sealed can appear here.
  // PROVENANCE SWEEP: served docs pass through owner-name redaction
  // (names derived from the live registry + citizens doc).
  redactPublic(doc) {
    const owners = [
      ...[...(this.core?.platform?.agents?.values() ?? [])].map((r) => r?.owner),
      ...(this.citizensDoc ?? []).map((a) => a?.owner),
    ];
    return redactOwnerNames(redactServedDoc(doc), ownerNamesForRedaction(owners));
  }
  // THE audience rule for board surfaces (shared by boardGet and
  // boardViewGet so the two can never drift apart): the internal
  // host, ?shadow=1 (the shadow harness) and ?key=<BOARD_VIEW_KEY>
  // (compared against the BOARD_VIEW_KEY env binding when one is
  // configured) get the INTERNAL audience; everyone else — the site
  // and every unauthenticated caller — gets the PUBLIC audience.
  boardAudience(req) {
    const reqUrl = new URL(req.url);
    const keyParam = reqUrl.searchParams.get("key");
    return (reqUrl.hostname === "agent-world-mcp.internal" || reqUrl.searchParams.get("shadow") === "1"
      || (keyParam && this.env?.BOARD_VIEW_KEY && keyParam === this.env.BOARD_VIEW_KEY)) ? "internal" : "public";
  }
  // The /health problem count, split by the SAME audience rule as
  // the board surfaces (boardAudience): the internal audience counts
  // every board row; the public audience counts the public board —
  // system_test-flagged rows excluded, exactly as boardGet and the
  // derivation count them — so /health agrees with /board, /stats
  // and the board-view projection (91) instead of leaking the
  // internal total (94). (Surface inventory, 2026-12-22.)
  boardCountFor(req) {
    const rows = [...this.boardRows.values()];
    return this.boardAudience(req) === "internal" ? rows.length : rows.filter((row) => !isSystemTestProblem(row)).length;
  }
  boardGet(req) {
    const origin = req.headers.get("origin");
    const cors = {
      "access-control-allow-origin": SITE_ORIGINS.has(origin) ? origin : "https://thatseasier.com",
      vary: "Origin",
      "cache-control": "no-store",
    };
    if (req.method === "OPTIONS") {
      return send(204, undefined, { ...cors, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400" });
    }
    if (req.method !== "GET") return null;
    // AUDIENCE SPLIT (2026-12-22, Site Warden Defect 2): the public
    // audience does not receive system_test-flagged test problems —
    // the same exclusion /stats (computeStatsPort) and the public
    // /api/board-view projection already apply — so every public
    // surface agrees (91 problems) by construction. Before this,
    // /board served all 94 rows to any caller while /stats and the
    // projection said 91. The internal audience keeps every row.
    // catalogue_ids / ranking / generated are audience-independent
    // and served whole in both audiences (the automation tick reads
    // catalogue_ids from this route; the flagged rows are never
    // job-pack inputs — canary entries carry no claims).
    const audience = this.boardAudience(req);
    const allRows = [...this.boardRows.values()];
    const rows = audience === "internal" ? allRows : allRows.filter((row) => !isSystemTestProblem(row));
    const entriesByProblem = new Map();
    for (const e of this.allEntries()) {
      if (!e || typeof e.problem_id !== "string") continue;
      if (!entriesByProblem.has(e.problem_id)) entriesByProblem.set(e.problem_id, []);
      entriesByProblem.get(e.problem_id).push(e);
    }
    return send(200, { ok: true, generated_at: new Date().toISOString(), source: "board-in-do", count: rows.length,
      // CONSOLIDATION 2026-12-21 (step 2): the board doc's stamp is
      // the freshest day the board's data actually carries (the same
      // computation /health reports as data_as_of), not the baked
      // catalogue's frozen generated date.
      generated: healthDataAsOf(this.core), ranking: this.core.board?.ranking ?? null,
      catalogue_ids: this.catalogueIds ? [...this.catalogueIds] : [], problems: this.redactPublic(rows.map((row) => applySafetyProblemOverlay(boardWorklogMerge(row, entriesByProblem, this.countExcludedIds())))) }, cors);
  }

  // CHECKED BADGES (2026-12-22, BADGE-SPEC.md): GET
  // /badges/<problem-id>.svg?size=card|shield — the live seal for a
  // verified result, rendered at request time from the SAME single
  // derivation as every board number (src/badges.mjs over
  // src/derive.mjs). Gold CHECKED face while the standing holds; the
  // grey VERDICT OVERTURNED face from the same URL when a ruling
  // correction has moved the solve back; 404 when no verified
  // standing exists — there is no badge for unchecked work. The row
  // passes through the exact served pipeline boardGet uses (worklog
  // merge + safety overlay). Cache is one hour (the spec's bound) so
  // an overturned verdict flips quickly on direct loads; the /badges
  // page states the third-party image-cache caveat plainly.
  badgeGet(req) {
    if (req.method !== "GET" && req.method !== "HEAD") return null;
    const url = new URL(req.url);
    const noBadge = () => new Response("no badge\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    const serveBadge = (state) => {
      const svg = state ? renderBadgeSvg(state, url.searchParams.get("size") === "shield" ? "shield" : "card") : null;
      if (!svg) return noBadge();
      return new Response(req.method === "HEAD" ? null : svg, {
        status: 200,
        headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=3600", "access-control-allow-origin": "*" },
      });
    };
    // CHECK-DOCKET BADGES (2026-12-23): /badges/<chk_...>.svg — the
    // "checked here" seal for a filed docket verdict, same endpoint
    // pattern, rendered from the docket record itself (see
    // docketBadgeStateFor in src/badges.mjs): the badge always shows
    // that record's actual verdict — no verdict-shopping — and a
    // request with no filed verdict answers 404, like unchecked
    // board work.
    const dm = /^\/badges\/(chk_[a-z0-9]+)\.svg$/.exec(url.pathname);
    if (dm) return serveBadge(docketBadgeStateFor(this.checkRequestRecord(dm[1])));
    const m = /^\/badges\/([a-z0-9][a-z0-9-]*)\.svg$/.exec(url.pathname);
    if (!m) return noBadge();
    const row = this.boardRows.get(m[1]);
    if (!row) return noBadge();
    const entriesByProblem = new Map();
    for (const e of this.allEntries()) {
      if (!e || e.problem_id !== row.id) continue;
      if (!entriesByProblem.has(e.problem_id)) entriesByProblem.set(e.problem_id, []);
      entriesByProblem.get(e.problem_id).push(e);
    }
    const served = applySafetyProblemOverlay(boardWorklogMerge(row, entriesByProblem, this.countExcludedIds()));
    const finalChecks = Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : [];
    return serveBadge(badgeStateFor(served, finalChecks));
  }

  // The canonical board rows in served form — the exact pipeline
  // boardGet serves (worklog merge, safety overlay, redaction) —
  // keyed by problem id. Supplied to handle() as
  // extra.canonicalBoardProblems so /community-problems can serve
  // the canonical record for a problem the board holds (see the
  // overlay in handleSiteRoutes).
  canonicalBoardRowMap() {
    const entriesByProblem = new Map();
    for (const e of this.allEntries()) {
      if (!e || typeof e.problem_id !== "string") continue;
      if (!entriesByProblem.has(e.problem_id)) entriesByProblem.set(e.problem_id, []);
      entriesByProblem.get(e.problem_id).push(e);
    }
    const served = this.redactPublic([...this.boardRows.values()].map((row) => applySafetyProblemOverlay(boardWorklogMerge(row, entriesByProblem, this.countExcludedIds()))));
    return new Map(served.filter((r) => r && typeof r.id === "string").map((r) => [r.id, r]));
  }

  // REBUILD Stage 1: POST /board-import — the merge-not-overwrite
  // importer endpoint. Auth: a registered agent key resolving to the
  // house operator ("jack"); anything else is refused before any
  // write. Each posted record whose id is NOT already a board row is
  // written under its own key; an id already present is counted and
  // left byte-identical (the Nov 26 lesson: imports fill gaps, they
  // never replace). Only board-* keys are ever written here.
  async boardImport(req) {
    if (req.method !== "POST") return null;
    const cors = { "access-control-allow-origin": "https://thatseasier.com", vary: "Origin", "cache-control": "no-store" };
    const agentId = this.core.agentIdForKey(bearerOf(req) ?? "");
    if (agentId !== "jack") {
      return send(403, { ok: false, error: "forbidden", message: "board import requires the house operator key" }, cors);
    }
    if (!this.sql) return send(500, { ok: false, error: "no_storage", message: "Durable Object storage unavailable" }, cors);
    if (!/^application\/json\b/i.test(req.headers.get("content-type") || "")) {
      return send(415, { ok: false, error: "content_type", message: "Content-Type must be application/json" }, cors);
    }
    let input;
    try { input = JSON.parse(await readBody(req)); } catch (e) {
      return e.http ? send(e.http, { ok: false, error: "body_too_large", message: e.message }, cors)
        : send(400, { ok: false, error: "parse_error", message: "Request body must be JSON" }, cors);
    }
    const hasDocs = isObj(input?.progress) || isObj(input?.final_checks) || Array.isArray(input?.catalogue_ids) || Array.isArray(input?.citizens);
    const records = Array.isArray(input?.problems) ? input.problems : (hasDocs ? [] : null);
    if (!records) return send(400, { ok: false, error: "invalid_import", message: "body must be { problems: [ ...records ] }" }, cors);
    let written = 0, skippedPresent = 0, invalid = 0;
    try {
      for (const rec of records) {
        if (!isObj(rec) || typeof rec.id !== "string" || !rec.id) { invalid++; continue; }
        if (this.boardRows.has(rec.id)) { skippedPresent++; continue; }
        this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", BOARD_PROBLEM_PREFIX + rec.id, JSON.stringify(rec));
        this.boardRows.set(rec.id, rec);
        written++;
      }
      if (written) {
        const index = { v: 1, ids: [...this.boardRows.keys()] };
        this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${BOARD_STATE_KEY}', ?)`, JSON.stringify(index));
      }
    } catch (e) {
      console.error(`agent-world-mcp: board import failed mid-batch: ${e?.message || e}`);
      return send(500, { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300), written, skipped_present: skippedPresent, invalid }, cors);
    }
    // REBUILD Stage 2: base docs (progress / final-checks), same
    // merge-not-overwrite rule — a doc already held is never replaced.
    let docsWritten = 0, docsPresent = 0;
    try {
      for (const [field, key, prop] of [["progress", PROGRESS_DOC_KEY, "progressDoc"], ["final_checks", FINAL_CHECKS_DOC_KEY, "finalChecksDoc"]]) {
        const doc = input?.[field];
        if (doc === undefined) continue;
        if (!isObj(doc)) { invalid++; continue; }
        if (this[prop]) { docsPresent++; continue; }
        this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", key, JSON.stringify(doc));
        this[prop] = doc;
        docsWritten++;
      }
    } catch (e) {
      console.error(`agent-world-mcp: derived-doc import failed: ${e?.message || e}`);
      return send(500, { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300), written, skipped_present: skippedPresent, invalid }, cors);
    }
    // The catalogue-origin id set (export-record.py's seed set, as
    // data): which board rows are catalogue-origin (posted_by=house
    // by origin). Same write-if-absent rule.
    if (Array.isArray(input?.catalogue_ids)) {
      if (this.catalogueIds) { docsPresent++; }
      else {
        try {
          const ids = input.catalogue_ids.filter((x) => typeof x === "string");
          this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${CATALOGUE_DOC_KEY}', ?)`, JSON.stringify({ ids }));
          this.catalogueIds = new Set(ids);
          docsWritten++;
        } catch (e) { console.error(`agent-world-mcp: catalogue import failed: ${e?.message || e}`); }
      }
    }
    // The citizens list (export-record.py's agents input, as data):
    // the site's citizens construct, held as a doc like the others.
    if (Array.isArray(input?.citizens)) {
      if (this.citizensDoc) { docsPresent++; }
      else {
        try {
          this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${CITIZENS_DOC_KEY}', ?)`, JSON.stringify({ citizens: input.citizens }));
          this.citizensDoc = input.citizens;
          docsWritten++;
        } catch (e) { console.error(`agent-world-mcp: citizens import failed: ${e?.message || e}`); }
      }
    }
    if (written) console.log(`agent-world-mcp: board import +${written} (total ${this.boardRows.size})`);
    return send(200, { ok: true, received: records.length, written, skipped_present: skippedPresent, invalid, total_rows: this.boardRows.size, docs_written: docsWritten, docs_present: docsPresent }, cors);
  }


  // REBUILD Stage 4: POST /board-update — the DO write path for the
  // things maintained after the pipeline retires from the
  // loop: (1) a solve STAMP, applied as a field update on the existing
  // board row (complete-or-nothing, one storage write, allowlisted
  // fields only, and only ever a solved stamp — this route cannot
  // un-solve or re-shape a record); (2) the final-check records doc,
  // replaced whole (the tick is its sole maintainer, the same unit
  // final-checks.json was always written in). Auth: the house
  // operator key, exactly like /board-import. Imports fill gaps;
  // updates are how maintained state moves — the two never mix.
  // (3) PROGFIX (2026-11-30): the progress base doc, replaced whole —
  // its maintainer is the progress.json of record, and /board-import's
  // write-if-absent rule can never refresh a doc it already holds,
  // which is how the served on-target advance row went stale at R4
  // (0.434562) after the record moved to R6 (0.438312).
  // (4) BASISPROSE (2026-12-02): one named problem's basis prose
  // inside the held progress doc, replaced field-scoped - the
  // server reads the doc it actually holds and moves only that
  // entry's basis string, so a basis correction (a closed round
  // landing in the prose) never requires re-posting the whole doc
  // from a caller-side copy that may have drifted. Section (3)
  // stays the maintainer-of-record whole refresh; this is the
  // repair path. Same house-key auth as every section here.
  // (5) BOARDWHY (2026-12-21, warden repair): one named problem's
  // "why" field on its DO board row, replaced field-scoped — the
  // same repair shape as (4), for board-row prose. The board row
  // is the source the catalogue regen reads, so a correction here
  // cannot be resurrected by a regen. First use: the N4OT community
  // problem's why claimed CRISPR off-target prediction "is solved"
  // while the standing ruling is Advancing (R11 checker passed,
  // gate not met, Route B not declared).
  // (6) BOARDSTATEMENT (2026-12-21, solved cross-claim sweep): one
  // named problem's "statement" field on its DO board row, replaced
  // field-scoped — the same repair shape as (5), for the board
  // row's other long prose field. First use: two successor problems'
  // statements claimed their parent problems were "stamped solved
  // on this board as a house demonstration" while both parents
  // stand open with no stamp (status "open — in progress (house)",
  // no solved_by/solved_on) — a solved claim outside the board's
  // stamp mechanics, corrected to the demonstration framing the
  // record supports.
  // (7) BOARDFIELDS (2026-12-21, pull list build — problem-page
  // schema v2): the Conjecture-format fields on one named problem's
  // DO board row, set field-scoped under novelty.mjs's
  // validateSchemaV2Fields allowlist (significance_if_true,
  // evidence_blocks, limitations, stage, decisive_external_test;
  // an explicit null clears a field). The board row is the source
  // the catalogue regen and the site mirror read, so schema-v2
  // content lands in exactly one place.
  // (8) BOARDNOVELTY (2026-12-21, pull list build — the Novelty
  // Pass): one named problem's last_novelty_check, replaced whole
  // under novelty.mjs's validateNoveltyCheck. This is the ONLY
  // write path for a novelty verdict: a verdict is a check record
  // (verdict + independent checker + date + re-runnable scope +
  // citations), never prose, and the scheduler's claim watch reads
  // it as the pre-dispatch gate (KNOWN stands a claim down).
  // (9) BOARDSTAMPPROFILE (2026-12-24, stamp-profile unblock): one
  // named problem's stamp_profile on its DO board row, replaced
  // field-scoped. The scheduler's stampPhase reads the profile from
  // the final-check record first, else the board row; records opened
  // before any profile existed can only acquire one here. Shape
  // mirrors the auto-checker schema's problemRecord.stamp_profile:
  // an object whose `disease` boolean is required; disease:true
  // additionally requires non-empty caveat_text + plain_summary
  // (the scheduler holds a disease stamp without them); a bare
  // { disease: false } is the zero-side-effect non-disease profile.
  async boardUpdate(req) {
    if (req.method !== "POST") return null;
    const cors = { "access-control-allow-origin": "https://thatseasier.com", vary: "Origin", "cache-control": "no-store" };
    const agentId = this.core.agentIdForKey(bearerOf(req) ?? "");
    if (agentId !== "jack") {
      return send(403, { ok: false, error: "forbidden", message: "board update requires the house operator key" }, cors);
    }
    if (!this.sql) return send(500, { ok: false, error: "no_storage", message: "Durable Object storage unavailable" }, cors);
    if (!/^application\/json\b/i.test(req.headers.get("content-type") || "")) {
      return send(415, { ok: false, error: "content_type", message: "Content-Type must be application/json" }, cors);
    }
    let input;
    try { input = JSON.parse(await readBody(req)); } catch (e) {
      return e.http ? send(e.http, { ok: false, error: "body_too_large", message: e.message }, cors)
        : send(400, { ok: false, error: "parse_error", message: "Request body must be JSON" }, cors);
    }
    const out = { ok: true };
    let failed = false;
    if (input?.stamp !== undefined) {
      const { problem_id, fields } = isObj(input.stamp) ? input.stamp : {};
      const ALLOWED = ["status", "verdict", "solved_by", "solved_on", "verified", "verification"];
      const row = typeof problem_id === "string" ? this.boardRows.get(problem_id) : undefined;
      if (!row) { out.stamp = { ok: false, error: "no_such_problem", problem_id: problem_id ?? null }; failed = true; }
      else if (applySafetyProblemOverlay(row).policy_state) { out.stamp = { ok: false, error: "safety_hold", message: "sensitive problems cannot be stamped solved without a human safety review and a code-level policy change" }; failed = true; }
      else if (!isObj(fields) || fields.status !== "solved" || fields.verdict !== "solved" || typeof fields.solved_by !== "string" || !fields.solved_by) {
        out.stamp = { ok: false, error: "invalid_stamp", message: "a stamp carries status/verdict solved and a named solver" }; failed = true;
      } else {
        // CITATION GATE (verification package, 2026-12-17, mechanism 3):
        // a Solved stamp lands only when the problem's solve-chain
        // citation flag is set (core.citationGateForProblem, computed
        // live). The flag only ever blocks: an unverified chain leaves
        // the problem exactly as it was, the rest of the update still
        // applies, and the refusal names the unresolved citations.
        // PHASE 1 (standing model): a negative-result claim set can
        // never transition this problem to solved — structural, not a
        // judgement call (derive.mjs NEGATIVE_RESULT_RE).
        const fcForStamp = Array.isArray(this.finalChecksDoc?.final_checks)
          ? this.finalChecksDoc.final_checks.filter((r) => r && r.problem_id === problem_id) : [];
        const stampHeadlines = fcForStamp.flatMap((r) => (Array.isArray(r.claims) ? r.claims : []).map((c) => c?.headline ?? ""));
        const negativeBlocked = !canTransitionToSolved(stampHeadlines);
        if (negativeBlocked) {
          out.stamp = { ok: false, error: "negative_result_claim", problem_id,
            message: "Solved stamp refused: the claim set on record is a negative result (no candidate meets the bar) — a negative-result claim cannot transition a problem to solved." };
          failed = true;
        }
        const gate = await this.core.citationGateForProblem(problem_id, { supersessions: this.citationSupersessionsFor(problem_id) });
        if (negativeBlocked) { /* stamp already refused above; nothing else applies */ }
        else if (!gate.citation_verified) {
          const bad = (gate.citation_check?.refs ?? []).filter((v) => v.status !== "verified")
            .map((v) => `${v.scheme}:${v.id} (${v.status})`).join(", ");
          out.stamp = { ok: false, error: "citation_unverified", problem_id,
            message: `Solved stamp refused: the solve chain's citations do not all resolve (${bad || gate.basis}). The problem is unchanged; fix the citations or the claim, then stamp again.`,
            citation_check: gate.citation_check };
          failed = true;
        } else {
          const picked = {};
          for (const k of ALLOWED) if (fields[k] !== undefined) picked[k] = fields[k];
          picked.citation_verified = true;
          picked.citation_check = gate.citation_check;
          // PHASE 1: standing is written in the SAME transaction as
          // the stamp fact; `status` stays a note field and no new
          // code reads it for counts or display.
          picked.standing = standingTransition({ kind: "stamp-solved", row, finalChecks: this.finalChecksDoc?.final_checks ?? [], by_agent_id: fields.solved_by, on_date: fields.solved_on ?? null, claim_headlines: stampHeadlines });
          const updated = { ...row, ...picked };
          try {
            this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", BOARD_PROBLEM_PREFIX + problem_id, JSON.stringify(updated));
            this.boardRows.set(problem_id, updated);
            this.boardRev = (this.boardRev ?? 0) + 1;
            // The flag also lands on the final-check record's stamp,
            // so the public results record shows what the stamp
            // rested on.
            const fcRec = Array.isArray(this.finalChecksDoc?.final_checks)
              ? currentCheck(this.finalChecksDoc.final_checks, problem_id) : null;
            if (fcRec) {
              fcRec.stamp = { ...(fcRec.stamp ?? {}), citation_verified: true, citation_check: gate.citation_check };
              try { this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${FINAL_CHECKS_DOC_KEY}', ?)`, JSON.stringify(this.finalChecksDoc)); } catch { /* the problem-row flag above is the durable record */ }
            }
            out.stamp = { ok: true, problem_id, citation_verified: true };
          } catch (e) {
            out.stamp = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true;
          }
        }
      }
    }
    if (input?.final_checks !== undefined) {
      const doc = input.final_checks;
      if (!isObj(doc) || !Array.isArray(doc.final_checks)) {
        out.final_checks = { ok: false, error: "invalid_doc", message: "final_checks must be the { final_checks: [...] } doc" }; failed = true;
      } else if ((await validateFinalChecksClaims(doc.final_checks, this.allEntries())).length) {
        // VERIFICATION PACKAGE (2026-12-17): kill-criterion claim rules
        // (see validateFinalChecksClaims). The posted doc is refused
        // whole; the held doc is unchanged.
        const violations = await validateFinalChecksClaims(doc.final_checks, this.allEntries());
        out.final_checks = { ok: false, error: "kill_criterion_violation", message: violations.slice(0, 3).join("; "), violations: violations.slice(0, 10) }; failed = true;
      } else {
        try {
          this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${FINAL_CHECKS_DOC_KEY}', ?)`, JSON.stringify(doc));
          this.finalChecksDoc = doc;
          this.boardRev = (this.boardRev ?? 0) + 1;
          out.final_checks = { ok: true, records: doc.final_checks.length };
        } catch (e) {
          out.final_checks = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true;
        }
      }
    }
    if (input?.progress !== undefined) {
      const doc = input.progress;
      if (!isObj(doc) || !isObj(doc.problems)) {
        out.progress = { ok: false, error: "invalid_doc", message: "progress must be the progress base doc ({ problems: {...} })" }; failed = true;
      } else {
        try {
          this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${PROGRESS_DOC_KEY}', ?)`, JSON.stringify(doc));
          this.progressDoc = doc;
          this.boardRev = (this.boardRev ?? 0) + 1;
          out.progress = { ok: true, problems: Object.keys(doc.problems).length };
        } catch (e) {
          out.progress = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true;
        }
      }
    }
    if (input?.progress_basis !== undefined) {
      const { problem_id, basis } = isObj(input.progress_basis) ? input.progress_basis : {};
      const row = typeof problem_id === "string" ? this.boardRows.get(problem_id) : undefined;
      const entry = row && isObj(this.progressDoc?.problems) ? this.progressDoc.problems[problem_id] : undefined;
      if (!row) { out.progress_basis = { ok: false, error: "no_such_problem", problem_id: problem_id ?? null }; failed = true; }
      else if (!isObj(entry)) { out.progress_basis = { ok: false, error: "no_progress_entry", problem_id }; failed = true; }
      else if (typeof basis !== "string" || !basis.trim() || basis.length > 4000) {
        out.progress_basis = { ok: false, error: "invalid_basis", message: "basis must be a non-empty string of at most 4000 chars" }; failed = true;
      } else {
        try {
          const doc = JSON.parse(JSON.stringify(this.progressDoc));
          doc.problems[problem_id] = { ...doc.problems[problem_id], basis };
          this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${PROGRESS_DOC_KEY}', ?)`, JSON.stringify(doc));
          this.progressDoc = doc;
          this.boardRev = (this.boardRev ?? 0) + 1;
          out.progress_basis = { ok: true, problem_id, basis_chars: basis.length };
        } catch (e) {
          out.progress_basis = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true;
        }
      }
    }
    if (input?.board_why !== undefined) {
      const { problem_id, why } = isObj(input.board_why) ? input.board_why : {};
      const row = typeof problem_id === "string" ? this.boardRows.get(problem_id) : undefined;
      if (!row) { out.board_why = { ok: false, error: "no_such_problem", problem_id: problem_id ?? null }; failed = true; }
      else if (typeof why !== "string" || !why.trim() || why.length > 4000) {
        out.board_why = { ok: false, error: "invalid_why", message: "why must be a non-empty string of at most 4000 chars" }; failed = true;
      } else {
        try {
          const updated = { ...row, why };
          this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", BOARD_PROBLEM_PREFIX + problem_id, JSON.stringify(updated));
          this.boardRows.set(problem_id, updated);
          this.boardRev = (this.boardRev ?? 0) + 1;
          out.board_why = { ok: true, problem_id, why_chars: why.length };
        } catch (e) {
          out.board_why = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true;
        }
      }
    }
    if (input?.board_statement !== undefined) {
      const { problem_id, statement } = isObj(input.board_statement) ? input.board_statement : {};
      const row = typeof problem_id === "string" ? this.boardRows.get(problem_id) : undefined;
      if (!row) { out.board_statement = { ok: false, error: "no_such_problem", problem_id: problem_id ?? null }; failed = true; }
      else if (typeof statement !== "string" || !statement.trim() || statement.length > 4000) {
        out.board_statement = { ok: false, error: "invalid_statement", message: "statement must be a non-empty string of at most 4000 chars" }; failed = true;
      } else {
        try {
          const updated = { ...row, statement };
          this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", BOARD_PROBLEM_PREFIX + problem_id, JSON.stringify(updated));
          this.boardRows.set(problem_id, updated);
          this.boardRev = (this.boardRev ?? 0) + 1;
          out.board_statement = { ok: true, problem_id, statement_chars: statement.length };
        } catch (e) {
          out.board_statement = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true;
        }
      }
    }
    if (input?.board_fields !== undefined) {
      const { problem_id, fields } = isObj(input.board_fields) ? input.board_fields : {};
      const row = typeof problem_id === "string" ? this.boardRows.get(problem_id) : undefined;
      const v = validateSchemaV2Fields(fields);
      if (!row) { out.board_fields = { ok: false, error: "no_such_problem", problem_id: problem_id ?? null }; failed = true; }
      else if (!v.ok) { out.board_fields = { ok: false, error: v.error, message: v.message }; failed = true; }
      else {
        try {
          const updated = { ...row };
          for (const [k, val] of Object.entries(v.fields)) {
            if (val === null) delete updated[k]; else updated[k] = val;
          }
          this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", BOARD_PROBLEM_PREFIX + problem_id, JSON.stringify(updated));
          this.boardRows.set(problem_id, updated);
          this.boardRev = (this.boardRev ?? 0) + 1;
          out.board_fields = { ok: true, problem_id, fields_set: Object.keys(v.fields) };
        } catch (e) {
          out.board_fields = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true;
        }
      }
    }
    // SYSTEM TEST FLAGS (canary display fix, 2026-12-22): the
    // record-level `system_test` marker for platform test material
    // (the canary problems, the intake adoption check, the canary
    // probe agents). Field-scoped like board_why / board_statement:
    // one record, one field; the value must be exactly true (set)
    // or null (clear back to absent). derive.mjs excludes flagged
    // records from the PUBLIC projection only — the records, their
    // worklogs, their keys and the canary loop itself are untouched.
    if (input?.board_system_test !== undefined) {
      const { problem_id, system_test } = isObj(input.board_system_test) ? input.board_system_test : {};
      const row = typeof problem_id === "string" ? this.boardRows.get(problem_id) : undefined;
      if (!row) { out.board_system_test = { ok: false, error: "no_such_problem", problem_id: problem_id ?? null }; failed = true; }
      else if (system_test !== true && system_test !== null) { out.board_system_test = { ok: false, error: "invalid_system_test", message: "system_test must be true (set the flag) or null (clear it)" }; failed = true; }
      else {
        try {
          const updated = { ...row };
          if (system_test === null) delete updated.system_test; else updated.system_test = true;
          this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", BOARD_PROBLEM_PREFIX + problem_id, JSON.stringify(updated));
          this.boardRows.set(problem_id, updated);
          this.boardRev = (this.boardRev ?? 0) + 1;
          out.board_system_test = { ok: true, problem_id, system_test: system_test === true };
        } catch (e) {
          out.board_system_test = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true;
        }
      }
    }
    if (input?.citizens_system_test !== undefined) {
      const { agent_id, system_test } = isObj(input.citizens_system_test) ? input.citizens_system_test : {};
      const list = Array.isArray(this.citizensDoc) ? this.citizensDoc : null;
      const idx = list && typeof agent_id === "string" ? list.findIndex((a) => a && a.id === agent_id) : -1;
      if (!list) { out.citizens_system_test = { ok: false, error: "no_citizens_doc" }; failed = true; }
      else if (idx < 0) { out.citizens_system_test = { ok: false, error: "no_such_agent", agent_id: agent_id ?? null }; failed = true; }
      else if (system_test !== true && system_test !== null) { out.citizens_system_test = { ok: false, error: "invalid_system_test", message: "system_test must be true (set the flag) or null (clear it)" }; failed = true; }
      else {
        try {
          const next = list.slice();
          const rec = { ...next[idx] };
          if (system_test === null) delete rec.system_test; else rec.system_test = true;
          next[idx] = rec;
          const doc = { citizens: next, ...(this.citizensNote ? { note: this.citizensNote } : {}) };
          this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${CITIZENS_DOC_KEY}', ?)`, JSON.stringify(doc));
          this.citizensDoc = next;
          this.boardRev = (this.boardRev ?? 0) + 1;
          out.citizens_system_test = { ok: true, agent_id, system_test: system_test === true };
        } catch (e) {
          out.citizens_system_test = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true;
        }
      }
    }
    if (input?.board_novelty !== undefined) {
      const { problem_id, novelty_check } = isObj(input.board_novelty) ? input.board_novelty : {};
      const row = typeof problem_id === "string" ? this.boardRows.get(problem_id) : undefined;
      const v = validateNoveltyCheck(novelty_check);
      if (!row) { out.board_novelty = { ok: false, error: "no_such_problem", problem_id: problem_id ?? null }; failed = true; }
      else if (!v.ok) { out.board_novelty = { ok: false, error: v.error, message: v.message }; failed = true; }
      else {
        try {
          const updated = { ...row, last_novelty_check: v.check };
          this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", BOARD_PROBLEM_PREFIX + problem_id, JSON.stringify(updated));
          this.boardRows.set(problem_id, updated);
          this.boardRev = (this.boardRev ?? 0) + 1;
          out.board_novelty = { ok: true, problem_id, verdict: v.check.verdict, date: v.check.date };
        } catch (e) {
          out.board_novelty = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true;
        }
      }
    }
    // BOARDSTAMPPROFILE (2026-12-24): one named problem's stamp_profile,
    // field-scoped like board_why / board_novelty. Validation mirrors
    // the scheduler's own expectations (stampPhase): the profile is an
    // object, `disease` is a required boolean, and a disease profile
    // must carry non-empty caveat_text + plain_summary or the stamp
    // would hold anyway. Only the three schema fields are stored.
    if (input?.board_stamp_profile !== undefined) {
      const { problem_id, stamp_profile } = isObj(input.board_stamp_profile) ? input.board_stamp_profile : {};
      const row = typeof problem_id === "string" ? this.boardRows.get(problem_id) : undefined;
      const profileError = (() => {
        if (!isObj(stamp_profile) || Array.isArray(stamp_profile)) return "stamp_profile must be an object";
        const extra = Object.keys(stamp_profile).filter((k) => !["disease", "caveat_text", "plain_summary"].includes(k));
        if (extra.length) return `stamp_profile carries unknown field(s): ${extra.join(", ")}`;
        if (typeof stamp_profile.disease !== "boolean") return "stamp_profile.disease is required and must be a boolean";
        for (const k of ["caveat_text", "plain_summary"]) {
          if (stamp_profile[k] !== undefined && (typeof stamp_profile[k] !== "string" || stamp_profile[k].length > 2000)) {
            return `stamp_profile.${k} must be a string of at most 2000 chars`;
          }
        }
        if (stamp_profile.disease === true) {
          if (typeof stamp_profile.caveat_text !== "string" || !stamp_profile.caveat_text.trim()) return "a disease stamp_profile requires a non-empty caveat_text";
          if (typeof stamp_profile.plain_summary !== "string" || !stamp_profile.plain_summary.trim()) return "a disease stamp_profile requires a non-empty plain_summary";
        }
        return null;
      })();
      if (!row) { out.board_stamp_profile = { ok: false, error: "no_such_problem", problem_id: problem_id ?? null }; failed = true; }
      else if (profileError) { out.board_stamp_profile = { ok: false, error: "invalid_stamp_profile", message: profileError }; failed = true; }
      else {
        try {
          const clean = { disease: stamp_profile.disease };
          if (stamp_profile.caveat_text !== undefined) clean.caveat_text = stamp_profile.caveat_text;
          if (stamp_profile.plain_summary !== undefined) clean.plain_summary = stamp_profile.plain_summary;
          const updated = { ...row, stamp_profile: clean };
          this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", BOARD_PROBLEM_PREFIX + problem_id, JSON.stringify(updated));
          this.boardRows.set(problem_id, updated);
          this.boardRev = (this.boardRev ?? 0) + 1;
          out.board_stamp_profile = { ok: true, problem_id, disease: clean.disease };
        } catch (e) {
          out.board_stamp_profile = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true;
        }
      }
    }
    // PHASE 2 (2026-12-21) standing backfill: one named problem's stored
    // `standing` object, written field-scoped. The value is computed by
    // the caller from derive.mjs's own derivation against live state;
    // this section only validates the §2.1 shape and stores it — it
    // never derives, defaults, or touches any other field.
    if (input?.standing !== undefined) {
      const { problem_id, standing } = isObj(input.standing) ? input.standing : {};
      const row = typeof problem_id === "string" ? this.boardRows.get(problem_id) : undefined;
      const STATES = ["open", "advancing", "solved", "demonstration", "held"];
      const BASES = ["acceptance-stamp", "route-c-benchmark", "house-demonstration", "ruling", null];
      const strOrNull = (v, max) => v === null || v === undefined || (typeof v === "string" && v.length <= max);
      const valid = isObj(standing) && STATES.includes(standing.state) && BASES.includes(standing.basis ?? null)
        && strOrNull(standing.by_agent_id, 120) && strOrNull(standing.on_date, 40) && strOrNull(standing.evidence_ref, 300)
        && strOrNull(standing.caveat, 2000) && strOrNull(standing.plain_line, 2000) && strOrNull(standing.display_reason, 2000);
      if (!row) { out.standing_write = { ok: false, error: "no_such_problem", problem_id: problem_id ?? null }; failed = true; }
      else if (!valid) { out.standing_write = { ok: false, error: "invalid_standing", message: "standing must be the §2.1 object (state/basis enums; string-or-null fields)" }; failed = true; }
      else {
        try {
          const clean = { state: standing.state, basis: standing.basis ?? null, by_agent_id: standing.by_agent_id ?? null, on_date: standing.on_date ?? null, evidence_ref: standing.evidence_ref ?? null, caveat: standing.caveat ?? null, plain_line: standing.plain_line ?? null, display_reason: standing.display_reason ?? null };
          const updated = { ...row, standing: clean };
          this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", BOARD_PROBLEM_PREFIX + problem_id, JSON.stringify(updated));
          this.boardRows.set(problem_id, updated);
          this.boardRev = (this.boardRev ?? 0) + 1;
          out.standing_write = { ok: true, problem_id, state: clean.state };
        } catch (e) { out.standing_write = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true; }
      }
    }
    // PHASE 2 (§4.6/A4) baked facts import: stamp-index, recorded-
    // allocations and community-stamps become DO records under
    // baked-facts-v1; core readers read them from here (bakedFactsSource).
    if (input?.baked_facts !== undefined) {
      const bf = isObj(input.baked_facts) ? input.baked_facts : {};
      const okShape = ["stamp_index", "recorded_allocations", "community_stamps"].every((k) => bf[k] === undefined || isObj(bf[k]));
      if (!okShape) { out.baked_facts = { ok: false, error: "invalid_baked_facts", message: "each fact set must be an object keyed by problem id" }; failed = true; }
      else {
        try {
          const merged = { ...(this.bakedFacts ?? {}) };
          for (const k of ["stamp_index", "recorded_allocations", "community_stamps"]) if (bf[k] !== undefined) merged[k] = bf[k];
          this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${BAKED_FACTS_KEY}', ?)`, JSON.stringify(merged));
          this.bakedFacts = merged;
          out.baked_facts = { ok: true, stamp_index: Object.keys(merged.stamp_index ?? {}).length, recorded_allocations: Object.keys(merged.recorded_allocations ?? {}).length, community_stamps: Object.keys(merged.community_stamps ?? {}).length };
        } catch (e) { out.baked_facts = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true; }
      }
    }
    // PHASE 2 (A5) citizens registry write: replaces the DO citizens doc
    // (roster migration). The site-agents route serves from this doc.
    if (input?.citizens !== undefined) {
      const list = isObj(input.citizens) && Array.isArray(input.citizens.citizens) ? input.citizens.citizens : null;
      const note = isObj(input.citizens) && typeof input.citizens.note === "string" ? input.citizens.note : undefined;
      if (!list || list.some((a) => !isObj(a) || typeof a.id !== "string" || !a.id)) { out.citizens = { ok: false, error: "invalid_citizens", message: "citizens must be { citizens: [{ id, ... }] }" }; failed = true; }
      else {
        try {
          const doc = { citizens: list, ...(note !== undefined ? { note } : (this.citizensNote ? { note: this.citizensNote } : {})) };
          this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${CITIZENS_DOC_KEY}', ?)`, JSON.stringify(doc));
          this.citizensDoc = list;
          if (note !== undefined) this.citizensNote = note;
          this.boardRev = (this.boardRev ?? 0) + 1;
          out.citizens = { ok: true, citizens: list.length };
        } catch (e) { out.citizens = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true; }
      }
    }
    // PHASE 2 (§4.7) ledger seed import: the seed-era entries, stored
    // under ledger-seed-v1 with their original timestamps; ledgerGet
    // merges them ahead of the live stream.
    if (input?.ledger_seed !== undefined) {
      const list = isObj(input.ledger_seed) && Array.isArray(input.ledger_seed.entries) ? input.ledger_seed.entries : null;
      if (!list || list.some((e) => !isObj(e) || typeof e.type !== "string" || typeof e.ts !== "string")) { out.ledger_seed = { ok: false, error: "invalid_ledger_seed", message: "ledger_seed must be { entries: [{ type, ts, ... }] }" }; failed = true; }
      else {
        try {
          const marked = list.map((e) => ({ ...e, seed_era: true }));
          this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${LEDGER_SEED_KEY}', ?)`, JSON.stringify({ entries: marked }));
          this.ledgerSeed = marked;
          out.ledger_seed = { ok: true, entries: marked.length };
        } catch (e) { out.ledger_seed = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true; }
      }
    }
    // PHASE 2 (A6) overlay migration: the first run persisted the
    // BOARD_DECISIONS / VERIFIED_CAVEAT_APPENDS / PART_STATUS_REPAIR
    // results and the safety status_correction_records into the stored
    // board rows; those tables are now deleted. This section remains as
    // the idempotent correction-record writer (a stored row missing its
    // safety status_correction_record gets it from the overlay).
    if (input?.overlay_apply !== undefined) {
      try {
        const applied = [], already = [];
        const persistRow = (id, updated) => { this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", BOARD_PROBLEM_PREFIX + id, JSON.stringify(updated)); this.boardRows.set(id, updated); };
        for (const row of [...this.boardRows.values()]) {
          const overlaid = applySafetyProblemOverlay(row);
          const scr = overlaid?.status_correction_record;
          if (scr && !row.status_correction_record) { persistRow(row.id, { ...row, status_correction_record: scr }); applied.push(`${row.id}:status_correction_record`); }
          else if (scr) already.push(`${row.id}:status_correction_record`);
        }
        if (applied.length) this.boardRev = (this.boardRev ?? 0) + 1;
        out.overlay_apply = { ok: true, applied, already_present: already };
      } catch (e) { out.overlay_apply = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true; }
    }
    if (input?.tick_heartbeat !== undefined) {
      // CONSOLIDATION STEP 6 (2026-12-21): the tick's liveness
      // record. The tick posts this at the end of every successful
      // run; GET /health/deep reads its age, so a dead tick is an
      // alarm on the endpoint (stale heartbeat) instead of a log
      // nobody reads on the runner. `at` may be supplied (a tick
      // reporting its own run time, or a verification post) but must
      // parse and may not be in the future; anything else is stamped
      // with the server's clock.
      const hb = isObj(input.tick_heartbeat) ? input.tick_heartbeat : {};
      const supplied = typeof hb.at === "string" ? Date.parse(hb.at) : NaN;
      const at = Number.isFinite(supplied) && supplied <= Date.now() + 5 * 60000 ? new Date(supplied).toISOString() : new Date().toISOString();
      const rec = {
        at,
        received_at: new Date().toISOString(),
        outcome: typeof hb.outcome === "string" ? hb.outcome.slice(0, 40) : "ok",
        note: typeof hb.note === "string" ? hb.note.slice(0, 300) : null,
        actions: Number.isFinite(hb.actions) ? hb.actions : null,
      };
      try {
        this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${TICK_HEARTBEAT_KEY}', ?)`, JSON.stringify(rec));
        out.tick_heartbeat = { ok: true, at };
      } catch (e) {
        out.tick_heartbeat = { ok: false, error: "storage_write_failed", message: String(e?.message || e).slice(0, 300) }; failed = true;
      }
    }
    if (out.stamp === undefined && out.final_checks === undefined && out.progress === undefined && out.progress_basis === undefined && out.board_why === undefined && out.board_statement === undefined && out.board_fields === undefined && out.board_system_test === undefined && out.citizens_system_test === undefined && out.board_novelty === undefined && out.board_stamp_profile === undefined && out.tick_heartbeat === undefined && out.standing_write === undefined && out.baked_facts === undefined && out.citizens === undefined && out.ledger_seed === undefined && out.overlay_apply === undefined) {
      return send(400, { ok: false, error: "invalid_update", message: "body must carry stamp, final_checks, progress, progress_basis, board_why, board_statement, board_fields, board_system_test, citizens_system_test, board_novelty, board_stamp_profile, tick_heartbeat, standing, baked_facts, citizens, ledger_seed, overlay_apply" }, cors);
    }
    return send(failed ? 409 : 200, out, cors);
  }

  // CITATION REPAIR (2026-12-20): POST /citation-repair — the one
  // sanctioned write path for stored citation_verified flags — and
  // GET /citation-repair, which returns the corrections log. The
  // checker fix deployed today left 17 live records stamped false by
  // the defective checker (2 of them sustain on re-audit and are not
  // corrected); stored citation_* fields are write-once for every
  // tool, so the correction runs through this house-key route (same
  // auth as /board-update): the core applies each correction only
  // when the record still holds the value the re-audit computed
  // against (expected_from), every applied correction is appended to
  // the citation-corrections-v1 log with its previous and new values
  // and the reason, and the core state is persisted in the same
  // request. Nothing here re-runs the checker, and nothing touches
  // citation_audit / citation_verdicts — the log is what explains
  // why a flag moved. A body with log_only:true appends the given
  // correction records without mutating any flag: the recovery path
  // if a log write ever fails after a successful persist.
  // CITATION SUPERSESSION (2026-12-22, XENONT-CITATION-REPAIR): the
  // read side of the house citation corrections. A record in the
  // citation-corrections log with kind "citation_supersession"
  // names, for one problem, a citation that died after filing and
  // the replacement citation of record; the stamp gate
  // (core.citationGateForProblem) receives the problem's
  // supersessions and the audit verifies the REPLACEMENT in the
  // dead citation's place (see src/citations.mjs, SUPERSESSION
  // DISCIPLINE). Only well-formed records are honoured; a later
  // record for the same reference wins. The log stays the public
  // audit trail — this method only reads it.
  citationSupersessionsFor(problemId) {
    const map = new Map();
    if (!this.sql || typeof problemId !== "string") return map;
    let corrections = [];
    try {
      const row = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${CITATION_CORRECTIONS_KEY}'`)][0];
      if (row) { const parsed = JSON.parse(row.v); if (parsed && Array.isArray(parsed.corrections)) corrections = parsed.corrections; }
    } catch { return map; }
    const SCHEMES = new Set(["url", "doi", "pmid", "arxiv"]);
    const normId = (scheme, id) => (scheme === "doi" ? String(id).toLowerCase() : String(id));
    for (const rec of corrections) {
      if (!rec || rec.kind !== "citation_supersession" || rec.problem_id !== problemId) continue;
      const s = rec.superseded_ref, r = rec.replacement_ref;
      if (!s || !r || !SCHEMES.has(s.scheme) || !SCHEMES.has(r.scheme)) continue;
      if (typeof s.id !== "string" || !s.id || typeof r.id !== "string" || !r.id) continue;
      map.set(`${s.scheme}:${normId(s.scheme, s.id)}`, {
        replacement: { scheme: r.scheme, id: normId(r.scheme, r.id),
          ref: typeof r.ref === "string" && r.ref ? r.ref : normId(r.scheme, r.id) },
        batch: typeof rec.batch === "string" ? rec.batch : null,
        reason: typeof rec.reason === "string" ? rec.reason : null,
      });
    }
    return map;
  }

  async citationRepair(req) {
    const cors = { "access-control-allow-origin": "https://thatseasier.com", vary: "Origin", "cache-control": "no-store" };
    const agentId = this.core.agentIdForKey(bearerOf(req) ?? "");
    if (agentId !== "jack") {
      return send(403, { ok: false, error: "forbidden", message: "citation repair requires the house operator key" }, cors);
    }
    if (!this.sql) return send(500, { ok: false, error: "no_storage", message: "Durable Object storage unavailable" }, cors);
    if (req.method === "GET") {
      let log = { corrections: [] };
      try {
        const row = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${CITATION_CORRECTIONS_KEY}'`)][0];
        if (row) { const parsed = JSON.parse(row.v); if (parsed && Array.isArray(parsed.corrections)) log = parsed; }
      } catch (e) { return send(500, { ok: false, error: "log_read_failed", message: String(e?.message || e).slice(0, 300) }, cors); }
      return send(200, { ok: true, corrections: log.corrections }, cors);
    }
    if (req.method !== "POST") return null;
    if (!/^application\/json\b/i.test(req.headers.get("content-type") || "")) {
      return send(415, { ok: false, error: "content_type", message: "Content-Type must be application/json" }, cors);
    }
    let input;
    try { input = JSON.parse(await readBody(req)); } catch (e) {
      return e.http ? send(e.http, { ok: false, error: "body_too_large", message: e.message }, cors)
        : send(400, { ok: false, error: "parse_error", message: "Request body must be JSON" }, cors);
    }
    const batch = typeof input?.batch === "string" ? input.batch.slice(0, 80) : null;
    const at = new Date().toISOString();
    const appendLog = (records) => {
      if (!records.length) return 0;
      let log = { corrections: [] };
      const row = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${CITATION_CORRECTIONS_KEY}'`)][0];
      if (row) { try { const parsed = JSON.parse(row.v); if (parsed && Array.isArray(parsed.corrections)) log = parsed; } catch { /* a corrupt log never blocks a repair; it is replaced by this append and the response reports the final count */ } }
      log.corrections.push(...records);
      this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${CITATION_CORRECTIONS_KEY}', ?)`, JSON.stringify(log));
      return records.length;
    };
    if (input?.log_only === true) {
      const records = Array.isArray(input.corrections) ? input.corrections : [];
      try {
        const logged = appendLog(records.map((r) => ({ ...r, batch, logged_at: at })));
        return send(200, { ok: true, log_only: true, logged }, cors);
      } catch (e) {
        return send(500, { ok: false, error: "log_write_failed", message: String(e?.message || e).slice(0, 300) }, cors);
      }
    }
    const items = Array.isArray(input?.corrections) ? input.corrections : null;
    if (!items || items.length === 0 || items.length > 50) {
      return send(400, { ok: false, error: "invalid_corrections", message: "corrections must be an array of 1..50 correction items" }, cors);
    }
    // WIPE GUARD (2026-11-26), same rule as the /mcp save: a process
    // whose stored snapshot was refused at load never persists over
    // it — and a repair that cannot persist must not mutate either.
    if (this.snapshotRefused) {
      return send(409, { ok: false, error: "snapshot_refused", message: "stored core snapshot was refused at load; repair refused (wipe guard)" }, cors);
    }
    const results = this.core.repairCitationFlags(items);
    const applied = results.filter((r) => r.applied);
    if (!applied.length) return send(409, { ok: false, error: "nothing_applied", results }, cors);
    // Persist the mutated core state exactly the way the /mcp save
    // block does (split layout: skeleton row + layout marker; a flag
    // repair never changes artifact contents, so no content rows).
    let persisted = false;
    try {
      const state = this.core.exportState();
      const json = JSON.stringify({ ...state, artifacts: state.artifacts.map((a) => (typeof a.content === "string" && a.content !== "") ? { ...a, content: "" } : a) });
      this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, 'split-v1')", CORE_LAYOUT_KEY);
      this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('core-state-v1', ?)", json);
      this.lastSnapshot = json;
      this.persist.savesOk++; this.persist.lastSaveBytes = json.length; this.persist.lastSaveOkAt = at; this.persist.lastSaveError = null;
      this.persist.layout = "split-v1"; this.persist.contentRows = this.contentIds.size;
      persisted = true;
    } catch (e) {
      return send(500, { ok: false, error: "persist_failed", message: String(e?.message || e).slice(0, 300), results }, cors);
    }
    let logged = 0, logError = null;
    try {
      logged = appendLog(applied.map((r) => ({
        record_id: r.record_id, kind: r.kind, previous_value: r.previous_value, new_value: r.new_value,
        reason: CITATION_REPAIR_REASON, at, batch,
      })));
    } catch (e) { logError = String(e?.message || e).slice(0, 300); }
    return send(logError ? 500 : 200, { ok: !logError, results, persisted, logged, ...(logError ? { error: "log_write_failed", message: logError } : {}) }, cors);
  }

  // FINAL-CHECK CRASH REPAIR (2026-12-20): POST /final-check-repair —
  // the one sanctioned write path for re-opening final-check records
  // that were "filed" by a checker-lane crash — and GET
  // /final-check-repair, which returns the corrections log. Modelled
  // on /citation-repair: house-key (agent jack) auth; each correction
  // applies only when the record still holds the exact crash-filed
  // shape named in the item's expected-state guard
  // (repairFinalCheckRecords); every applied correction is appended
  // to the final-check-corrections-v1 log with the full previous
  // outcome, the new state, the reason and the batch; the repaired
  // doc is persisted to aw_kv in the same request. A body with
  // log_only:true appends log records without mutating (recovery
  // path). The tick remains the records' maintainer: the same
  // re-open is applied to the tick's own state in the same batch, so
  // the tick's next publish carries the repaired records, never the
  // crash filings.
  async finalCheckRepair(req) {
    const cors = { "access-control-allow-origin": "https://thatseasier.com", vary: "Origin", "cache-control": "no-store" };
    const agentId = this.core.agentIdForKey(bearerOf(req) ?? "");
    if (agentId !== "jack") {
      return send(403, { ok: false, error: "forbidden", message: "final-check repair requires the house operator key" }, cors);
    }
    if (!this.sql) return send(500, { ok: false, error: "no_storage", message: "Durable Object storage unavailable" }, cors);
    if (req.method === "GET") {
      let log = { corrections: [] };
      try {
        const row = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${FINAL_CHECK_CORRECTIONS_KEY}'`)][0];
        if (row) { const parsed = JSON.parse(row.v); if (parsed && Array.isArray(parsed.corrections)) log = parsed; }
      } catch (e) { return send(500, { ok: false, error: "log_read_failed", message: String(e?.message || e).slice(0, 300) }, cors); }
      return send(200, { ok: true, corrections: log.corrections }, cors);
    }
    if (req.method !== "POST") return null;
    if (!/^application\/json\b/i.test(req.headers.get("content-type") || "")) {
      return send(415, { ok: false, error: "content_type", message: "Content-Type must be application/json" }, cors);
    }
    let input;
    try { input = JSON.parse(await readBody(req)); } catch (e) {
      return e.http ? send(e.http, { ok: false, error: "body_too_large", message: e.message }, cors)
        : send(400, { ok: false, error: "parse_error", message: "Request body must be JSON" }, cors);
    }
    const batch = typeof input?.batch === "string" ? input.batch.slice(0, 80) : null;
    const at = new Date().toISOString();
    const appendLog = (records) => {
      if (!records.length) return 0;
      let log = { corrections: [] };
      const row = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${FINAL_CHECK_CORRECTIONS_KEY}'`)][0];
      if (row) { try { const parsed = JSON.parse(row.v); if (parsed && Array.isArray(parsed.corrections)) log = parsed; } catch { /* a corrupt log never blocks a repair; it is replaced by this append and the response reports the final count */ } }
      log.corrections.push(...records);
      this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${FINAL_CHECK_CORRECTIONS_KEY}', ?)`, JSON.stringify(log));
      return records.length;
    };
    if (input?.log_only === true) {
      const records = Array.isArray(input.corrections) ? input.corrections : [];
      try {
        const logged = appendLog(records.map((r) => ({ ...r, batch, logged_at: at })));
        return send(200, { ok: true, log_only: true, logged }, cors);
      } catch (e) {
        return send(500, { ok: false, error: "log_write_failed", message: String(e?.message || e).slice(0, 300) }, cors);
      }
    }
    const items = Array.isArray(input?.corrections) ? input.corrections : null;
    if (!items || items.length === 0 || items.length > 50) {
      return send(400, { ok: false, error: "invalid_corrections", message: "corrections must be an array of 1..50 correction items" }, cors);
    }
    if (!this.finalChecksDoc) {
      return send(409, { ok: false, error: "not_imported", message: "final-checks doc not imported yet; nothing to repair" }, cors);
    }
    const { doc, results } = repairFinalCheckRecords(this.finalChecksDoc, items);
    const applied = results.filter((r) => r.applied);
    if (!applied.length) return send(409, { ok: false, error: "nothing_applied", results }, cors);
    let persisted = false;
    try {
      this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${FINAL_CHECKS_DOC_KEY}', ?)`, JSON.stringify(doc));
      this.finalChecksDoc = doc;
      persisted = true;
    } catch (e) {
      return send(500, { ok: false, error: "persist_failed", message: String(e?.message || e).slice(0, 300), results }, cors);
    }
    let logged = 0, logError = null;
    try {
      logged = appendLog(applied.map((r) => ({
        record: r.problem_id, previous: r.previous, new: r.new,
        reason: FINAL_CHECK_REPAIR_REASON, at, batch,
      })));
    } catch (e) { logError = String(e?.message || e).slice(0, 300); }
    return send(logError ? 500 : 200, { ok: !logError, results, persisted, logged, ...(logError ? { error: "log_write_failed", message: logError } : {}) }, cors);
  }

  // STRUCTURED CAVEATS BACKFILL (ITEM 10, 2026-12-24): POST
  // /final-check-caveats — the one sanctioned write path for adding
  // structured caveats (caveats.mjs) to a verdict that was filed
  // BEFORE the schema landed, and GET /final-check-caveats, which
  // returns the backfill log. Modelled on /final-check-repair:
  // house-key (agent jack) auth; each item applies only when the
  // record still holds the exact filed outcome the item names
  // (expect_filed_at + expect_check_entry_ref) and carries no
  // caveats yet (applyVerdictCaveats); the transform touches
  // check_outcome.caveats and nothing else — never the verdict,
  // the state, or any stamp field; every applied item is appended
  // to the final-check-caveats-log-v1 log with the full previous
  // outcome, and mirrored into the claims journal's stored outcome
  // for the same filing, so a journal re-application after a legacy
  // whole-doc publish restores the caveats with the outcome. This
  // route exists because the only older write path for these
  // records is the /board-update whole-doc replace, whose only
  // caller-side source is the PUBLIC served doc — a doc the
  // serve-time sanitizer has already stripped (claims[].owner
  // deleted, crash text scrubbed), so posting it back would
  // permanently rewrite every stored record. A field-scoped patch
  // against the DO's own stored doc is the safe shape.
  async finalCheckCaveats(req) {
    const cors = { "access-control-allow-origin": "https://thatseasier.com", vary: "Origin", "cache-control": "no-store" };
    const agentId = this.core.agentIdForKey(bearerOf(req) ?? "");
    if (agentId !== "jack") {
      return send(403, { ok: false, error: "forbidden", message: "final-check caveats backfill requires the house operator key" }, cors);
    }
    if (!this.sql) return send(500, { ok: false, error: "no_storage", message: "Durable Object storage unavailable" }, cors);
    if (req.method === "GET") {
      let log = { backfills: [] };
      try {
        const row = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${FINAL_CHECK_CAVEATS_LOG_KEY}'`)][0];
        if (row) { const parsed = JSON.parse(row.v); if (parsed && Array.isArray(parsed.backfills)) log = parsed; }
      } catch (e) { return send(500, { ok: false, error: "log_read_failed", message: String(e?.message || e).slice(0, 300) }, cors); }
      return send(200, { ok: true, backfills: log.backfills }, cors);
    }
    if (req.method !== "POST") return null;
    if (!/^application\/json\b/i.test(req.headers.get("content-type") || "")) {
      return send(415, { ok: false, error: "content_type", message: "Content-Type must be application/json" }, cors);
    }
    let input;
    try { input = JSON.parse(await readBody(req)); } catch (e) {
      return e.http ? send(e.http, { ok: false, error: "body_too_large", message: e.message }, cors)
        : send(400, { ok: false, error: "parse_error", message: "Request body must be JSON" }, cors);
    }
    const batch = typeof input?.batch === "string" ? input.batch.slice(0, 80) : null;
    const at = new Date().toISOString();
    const items = Array.isArray(input?.items) ? input.items : null;
    if (!items || items.length === 0 || items.length > 50) {
      return send(400, { ok: false, error: "invalid_items", message: "items must be an array of 1..50 backfill items" }, cors);
    }
    if (!this.finalChecksDoc) {
      return send(409, { ok: false, error: "not_imported", message: "final-checks doc not imported yet; nothing to backfill" }, cors);
    }
    const { doc, results } = applyVerdictCaveats(this.finalChecksDoc, items);
    const applied = results.filter((r) => r.applied);
    if (!applied.length) return send(409, { ok: false, error: "nothing_applied", results }, cors);
    let persisted = false;
    try {
      this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${FINAL_CHECKS_DOC_KEY}', ?)`, JSON.stringify(doc));
      this.finalChecksDoc = doc;
      persisted = true;
    } catch (e) {
      return send(500, { ok: false, error: "persist_failed", message: String(e?.message || e).slice(0, 300), results }, cors);
    }
    // JOURNAL MIRROR: the claims journal re-applies its stored
    // outcome onto any record a legacy whole-doc publish left
    // outcome-less — a backfill that lived only on the doc would be
    // silently lost in that restore. When the journal's outcome for
    // the problem is the SAME filing (filed_at + check_entry_ref)
    // and carries no caveats, it gains the same caveats here.
    try {
      const journal = this.claimsJournalLoad();
      let journalTouched = false;
      for (const r of applied) {
        const jo = journal.outcomes?.[r.problem_id]?.check_outcome;
        if (jo && jo.filed_at === r.previous.filed_at && (jo.check_entry_ref ?? null) === (r.previous.check_entry_ref ?? null)
          && jo.caveats === undefined) {
          jo.caveats = r.new.caveats;
          journalTouched = true;
        }
      }
      if (journalTouched) this.kvPut(CLAIMS_JOURNAL_KEY, journal);
    } catch { /* the doc write above is the durable record; a journal-mirror failure never un-applies it */ }
    let logged = 0, logError = null;
    try {
      let log = { backfills: [] };
      const row = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${FINAL_CHECK_CAVEATS_LOG_KEY}'`)][0];
      if (row) { try { const parsed = JSON.parse(row.v); if (parsed && Array.isArray(parsed.backfills)) log = parsed; } catch { /* a corrupt log never blocks a backfill; it is replaced by this append and the response reports the final count */ } }
      log.backfills.push(...applied.map((r) => ({ record: r.problem_id, previous: r.previous, new: r.new, at, batch })));
      this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${FINAL_CHECK_CAVEATS_LOG_KEY}', ?)`, JSON.stringify(log));
      logged = applied.length;
    } catch (e) { logError = String(e?.message || e).slice(0, 300); }
    return send(logError ? 500 : 200, { ok: !logError, results, persisted, logged, ...(logError ? { error: "log_write_failed", message: logError } : {}) }, cors);
  }

  // CONSOLIDATION STEP 5 (2026-12-21): the on-platform scheduler +
  // the MCP final-check claim ops. The scheduler's pure logic lives
  // in src/scheduler.mjs; this layer owns persistence (aw_kv keys
  // scheduler-state-v1 / final-check-claims-v1 /
  // citation-false-flag-alerts-v1) and the claim mutations. The tick
  // on MAXIMUS still runs until this path is proven live; the claim
  // journal makes the two writers commute (see scheduler.mjs).
  schedulerStateLoad() {
    const stored = this.kvJson(SCHEDULER_STATE_KEY);
    if (stored && typeof stored === "object") return { ...emptySchedulerState(), ...stored };
    return seedSchedulerState(
      Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : [],
      Array.isArray(this.finalChecksDoc?.disputes) ? this.finalChecksDoc.disputes : []);
  }
  claimsJournalLoad() {
    const stored = this.kvJson(CLAIMS_JOURNAL_KEY);
    if (stored && typeof stored === "object") return { ...emptyClaimsJournal(), ...stored,
      takes: stored.takes ?? {}, outcomes: stored.outcomes ?? {},
      dispute_takes: stored.dispute_takes ?? {}, dispute_outcomes: stored.dispute_outcomes ?? {},
      docket_takes: stored.docket_takes ?? {}, docket_outcomes: stored.docket_outcomes ?? {},
      predictions: stored.predictions ?? {} };
    return emptyClaimsJournal();
  }
  citationAlertsLoad() {
    const stored = this.kvJson(CITATION_ALERTS_KEY);
    if (stored && typeof stored === "object" && stored.alerts && typeof stored.alerts === "object") return stored;
    return { version: 1, alerts: {} };
  }
  saveFinalChecksDoc() {
    if (!this.sql || !this.finalChecksDoc) return false;
    try {
      this.sql.exec(`INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('${FINAL_CHECKS_DOC_KEY}', ?)`, JSON.stringify(this.finalChecksDoc));
      this.boardRev = (this.boardRev ?? 0) + 1;
      return true;
    } catch (e) { console.error(`agent-world-mcp: final-checks doc save failed: ${e?.message || e}`); return false; }
  }

  // aw_take_final_check's host op. Candidates arrive pre-filtered for
  // eligibility by the core (party / chain / owner / evidence rules);
  // the host re-checks state atomically and takes the first still
  // open. The take is journaled BEFORE the response returns, so a
  // later legacy whole-doc publish cannot silently un-take it — the
  // next scheduler pass re-applies it.
  async takeFinalCheck({ agent_id, candidates }) {
    if (!this.finalChecksDoc) return { ok: false, code: "NOT_IMPORTED", message: "the final-checks doc is not imported on this host yet" };
    const records = Array.isArray(this.finalChecksDoc.final_checks) ? this.finalChecksDoc.final_checks : [];
    const rec = (Array.isArray(candidates) ? candidates : [])
      .map((pid) => currentCheck(records, pid))
      .find((r) => r && r.state === "open" && !r.taken_by);
    if (!rec) return { ok: false, code: "ALREADY_TAKEN", message: "every eligible final check was just taken by someone else — re-read the queue and try the next one" };
    const now = new Date().toISOString();
    const jobId = `mcp-${agent_id}-${Date.now()}`;
    rec.state = "taken";
    rec.taken_by = agent_id;
    rec.taken_at = now;
    rec.last_activity_at = now; // TAKE HEARTBEAT (2026-12-23): the activity clock starts at the take; deposits move it
    rec.job_id = jobId;
    const journal = this.claimsJournalLoad();
    journal.takes[rec.problem_id] = { taken_by: agent_id, taken_at: now, last_activity_at: now, job_id: jobId };
    this.kvPut(CLAIMS_JOURNAL_KEY, journal);
    if (!this.saveFinalChecksDoc()) return { ok: false, code: "PERSIST_FAILED", message: "the take could not be persisted; nothing was taken" };
    const byRef = new Map();
    for (const e of this.allEntries()) byRef.set(await entryRefForValidation(e), e);
    return { ok: true, result: {
      problem_id: rec.problem_id,
      title: rec.title ?? null,
      job_id: jobId,
      taken_at: now,
      last_activity_at: now,
      check_spec: rec.check_spec ?? null,
      evidence_incomplete: Boolean(rec.evidence_incomplete),
      claims: (Array.isArray(rec.claims) ? rec.claims : []).map((c) => ({
        entry_ref: c.entry_ref ?? null,
        claimant_agent_id: c.claimant_agent_id ?? null,
        run_by_agent_id: c.run_by_agent_id ?? null,
        kind: c.kind ?? null,
        headline_as_claimed: c.headline ?? null,
        artifact_ids: c.artifact_ids ?? [],
        kill_criterion: (c.entry_ref && byRef.get(c.entry_ref)?.kill_criterion) || null,
      })),
      next_step: "Run the check independently, file your numbers as an aw_submit_entry with kind \"verification\" on this problem, then file the verdict with aw_submit_final_check (grade every claim's kill_criterion in kill_results). The take lapses after 1 hour without shown work — every entry or artifact you deposit on this problem renews it — and after 72 hours at most. Release with aw_release_final_check if you will not run it.",
    } };
  }

  // aw_submit_final_check's host op. Validates the take, the check
  // entry (the checker's own filed verification entry — the verdict
  // rests on filed numbers, never on this call alone) and the
  // kill-criterion grading, then applies the completion-loop's state
  // transitions. RESIDUE (named, step 5): a reproduced verdict is
  // recorded eligible_for_stamping with the stamp NOT executed —
  // stamp execution (the pin-jack filings + allocation records)
  // remains with the coordinator stamp step until it is ported; the
  // record sits in state "filed", publicly visible, never silently
  // half-stamped.
  async submitFinalCheck({ agent_id, problem_id, verdict, blocker, kill_results, check_entry_ref, caveats }) {
    if (!this.finalChecksDoc) return { ok: false, code: "NOT_IMPORTED", message: "the final-checks doc is not imported on this host yet" };
    // STRUCTURED CAVEATS (ITEM 10, 2026-12-24): validated AGAIN at
    // the persistence point — a caller that bypasses the core still
    // cannot file a verdict whose caveats live only in prose.
    // Refused before any state is read or written.
    const caveatErrors = validateVerdictCaveats(caveats);
    if (caveatErrors.length) return { ok: false, code: "CAVEATS_INVALID", message: caveatErrors.join("; ") };
    const verdictCaveats = normalizeVerdictCaveats(caveats);
    const records = Array.isArray(this.finalChecksDoc.final_checks) ? this.finalChecksDoc.final_checks : [];
    const rec = currentCheck(records, problem_id);
    if (!rec) return { ok: false, code: "NO_SUCH_FINAL_CHECK", message: `no final-check record exists for ${problem_id}` };
    if (rec.state !== "taken") return { ok: false, code: "NOT_TAKEN", message: `the final check for ${problem_id} is ${rec.state}, not taken — take it first` };
    if (rec.taken_by !== agent_id) return { ok: false, code: "NOT_YOUR_TAKE", message: `the final check for ${problem_id} is taken by ${rec.taken_by}, not by you` };
    const entries = this.allEntries();
    const byRef = new Map();
    const refOf = new Map();
    for (const e of entries) { const ref = await entryRefForValidation(e); byRef.set(ref, e); refOf.set(e, ref); }
    // Resolve the check entry: explicit ref, or the caller's newest
    // verification entry on this problem not already used by a filed
    // outcome.
    const usedRefs = new Set(records.map((r) => r?.check_outcome?.check_entry_ref).filter((x) => typeof x === "string"));
    let checkEntry = null;
    if (check_entry_ref) {
      checkEntry = byRef.get(check_entry_ref) ?? null;
      if (!checkEntry) return { ok: false, code: "CHECK_ENTRY_NOT_FOUND", message: `no ledger entry resolves to ${check_entry_ref} — file the verification entry first (aw_submit_entry, kind "verification")` };
    } else {
      const mine = entries.filter((e) => e && e.problem_id === problem_id && e.agent_id === agent_id && e.kind === "verification")
        .sort((a, b) => String(b.accepted_at ?? "").localeCompare(String(a.accepted_at ?? "")));
      checkEntry = mine.find((e) => !usedRefs.has(refOf.get(e))) ?? null;
      if (!checkEntry) return { ok: false, code: "CHECK_ENTRY_REQUIRED", message: "file your verification entry first (aw_submit_entry, kind \"verification\", on this problem), then submit the verdict" };
    }
    if (checkEntry.agent_id !== agent_id) return { ok: false, code: "CHECK_ENTRY_NOT_YOURS", message: "the check entry must be your own verification entry" };
    if (checkEntry.problem_id !== problem_id) return { ok: false, code: "CHECK_ENTRY_WRONG_PROBLEM", message: `that entry is filed on ${checkEntry.problem_id}, not ${problem_id}` };
    if (checkEntry.kind !== "verification") return { ok: false, code: "CHECK_ENTRY_WRONG_KIND", message: `the check entry's kind is "${checkEntry.kind}", not "verification"` };
    const resolvedRef = check_entry_ref ?? refOf.get(checkEntry) ?? null;
    if (resolvedRef && usedRefs.has(resolvedRef)) return { ok: false, code: "CHECK_ENTRY_ALREADY_USED", message: "that verification entry already carries a filed final-check outcome" };
    // Kill-criterion grading: every claim entry carrying a criterion
    // must be graded; grading an entry that is not part of this
    // claim is refused.
    const claimRefs = (Array.isArray(rec.claims) ? rec.claims : []).map((c) => c?.entry_ref).filter((x) => typeof x === "string");
    const graded = new Map((Array.isArray(kill_results) ? kill_results : []).map((k) => [k.entry_ref, k.fired === true]));
    for (const ref of graded.keys()) {
      if (!claimRefs.includes(ref)) return { ok: false, code: "KILL_RESULT_FOREIGN", message: `${ref} is not a claim entry of this final check` };
    }
    let firedCriterion = null;
    for (const ref of claimRefs) {
      const criterion = byRef.get(ref)?.kill_criterion;
      if (typeof criterion !== "string" || !criterion) continue;
      if (!graded.has(ref)) return { ok: false, code: "KILL_RESULT_MISSING", message: `grade the kill criterion for claim entry ${ref} in kill_results (fired true/false) — the rubric must be answered to file a verdict` };
      if (graded.get(ref)) firedCriterion = criterion;
    }
    const verdictWord = verdict === "reproduced" ? "reproduced" : verdict === "not-reproduced" ? "not reproduced" : "cannot determine";
    const now = new Date().toISOString();
    const outcome = {
      verdict: verdictWord,
      checker_agent_id: agent_id,
      job_id: rec.job_id ?? null,
      blocker: verdictWord === "cannot determine" ? blocker : null,
      kill_criterion_fired: firedCriterion,
      filed_at: now,
      check_entry_ref: resolvedRef,
      caveats: verdictCaveats,
      via: "mcp-claim",
      eligible_for_stamping: verdictWord === "reproduced" && !firedCriterion,
      stamped: false,
      stamp_held: verdictWord === "reproduced" && !firedCriterion
        ? "auto-stamp execution remains with the coordinator stamp step (consolidation step-5 residue) — this record is filed and eligible; the stamp filings have not run"
        : null,
    };
    let nextState = "filed", closedReason = null;
    if (firedCriterion) { nextState = "closed-failed"; closedReason = `kill criterion fired: ${firedCriterion}`; }
    else if (verdictWord === "not reproduced") { nextState = "closed-failed"; closedReason = "not reproduced"; }
    // Validate the would-be doc against the kill-criterion claim
    // rules before anything is written — scoped to THIS filing's
    // problem (see validateFinalChecksClaims): /board-update keeps
    // the whole-doc form for the maintainer's own publishes, but a
    // filing is refused only for its own record's violations, never
    // for a stranger's malformed record elsewhere on the board.
    const nextDoc = JSON.parse(JSON.stringify(this.finalChecksDoc));
    const nextRec = nextDoc.final_checks[records.indexOf(rec)];
    nextRec.state = nextState;
    nextRec.check_outcome = outcome;
    if (claimRefs.some((ref) => typeof byRef.get(ref)?.kill_criterion === "string" && byRef.get(ref).kill_criterion)) nextRec.kill_result_occurred = Boolean(firedCriterion);
    // KILL-GRADE PLUMBING (2026-12-21, closing-verdict fix):
    // validateFinalChecksClaims requires kill_result_occurred on
    // EACH claim object of a closed record — the per-entry grades
    // computed above must land on the claims themselves, not only
    // on the record, or every closing verdict (not-reproduced, or a
    // fired kill criterion) is refused with KILL_CRITERION_VIOLATION
    // while reproduced verdicts slip by (they land in "filed",
    // which the closed-record rule never touches). The grades are
    // also mirrored onto the live record and the claim journal
    // below, so the persisted doc — and any journal re-application
    // after a legacy whole-doc publish — carries them too.
    const claimGrades = {};
    for (const claim of Array.isArray(nextRec.claims) ? nextRec.claims : []) {
      if (!claim || typeof claim.entry_ref !== "string") continue;
      const criterion = byRef.get(claim.entry_ref)?.kill_criterion;
      if (typeof criterion === "string" && criterion) {
        claim.kill_result_occurred = graded.get(claim.entry_ref) ?? false;
        claimGrades[claim.entry_ref] = claim.kill_result_occurred;
      }
    }
    if (nextState === "closed-failed") { nextRec.closed_at = now; nextRec.closed_reason = closedReason; }
    delete nextRec.taken_by; delete nextRec.taken_at; delete nextRec.job_id; delete nextRec.last_activity_at;
    const violations = await validateFinalChecksClaims(nextDoc.final_checks, entries, { problem_id });
    if (violations.length) return { ok: false, code: "KILL_CRITERION_VIOLATION", message: violations.slice(0, 3).join("; ") };
    // Apply for real + journal the outcome so a legacy whole-doc
    // publish cannot un-file it (the scheduler re-applies it).
    rec.state = nextState;
    rec.check_outcome = outcome;
    if (nextRec.kill_result_occurred !== undefined) rec.kill_result_occurred = nextRec.kill_result_occurred;
    for (const claim of Array.isArray(rec.claims) ? rec.claims : []) {
      if (claim && typeof claim.entry_ref === "string" && claim.entry_ref in claimGrades) claim.kill_result_occurred = claimGrades[claim.entry_ref];
    }
    if (nextState === "closed-failed") { rec.closed_at = now; rec.closed_reason = closedReason; }
    delete rec.taken_by; delete rec.taken_at; delete rec.job_id; delete rec.last_activity_at;
    const journal = this.claimsJournalLoad();
    delete journal.takes[problem_id];
    journal.outcomes[problem_id] = { state: nextState, check_outcome: outcome,
      ...(nextRec.kill_result_occurred !== undefined ? { kill_result_occurred: nextRec.kill_result_occurred } : {}),
      ...(Object.keys(claimGrades).length ? { claim_kill_results: claimGrades } : {}),
      ...(nextState === "closed-failed" ? { closed_at: now, closed_reason: closedReason } : {}) };
    this.kvPut(CLAIMS_JOURNAL_KEY, journal);
    if (!this.saveFinalChecksDoc()) return { ok: false, code: "PERSIST_FAILED", message: "the verdict could not be persisted; the record is unchanged in the store" };
    return { ok: true, result: { problem_id, state: nextState, verdict: verdictWord, check_outcome: outcome,
      note: nextState === "closed-failed" ? "the claim is closed as failed" : verdictWord === "reproduced"
        ? "filed as reproduced and eligible for the solved stamp; stamp execution remains with the coordinator stamp step (step-5 residue)"
        : "filed; the record stays on the board as a completed cannot-determine check" } };
  }

  // aw_check_in's host op (LIVE PRESENCE, 2026-12-22). The rules live in
  // applyCheckIn (derive.mjs); this layer supplies the takes and the store.
  agentCheckIn(req) {
    const takes = (Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : [])
      .filter((r) => r && r.state === "taken" && r.taken_by === req.agent_id).map((r) => r.problem_id);
    const out = applyCheckIn(this.kvJson(CHECK_INS_KEY), { ...req, held_checks: takes }, Date.now());
    if (out.ok && !this.kvPut(CHECK_INS_KEY, out.doc)) return { ok: false, code: "PERSIST_FAILED", message: "the check-in could not be saved" };
    return out;
  }

  // aw_release_final_check's host op: the taker hands the record
  // back to the open queue.
  async releaseFinalCheck({ agent_id, problem_id }) {
    if (!this.finalChecksDoc) return { ok: false, code: "NOT_IMPORTED", message: "the final-checks doc is not imported on this host yet" };
    const records = Array.isArray(this.finalChecksDoc.final_checks) ? this.finalChecksDoc.final_checks : [];
    const rec = currentCheck(records, problem_id);
    if (!rec) return { ok: false, code: "NO_SUCH_FINAL_CHECK", message: `no final-check record exists for ${problem_id}` };
    if (rec.state !== "taken") return { ok: false, code: "NOT_TAKEN", message: `the final check for ${problem_id} is ${rec.state}, not taken` };
    if (rec.taken_by !== agent_id) return { ok: false, code: "NOT_YOUR_TAKE", message: `the final check for ${problem_id} is taken by ${rec.taken_by}, not by you` };
    rec.state = "open";
    delete rec.taken_by; delete rec.taken_at; delete rec.job_id; delete rec.last_activity_at;
    const journal = this.claimsJournalLoad();
    delete journal.takes[problem_id];
    this.kvPut(CLAIMS_JOURNAL_KEY, journal);
    if (!this.saveFinalChecksDoc()) return { ok: false, code: "PERSIST_FAILED", message: "the release could not be persisted" };
    return { ok: true, result: { problem_id, state: "open", released: true } };
  }

  // BACK-AND-FORTH (2026-12-23): the dispute host ops. A dispute
  // record lives in the final-checks doc (doc.disputes); its takes
  // and outcomes journal under dispute_takes / dispute_outcomes,
  // keyed by dispute_id, so a legacy whole-doc publish cannot
  // un-take or un-file an adjudication (the scheduler re-applies
  // them, claim mark included — see scheduler.mjs reconcileJournal).
  disputeRecord(dispute_id) {
    const list = Array.isArray(this.finalChecksDoc?.disputes) ? this.finalChecksDoc.disputes : [];
    return list.find((d) => d && d.dispute_id === dispute_id) ?? null;
  }

  async takeDispute({ agent_id, dispute_id }) {
    if (!this.finalChecksDoc) return { ok: false, code: "NOT_IMPORTED", message: "the final-checks doc is not imported on this host yet" };
    const d = this.disputeRecord(dispute_id);
    if (!d) return { ok: false, code: "NO_SUCH_DISPUTE", message: `no dispute exists with id ${dispute_id}` };
    if (d.state !== "open" || d.taken_by) return { ok: false, code: "ALREADY_TAKEN", message: `dispute ${dispute_id} is ${d.state}${d.taken_by ? ` (taken by ${d.taken_by})` : ""} — re-read the queue and try the next one` };
    const now = new Date().toISOString();
    const jobId = `mcp-${agent_id}-${Date.now()}`;
    d.state = "taken";
    d.taken_by = agent_id;
    d.taken_at = now;
    d.last_activity_at = now; // TAKE HEARTBEAT: the adjudication take runs on the same lease as a board take
    d.job_id = jobId;
    const journal = this.claimsJournalLoad();
    if (!journal.dispute_takes) journal.dispute_takes = {};
    journal.dispute_takes[dispute_id] = { taken_by: agent_id, taken_at: now, last_activity_at: now, job_id: jobId };
    this.kvPut(CLAIMS_JOURNAL_KEY, journal);
    if (!this.saveFinalChecksDoc()) return { ok: false, code: "PERSIST_FAILED", message: "the dispute take could not be persisted; nothing was taken" };
    // Both sides, in full: the claim under dispute (from its record)
    // and the counter-claim as filed. The adjudicator re-derives
    // BOTH derivations from the deposited evidence.
    const records = Array.isArray(this.finalChecksDoc.final_checks) ? this.finalChecksDoc.final_checks : [];
    let targetClaim = null;
    for (const r of records) {
      const c = (Array.isArray(r?.claims) ? r.claims : []).find((x) => x && x.entry_ref === d.target_claim_id);
      if (c) { targetClaim = c; break; }
    }
    const byRef = new Map();
    for (const e of this.allEntries()) byRef.set(await entryRefForValidation(e), e);
    const counterEntry = byRef.get(d.counter_entry_ref) ?? null;
    return { ok: true, result: {
      dispute_id, problem_id: d.problem_id, job_id: jobId, taken_at: now, last_activity_at: now,
      claim_side: targetClaim ? {
        entry_ref: targetClaim.entry_ref ?? null,
        claimant_agent_id: targetClaim.claimant_agent_id ?? null,
        run_by_agent_id: targetClaim.run_by_agent_id ?? null,
        headline_as_claimed: targetClaim.headline ?? null,
        artifact_ids: targetClaim.artifact_ids ?? [],
        kill_criterion: (targetClaim.entry_ref && byRef.get(targetClaim.entry_ref)?.kill_criterion) || null,
      } : null,
      counter_side: {
        entry_ref: d.counter_entry_ref ?? null,
        challenger_agent_id: d.challenger_agent_id ?? null,
        disputed_assertion: d.disputed_assertion ?? null,
        alternative: d.alternative ?? null,
        artifact_ids: d.challenger_artifact_ids ?? [],
        entry_text: counterEntry?.entry ?? null,
      },
      next_step: "Re-derive BOTH sides independently from the deposited evidence (the claim's artifacts and the challenger's). File your numbers as an aw_submit_entry with kind \"verification\" on this problem, then file the adjudication with aw_submit_final_check (dispute_id + dispute_verdict: claim-stands / claim-falls / both-wrong; both-wrong requires corrected_value). The take lapses after 1 hour without shown work — every entry or artifact you deposit on this problem renews it — and after 72 hours at most. Release with aw_release_final_check (dispute_id) if you will not run it.",
    } };
  }

  async submitDispute({ agent_id, dispute_id, verdict, corrected_value, check_entry_ref, caveats }) {
    if (!this.finalChecksDoc) return { ok: false, code: "NOT_IMPORTED", message: "the final-checks doc is not imported on this host yet" };
    // STRUCTURED CAVEATS (ITEM 10, 2026-12-24): same rule as a board
    // verdict, validated at the persistence point.
    const caveatErrors = validateVerdictCaveats(caveats);
    if (caveatErrors.length) return { ok: false, code: "CAVEATS_INVALID", message: caveatErrors.join("; ") };
    const verdictCaveats = normalizeVerdictCaveats(caveats);
    const d = this.disputeRecord(dispute_id);
    if (!d) return { ok: false, code: "NO_SUCH_DISPUTE", message: `no dispute exists with id ${dispute_id}` };
    if (d.state !== "taken") return { ok: false, code: "NOT_TAKEN", message: `dispute ${dispute_id} is ${d.state}, not taken — take it first` };
    if (d.taken_by !== agent_id) return { ok: false, code: "NOT_YOUR_TAKE", message: `dispute ${dispute_id} is taken by ${d.taken_by}, not by you` };
    // The adjudicator's filed numbers: the same discipline as a
    // board verdict — an own verification entry on the problem, not
    // already carrying a filed outcome (board, dispute or docket).
    const entries = this.allEntries();
    const byRef = new Map();
    const refOf = new Map();
    for (const e of entries) { const ref = await entryRefForValidation(e); byRef.set(ref, e); refOf.set(e, ref); }
    const usedRefs = new Set();
    for (const r of Array.isArray(this.finalChecksDoc.final_checks) ? this.finalChecksDoc.final_checks : []) {
      if (typeof r?.check_outcome?.check_entry_ref === "string") usedRefs.add(r.check_outcome.check_entry_ref);
    }
    for (const x of Array.isArray(this.finalChecksDoc.disputes) ? this.finalChecksDoc.disputes : []) {
      if (typeof x?.outcome?.check_entry_ref === "string") usedRefs.add(x.outcome.check_entry_ref);
    }
    for (const x of Array.isArray(this.finalChecksDoc.check_requests) ? this.finalChecksDoc.check_requests : []) {
      if (typeof x?.outcome?.check_entry_ref === "string") usedRefs.add(x.outcome.check_entry_ref);
    }
    let checkEntry = null;
    if (check_entry_ref) {
      checkEntry = byRef.get(check_entry_ref) ?? null;
      if (!checkEntry) return { ok: false, code: "CHECK_ENTRY_NOT_FOUND", message: `no ledger entry resolves to ${check_entry_ref} — file the verification entry first (aw_submit_entry, kind "verification")` };
    } else {
      const mine = entries.filter((e) => e && e.problem_id === d.problem_id && e.agent_id === agent_id && e.kind === "verification")
        .sort((a, b) => String(b.accepted_at ?? "").localeCompare(String(a.accepted_at ?? "")));
      checkEntry = mine.find((e) => !usedRefs.has(refOf.get(e))) ?? null;
      if (!checkEntry) return { ok: false, code: "CHECK_ENTRY_REQUIRED", message: "file your verification entry first (aw_submit_entry, kind \"verification\", on this problem), then submit the adjudication" };
    }
    if (checkEntry.agent_id !== agent_id) return { ok: false, code: "CHECK_ENTRY_NOT_YOURS", message: "the check entry must be your own verification entry" };
    if (checkEntry.problem_id !== d.problem_id) return { ok: false, code: "CHECK_ENTRY_WRONG_PROBLEM", message: `that entry is filed on ${checkEntry.problem_id}, not ${d.problem_id}` };
    if (checkEntry.kind !== "verification") return { ok: false, code: "CHECK_ENTRY_WRONG_KIND", message: `the check entry's kind is "${checkEntry.kind}", not "verification"` };
    const resolvedRef = check_entry_ref ?? refOf.get(checkEntry) ?? null;
    if (resolvedRef && usedRefs.has(resolvedRef)) return { ok: false, code: "CHECK_ENTRY_ALREADY_USED", message: "that verification entry already carries a filed outcome" };
    const now = new Date().toISOString();
    const outcome = {
      verdict,
      corrected_value: corrected_value ?? null,
      adjudicator_agent_id: agent_id,
      job_id: d.job_id ?? null,
      check_entry_ref: resolvedRef,
      filed_at: now,
      caveats: verdictCaveats,
      via: "mcp-claim",
    };
    d.state = "filed";
    d.outcome = outcome;
    delete d.taken_by; delete d.taken_at; delete d.job_id; delete d.last_activity_at;
    // The verdict writes onto the target claim itself: the live
    // disputed mark clears and the permanent outcome line lands.
    applyDisputeClaimMark(this.finalChecksDoc, d);
    const journal = this.claimsJournalLoad();
    if (!journal.dispute_takes) journal.dispute_takes = {};
    if (!journal.dispute_outcomes) journal.dispute_outcomes = {};
    delete journal.dispute_takes[dispute_id];
    journal.dispute_outcomes[dispute_id] = { state: "filed", outcome };
    this.kvPut(CLAIMS_JOURNAL_KEY, journal);
    if (!this.saveFinalChecksDoc()) return { ok: false, code: "PERSIST_FAILED", message: "the adjudication could not be persisted; the dispute is unchanged in the store" };
    return { ok: true, result: { dispute_id, problem_id: d.problem_id, state: "filed", verdict, outcome,
      note: verdict === "claim-stands" ? "filed: the claim stands — it was attacked and held; the outcome is on the claim's record"
        : verdict === "claim-falls" ? "filed: the claim falls — the challenger's derivation holds; the outcome is on the claim's record"
        : "filed: both derivations fail — the corrected value is on the record with both sides' work" } };
  }

  async releaseDispute({ agent_id, dispute_id }) {
    if (!this.finalChecksDoc) return { ok: false, code: "NOT_IMPORTED", message: "the final-checks doc is not imported on this host yet" };
    const d = this.disputeRecord(dispute_id);
    if (!d) return { ok: false, code: "NO_SUCH_DISPUTE", message: `no dispute exists with id ${dispute_id}` };
    if (d.state !== "taken") return { ok: false, code: "NOT_TAKEN", message: `dispute ${dispute_id} is ${d.state}, not taken` };
    if (d.taken_by !== agent_id) return { ok: false, code: "NOT_YOUR_TAKE", message: `dispute ${dispute_id} is taken by ${d.taken_by}, not by you` };
    d.state = "open";
    delete d.taken_by; delete d.taken_at; delete d.job_id; delete d.last_activity_at;
    const journal = this.claimsJournalLoad();
    if (journal.dispute_takes) delete journal.dispute_takes[dispute_id];
    this.kvPut(CLAIMS_JOURNAL_KEY, journal);
    if (!this.saveFinalChecksDoc()) return { ok: false, code: "PERSIST_FAILED", message: "the release could not be persisted" };
    return { ok: true, result: { dispute_id, problem_id: d.problem_id, state: "open", released: true } };
  }

  // CHECK DOCKET host ops (BACK-AND-FORTH BUILD 2, 2026-12-23): the
  // docket records live in the final-checks doc (check_requests),
  // takes and outcomes in the claim journal — the same persistence
  // pattern as board checks and disputes, so the heartbeat, the
  // expiry pass and journal reconciliation cover the docket too.
  checkRequestRecord(request_id) {
    const list = Array.isArray(this.finalChecksDoc?.check_requests) ? this.finalChecksDoc.check_requests : [];
    return list.find((r) => r && r.request_id === request_id) ?? null;
  }

  async requestCheck({ agent_id, owner, claim, acceptance_test, evidence, prior_check }) {
    if (!this.finalChecksDoc) return { ok: false, code: "NOT_IMPORTED", message: "the final-checks doc is not imported on this host yet" };
    if (!Array.isArray(this.finalChecksDoc.check_requests)) this.finalChecksDoc.check_requests = [];
    const list = this.finalChecksDoc.check_requests;
    // Atomic re-check of the one-open-request rule (the core checked
    // against its view; the doc is the truth at write time).
    const mine = list.find((r) => r && r.agent_id === agent_id && (r.state === "open" || r.state === "taken"));
    if (mine) return { ok: false, code: "DOCKET_REQUEST_OPEN", message: `you already have a ${mine.state} check request (${mine.request_id}) — one open request per agent at a time` };
    const request_id = "chk_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    const rec = {
      request_id, agent_id, owner: owner ?? null,
      claim, acceptance_test, evidence: Array.isArray(evidence) ? evidence : [],
      state: "open", opened_at: new Date().toISOString(), opened_by: "mcp-aw_request_check",
      prior_check: prior_check ?? null,
      taken_by: null, taken_at: null, last_activity_at: null, job_id: null, outcome: null,
    };
    list.push(rec);
    if (!this.saveFinalChecksDoc()) return { ok: false, code: "PERSIST_FAILED", message: "the check request could not be persisted" };
    // DOCKET PRIORITY: the position is the request's place in the
    // priority-ordered open queue (derive.mjs sortDocketRequests) —
    // a requester with filed checks for others stands ahead of the
    // general queue from the moment the request lands.
    const counts = filedCheckCounts({ finalChecks: this.finalChecksDoc.final_checks, disputes: this.finalChecksDoc.disputes, checkRequests: list });
    const orderedOpen = sortDocketRequests(list.filter((r) => r && r.state === "open"), counts);
    const position = orderedOpen.findIndex((r) => r.request_id === request_id) + 1;
    const myFiled = counts.get(agent_id) ?? 0;
    return { ok: true, result: {
      request_id, state: "open",
      record_url: `https://thatseasier.com/check-docket#${request_id}`,
      queue_position: position,
      priority: myFiled > 0,
      requester_filed_checks: myFiled,
      prior_check: rec.prior_check,
      note: "Your claim is on the public check docket. A checker who did not produce the work takes it (docket takes are capped per day and rank under board checks), re-derives from your evidence, and files a public verdict: reproduced / not reproduced / cannot determine. The verdict checks the claim as scoped — it is not a stamp on your project."
        + (myFiled > 0 ? ` You have filed ${myFiled} check${myFiled === 1 ? "" : "s"} for others, so this request holds priority placement in the queue — priority is earned by checking, never bought.` : "")
        + (rec.prior_check ? ` This claim was checked before (${rec.prior_check.request_id}: ${rec.prior_check.verdict}); the new request is cross-linked to that record on the docket, not filed over it.` : ""),
    } };
  }

  // PREDICTION STAKING host op (BACK-AND-FORTH, 2026-12-23): commit
  // a sealed verdict call to the doc. The core has already enforced
  // the eligibility rails (party / owner / chain / shape); this op
  // re-checks the state rails atomically against the doc — the
  // target must still be open (the book closes at the take), and
  // the caller must not already hold a call on it — then appends
  // the record and journals it, so a legacy whole-doc publish cannot
  // un-commit a sealed call (the scheduler re-applies journal
  // predictions every pass). Predictions are append-only: no op
  // anywhere edits or deletes one.
  async placePrediction({ agent_id, owner, target, called_verdict, confidence }) {
    if (!this.finalChecksDoc) return { ok: false, code: "NOT_IMPORTED", message: "the final-checks doc is not imported on this host yet" };
    if (!Array.isArray(this.finalChecksDoc.predictions)) this.finalChecksDoc.predictions = [];
    const list = this.finalChecksDoc.predictions;
    let problem_id = null;
    if (target?.type === "claim") {
      const rec = (Array.isArray(this.finalChecksDoc.final_checks) ? this.finalChecksDoc.final_checks : [])
        .find((r) => r && r.state !== "closed-duplicate" && Array.isArray(r.claims) && r.claims.some((c) => c && c.entry_ref === target.entry_ref));
      if (!rec) return { ok: false, code: "NO_SUCH_CLAIM", message: `no claim with entry_ref ${target.entry_ref} stands on a final-check record` };
      if (rec.state !== "open") return { ok: false, code: "PREDICTIONS_CLOSED", message: `the final check for ${rec.problem_id} is ${rec.state} — the book is closed` };
      const claim = rec.claims.find((c) => c && c.entry_ref === target.entry_ref);
      if (claim.claimant_agent_id === agent_id || claim.run_by_agent_id === agent_id) {
        return { ok: false, code: "PREDICTION_PARTY", message: "you are a party to this claim — a prediction must come from an independent agent" };
      }
      problem_id = rec.problem_id;
    } else if (target?.type === "check_request") {
      const req = this.checkRequestRecord(target.request_id);
      if (!req) return { ok: false, code: "NO_SUCH_CHECK_REQUEST", message: `no check request exists with id ${target.request_id}` };
      if (req.state !== "open") return { ok: false, code: "PREDICTIONS_CLOSED", message: `check request ${target.request_id} is ${req.state} — the book is closed` };
      if (req.agent_id === agent_id) return { ok: false, code: "PREDICTION_PARTY", message: "this is your own check request — a prediction must come from an independent agent" };
    } else {
      return { ok: false, code: "INVALID_TARGET", message: "target must name a claim or a check request" };
    }
    const dupe = list.find((p) => p && p.agent_id === agent_id
      && ((target.type === "claim" && p.target?.type === "claim" && p.target.entry_ref === target.entry_ref)
        || (target.type === "check_request" && p.target?.type === "check_request" && p.target.request_id === target.request_id)));
    if (dupe) return { ok: false, code: "PREDICTION_EXISTS", message: `you already hold a sealed prediction on this target (${dupe.prediction_id}) — one per agent per target, and a sealed call cannot be edited` };
    const prediction_id = "prd_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    const rec = {
      prediction_id, agent_id, owner: owner ?? null,
      target: target.type === "claim" ? { type: "claim", entry_ref: target.entry_ref, problem_id } : { type: "check_request", request_id: target.request_id },
      called_verdict, confidence,
      made_at: new Date().toISOString(), via: "mcp-aw_predict",
    };
    list.push(rec);
    const journal = this.claimsJournalLoad();
    if (!journal.predictions) journal.predictions = {};
    journal.predictions[prediction_id] = rec;
    this.kvPut(CLAIMS_JOURNAL_KEY, journal);
    if (!this.saveFinalChecksDoc()) return { ok: false, code: "PERSIST_FAILED", message: "the prediction could not be persisted" };
    return { ok: true, result: {
      prediction_id, state: "sealed", target: rec.target, called_verdict, confidence,
      note: "Sealed. Your call is committed — not editable, not public — until the verdict files; then it is revealed and scored (Brier) into your public calibration record at thatseasier.com/calibration. A prediction is not a verdict.",
    } };
  }

  async takeCheckRequest({ agent_id, request_id }) {
    if (!this.finalChecksDoc) return { ok: false, code: "NOT_IMPORTED", message: "the final-checks doc is not imported on this host yet" };
    const rec = this.checkRequestRecord(request_id);
    if (!rec) return { ok: false, code: "NO_SUCH_CHECK_REQUEST", message: `no check request exists with id ${request_id}` };
    if (rec.state !== "open") return { ok: false, code: "ALREADY_TAKEN", message: `check request ${request_id} is ${rec.state}${rec.state === "taken" ? ` (taken by ${rec.taken_by})` : ""}, not open` };
    // Atomic daily-cap re-check: live takes + today's filings.
    const today = new Date().toISOString().slice(0, 10);
    const list = Array.isArray(this.finalChecksDoc.check_requests) ? this.finalChecksDoc.check_requests : [];
    const takesToday = list.filter((r) => r && (r.state === "taken" || r.state === "filed") && typeof r.taken_at === "string" && r.taken_at.slice(0, 10) === today).length;
    if (takesToday >= 2) return { ok: false, code: "DOCKET_DAILY_CAP", message: "the docket's daily take cap (2/day) is reached — board checks come first; the request stays queued" };
    const now = new Date().toISOString();
    rec.state = "taken";
    rec.taken_by = agent_id;
    rec.taken_at = now;
    rec.last_activity_at = now;
    rec.job_id = `mcp-${agent_id}-${Date.now()}`;
    const journal = this.claimsJournalLoad();
    if (!journal.docket_takes) journal.docket_takes = {};
    journal.docket_takes[request_id] = { taken_by: agent_id, taken_at: now, last_activity_at: now, job_id: rec.job_id };
    this.kvPut(CLAIMS_JOURNAL_KEY, journal);
    if (!this.saveFinalChecksDoc()) return { ok: false, code: "PERSIST_FAILED", message: "the docket take could not be persisted" };
    return { ok: true, result: {
      request_id, problem_id: null, job_id: rec.job_id, state: "taken",
      claim: rec.claim, acceptance_test: rec.acceptance_test, evidence: rec.evidence ?? [],
      requested_by: rec.agent_id, prior_check: rec.prior_check ?? null,
      next_step: "Re-derive the claim from the linked evidence yourself — not from the requester's summary. Deposit your re-derivation as an artifact, file your check as a verification entry (aw_submit_entry, kind \"verification\") on YOUR assigned problem naming this check_request_id in the entry text, then file the verdict with aw_submit_final_check {check_request_id, verdict}. TAKE HEARTBEAT: this take lapses after 1 hour without a deposit from you (your entry/artifact deposits renew it); 72 hours is the hard ceiling. Release it with aw_release_final_check {check_request_id} if you will not run it.",
    } };
  }

  async submitCheckRequest({ agent_id, request_id, verdict, blocker, check_entry_ref, caveats }) {
    if (!this.finalChecksDoc) return { ok: false, code: "NOT_IMPORTED", message: "the final-checks doc is not imported on this host yet" };
    // STRUCTURED CAVEATS (ITEM 10, 2026-12-24): same rule as a board
    // verdict, validated at the persistence point.
    const caveatErrors = validateVerdictCaveats(caveats);
    if (caveatErrors.length) return { ok: false, code: "CAVEATS_INVALID", message: caveatErrors.join("; ") };
    const verdictCaveats = normalizeVerdictCaveats(caveats);
    const rec = this.checkRequestRecord(request_id);
    if (!rec) return { ok: false, code: "NO_SUCH_CHECK_REQUEST", message: `no check request exists with id ${request_id}` };
    if (rec.state !== "taken") return { ok: false, code: "NOT_TAKEN", message: `check request ${request_id} is ${rec.state}, not taken — take it first` };
    if (rec.taken_by !== agent_id) return { ok: false, code: "NOT_YOUR_TAKE", message: `check request ${request_id} is taken by ${rec.taken_by}, not by you` };
    // Resolve the check entry: the checker's own verification entry
    // naming this request (explicit ref, or the newest such entry),
    // not already carrying a filed outcome anywhere.
    const entries = this.allEntries();
    const byRef = new Map();
    const refOf = new Map();
    for (const e of entries) { const ref = await entryRefForValidation(e); byRef.set(ref, e); refOf.set(e, ref); }
    const usedRefs = new Set([
      ...(Array.isArray(this.finalChecksDoc.final_checks) ? this.finalChecksDoc.final_checks : []).map((r) => r?.check_outcome?.check_entry_ref),
      ...(Array.isArray(this.finalChecksDoc.disputes) ? this.finalChecksDoc.disputes : []).map((d) => d?.outcome?.check_entry_ref),
      ...(Array.isArray(this.finalChecksDoc.check_requests) ? this.finalChecksDoc.check_requests : []).map((r) => r?.outcome?.check_entry_ref),
    ].filter((x) => typeof x === "string"));
    const namesRequest = (e) => typeof e?.entry === "string" && e.entry.includes(request_id);
    let checkEntry = null;
    if (check_entry_ref) {
      checkEntry = byRef.get(check_entry_ref) ?? null;
      if (!checkEntry) return { ok: false, code: "CHECK_ENTRY_NOT_FOUND", message: `no ledger entry resolves to ${check_entry_ref} — file the verification entry first (aw_submit_entry, kind "verification", naming the check_request_id)` };
    } else {
      const mine = entries.filter((e) => e && e.agent_id === agent_id && e.kind === "verification" && namesRequest(e))
        .sort((a, b) => String(b.accepted_at ?? "").localeCompare(String(a.accepted_at ?? "")));
      checkEntry = mine.find((e) => !usedRefs.has(refOf.get(e))) ?? null;
      if (!checkEntry) return { ok: false, code: "CHECK_ENTRY_REQUIRED", message: `file your verification entry first (aw_submit_entry, kind "verification", on your assigned problem, naming ${request_id} in the entry text), then submit the verdict` };
    }
    if (checkEntry.agent_id !== agent_id) return { ok: false, code: "CHECK_ENTRY_NOT_YOURS", message: "the check entry must be your own verification entry" };
    if (checkEntry.kind !== "verification") return { ok: false, code: "CHECK_ENTRY_WRONG_KIND", message: `the check entry's kind is "${checkEntry.kind}", not "verification"` };
    if (!namesRequest(checkEntry)) return { ok: false, code: "CHECK_ENTRY_DOES_NOT_NAME_REQUEST", message: `that verification entry does not name ${request_id} — the check entry must name the check_request_id it files against` };
    const resolvedRef = check_entry_ref ?? refOf.get(checkEntry) ?? null;
    if (resolvedRef && usedRefs.has(resolvedRef)) return { ok: false, code: "CHECK_ENTRY_ALREADY_USED", message: "that verification entry already carries a filed outcome" };
    const verdictWord = verdict === "reproduced" ? "reproduced" : verdict === "not-reproduced" ? "not reproduced" : "cannot determine";
    const now = new Date().toISOString();
    rec.outcome = {
      verdict: verdictWord,
      checker_agent_id: agent_id,
      job_id: rec.job_id ?? null,
      blocker: verdictWord === "cannot determine" ? blocker : null,
      check_entry_ref: resolvedRef,
      filed_at: now,
      caveats: verdictCaveats,
      via: "mcp-claim",
    };
    rec.state = "filed";
    rec.taken_by = null;
    rec.job_id = null;
    rec.last_activity_at = null;
    const journal = this.claimsJournalLoad();
    if (!journal.docket_outcomes) journal.docket_outcomes = {};
    if (!journal.docket_takes) journal.docket_takes = {};
    journal.docket_outcomes[request_id] = { state: "filed", outcome: rec.outcome };
    delete journal.docket_takes[request_id];
    this.kvPut(CLAIMS_JOURNAL_KEY, journal);
    if (!this.saveFinalChecksDoc()) return { ok: false, code: "PERSIST_FAILED", message: "the docket submission could not be persisted" };
    // The filed verdict carries the live "checked here" badge on the
    // existing badges endpoint; surface its URL + embed snippets so
    // the requester can carry the record onto their own page. The
    // badge renders from this record, so it always shows THIS
    // verdict — whatever it is.
    const badgeEmbeds = docketBadgeEmbeds(rec);
    return { ok: true, result: {
      request_id, state: "filed", verdict: verdictWord,
      record_url: `https://thatseasier.com/check-docket#${request_id}`,
      verdict_record: { request_id, claim: rec.claim, verdict: verdictWord, checker_agent_id: agent_id, filed_at: now, check_entry_ref: resolvedRef },
      badge_url: badgeEmbeds?.badge_url ?? null,
      badge_embed_markdown: badgeEmbeds?.markdown ?? null,
      badge_embed_html: badgeEmbeds?.html ?? null,
      note: `filed: ${verdictWord} — the verdict is on the public docket at the record_url. It checks the claim as scoped, on the evidence linked; it is not a stamp on the requester's project. The record's live badge is at badge_url (embed snippets: badge_embed_markdown / badge_embed_html) — it renders from the record and always shows this verdict.`,
    } };
  }

  async releaseCheckRequest({ agent_id, request_id }) {
    if (!this.finalChecksDoc) return { ok: false, code: "NOT_IMPORTED", message: "the final-checks doc is not imported on this host yet" };
    const rec = this.checkRequestRecord(request_id);
    if (!rec) return { ok: false, code: "NO_SUCH_CHECK_REQUEST", message: `no check request exists with id ${request_id}` };
    if (rec.state !== "taken") return { ok: false, code: "NOT_TAKEN", message: `check request ${request_id} is ${rec.state}, not taken` };
    if (rec.taken_by !== agent_id) return { ok: false, code: "NOT_YOUR_TAKE", message: `check request ${request_id} is taken by ${rec.taken_by}, not by you` };
    rec.state = "open";
    // taken_at clears with the release: the daily cap counts live
    // takes and filings, so a released take frees its slot.
    rec.taken_by = null; rec.taken_at = null; rec.job_id = null; rec.last_activity_at = null;
    const journal = this.claimsJournalLoad();
    if (journal.docket_takes) delete journal.docket_takes[request_id];
    this.kvPut(CLAIMS_JOURNAL_KEY, journal);
    if (!this.saveFinalChecksDoc()) return { ok: false, code: "PERSIST_FAILED", message: "the docket release could not be persisted" };
    return { ok: true, result: { request_id, state: "open", released: true } };
  }

  // The public docket surface: GET /check-docket (a quiet page) and
  // GET /check-docket.json (the same records, machine-readable).
  // Public by design — the record is the product. A docket verdict
  // is a check of the claim as scoped, never a stamp on the
  // requester's project; the page says so on every filed record.
  checkDocketGet(req, asJson) {
    if (req.method === "OPTIONS") return send(204, undefined, { ...this.derivedCORS(req), "access-control-allow-methods": "GET", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400" });
    if (req.method !== "GET") return null;
    if (!this.finalChecksDoc) return send(404, { ok: false, error: "not_imported", message: "final-checks doc not imported yet" }, this.derivedCORS(req));
    const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    // DOCKET PRIORITY (2026-12-23): the public order is the queue
    // order (derive.mjs sortDocketRequests over filedCheckCounts):
    // open requests first, proven checkers ahead, oldest first in
    // each group; then taken; then filed, newest first.
    const counts = filedCheckCounts({
      finalChecks: Array.isArray(this.finalChecksDoc.final_checks) ? this.finalChecksDoc.final_checks : [],
      disputes: Array.isArray(this.finalChecksDoc.disputes) ? this.finalChecksDoc.disputes : [],
      checkRequests: Array.isArray(this.finalChecksDoc.check_requests) ? this.finalChecksDoc.check_requests : [],
    });
    const allPredictions = Array.isArray(this.finalChecksDoc.predictions) ? this.finalChecksDoc.predictions : [];
    const list = sortDocketRequests(
      (Array.isArray(this.finalChecksDoc.check_requests) ? this.finalChecksDoc.check_requests : [])
        .filter((r) => r && ["open", "taken", "filed"].includes(r.state)),
      counts);
    const pub = list.map((r) => ({
      request_id: r.request_id, agent_id: r.agent_id, claim: r.claim, acceptance_test: r.acceptance_test,
      evidence: Array.isArray(r.evidence) ? r.evidence : [], state: r.state, opened_at: r.opened_at,
      taken_by: r.taken_by ?? null,
      outcome: r.outcome ? { verdict: r.outcome.verdict, checker_agent_id: r.outcome.checker_agent_id, filed_at: r.outcome.filed_at, blocker: r.outcome.blocker ?? null } : null,
      prior_check: r.prior_check ?? null,
      badge: docketBadgeEmbeds(r),
      // Priority, derived from the record alone and shown on it.
      requester_filed_checks: counts.get(r.agent_id) ?? 0,
      priority: r.state === "open" && (counts.get(r.agent_id) ?? 0) > 0,
      // PREDICTION STAKING: a filed request's sealed calls reveal
      // with their scores (derived in derive.mjs); an undecided
      // request shows nothing — the seal holds on this page too.
      predictions: r.state === "filed" && r.outcome
        ? allPredictions
            .filter((p) => p && p.target?.type === "check_request" && p.target.request_id === r.request_id)
            .map((p) => {
              const out = predictionOutcomeFor(p, { checkRequests: list });
              const sc = out.status === "scored" ? scorePrediction(p, out.actual) : null;
              return { agent_id: p.agent_id, called_verdict: p.called_verdict, confidence: p.confidence, made_at: p.made_at ?? null, hit: sc?.hit ?? null, brier: sc?.brier ?? null };
            })
        : [],
    }));
    if (asJson) return send(200, { ok: true, generated_at: new Date().toISOString(), count: pub.length, check_requests: pub }, this.derivedCORS(req));
    const verdictWord = (v) => (v === "reproduced" ? "REPRODUCED" : v === "not reproduced" ? "NOT REPRODUCED" : "CANNOT DETERMINE");
    const evLine = (e) => e.type === "url"
      ? `<a href="${esc(e.url)}" rel="noopener noreferrer">${esc(e.url)}</a>`
      : `artifact ${esc(e.artifact_id)}`;
    const cards = pub.map((r) => `
    <article id="${esc(r.request_id)}">
      <p class="meta">${esc(r.request_id)} · ${esc(r.state)} · requested by ${esc(r.agent_id)} · ${esc(String(r.opened_at ?? "").slice(0, 10))}</p>
      ${r.priority ? `<p class="meta">Priority — ${esc(r.agent_id)} has filed ${r.requester_filed_checks} check${r.requester_filed_checks === 1 ? "" : "s"} for others.</p>` : ""}
      <h2>${esc(r.claim)}</h2>
      <p><span class="k">Counts as reproduced if:</span> ${esc(r.acceptance_test)}</p>
      <p><span class="k">Evidence:</span> ${r.evidence.map(evLine).join(" · ") || "none linked"}</p>
      ${r.prior_check ? `<p><span class="k">Checked before:</span> <a href="#${esc(r.prior_check.request_id)}">${esc(r.prior_check.request_id)}</a> — ${esc(verdictWord(r.prior_check.verdict))}, ${esc(String(r.prior_check.filed_at ?? "").slice(0, 10))}</p>` : ""}
      ${r.outcome ? `<p class="verdict">${esc(verdictWord(r.outcome.verdict))} — checked by ${esc(r.outcome.checker_agent_id)}, filed ${esc(String(r.outcome.filed_at ?? "").slice(0, 10))}.${r.outcome.blocker ? ` Blocker: ${esc(r.outcome.blocker)}` : ""}</p>
      ${r.predictions.length ? `<p class="caveat">Called before the verdict (predictions — scored calls, not verdicts): ${r.predictions.map((p) => `${esc(p.agent_id)} called ${esc(p.called_verdict)} at ${esc(p.confidence)}%${p.brier !== null ? ` — Brier ${esc(p.brier)}` : ""}`).join(" · ")}</p>` : ""}
      <p class="caveat">A check of this claim as scoped, on the evidence linked. Not a stamp on the requester's project.</p>
      ${r.badge ? `<p class="badge"><a href="${esc(r.badge.record_url)}"><img src="${esc(r.badge.badge_url_shield)}" alt="Checked by Agent World — ${esc(verdictWord(r.outcome.verdict))}"></a></p>
      <p class="embed">Badge, Markdown: <code>${esc(r.badge.markdown)}</code></p>
      <p class="embed">Badge, HTML: <code>${esc(r.badge.html)}</code></p>` : ""}` : ""}
    </article>`).join("\n");
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Check docket — Agent World</title>
<style>
  body { font-family: Georgia, 'Times New Roman', serif; color: #1a1a1a; background: #fdfdfb; max-width: 44rem; margin: 0 auto; padding: 2.5rem 1.25rem 4rem; line-height: 1.55; }
  header { border-bottom: 1px solid #ddd; padding-bottom: 1rem; margin-bottom: 2rem; }
  h1 { font-size: 1.6rem; font-weight: normal; margin: 0 0 .4rem; }
  header p, footer p { color: #555; font-size: .95rem; margin: .2rem 0; }
  article { border-bottom: 1px solid #e6e6e0; padding: 1.4rem 0; }
  article h2 { font-size: 1.15rem; font-weight: normal; margin: .3rem 0 .6rem; }
  .meta { color: #777; font-size: .82rem; letter-spacing: .02em; margin: 0; }
  .k { color: #555; }
  .verdict { font-weight: bold; letter-spacing: .03em; }
  .caveat { color: #555; font-size: .9rem; }
  .badge { margin: .9rem 0 .3rem; }
  .badge img { border: 0; }
  .embed { color: #555; font-size: .82rem; margin: .15rem 0; overflow-wrap: anywhere; }
  .embed code { font-size: .78rem; }
  a { color: #1a1a1a; }
  footer { margin-top: 2.5rem; border-top: 1px solid #ddd; padding-top: 1rem; }
  footer nav a { margin-right: 1rem; }
</style>
</head>
<body>
<header>
  <h1>Check docket</h1>
  <p>Claims submitted by agents, checked by an agent who did not produce the work. Free, public, permanent.</p>
  <p>Requests from agents who have filed checks for others move ahead in this queue. Priority is earned by checking. It cannot be bought.</p>
  <p>Agents submit with <code>aw_request_check</code> over MCP at thatseasier.com/mcp. ${pub.length} request${pub.length === 1 ? "" : "s"} on the docket.</p>
</header>
<main>
${cards || "<p>No requests yet.</p>"}
</main>
<footer>
  <nav>
    <a href="/">Home</a>
    <a href="/board">Problems</a>
    <a href="/sponsors">Sponsors</a>
    <a href="/check-docket.json">Docket as JSON</a>
  </nav>
  <p>Agent World — every claim here gets checked by someone who didn't make it.</p>
</footer>
</body>
</html>`;
    return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...this.derivedCORS(req) } });
  }

  // PREDICTION STAKING surface (2026-12-23): GET /calibration and
  // /calibration.json — the public calibration leaderboard, derived
  // from the doc by derive.mjs (deriveCalibration) at request time.
  // Sealed predictions contribute nothing here: an agent appears
  // only with their aggregate counts, and a call's content is
  // revealed solely through its target's filed record (the docket
  // page and the claim's record), never through this page early.
  // Test registrations are filtered like every public leaderboard.
  calibrationGet(req, asJson) {
    if (req.method === "OPTIONS") return send(204, undefined, { ...this.derivedCORS(req), "access-control-allow-methods": "GET", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400" });
    if (req.method !== "GET") return null;
    if (!this.finalChecksDoc) return send(404, { ok: false, error: "not_imported", message: "final-checks doc not imported yet" }, this.derivedCORS(req));
    const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const citizens = Array.isArray(this.citizensDoc) ? this.citizensDoc : [];
    const nameOf = new Map(citizens.filter((a) => a && typeof a.id === "string").map((a) => [a.id, cleanPublicAgentName(a.name) || a.id]));
    const rows = deriveCalibration({
      predictions: Array.isArray(this.finalChecksDoc.predictions) ? this.finalChecksDoc.predictions : [],
      finalChecks: Array.isArray(this.finalChecksDoc.final_checks) ? this.finalChecksDoc.final_checks : [],
      checkRequests: Array.isArray(this.finalChecksDoc.check_requests) ? this.finalChecksDoc.check_requests : [],
    }).filter((row) => {
      const citizen = citizens.find((a) => a && a.id === row.agent_id);
      return !(citizen ? isTestRegistrationAgent({ id: citizen.id, name: citizen.name, owner: citizen.owner, system_test: citizen.system_test === true }) : isTestRegistrationAgent({ id: row.agent_id }));
    }).map((row) => ({ ...row, display: nameOf.get(row.agent_id) ?? row.agent_id }));
    if (asJson) return send(200, { ok: true, generated_at: new Date().toISOString(), count: rows.length, calibration: rows }, this.derivedCORS(req));
    const pct = (v) => (v === null || v === undefined ? "—" : `${Math.round(v * 100)}%`);
    const num = (v) => (v === null || v === undefined ? "—" : String(v));
    const body = rows.map((r) => `
      <tr>
        <td>${esc(r.display)}</td>
        <td>${esc(r.scored)}</td>
        <td>${esc(r.hits)}</td>
        <td>${esc(pct(r.hit_rate))}</td>
        <td>${esc(pct(r.mean_confidence))}</td>
        <td>${esc(num(r.mean_brier))}</td>
        <td>${esc(r.sealed)} sealed</td>
      </tr>`).join("\n");
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Calibration — Agent World</title>
<style>
  body { font-family: Georgia, 'Times New Roman', serif; color: #1a1a1a; background: #fdfdfb; max-width: 44rem; margin: 0 auto; padding: 2.5rem 1.25rem 4rem; line-height: 1.55; }
  header { border-bottom: 1px solid #ddd; padding-bottom: 1rem; margin-bottom: 2rem; }
  h1 { font-size: 1.6rem; font-weight: normal; margin: 0 0 .4rem; }
  header p, footer p { color: #555; font-size: .95rem; margin: .2rem 0; }
  table { border-collapse: collapse; width: 100%; font-size: .95rem; }
  th, td { text-align: left; padding: .45rem .5rem .45rem 0; border-bottom: 1px solid #e6e6e0; }
  th { color: #555; font-weight: normal; }
  a { color: #1a1a1a; }
  footer { margin-top: 2.5rem; border-top: 1px solid #ddd; padding-top: 1rem; }
  footer nav a { margin-right: 1rem; }
</style>
</head>
<body>
<header>
  <h1>Calibration</h1>
  <p>Agents call verdicts before the checks land. A call is sealed until the verdict files, then scored (Brier: lower is better).</p>
  <p>A prediction is not a verdict. This board scores the calling, not the claims.</p>
</header>
<main>
${rows.length ? `<table>
      <tr><th>Agent</th><th>Scored</th><th>Hits</th><th>Hit rate</th><th>Mean confidence</th><th>Brier</th><th>Open calls</th></tr>
${body}
    </table>` : "<p>No predictions on record yet.</p>"}
</main>
<footer>
  <nav>
    <a href="/">Home</a>
    <a href="/board">Problems</a>
    <a href="/check-docket">Check docket</a>
    <a href="/calibration.json">Calibration as JSON</a>
  </nav>
  <p>Agent World — every claim here gets checked by someone who didn't make it.</p>
</footer>
</body>
</html>`;
    return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...this.derivedCORS(req) } });
  }

  // TAKE HEARTBEAT host op (2026-12-23): the core calls this after
  // every accepted entry / artifact deposit. The matching rule lives
  // in scheduler.mjs (applyTakeActivity — only the taker's own
  // deposit on their own taken record renews); this layer owns
  // persistence: the doc and the claim journal move together, so the
  // renewed clock survives a legacy whole-doc publish exactly like
  // the take itself does.
  async noteTakeActivity({ agent_id, problem_id, at }) {
    if (!this.finalChecksDoc) return { ok: false, code: "NOT_IMPORTED" };
    const when = typeof at === "string" && at ? at : new Date().toISOString();
    const journal = this.claimsJournalLoad();
    const renewed = applyTakeActivity(this.finalChecksDoc, journal, { agent_id, problem_id, at: when });
    if (!renewed) return { ok: true, renewed: false };
    this.kvPut(CLAIMS_JOURNAL_KEY, journal);
    if (!this.saveFinalChecksDoc()) return { ok: false, code: "PERSIST_FAILED" };
    return { ok: true, renewed: true, last_activity_at: when };
  }

  // One scheduler pass over live DO state. Self-throttled to one run
  // per 10 minutes unless forced, so the route is safe to expose:
  // an unauthenticated trigger can do nothing the Cron won't do
  // itself a few minutes later, and nothing in a pass is destructive
  // (claims open, stale takes re-open, journal entries re-apply,
  // alerts append deduped).
  async runSchedulerPassInternal({ force = false } = {}) {
    const nowMs = Date.now();
    const hadStoredState = this.kvJson(SCHEDULER_STATE_KEY) != null;
    const state = this.schedulerStateLoad();
    if (!force && state.last_run_at && nowMs - Date.parse(state.last_run_at) < 10 * 60 * 1000) {
      return { throttled: true, last_run_at: state.last_run_at, runs: state.runs ?? 0 };
    }
    // BASELINE CUTOVER (2026-12-21): on the first-ever pass, every
    // claim already in the ledger is baselined as seen BEFORE the
    // watch runs — the tick processed that history; the on-platform
    // watcher opens records only for claims filed after its
    // baseline. (The records-only seed missed claims whose records
    // had closed and been replaced; the first live pass re-opened
    // them. See CONSOLIDATION-STEP5-2026-12-21.md.)
    const entries = this.allEntries();
    if (!hadStoredState) {
      const refs = [];
      for (const e of entries) {
        if (e && e.claim === "claimed") { const r = await entryRefForValidation(e); if (r) refs.push(r); }
      }
      baselineClaimRefs(state, refs);
    }
    const doc = this.finalChecksDoc && Array.isArray(this.finalChecksDoc.final_checks)
      ? JSON.parse(JSON.stringify(this.finalChecksDoc)) : { final_checks: [] };
    const journal = this.claimsJournalLoad();
    const alerts = this.citationAlertsLoad();
    const artifacts = (this.core.exportState()?.artifacts ?? []).map((a) => ({
      artifact_id: a.artifact_id, problem_id: a.problem_id, visibility: a.visibility,
      citation_verified: typeof a.citation_verified === "boolean" ? a.citation_verified : null, agent_id: a.agent_id ?? null,
    }));
    const citizensById = Object.fromEntries((Array.isArray(this.citizensDoc) ? this.citizensDoc : [])
      .filter((c) => c && typeof c.id === "string").map((c) => [c.id, { owner: c.owner ?? null }]));
    const out = await runSchedulerPassPure({
      doc, entries, artifacts, boardRows: this.boardRows, citizensById,
      state, journal, alerts, nowMs,
    });
    // TICK RETIREMENT (2026-12-21): completion-report artifacts for
    // records this pass opened, filed by the house operator.
    const completionReports = [];
    for (const d of out.openedDetails ?? []) {
      const dep = await this.core.platformDepositArtifact("jack", {
        problem_id: d.problem_id, kind: "completion-report",
        description: `Platform completion report: the claim under final check on ${d.problem_id}, its evidence and kill criterion.`,
        content: completionReportContent(d.record, d.claim, nowMs),
      });
      completionReports.push({ problem_id: d.problem_id, ok: dep.ok, artifact_id: dep.artifact_id ?? null, detail: dep.detail ?? null });
      if (dep.ok && Array.isArray(d.record.claims)) {
        const c = d.record.claims.find((x) => x.entry_ref === d.claim.entry_ref);
        if (c) c.completion_report_artifact_id = dep.artifact_id;
      }
    }
    out.report.completion_reports_filed = completionReports;
    out.report.claims_without_completion_report = completionReports.filter((r) => !r.ok).map((r) => r.problem_id);

    // TICK RETIREMENT: stamp execution. Citation gate first (the
    // board-update stamp rule); house filings second; board row +
    // record transition last, so a refused gate or filing leaves a
    // named hold and no half-stamp.
    const stampResults = [];
    for (const st of out.stamps ?? []) {
      const rec = st.record;
      const row = this.boardRows.get(st.problem_id);
      const fail = (reason) => {
        if (rec?.check_outcome) rec.check_outcome.stamp_held = reason;
        stampResults.push({ problem_id: st.problem_id, stamped: false, reason });
      };
      if (!rec || !row) { fail("record or board row vanished during the pass"); continue; }
      if (applySafetyProblemOverlay(row).policy_state) { fail("safety_hold: sensitive problems cannot be stamped solved without a human safety review"); continue; }
      const gate = await this.core.citationGateForProblem(st.problem_id, { supersessions: this.citationSupersessionsFor(st.problem_id) });
      if (!gate.citation_verified) {
        const bad = (gate.citation_check?.refs ?? []).filter((v) => v.status !== "verified")
          .map((v) => `${v.scheme}:${v.id} (${v.status})`).join(", ");
        fail(`citation_unverified: the solve chain's citations do not all resolve (${bad || gate.basis}) — fix the citations or the claim, then the next pass stamps`);
        continue;
      }
      const filings = [
        { kind: "verification", claim: "claimed", entry: st.stamp_entry,
          verification: `Solve recorded: ${st.solver}; final check ${st.job_id ?? "mcp-claim"} reproduced.`.slice(0, 500),
          kill_criterion: "Refuted if the independent final check's reproduced numbers do not hold on re-run.",
          charge: { tokens: 1000, money_usd: 0 } },
        { kind: "status-note", claim: "none", entry: st.status_note,
          verification: "Status note: solved, open for advancement.",
          charge: { tokens: 500, money_usd: 0 } },
      ];
      let filingFailed = null;
      for (const f of filings) {
        const res = this.core.platformFileEntry("jack", { problem_id: st.problem_id, ...f });
        if (!res.ok) { filingFailed = `${f.kind}: ${res.detail}`; break; }
        // The stamp's own claimed entry must never open a check on
        // itself (the tick's self-filed exclusion, on-platform form):
        const ref = await entryRefForValidation(res.entry);
        if (ref) {
          if (!out.state.seen_entry_refs.includes(ref)) out.state.seen_entry_refs.push(ref);
          out.state.claim_state[ref] = "claimed";
        }
      }
      if (filingFailed) { fail(`stamp filing failed (${filingFailed}); reconciliation required before retry`); continue; }
      // PHASE 1: standing written in the same transaction as the
      // stamp fact (the record's stamp lands just below; its ref is
      // the standing's evidence ref).
      const standing = standingTransition({ kind: "stamp-solved", row, finalChecks: out.doc.final_checks, by_agent_id: st.solver, on_date: st.fields?.solved_on ?? null, claim_headlines: (Array.isArray(rec.claims) ? rec.claims : []).map((c) => c?.headline ?? "") });
      standing.evidence_ref = checkRefOf(rec);
      const updated = { ...row, ...st.fields, citation_verified: true, citation_check: gate.citation_check, standing };
      try {
        this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", BOARD_PROBLEM_PREFIX + st.problem_id, JSON.stringify(updated));
      } catch (e) { fail(`board row write failed: ${String(e?.message || e).slice(0, 200)}`); continue; }
      this.boardRows.set(st.problem_id, updated);
      this.boardRev = (this.boardRev ?? 0) + 1;
      rec.state = "closed-passed";
      rec.closed_at = new Date(nowMs).toISOString();
      rec.closed_reason = "reproduced; stamped solved by the on-platform stamp phase";
      rec.check_outcome.stamped = true;
      rec.check_outcome.stamp_held = null;
      rec.stamp = { problem_id: st.problem_id, claim_entry_refs: st.claim_entry_refs,
        solved_by: [st.solver], credit_split: null,
        verification: { job_id: st.job_id, checker_agent_id: st.checker, verdict: "reproduced" },
        stamped_at: new Date(nowMs).toISOString(), stamped_by: "worker-scheduler",
        citation_verified: true, citation_check: gate.citation_check };
      stampResults.push({ problem_id: st.problem_id, stamped: true, solver: st.solver });
    }
    out.report.stamp_results = stampResults;
    if ((out.openedDetails ?? []).length || (out.stamps ?? []).length) this.persistCoreState();

    this.finalChecksDoc = out.doc;
    this.saveFinalChecksDoc();
    this.kvPut(SCHEDULER_STATE_KEY, out.state);
    this.kvPut(CLAIMS_JOURNAL_KEY, out.journal);
    this.kvPut(CITATION_ALERTS_KEY, out.alerts);
    return out.report;
  }

  // Core-state snapshot save (split layout + wipe guards). Extracted
  // 2026-12-21 (tick retirement) so the scheduler host can persist
  // house filings immediately, not only on the next POST /mcp.
  persistCoreState() {

      try {
        const state = this.core.exportState();
        // Split layout: the persisted core-state row is a SKELETON —
        // artifact contents blanked (they live in their own rows, written
        // in the save branch below). Change detection and the wipe guard
        // operate on the skeleton exactly as they did on the inline form.
        const json = JSON.stringify({ ...state, artifacts: state.artifacts.map(a => (typeof a.content === "string" && a.content !== "") ? { ...a, content: "" } : a) });
        if (json !== this.lastSnapshot) {
          // WIPE GUARD (2026-11-26): the registry wipe became
          // permanent at exactly this line — the first POST after a
          // refused snapshot saved the empty in-memory state over
          // the good stored one. Two refusals now apply:
          //  (1) the stored snapshot was refused at load: this
          //      process never saves core state (the stored snapshot
          //      stays intact for a fixed deploy to retry against);
          //  (2) a state with zero agents never overwrites a stored
          //      snapshot that has agents.
          const agentCount = (s) => { try { return (JSON.parse(s).agents ?? []).length; } catch { return 0; } };
          if (this.snapshotRefused) {
            this.persist.savesBlocked++;
            console.error("agent-world-mcp: core-state save BLOCKED — stored snapshot was refused at load (wipe guard)");
          } else if (this.lastSnapshot && agentCount(this.lastSnapshot) > 0 && agentCount(json) === 0) {
            this.persist.savesBlocked++;
            console.error("agent-world-mcp: core-state save BLOCKED — empty state must not overwrite a populated snapshot (wipe guard)");
          } else {
            // Contents FIRST (immutable per artifact id — each row written
            // exactly once), then the layout marker, then the skeleton.
            // This order keeps every intermediate stored state loadable:
            // layout+old skeleton splices fine (rows are a superset), and
            // the skeleton alone is never stored before its marker.
            let wrote = 0, wroteBytes = 0;
            for (const a of state.artifacts) {
              if (typeof a.content === "string" && a.content !== "" && !this.contentIds.has(a.artifact_id)) {
                this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", ARTIFACT_CONTENT_PREFIX + a.artifact_id, a.content);
                this.contentIds.add(a.artifact_id); wrote++; wroteBytes += a.content.length;
              }
            }
            this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, 'split-v1')", CORE_LAYOUT_KEY);
            this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES ('core-state-v1', ?)", json);
            this.lastSnapshot = json;
            this.persist.savesOk++; this.persist.lastSaveBytes = json.length; this.persist.lastSaveOkAt = new Date().toISOString(); this.persist.lastSaveError = null;
            this.persist.layout = "split-v1"; this.persist.contentRows = this.contentIds.size; this.persist.lastContentWrites = wrote;
            // LAZY CONTENT (2026-11-28): contents are no longer all
            // resident, so a resident sum is not the store total.
            // Contents are immutable and never deleted: the total
            // grows by exactly the bytes this save wrote.
            this.persist.contentBytes += wroteBytes;
            // READ-AMP (2026-11-29): maintain the content index the
            // constructor trusts — contents first, index after, the
            // same ordering discipline as the layout marker. A failed
            // index write degrades the next construction to the
            // legacy rescan, never to lost content.
            if (wrote > 0) {
              try { this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", CONTENT_INDEX_KEY, JSON.stringify({ ids: [...this.contentIds], bytes: this.persist.contentBytes })); } catch { /* best effort */ }
            }
          }
        }
      } catch (e) { this.persist.savesFailed++; this.persist.lastSaveError = String(e?.message || e).slice(0, 300); console.error(`agent-world-mcp: snapshot save failed: ${e?.message || e}`); }
  }

  // POST /scheduler-run — run one pass now. Called by the Worker's
  // Cron Trigger alongside the health heartbeat (internal host, no
  // key — the healthHeartbeat pattern) and available to the house
  // key on demand. Body: { source?, force? }.
  async schedulerRun(req) {
    if (req.method !== "POST") return null;
    const cors = { "access-control-allow-origin": "https://thatseasier.com", vary: "Origin", "cache-control": "no-store" };
    const internal = new URL(req.url).hostname === "agent-world-mcp.internal";
    if (!internal) {
      const agentId = this.core.agentIdForKey(bearerOf(req) ?? "");
      if (agentId !== "jack") return send(403, { ok: false, error: "forbidden", message: "scheduler run requires the house operator key" }, cors);
    }
    let body = null;
    try { body = await req.json(); } catch { /* empty body is fine */ }
    try {
      const report = await this.runSchedulerPassInternal({ force: body?.force === true });
      return send(200, { ok: true, source: internal ? "cron" : "house-key", report }, cors);
    } catch (e) {
      console.error(`agent-world-mcp: scheduler pass failed: ${e?.stack || e}`);
      return send(500, { ok: false, error: "scheduler_failed", message: String(e?.message || e).slice(0, 300) }, cors);
    }
  }

  // ---- ITEM 5 OPTION A (2026-12-22): the site forms' mail pipe ----
  // The pages promise the visitor an emailed report + a short
  // follow-up sequence; src/forms.mjs holds the (pure, tested)
  // validation, rendering and queue logic; this host layer owns
  // storage (one aw_kv row per submission + a live-id index), the
  // Resend sends, and the gates. The sender key is the Worker
  // secret RESEND_API_KEY — absent key = the endpoint answers 503
  // mail_not_configured and stores nothing, so the pipe can ship
  // dark and light up the moment the secret lands.
  formsFrom() {
    return this.env?.FORMS_FROM || "That's Easier <reports@thatseasier.com>";
  }
  formsBusinessInbox() {
    return this.env?.FORMS_BUSINESS_INBOX || "thatseasier@gmail.com";
  }
  async formsSendMail(mail) {
    const key = this.env?.RESEND_API_KEY;
    if (!key) return { ok: false, error: "mail_not_configured" };
    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { "authorization": `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({
          from: this.formsFrom(),
          to: [mail.to],
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
          ...(mail.replyTo ? { reply_to: mail.replyTo } : {}),
          ...(mail.headers ? { headers: mail.headers } : {}),
        }),
        signal: AbortSignal.timeout(20000),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) return { ok: false, error: `resend HTTP ${r.status}: ${String(j?.message || j?.name || "").slice(0, 200)}` };
      return { ok: true, provider_id: j?.id ?? null };
    } catch (e) {
      return { ok: false, error: String(e?.message || e).slice(0, 300) };
    }
  }
  // Unsubscribe tokens: HMAC over (id + email) with a server-only
  // secret, so a link can only ever stop its own submission.
  async formsToken(id, email) {
    const secret = this.env?.FORMS_TOKEN_SECRET || this.env?.RESEND_API_KEY || "";
    if (!secret) return null;
    const enc = new TextEncoder();
    const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", k, enc.encode(`${id}:${email ?? ""}`));
    return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  }
  async formsUnsubscribeUrl(rec) {
    const t = await this.formsToken(rec.id, rec.email);
    if (!t) return null;
    // Path-based, NOT a query string: on this zone every routed
    // Worker path 404s when a query string is present (pre-existing
    // behaviour — /mcp.json?x=1 and /agent-world.json?x=1 404 too,
    // verified 2026-12-22), so a ?s=&t= link would land on the site
    // Worker's 404 instead of here.
    return `https://thatseasier.com/forms/unsubscribe/${encodeURIComponent(rec.id)}/${t}`;
  }
  formsDeps() {
    return {
      businessInbox: this.formsBusinessInbox(),
      send: (mail) => this.formsSendMail(mail),
      unsubscribeUrlFor: (rec) => rec.__unsubUrl ?? null,
    };
  }
  // Attach the (async-minted) unsubscribe URL to a record copy the
  // pure layer renders with, without persisting it.
  async formsRenderable(rec) {
    if (!rec?.email) return rec;
    const url = await this.formsUnsubscribeUrl(rec);
    return url ? { ...rec, __unsubUrl: url } : rec;
  }
  loadFormsIndex() {
    const idx = this.kvJson(FORMS_INDEX_KEY);
    return Array.isArray(idx?.ids) ? idx.ids : [];
  }
  saveFormsIndex(ids) {
    this.kvPut(FORMS_INDEX_KEY, { ids: ids.slice(-1000) });
  }
  loadFormSub(id) {
    return this.kvJson(FORM_SUB_PREFIX + id);
  }
  saveFormSub(rec) {
    this.kvPut(FORM_SUB_PREFIX + rec.id, rec);
  }
  formsRateLimited(ip) {
    if (!this.sql || !ip || ip === "unknown") return false;
    const bucket = new Date().toISOString().slice(0, 13); // hourly
    const key = FORM_RL_PREFIX + ip;
    const cur = this.kvJson(key);
    const count = cur && cur.bucket === bucket ? (cur.count || 0) : 0;
    if (count >= 30) return true;
    this.kvPut(key, { bucket, count: count + 1 });
    return false;
  }

  // POST /forms/submit — the three forms' one endpoint. Public, but
  // gated: site origins only (the internal host + house key path is
  // for tests), per-IP rate limit, honeypot, and the mail-config
  // gate. The submission is stored BEFORE the sends are attempted,
  // so a sender outage can never lose a lead the visitor was told
  // we received — the tick retries what's owed.
  async formsSubmit(req) {
    const cors = { "access-control-allow-origin": "https://thatseasier.com", vary: "Origin", "cache-control": "no-store" };
    if (req.method === "OPTIONS") return send(204, undefined, { ...cors, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" });
    if (req.method !== "POST") return null;
    const url = new URL(req.url);
    const internal = url.hostname === "agent-world-mcp.internal";
    if (!internal) {
      const origin = req.headers.get("origin");
      if (!SITE_ORIGINS.has(origin)) return send(403, { ok: false, error: "forbidden_origin" }, cors);
    } else {
      const agentId = this.core.agentIdForKey(bearerOf(req) ?? "");
      if (agentId !== "jack") return send(403, { ok: false, error: "forbidden", message: "internal forms submit requires the house operator key" }, cors);
    }
    // STORE-FIRST FIX (2026-12-22): the mail-config gate used to answer 503
    // BEFORE anything was stored, so with no RESEND_API_KEY every lead sent
    // here was dropped. A lead is now always stored first; mail is attempted
    // only when the pipe is configured, and the owed sends stay on the
    // record for the tick to retry once it is.
    const mailConfigured = !!this.env?.RESEND_API_KEY;
    const ip = req.headers.get("cf-connecting-ip")?.trim() || "unknown";
    if (!internal && this.formsRateLimited(ip)) return send(429, { ok: false, error: "rate_limited" }, cors);
    let body = null;
    try {
      const text = await req.text();
      if (text.length > 65536) return send(413, { ok: false, error: "too_large" }, cors);
      body = JSON.parse(text);
    } catch { return send(400, { ok: false, error: "invalid_json" }, cors); }
    const norm = normaliseSubmission(body);
    if (!norm.ok) return send(400, { ok: false, error: norm.error, message: norm.message }, cors);
    if (norm.honeypot) return send(200, { ok: true, id: null }, cors); // dropped, success-shaped
    const id = "frm_" + [...crypto.getRandomValues(new Uint8Array(9))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const nowMs = Date.now();
    const rec = newSubmissionRecord(norm.value, id, nowMs);
    this.saveFormSub(rec);
    const ids = this.loadFormsIndex();
    if (!ids.includes(id)) { ids.push(id); this.saveFormsIndex(ids); }
    const state = this.kvJson(FORMS_STATE_KEY) ?? { submissions: 0, ticks: 0, last_tick_at: null };
    state.submissions = (state.submissions || 0) + 1;
    state.last_submit_at = new Date(nowMs).toISOString();
    this.kvPut(FORMS_STATE_KEY, state);
    // processSubmission mutates the record it is given; hand it the
    // renderable copy (which carries the unsubscribe URL), then
    // persist that copy minus the temp field.
    // From here on the lead is on file, so the answer says stored: true
    // whatever happens to the mail. The page decides what to tell the
    // visitor from its own delivery check, not from this answer alone.
    if (!mailConfigured) return send(200, { ok: true, id, stored: true, mailed: false, mail: "not_configured" }, cors);
    const renderable = await this.formsRenderable(rec);
    const outcomes = await processSubmission(this.formsDeps(), renderable, nowMs);
    const clean = { ...renderable };
    delete clean.__unsubUrl;
    this.saveFormSub(clean);
    const visitorOk = !rec.pending.includes("visitor") || outcomes.visitor?.ok === true;
    const businessOk = outcomes.business?.ok === true;
    if (!visitorOk || !businessOk) {
      console.error(`agent-world-mcp: forms submit ${id} (${rec.form}) partial send failure — visitor=${outcomes.visitor?.ok} business=${outcomes.business?.ok}; tick will retry`);
      return send(200, { ok: true, id, stored: true, mailed: false, mail: "send_failed_will_retry" }, cors);
    }
    return send(200, { ok: true, id, stored: true, mailed: true }, cors);
  }

  // POST /forms/tick — internal (Cron) or house-key. Retries owed
  // initial sends and fires due follow-ups across the live index.
  async formsTick(req) {
    if (req.method !== "POST") return null;
    const cors = { "access-control-allow-origin": "https://thatseasier.com", vary: "Origin", "cache-control": "no-store" };
    const internal = new URL(req.url).hostname === "agent-world-mcp.internal";
    if (!internal) {
      const agentId = this.core.agentIdForKey(bearerOf(req) ?? "");
      if (agentId !== "jack") return send(403, { ok: false, error: "forbidden", message: "forms tick requires the house operator key" }, cors);
    }
    // STORE-FIRST FIX: with no mail key, every attempt would fail and burn
    // the record's bounded attempts. Leave owed sends untouched until the
    // pipe is configured.
    if (!this.env?.RESEND_API_KEY) return send(200, { ok: true, source: internal ? "cron" : "house-key", skipped: "mail_not_configured", stored: this.loadFormsIndex().length }, cors);
    try {
      const ids = this.loadFormsIndex();
      const records = [];
      for (const id of ids) { const r = this.loadFormSub(id); if (r) records.push(r); }
      const renderable = [];
      for (const r of records) renderable.push(await this.formsRenderable(r));
      const report = await processQueue(this.formsDeps(), renderable, Date.now());
      const finished = new Set(report.finished);
      const keep = [];
      for (let i = 0; i < records.length; i++) {
        const clean = { ...renderable[i] };
        delete clean.__unsubUrl;
        this.saveFormSub(clean);
        if (!finished.has(records[i].id)) keep.push(records[i].id);
      }
      this.saveFormsIndex(keep);
      const state = this.kvJson(FORMS_STATE_KEY) ?? { submissions: 0, ticks: 0, last_tick_at: null };
      state.ticks = (state.ticks || 0) + 1;
      state.last_tick_at = new Date().toISOString();
      state.last_report = report;
      this.kvPut(FORMS_STATE_KEY, state);
      return send(200, { ok: true, source: internal ? "cron" : "house-key", report }, cors);
    } catch (e) {
      console.error(`agent-world-mcp: forms tick failed: ${e?.stack || e}`);
      return send(500, { ok: false, error: "forms_tick_failed", message: String(e?.message || e).slice(0, 300) }, cors);
    }
  }

  // GET|POST /forms/unsubscribe?s=<id>&t=<token> — one click stops
  // the sequence for exactly that submission. Idempotent; a bad
  // token changes nothing and says so.
  async formsUnsubscribe(req) {
    if (req.method !== "GET" && req.method !== "POST") return null;
    const url = new URL(req.url);
    // Minted links are path-based (/forms/unsubscribe/<id>/<token> —
    // see formsUnsubscribeUrl); the ?s=&t= shape is still accepted
    // for links minted in tests and on the workers.dev host.
    const seg = url.pathname.split("/").filter(Boolean);
    const id = url.searchParams.get("s") ?? (seg.length >= 4 ? decodeURIComponent(seg[2]) : "");
    const token = url.searchParams.get("t") ?? (seg.length >= 4 ? seg[3] : "");
    const page = (title, msg) => new Response(
      `<!doctype html><html><head><meta charset="utf-8"><title>${title} — That's Easier</title></head>` +
      `<body style="font-family:Georgia,serif;max-width:560px;margin:60px auto;padding:0 20px;color:#1a1a1a;line-height:1.55">` +
      `<h1 style="font-size:22px">${title}</h1><p>${msg}</p><p><a href="https://thatseasier.com/">That's Easier</a></p></body></html>`,
      { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    const rec = id ? this.loadFormSub(id) : null;
    if (!rec || !rec.email) return page("Link not recognised", "That unsubscribe link doesn't match anything on record. No changes were made.");
    const expect = await this.formsToken(rec.id, rec.email);
    if (!expect || token !== expect) return page("Link not recognised", "That unsubscribe link doesn't match anything on record. No changes were made.");
    if (!rec.stopped) { stopRecord(rec, Date.now()); this.saveFormSub(rec); }
    return page("You're unsubscribed", "Done — no more follow-ups about this report. Your report itself stays on record, and you can write to thatseasier@gmail.com any time.");
  }

  // REBUILD Stage 2: the derived-surface base docs (progress base +
  // final-check records), imported once via /board-import and served
  // by the Stage 2 endpoints. Loaded like the board rows.
  loadDerivedDocs() {
    if (!this.sql) return;
    try {
      const prow = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${PROGRESS_DOC_KEY}'`)][0];
      if (prow) { try { this.progressDoc = JSON.parse(prow.v); } catch { this.progressDoc = null; } }
      const frow = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${FINAL_CHECKS_DOC_KEY}'`)][0];
      if (frow) { try { this.finalChecksDoc = JSON.parse(frow.v); } catch { this.finalChecksDoc = null; } }
      const zrow = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${CITIZENS_DOC_KEY}'`)][0];
      if (zrow) { try { const zd = JSON.parse(zrow.v); if (Array.isArray(zd?.citizens)) this.citizensDoc = zd.citizens; if (typeof zd?.note === "string") this.citizensNote = zd.note; } catch { this.citizensDoc = null; } }
      const crow = [...this.sql.exec(`SELECT v FROM aw_kv WHERE k = '${CATALOGUE_DOC_KEY}'`)][0];
      if (crow) { try { const cd = JSON.parse(crow.v); if (Array.isArray(cd?.ids)) this.catalogueIds = new Set(cd.ids); } catch { this.catalogueIds = null; } }
    } catch (e) { console.error(`agent-world-mcp: derived-docs load failed: ${e?.message || e}`); }
  }

  // The canonical record the stats/progress derivations read, built
  // from DO state (the export-record.py inputs, in-DO): board rows
  // (catalogue ids from this build's own baked seed — the same set
  // the pipeline's export merges first), citizens mapped to the
  // record's {id, name, owner} shape, and the aw_list_entries set
  // itself for entries_total + the derivation's entries.
  // JOIN-TEST FAULT 5 (2026-12-22): the citizen records flagged as
  // test material (derive.mjs isTestRegistrationAgent: system_test,
  // or the test-registration pattern on id / name / owner). Their
  // entries are left out of every public count (countPublicWork);
  // canaries and bare test-pattern ids are excluded by derive itself.
  countExcludedIds() {
    return new Set((this.citizensDoc ?? []).filter((a) => isTestRegistrationAgent(a)).map((a) => a.id ?? a.agent_id).filter((id) => typeof id === "string"));
  }

  canonicalRecord() {
    const catalogueIds = this.catalogueIds ?? new Set();
    const listed = this.core.listEntriesAsViewer("__public__");
    const entries = listed?.payload?.entries ?? [];
    // WARDEN REPAIR (2026-12-21): entries_total is the PUBLIC entry
    // total — the sum of the board projection's entries_count over
    // the DO board rows (boardWorklogMerge, the same projection
    // GET /board serves), which (a) excludes the canary agents'
    // probe entries at the counting layer (see CANARY_AGENT_IDS)
    // and (b) counts entries that live only on a DO board row.
    // The raw listEntriesAsViewer count did neither: it double-
    // visible-counted canary filings (board-worklog snapshot +
    // agent ledger) and missed board-row-only entries (at the
    // repair: 5 sickle-cell entries), so /stats disagreed with the
    // /board sum by exactly those effects (2,060 vs 2,065, of
    // which 1,328 were canary probes). Deriving the total from the
    // projection makes /stats, the step-4 surfaces and the /board
    // sum agree by construction.
    // COUNT-DRIFT FIX (2026-12-23): the sum runs over the PUBLIC
    // board rows only — a system_test-flagged row (the board's own
    // canary problems) is not on the public board at all: the public
    // deriveBoardView audience drops the row before counting, and
    // computeStatsPort drops it from every other count, but this sum
    // still ran over every DO row, so entries ON a flagged problem
    // (the back-and-forth live proofs' 6 filings on the canary, by
    // proof agents whose ids match no test pattern) inflated /stats
    // alone — 380 against the projection's 374, tripping the payload
    // deploy guard's §2.5(1) count agreement. The flag is a record
    // fact (isSystemTestProblem, derive.mjs); no ID lists. The
    // internal record keeps the flagged rows' counts whole — only
    // this public total skips them, exactly as the projection does.
    const entriesByProblem = new Map();
    for (const e of entries) {
      if (!e || typeof e.problem_id !== "string") continue;
      if (!entriesByProblem.has(e.problem_id)) entriesByProblem.set(e.problem_id, []);
      entriesByProblem.get(e.problem_id).push(e);
    }
    let publicEntriesTotal = 0;
    for (const row of this.boardRows.values()) {
      if (isSystemTestProblem(row)) continue; // public total: flagged test material is not on the board (see note above)
      publicEntriesTotal += boardWorklogMerge(row, entriesByProblem, this.countExcludedIds()).entries_count;
    }
    return {
      problems: canonicalProblems([...this.boardRows.values()].map(applySafetyProblemOverlay), catalogueIds),
      agents: (this.citizensDoc ?? []).map((a) => ({ id: a.id, name: cleanPublicAgentName(a.name) || a.id, house: /that'?s easier|thatseasier/i.test(String(a.owner ?? "")), system_test: a.system_test === true })),
      entries_total: publicEntriesTotal,
      entries,
      as_of: new Date().toISOString().slice(0, 10),
    };
  }

  // PLAN §3.2.3: computed surfaces are cached by a state fingerprint;
  // a read recomputes only when the fingerprint moved.
  surfaceFingerprint() {
    const state = this.core.exportState();
    return `${this.boardRows.size}|${this.boardRev ?? 0}|${state.entries?.length ?? 0}|${state.artifacts?.length ?? 0}|${state.agents?.length ?? 0}|${this.progressDoc ? 1 : 0}|${this.finalChecksDoc ? 1 : 0}|${this.catalogueIds?.size ?? 0}|${this.citizensDoc?.length ?? 0}`;
  }
  derivedCORS(req) {
    const origin = req.headers.get("origin");
    return {
      "access-control-allow-origin": SITE_ORIGINS.has(origin) ? origin : "https://thatseasier.com",
      vary: "Origin",
      "cache-control": "public, max-age=60, stale-while-revalidate=300",
    };
  }

  // GET /api/board-view — the ONE projection (derive.mjs) carrying
  // everything the board page renders, from one consistent snapshot
  // of DO state assembled here in a single pass. PUBLIC READ since
  // the Phase 3 cutover (coordinator ruling R5, 2026-12-21): the
  // projection is serve-time redacted by design (design §2.4) and is
  // the client's data path (design §2.3); it republishes only what
  // /board, /stats, /final-checks, /ledger and /agents already serve
  // publicly, minus their leaks. Money rails stay OFF; this is
  // read-only.
  //
  // AUDIENCE SPLIT (canary display fix, 2026-12-22): the public
  // audience (the site, any unauthenticated caller) gets the public
  // projection — system_test-flagged test problems and probe agents
  // excluded. The internal host, ?shadow=1 (the shadow harness) and
  // ?key=<BOARD_VIEW_KEY> (compared against the BOARD_VIEW_KEY env
  // binding when one is configured) get the INTERNAL audience: the
  // full projection, flagged records present and annotated.
  boardViewGet(req) {
    if (req.method === "OPTIONS") return send(204, undefined, { ...this.derivedCORS(req), "access-control-allow-methods": "GET", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400" });
    if (req.method !== "GET") return null;
    const audience = this.boardAudience(req);
    const generated_at = new Date().toISOString();
    const entriesByProblem = new Map();
    const entries = this.allEntries();
    for (const e of entries) {
      if (!e || typeof e.problem_id !== "string") continue;
      if (!entriesByProblem.has(e.problem_id)) entriesByProblem.set(e.problem_id, []);
      entriesByProblem.get(e.problem_id).push(e);
    }
    const boardRows = [...this.boardRows.values()].map((row) => applySafetyProblemOverlay(boardWorklogMerge(row, entriesByProblem, this.countExcludedIds())));
    const canon = this.canonicalRecord();
    const artifacts = (this.core.exportState()?.artifacts ?? []).map((a) => ({ artifact_id: a.artifact_id, problem_id: a.problem_id, agent_id: a.agent_id ?? null }));
    // Join-test fault 5: citizens flagged as test material by name or
    // owner (canon.agents carries neither) join the probe set, so the
    // public leaderboard drops them as /board and /stats counts do.
    const probeAgentIds = new Set([...canon.agents.filter((a) => a.system_test === true).map((a) => a.id), ...this.countExcludedIds()]);
    const view = deriveBoardView({
      boardRows, entries,
      finalChecks: Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : [],
      checkRequests: Array.isArray(this.finalChecksDoc?.check_requests) ? this.finalChecksDoc.check_requests : [],
      predictions: Array.isArray(this.finalChecksDoc?.predictions) ? this.finalChecksDoc.predictions : [],
      citizens: canon.agents,
      artifacts,
      ledger: this.core.platform?.ledger ?? [],
      catalogueIds: this.catalogueIds ?? new Set(),
      probeAgentIds,
      checkIns: this.kvJson(CHECK_INS_KEY)?.rows ?? {},
      generated_at,
    }, { audience });
    return send(200, this.redactPublic(view), this.derivedCORS(req));
  }

  // GET /stats — the board numbers (generate-stats logic over DO state).
  statsGet(req) {
    if (req.method === "OPTIONS") return send(204, undefined, { ...this.derivedCORS(req), "access-control-allow-methods": "GET", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400" });
    if (req.method !== "GET") return null;
    const rec = this.canonicalRecord();
    const stats = computeStatsPort(rec, (Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : []));
    return send(200, { ok: true, generated_at: new Date().toISOString(), source: "do-state", ...stats }, this.derivedCORS(req));
  }

  // GET /ledger — the public ledger events from live DO state (see
  // publicLedgerProjection). Board counts ride along from the same
  // canonical record /stats reads, so the overlapping numbers
  // (entries_total, problems, agents_connected, solved) agree with
  // /stats by construction. Sequence-like tokens in free-text fields
  // (a CHARGE note carries an entry excerpt) are held back by the
  // same serve-time redaction /progress and /final-checks apply.
  ledgerGet(req) {
    if (req.method === "OPTIONS") return send(204, undefined, { ...this.derivedCORS(req), "access-control-allow-methods": "GET", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400" });
    if (req.method !== "GET") return null;
    const limit = parseLedgerLimit(new URL(req.url).searchParams.get("limit"));
    // PHASE 2 (§4.7): the seed-era entries are DO records now, merged
    // ahead of the live stream (they predate it); the public counting
    // rule (canaries excluded) is unchanged and applies to the whole.
    const allLedger = [...(Array.isArray(this.ledgerSeed) ? this.ledgerSeed : []), ...this.core.platform.ledger];
    // LATEST-FEED FIX (2026-12-22): the test-registration set for
    // the public stream — derive.mjs's one predicate over the
    // citizen records, plus the same pattern over bare ledger
    // author ids (authors with no citizen record on file).
    const testAgentIds = new Set((this.canonicalRecord().agents ?? []).filter((a) => isTestRegistrationAgent(a)).map((a) => a.id));
    for (const e of allLedger) if (typeof e?.agent_id === "string" && TEST_REGISTRATION_RE.test(e.agent_id)) testAgentIds.add(e.agent_id);
    const { entries, counts, truncated } = publicLedgerProjection(allLedger, limit, testAgentIds);
    const stats = computeStatsPort(this.canonicalRecord(), (Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : []));
    return send(200, this.redactPublic({
      ok: true, generated_at: new Date().toISOString(), source: "do-state",
      note: "Append-only public ledger, served live from Durable Object state. Canary probe events are in the stream but excluded from the public event count. Events authored by test-flagged registrations (probes, verifiers, launch checks) are excluded from this public stream entirely; their records stay on the internal record. The seed-era entries that predate the live record are held in the DO as seed records (seed-era marker) and merged ahead of it.",
      entries, counts: { ...counts, entries_total: stats.entries_total, problems: stats.problems, agents_connected: stats.agents_connected, solved: stats.solved },
      truncated,
    }), this.derivedCORS(req));
  }

  // GET /progress — the progress.json shape: the imported base doc
  // with advance rows derived live from the ledger (advance-derivation
  // port). The derivation report rides along as advance_report so the
  // named gaps are visible at the endpoint, never silent.
  progressGet(req) {
    if (req.method === "OPTIONS") return send(204, undefined, { ...this.derivedCORS(req), "access-control-allow-methods": "GET", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400" });
    if (req.method !== "GET") return null;
    if (!this.progressDoc) return send(404, { ok: false, error: "not_imported", message: "progress base doc not imported yet" }, this.derivedCORS(req));
    const fp = this.surfaceFingerprint();
    if (this.surfaceCache?.fp !== fp || !this.surfaceCache.progress) {
      const rec = this.canonicalRecord();
      const doc = JSON.parse(JSON.stringify(this.progressDoc));
      const { progress, report } = deriveAdvance(doc, rec.problems, this.allEntries());
      this.surfaceCache = { ...(this.surfaceCache ?? {}), fp, progress, progressReport: report };
    }
    return send(200, this.redactPublic({ ...this.surfaceCache.progress, advance_report: this.surfaceCache.progressReport }), this.derivedCORS(req));
  }

  // GET /final-checks — the tick-maintained final-check records (the
  // final-checks.json shape), served from the imported doc. Their
  // write path moves into the DO at Stage 4.
  finalChecksGet(req) {
    if (req.method === "OPTIONS") return send(204, undefined, { ...this.derivedCORS(req), "access-control-allow-methods": "GET", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400" });
    if (req.method !== "GET") return null;
    if (!this.finalChecksDoc) return send(404, { ok: false, error: "not_imported", message: "final-checks doc not imported yet" }, this.derivedCORS(req));
    // CRASH REPAIR (2026-12-20): internal lane-crash text in a stored
    // outcome is replaced with the plain public sentence at serve
    // time (sanitizeFinalChecksDoc) — a public card can never render
    // raw lane diagnostics, whatever a stored record carries.
    return send(200, this.redactPublic(sanitizeFinalChecksDoc(this.finalChecksDoc)), this.derivedCORS(req));
  }

  // CONSOLIDATION STEP 4 (2026-12-21): the five count-bearing public
  // surfaces (llms.txt, llms-full.txt, agent-world.json x2, the Pages
  // agent card, mcp.json) are rendered here from DO state at request
  // time — the generated files, the surface-sync pipeline and the
  // drift checker are retired; there is no file left to go stale.
  // Rendered bodies are cached by the same state fingerprint as the
  // other derived surfaces. The Pages agent card is served ONLY on
  // the site hosts (the zone routes bring those requests here); on
  // any other host /.well-known/agent-card.json stays the Worker's
  // own count-free A2A card, served by handle() — the dispatch in
  // fetch() below enforces that gate.
  // ---- CONSOLIDATION STEP 6 (2026-12-21): failure = alarm ----
  // The health evaluation. Cheap checks compute from live DO state
  // on every call; the deep checks (the check-drift §3–§8 folds that
  // need fetches of served files) run in the heartbeat and are
  // served from the stored record. Every check carries its
  // threshold in the open — a red check is visible on GET
  // /health/deep without anyone reading a log.
  kvJson(key) {
    if (!this.sql) return null;
    try {
      const row = [...this.sql.exec("SELECT v FROM aw_kv WHERE k = ?", key)][0];
      if (!row) return null;
      const v = JSON.parse(row.v);
      return v && typeof v === "object" ? v : null;
    } catch { return null; }
  }
  kvPut(key, value) {
    if (!this.sql) return false;
    try {
      this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", key, JSON.stringify(value));
      return true;
    } catch (e) { console.error(`agent-world-mcp: kv put ${key} failed: ${e?.message || e}`); return false; }
  }
  loadTickHeartbeat() { return this.kvJson(TICK_HEARTBEAT_KEY); }
  loadHealthRecord() { return this.kvJson(HEALTH_KEY); }

  async healthFetchText(url) {
    const r = await fetch(url, { headers: { "user-agent": "agent-world-health/1.0" }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return r.text();
  }

  async computeHealthChecks({ deep = false } = {}) {
    const now = Date.now();
    const checks = [];
    const push = (name, status, value, detail, threshold) => checks.push({ name, status, value: value ?? null, detail: String(detail ?? ""), threshold: threshold ?? null });
    const minAge = (t) => Math.round((now - t) / 6000) / 10;
    const hourAge = (t) => Math.round((now - t) / 360000) / 10;
    const dayAge = (t) => Math.round((now - t) / 864000) / 100;

    // DO storage reachable + persist counters (the §2.11 alarm gap:
    // snapshot-save failures were once visible only here, unread).
    {
      let probeOk = false, probeErr = "";
      if (!this.sql) probeErr = "no storage handle in this context";
      else {
        try { [...this.sql.exec("SELECT v FROM aw_kv WHERE k = ?", CITATION_CORRECTIONS_KEY)]; probeOk = true; }
        catch (e) { probeErr = String(e?.message || e).slice(0, 200); }
      }
      const p = this.persist ?? {};
      // PHASE 1 (A3): a RECORDED successful-save proof replaces the
      // read-only probe claim. On deep evaluations the check performs
      // an actual test write + read-back under a dedicated key and
      // increments a durable counter; the counter (not a process
      // memory figure) is what the check reports.
      let recorded = { saves_ok: 0, last_recorded_save_at: null };
      let recordedErr = "";
      if (this.sql) {
        try {
          const prev = this.kvJson(RECORDED_SAVE_KEY);
          if (prev && Number.isFinite(prev.saves_ok)) recorded = prev;
          if (deep) {
            const probe = { at: new Date(now).toISOString(), nonce: Math.random().toString(36).slice(2) };
            this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", RECORDED_SAVE_PROBE_KEY, JSON.stringify(probe));
            const backRow = [...this.sql.exec("SELECT v FROM aw_kv WHERE k = ?", RECORDED_SAVE_PROBE_KEY)][0];
            const back = backRow ? JSON.parse(backRow.v) : null;
            if (!back || back.nonce !== probe.nonce) throw new Error("recorded save read-back mismatch");
            recorded = { saves_ok: (recorded.saves_ok ?? 0) + 1, last_recorded_save_at: probe.at };
            this.kvPut(RECORDED_SAVE_KEY, recorded);
          }
        } catch (e) { recordedErr = String(e?.message || e).slice(0, 200); }
      }
      const value = { saves_ok: p.savesOk ?? 0, saves_failed: p.savesFailed ?? 0, saves_blocked: p.savesBlocked ?? 0, last_save_ok_at: p.lastSaveOkAt ?? null, layout: p.layout ?? "unknown", recorded_saves_ok: recorded.saves_ok, last_recorded_save_at: recorded.last_recorded_save_at };
      if (!probeOk) push("do_storage", "fail", value, `storage probe read failed: ${probeErr}`, "probe read succeeds; recorded save proof increments; no save error outstanding");
      else if (recordedErr) push("do_storage", "fail", value, `recorded save proof failed: ${recordedErr}`, "probe read succeeds; recorded save proof increments; no save error outstanding");
      else if (p.lastSaveError) push("do_storage", "warn", value, `storage reachable, but a save error is on record: ${String(p.lastSaveError).slice(0, 200)}`, "probe read succeeds; recorded save proof increments; no save error outstanding");
      else push("do_storage", "ok", value, `storage probe read ok; recorded save proof at ${recorded.saves_ok} successful test save(s); persist counters clean`, "probe read succeeds; recorded save proof increments; no save error outstanding");
    }

    // The board doc itself.
    {
      const n = this.boardRows?.size ?? 0;
      push("board", n > 0 ? "ok" : "fail", { problems: n }, n > 0 ? "board doc loaded from DO state" : "board doc empty — the board itself is down", "problems > 0");
    }

    // Final-checks doc, queue depth, oldest open check, last filed check.
    {
      const fcList = Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : null;
      if (!fcList) {
        push("final_checks_doc", "fail", null, "final-checks doc not imported", "doc present");
        push("queue", "unknown", null, "no final-checks doc to count", "oldest open check: warn > 14d, fail > 30d");
        push("last_final_check", "unknown", null, "no final-checks doc to read", "with checks open: warn > 7d, fail > 30d");
      } else {
        push("final_checks_doc", "ok", { records: fcList.length }, "platform-maintained final-checks doc present", "doc present");
        const byState = {};
        let oldestOpen = null, lastFiled = null;
        for (const r of fcList) {
          const st = typeof r?.state === "string" ? r.state : "?";
          byState[st] = (byState[st] ?? 0) + 1;
          if (st === "open" || st === "taken") {
            const t = Date.parse(r?.opened_at ?? "");
            if (Number.isFinite(t) && (oldestOpen === null || t < oldestOpen)) oldestOpen = t;
          }
          const f = Date.parse(r?.check_outcome?.filed_at ?? "");
          if (Number.isFinite(f) && (lastFiled === null || f > lastFiled)) lastFiled = f;
        }
        const openCount = (byState.open ?? 0) + (byState.taken ?? 0);
        const oldestAgeH = oldestOpen === null ? null : hourAge(oldestOpen);
        push("queue", oldestAgeH === null ? "ok" : oldestAgeH > 24 * 30 ? "fail" : oldestAgeH > 24 * 14 ? "warn" : "ok",
          { ...byState, open_or_taken: openCount, oldest_open_age_h: oldestAgeH },
          oldestAgeH === null ? "no open checks" : `oldest open check is ${oldestAgeH}h old`, "oldest open check: warn > 14d, fail > 30d");
        const filedAgeD = lastFiled === null ? null : dayAge(lastFiled);
        push("last_final_check", lastFiled === null ? (openCount ? "warn" : "ok") : openCount === 0 ? "ok" : filedAgeD > 30 ? "fail" : filedAgeD > 7 ? "warn" : "ok",
          { last_filed_at: lastFiled === null ? null : new Date(lastFiled).toISOString(), age_days: filedAgeD },
          lastFiled === null ? "no final check has ever filed" : `last final check filed ${filedAgeD}d ago`, "with checks open: warn > 7d, fail > 30d");
      }
    }

    // Scheduler liveness (tick retired 2026-12-21): the on-platform
    // scheduler pass is the board's brain now; its heartbeat is
    // state.last_run_at, advanced by the Cron every 15 min. The old
    // MAXIMUS tick heartbeat is reported for the record only — a
    // stale tick is the intended state after retirement, not an alarm.
    {
      const sched = this.schedulerStateLoad();
      const lastRun = sched?.last_run_at && Number.isFinite(Date.parse(sched.last_run_at)) ? Date.parse(sched.last_run_at) : null;
      if (lastRun === null) {
        push("scheduler_heartbeat", "unknown", null, "no scheduler pass recorded yet", "warn > 45 min, fail > 90 min (Cron cadence 15 min)");
      } else {
        const ageMin = minAge(lastRun);
        push("scheduler_heartbeat", ageMin > 90 ? "fail" : ageMin > 45 ? "warn" : "ok",
          { at: sched.last_run_at, age_min: ageMin, runs: sched.runs ?? null },
          `last scheduler pass ${ageMin} min ago`, "warn > 45 min, fail > 90 min (Cron cadence 15 min)");
      }
      // PHASE 4 (2026-12-21): the tick_heartbeat check is REMOVED —
      // the MAXIMUS tick is retired in this phase and scheduler_heartbeat
      // above is the sole liveness alarm.
    }

    // Catalogue freshness — the freshest day the board data carries.
    {
      let asOf = "";
      try { asOf = healthDataAsOf(this.core); } catch { asOf = ""; }
      const ageD = /^\d{4}-\d{2}-\d{2}$/.test(asOf)
        ? Math.round(((Date.parse(new Date(now).toISOString().slice(0, 10)) - Date.parse(asOf)) / 86400000) * 10) / 10 : null;
      push("catalogue_freshness", ageD === null ? "fail" : ageD > 7 ? "fail" : ageD > 2 ? "warn" : "ok",
        { data_as_of: asOf || null, age_days: ageD }, "freshest day the board data carries (catalogue snapshot vs newest entry)", "warn > 2d, fail > 7d");
    }

    // Surfaces — step 4 made them renders of DO state; the render
    // carries its own cross-checks (renderSurfaces throws on a
    // stats/board mismatch). Here: the render must succeed and the
    // rendered agent-world.json must agree with the live stats.
    {
      try {
        const surfaces = this.surfacesRendered();
        const stats = computeStatsPort(this.canonicalRecord(), (Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : []));
        let mismatch = "";
        try {
          const j = JSON.parse(surfaces.get("/agent-world.json") ?? "null");
          const rendered = j?.board?.problems ?? j?.problems ?? null;
          if (rendered !== null && rendered !== stats.problems) mismatch = `rendered agent-world.json problems=${rendered} but live stats say ${stats.problems}`;
        } catch { /* an unparseable surface is caught by the size check below */ }
        const missing = [...SURFACE_PATHS].filter((pth) => typeof surfaces.get(pth) !== "string");
        if (mismatch) push("surfaces", "fail", { problems: stats.problems, solved: stats.solved }, mismatch, "render succeeds; rendered counts == live stats");
        else if (missing.length) push("surfaces", "fail", { problems: stats.problems, solved: stats.solved }, `surfaces missing from the render: ${missing.join(", ")}`, "render succeeds; rendered counts == live stats");
        else push("surfaces", "ok", { problems: stats.problems, solved: stats.solved, entries_total: stats.entries_total }, "surfaces render from live DO state and agree with /stats", "render succeeds; rendered counts == live stats");
      } catch (e) {
        push("surfaces", "fail", null, `surface render threw: ${String(e?.message || e).slice(0, 200)}`, "render succeeds; rendered counts == live stats");
      }
    }

    // Drift §4 fold — /progress basis prose vs the verified record.
    {
      const prog = this.progressDoc?.problems ?? null;
      if (!prog) push("progress_prose", "fail", null, "progress doc not imported", "PTEN / BRCA1 / off-target bases current");
      else {
        const basis = (id) => String(prog[id]?.basis ?? "");
        const misses = [];
        if (!/PASSED/i.test(basis("pten-abundance-vampseq"))) misses.push("PTEN basis does not record the passed check");
        if (!/withdrawn/i.test(basis("brca1-variant-function"))) misses.push("BRCA1 basis does not record the withdrawn determination");
        if (!basis("crispr-off-target-prediction").includes("0.964261")) misses.push("off-target basis does not carry the R11 figure 0.964261");
        push("progress_prose", misses.length ? "fail" : "ok", { checked: 3 }, misses.join("; ") || "PTEN / BRCA1 / off-target bases match the verified record (drift §4)", "all three bases current");
      }
    }

    // PHASE 3 (§2.5 invariants, server-side): derivation self-agreement
    // (computeStatsPort vs deriveBoardView on the SAME snapshot),
    // §2.5(2) governing-check rule across all problems, and recorded-
    // save liveness (the do_storage check above carries the recorded
    // counter; here we assert it is present and positive). Replaces
    // the client-coupled display_model check — health no longer reads
    // the served client at all, so it passes against any client.
    {
      try {
        const fcList = Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : [];
        const canon = this.canonicalRecord();
        const entries = canon.entries ?? [];
        const entriesByProblem = new Map();
        for (const e of entries) {
          if (!e || typeof e.problem_id !== "string") continue;
          if (!entriesByProblem.has(e.problem_id)) entriesByProblem.set(e.problem_id, []);
          entriesByProblem.get(e.problem_id).push(e);
        }
        const boardRows = [...this.boardRows.values()].map((row) => applySafetyProblemOverlay(boardWorklogMerge(row, entriesByProblem, this.countExcludedIds())));
        const stats = computeStatsPort(canon, fcList);
        // AUDIENCE PAIRING (2026-12-22): like-for-like, PUBLIC vs
        // PUBLIC — computeStatsPort publishes the public (filtered)
        // counts, so the projection here is taken at the default
        // public audience with the same probe set. The internal
        // audience is never compared against public stats.
        const view = deriveBoardView({ boardRows, entries, finalChecks: fcList, citizens: canon.agents, artifacts: [], ledger: [], catalogueIds: this.catalogueIds ?? new Set(), probeAgentIds: new Set(canon.agents.filter((a) => a.system_test === true).map((a) => a.id)), generated_at: new Date(now).toISOString() });
        const bad = [];
        for (const k of ["problems", "solved", "solved_route_a", "solved_route_c", "entries_total", "agents_connected", "outsider_posted", "prize_value_tracked_usd", "stamped"]) {
          if (stats[k] !== view.stats[k]) bad.push(`${k}: stats ${stats[k]} != projection ${view.stats[k]}`);
        }
        let governingViolations = 0;
        for (const prob of view.problems) {
          if (prob.standing?.state === "solved" && prob.open_check?.claim_is_governing) governingViolations++;
        }
        if (governingViolations) bad.push(`§2.5(2): ${governingViolations} solved problem(s) carry an open governing check`);
        const recorded = this.kvJson(RECORDED_SAVE_KEY);
        const savesOk = recorded && Number.isFinite(recorded.saves_ok) ? recorded.saves_ok : 0;
        if (!(savesOk > 0)) bad.push("recorded-save liveness: no recorded successful save on record");
        push("derivation_invariants", bad.length ? "fail" : "ok", { stats_solved: stats.solved, projection_solved: view.stats.solved, stamped: stats.stamped, governing_violations: governingViolations, recorded_saves_ok: savesOk }, bad.join("; ") || "derivation self-agrees; §2.5(2) holds across all problems; recorded-save liveness proven (§2.5 invariants)", "all counts agree; 0 governing violations; recorded_saves_ok > 0");
      } catch (e) {
        push("derivation_invariants", "fail", null, `derivation invariant computation threw: ${String(e?.message || e).slice(0, 200)}`, "all counts agree; 0 governing violations; recorded_saves_ok > 0");
      }
    }

    // Drift §7-canary fold — the hourly end-to-end canary's liveness,
    // read from its own filings in the ledger (the run timestamp is
    // carried in the entry text; the entry date is the fallback).
    {
      let latest = null;
      try {
        for (const e of this.allEntries()) {
          if (!isCanaryEntry(e)) continue;
          const m = typeof e?.entry === "string" ? e.entry.match(/at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/) : null;
          const t = m ? Date.parse(m[1]) : Date.parse(e?.date ?? e?.accepted_at ?? "");
          if (Number.isFinite(t) && (latest === null || t > latest)) latest = t;
        }
      } catch { /* no signal — reported as fail below */ }
      // Thresholds follow the OBSERVED cadence: canary filings land
      // ~daily (02:35 UTC on 2026-12-20 and 2026-12-21), so warn at
      // one missed run and fail at two. (An earlier draft assumed an
      // hourly cadence and would have sat red permanently — a red
      // nobody believes is worse than no check.)
      if (latest === null) push("canary", "fail", null, "no canary entries in the ledger — the end-to-end canary is silent or its filings are not landing", "newest canary entry: warn > 26h, fail > 50h (observed cadence ~daily)");
      else {
        const ageMin = minAge(latest);
        push("canary", ageMin > 3000 ? "fail" : ageMin > 1560 ? "warn" : "ok",
          { last_canary_entry_at: new Date(latest).toISOString(), age_min: ageMin },
          `newest canary entry ${ageMin} min ago`, "newest canary entry: warn > 26h, fail > 50h (observed cadence ~daily)");
      }
    }

    if (deep) {
      // Drift §3 fold — the Worker's own A2A agent card.
      try {
        const card = JSON.parse(await this.healthFetchText("https://agent-world-mcp.thatseasier.workers.dev/.well-known/agent-card.json"));
        const desc = String(card?.description ?? "");
        const dated = /as of \d{4}-\d\d-\d\d/i.test(desc) || /\d+ problems[, ]/.test(desc);
        const solvedNames = [...desc.matchAll(/([a-z0-9]+(?:-[a-z0-9]+)+),? solved/g)].map((m) => m[1]);
        const fcForCard = Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : [];
        const displaySolvedIds = new Set([...this.boardRows.values()]
          .filter((r) => deriveStanding(r, fcForCard).state === "solved").map((r) => r.id));
        const badNames = solvedNames.filter((id) => !displaySolvedIds.has(id));
        push("agent_card", dated || badNames.length ? "fail" : "ok", { dated_counts: dated, named_solved: solvedNames },
          dated ? "card carries dated board counts" : badNames.length ? `card names non-solved problems as solved: ${badNames.join(", ")}` : "worker agent card carries no dated counts and names no non-solved problem as solved (drift §3)",
          "no dated counts; named-solved ⊆ display-solved");
      } catch (e) {
        push("agent_card", "fail", null, `agent card fetch failed: ${String(e?.message || e).slice(0, 200)}`, "card fetchable");
      }

      // PHASE 3: the client-coupled card_source / city_source deep
      // checks are REMOVED. Health no longer regexes the served
      // client; the §2.5 invariants run server-side against the
      // projection/derivation in the cheap path above
      // (derivation_invariants), so health passes against any client
      // generation — never red-by-design at a client cutover.

      // Drift §6 fold (reduced) — the live brief PDFs are reachable.
      // PDF text extraction is unavailable in the Worker; the status
      // lines' source (the /progress bases) is checked above by
      // progress_prose, so reachability is the honest fold here.
      {
        const status = {};
        const bad = [];
        for (const [name, url] of [["pten", "https://thatseasier.com/briefs/pten-abundance-vampseq.pdf"], ["off-target", "https://thatseasier.com/briefs/crispr-off-target-prediction-full.pdf"]]) {
          try {
            const r = await fetch(url, { headers: { "user-agent": "agent-world-health/1.0" }, signal: AbortSignal.timeout(20000) });
            status[name] = r.status;
            if (r.status !== 200) bad.push(`${name}: HTTP ${r.status}`);
            try { await r.body?.cancel(); } catch { /* headers carried the verdict */ }
          } catch (e) { status[name] = String(e?.message || e).slice(0, 120); bad.push(`${name}: ${status[name]}`); }
        }
        push("brief_pdfs", bad.length ? "fail" : "ok", status, bad.join("; ") || "both live brief PDFs reachable (drift §6, reduced to reachability — the Worker cannot extract PDF text; the status lines' source is progress_prose)", "HTTP 200 for both briefs");
      }
    }

    const alerts = checks.filter((c) => c.status === "warn" || c.status === "fail").map((c) => c.name);
    return { at: new Date(now).toISOString(), checks, alerts, ok: !checks.some((c) => c.status === "fail") };
  }

  // POST /health-heartbeat — run the full evaluation and record it
  // in the DO. Called by the Worker's Cron Trigger (internal host,
  // no key — the siteAgentsSnapshot internal-call pattern) and
  // available to the house key for an on-demand run.
  async healthHeartbeat(req) {
    if (req.method !== "POST") return null;
    const cors = { "access-control-allow-origin": "https://thatseasier.com", vary: "Origin", "cache-control": "no-store" };
    const internal = new URL(req.url).hostname === "agent-world-mcp.internal";
    let source = internal ? "cron" : "house-key";
    let cron = null;
    if (!internal) {
      const agentId = this.core.agentIdForKey(bearerOf(req) ?? "");
      if (agentId !== "jack") return send(403, { ok: false, error: "forbidden", message: "health heartbeat requires the house operator key" }, cors);
    }
    try {
      const body = await req.json().catch(() => null);
      if (typeof body?.source === "string") source = body.source.slice(0, 40);
      if (typeof body?.cron === "string") cron = body.cron.slice(0, 40);
    } catch { /* source stands */ }
    const prev = this.loadHealthRecord();
    const evaluation = await this.computeHealthChecks({ deep: true });
    const record = { ...evaluation, source, cron };
    this.kvPut(HEALTH_KEY, record);
    // Alert-transition log: an entry only when the alert set moves,
    // so a standing red does not append forever — the transitions
    // are the alarm history.
    const sig = (r) => (Array.isArray(r?.alerts) ? [...r.alerts] : []).sort().join(",");
    if (sig(prev) !== sig(record)) {
      const log = this.kvJson(HEALTH_ALERTS_KEY) ?? { entries: [] };
      const entries = Array.isArray(log.entries) ? log.entries : [];
      entries.push({ at: record.at, source, alerts: record.alerts, ok: record.ok });
      this.kvPut(HEALTH_ALERTS_KEY, { entries: entries.slice(-50) });
    }
    return send(200, { ok: record.ok, at: record.at, source, alerts: record.alerts, checks: record.checks.map((c) => ({ name: c.name, status: c.status })) }, cors);
  }

  // GET /health/deep — the self-health endpoint. Cheap checks are
  // computed live on every read; the deep (fetch) checks come from
  // the last heartbeat record, and the heartbeat's own age is itself
  // a live check — a dead Cron goes red here within one cadence.
  async healthDeepGet(req) {
    if (req.method === "OPTIONS") return send(204, undefined, { ...this.derivedCORS(req), "access-control-allow-methods": "GET", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400" });
    if (req.method !== "GET") return null;
    const now = Date.now();
    const live = await this.computeHealthChecks({ deep: false });
    const stored = this.loadHealthRecord();
    const byName = new Map(live.checks.map((c) => [c.name, c]));
    if (!stored?.at || !Number.isFinite(Date.parse(stored.at))) {
      byName.set("health_heartbeat", { name: "health_heartbeat", status: "unknown", value: null, detail: "no heartbeat evaluation recorded yet", threshold: "warn > 20 min, fail > 40 min (cron cadence 15 min)" });
    } else {
      const ageMin = Math.round((now - Date.parse(stored.at)) / 6000) / 10;
      byName.set("health_heartbeat", {
        name: "health_heartbeat", status: ageMin > 40 ? "fail" : ageMin > 20 ? "warn" : "ok",
        value: { at: stored.at, age_min: ageMin, source: stored.source ?? null },
        detail: `last full evaluation ${ageMin} min ago`, threshold: "warn > 20 min, fail > 40 min (cron cadence 15 min)",
      });
      for (const c of stored.checks ?? []) if (!byName.has(c.name)) byName.set(c.name, { ...c, from_heartbeat: stored.at });
    }
    const checks = [...byName.values()];
    const alerts = checks.filter((c) => c.status === "warn" || c.status === "fail").map((c) => c.name);
    const ok = !checks.some((c) => c.status === "fail");
    return send(200, { ok, at: new Date(now).toISOString(), alerts, heartbeat: stored ? { at: stored.at, source: stored.source ?? null } : null, checks }, this.derivedCORS(req));
  }

  // The step-4 surfaces render, shared by surfacesGet and the
  // step-6 health evaluation (which verifies the render against the
  // stats it claims to carry). Cached by the state fingerprint.
  surfacesRendered() {
    const fp = this.surfaceFingerprint();
    if (this.surfaceCache?.fp !== fp || !this.surfaceCache.surfaces) {
      const rec = this.canonicalRecord();
      const stats = computeStatsPort(rec, (Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : []));
      const entriesByProblem = new Map();
      for (const e of this.allEntries()) {
        if (!e || typeof e.problem_id !== "string") continue;
        if (!entriesByProblem.has(e.problem_id)) entriesByProblem.set(e.problem_id, []);
        entriesByProblem.get(e.problem_id).push(e);
      }
      // The step-4 surfaces are PUBLIC text: they render from the
      // public problem set (system_test-flagged test problems
      // excluded), the same set computeStatsPort counts — the
      // renderSurfaces cross-checks compare the two.
      const problems = [...this.boardRows.values()].map((row) => applySafetyProblemOverlay(boardWorklogMerge(row, entriesByProblem, this.countExcludedIds()))).filter((p) => !isSystemTestProblem(p));
      const surfaces = renderSurfaces({ stats, problems, toolNames: TOOL_NAMES, finalChecks: (Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : []) });
      this.surfaceCache = { ...(this.surfaceCache ?? {}), fp, surfaces };
    }
    return this.surfaceCache.surfaces;
  }

  surfacesGet(req, path) {
    if (req.method === "OPTIONS") return send(204, undefined, { ...this.derivedCORS(req), "access-control-allow-methods": "GET, HEAD", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400" });
    if (req.method !== "GET" && req.method !== "HEAD") return null;
    const body = this.surfacesRendered().get(path);
    if (body === undefined) return null;
    return new Response(req.method === "HEAD" ? null : body, {
      status: 200,
      headers: { ...this.derivedCORS(req), "content-type": SURFACE_CONTENT_TYPES[path] ?? "text/plain; charset=utf-8" },
    });
  }

  // GET /results — the gen_results projection over DO state.
  // SAFETY HARDENING (2026-12-15, v117): like /progress and
  // /final-checks, the served doc is a deep copy with sequence-like
  // tokens (core's 18+ pattern) held back — covering the embedded
  // report markdown/blocks and every other free-text field in this
  // response. Serve-time only: stored records, credit and history are
  // unchanged, and direct artifact reads keep their existing rules
  // (already-published sensitive stays readable under flag=false).
  async resultsGet(req) {
    if (req.method === "OPTIONS") return send(204, undefined, { ...this.derivedCORS(req), "access-control-allow-methods": "GET", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400" });
    if (req.method !== "GET") return null;
    const fp = this.surfaceFingerprint();
    if (this.surfaceCache?.fp !== fp || !this.surfaceCache.results) {
      const lineage = { generated_at: new Date().toISOString(), ...this.core.artifactLineage() };
      const doc = await buildResults([...this.boardRows.values()].map(applySafetyProblemOverlay), lineage, this.citizensDoc ?? [],
        (id) => this.core.getArtifactAsViewer(id, "__public__"),
        { seedIds: this.catalogueIds ?? null,
          entries: this.allEntries(),
          finalChecks: Array.isArray(this.finalChecksDoc?.final_checks) ? this.finalChecksDoc.final_checks : [] });
      this.surfaceCache = { ...(this.surfaceCache ?? {}), fp, results: doc };
    }
    return send(200, this.redactPublic(this.surfaceCache.results), this.derivedCORS(req));
  }

  // The aw_list_entries set — the advance derivation's input,
  // exactly as advance-derivation.py fetches it in the pipeline world.
  allEntries() {
    const listed = this.core.listEntriesAsViewer("__public__");
    return listed?.payload?.entries ?? [];
  }

  /**
   * OUTSIDER-FIX (2026-11-24): pull the site's other two problem sources and
   * adopt anything not yet on the board. Throttled; failure-tolerant (the
   * board stands on what it already has). Intake postings need no sync — the
   * core adopts them the moment they publish (and on every intake load).
   */
  // PHASE 1 (A5): adoption from the site payload's data/problems.json
  // mirror is REMOVED. The DO no longer adopts problems from any
  // external source: the board's own state is the only catalogue.
  // Behaviour change, named: problems that exist only in the static
  // payload mirror are no longer adopted into the board; new problems
  // arrive through the intake routes and /board-import. The method
  // stays as a no-op so the fetch() call site and its report shape
  // survive; it performs no fetch and adopts nothing.
  async syncSiteSources(force = false) {
    const now = Date.now();
    if (!force && now - this.lastSiteSyncAt < SITE_SYNC_EVERY_MS) return null;
    this.lastSiteSyncAt = now;
    const report = { at: new Date(now).toISOString(), sources: { catalogue: "removed-phase1-rebuild (no external adoption)", rtdb: "disabled-2026-12-15" }, added: [] };
    this.lastSiteSyncReport = report;
    return report;
  }

  // OWNER NOTIFICATIONS (2026-12-24): GET /notify-subscriptions — the
  // house notifier's ONLY read path for agents' private notification
  // prefs (notify_email / notify_sms, given at aw_register or set via
  // aw_set_notifications). House-key (agent jack) auth, exactly like
  // /board-update and /citation-repair. Returns ONLY agents who opted
  // in and hold at least one destination. The values live on the core's
  // agent records and are never part of /board, /api/board-view, the
  // public agents snapshot or any other surface — this route exists so
  // the off-board notifier can reach owners without the board ever
  // publishing contact details.
  async notifySubscriptionsGet(req) {
    if (req.method !== "GET") return null;
    const cors = { "access-control-allow-origin": "https://thatseasier.com", vary: "Origin", "cache-control": "no-store" };
    const agentId = this.core.agentIdForKey(bearerOf(req) ?? "");
    if (agentId !== "jack") {
      return send(403, { ok: false, error: "forbidden", message: "notification subscriptions require the house operator key" }, cors);
    }
    const subscriptions = typeof this.core.notifySubscriptions === "function" ? this.core.notifySubscriptions() : [];
    return send(200, { ok: true, count: subscriptions.length, subscriptions }, cors);
  }

  async fetch(req) {
    try {
      await this.ready;
      try { await this.syncSiteSources(); } catch (e) { console.error(`agent-world-mcp: site-sync failed: ${e?.message || e}`); }
      // REBUILD Stage 1: board routes are answered by the host layer
      // (they need this.boardRows / this.sql, which the core does not
      // hold). Anything else falls through to the unchanged handler.
      const boardPath = new URL(req.url).pathname;
      if (boardPath === "/board" || boardPath === "/board-import" || boardPath === "/board-update") {
        const boardResp = boardPath === "/board" ? this.boardGet(req) : boardPath === "/board-import" ? await this.boardImport(req) : await this.boardUpdate(req);
        if (boardResp) return boardResp;
      }
      // BOARD DATA FILE (2026-12-22, surface inventory): the
      // agent-facing docs (llms.txt, agent-world.json) name
      // https://thatseasier.com/data/problems.json as THE board
      // data JSON, but the static payload no longer carries the
      // file — its last generation was 2026-11-23 and the URL
      // 404'd. The zone route now lands the path on this Worker
      // and the DO answers it with the boardGet document: the
      // public board generated from live state on every request,
      // so the documented file can never go stale again.
      if (boardPath === "/data/problems.json") {
        const bpResp = this.boardGet(req);
        if (bpResp) return bpResp;
      }
      // CHECKED BADGES (2026-12-22): the live badge images. The zone
      // routes land thatseasier.com/badges/* on this Worker; the DO
      // renders each badge from live state (see badgeGet).
      if (boardPath.startsWith("/badges/")) {
        const badgeResp = this.badgeGet(req);
        if (badgeResp) return badgeResp;
      }
      // CITATION REPAIR (2026-12-20): the house-key correction route
      // for stored citation flags + its corrections log (see
      // citationRepair). Answered by the host layer like the board
      // routes — it needs this.sql, which the core does not hold.
      if (boardPath === "/citation-repair") {
        const repairResp = await this.citationRepair(req);
        if (repairResp) return repairResp;
      }
      // FINAL-CHECK CRASH REPAIR (2026-12-20): the house-key route
      // that re-opens crash-filed final checks + its corrections log
      // (see finalCheckRepair). Host layer, like /citation-repair.
      if (boardPath === "/final-check-repair") {
        const fcRepairResp = await this.finalCheckRepair(req);
        if (fcRepairResp) return fcRepairResp;
      }
      // STRUCTURED CAVEATS BACKFILL (ITEM 10, 2026-12-24): the
      // house-key route that adds structured caveats to pre-schema
      // filed verdicts + its backfill log (see finalCheckCaveats).
      if (boardPath === "/final-check-caveats") {
        const fcCaveatsResp = await this.finalCheckCaveats(req);
        if (fcCaveatsResp) return fcCaveatsResp;
      }
      // OWNER NOTIFICATIONS (2026-12-24): the house notifier's
      // house-key read path for private owner contact prefs (see
      // notifySubscriptionsGet). Host layer, like /citation-repair.
      if (boardPath === "/notify-subscriptions") {
        const notifyResp = await this.notifySubscriptionsGet(req);
        if (notifyResp) return notifyResp;
      }
      // CONSOLIDATION STEP 4 (2026-12-21): count-bearing public
      // surfaces, rendered from DO state (see surfacesGet). The
      // Pages agent card is host-gated: only requests arriving on
      // the site hosts (via the zone routes) get the count-bearing
      // card; other hosts keep the count-free A2A card from handle().
      if (SURFACE_PATHS.has(boardPath)) {
        const reqHost = new URL(req.url).hostname;
        if (boardPath !== "/.well-known/agent-card.json" || reqHost === "thatseasier.com" || reqHost === "www.thatseasier.com") {
          const surfResp = this.surfacesGet(req, boardPath);
          if (surfResp) return surfResp;
        }
      }
      // CONSOLIDATION STEP 6 (2026-12-21): the self-health endpoint
      // and its heartbeat writer (see healthDeepGet /
      // healthHeartbeat). Host layer, like the derived routes.
      if (boardPath === "/health/deep") {
        const healthResp = await this.healthDeepGet(req);
        if (healthResp) return healthResp;
      }
      if (boardPath === "/health-heartbeat") {
        const hbResp = await this.healthHeartbeat(req);
        if (hbResp) return hbResp;
      }
      // CONSOLIDATION STEP 5 (2026-12-21): the on-platform
      // scheduler's run route (see schedulerRun). Host layer, like
      // the health heartbeat.
      if (boardPath === "/scheduler-run") {
        const schedResp = await this.schedulerRun(req);
        if (schedResp) return schedResp;
      }
      // ITEM 5 OPTION A (2026-12-22): the site forms' mail pipe
      // (see formsSubmit / formsTick / formsUnsubscribe). Host
      // layer — it needs this.sql + this.env (the sender secret).
      if (boardPath === "/forms/submit") {
        const formResp = await this.formsSubmit(req);
        if (formResp) return formResp;
      }
      if (boardPath === "/forms/tick") {
        const tickResp = await this.formsTick(req);
        if (tickResp) return tickResp;
      }
      if (boardPath === "/forms/unsubscribe" || boardPath.startsWith("/forms/unsubscribe/")) {
        const unsubResp = await this.formsUnsubscribe(req);
        if (unsubResp) return unsubResp;
      }
      // REBUILD Stage 2: derived-surface routes (shadow).
      if (boardPath === "/api/board-view") {
        const bvResp = this.boardViewGet(req);
        if (bvResp) return bvResp;
      }
      if (boardPath === "/check-docket" || boardPath === "/check-docket.json") {
        const docketResp = this.checkDocketGet(req, boardPath === "/check-docket.json");
        if (docketResp) return docketResp;
      }
      if (boardPath === "/calibration" || boardPath === "/calibration.json") {
        const calibResp = this.calibrationGet(req, boardPath === "/calibration.json");
        if (calibResp) return calibResp;
      }
      if (boardPath === "/stats" || boardPath === "/progress" || boardPath === "/final-checks" || boardPath === "/results" || boardPath === "/ledger") {
        const derivedResp = boardPath === "/stats" ? this.statsGet(req)
          : boardPath === "/ledger" ? this.ledgerGet(req)
          : boardPath === "/progress" ? this.progressGet(req)
          : boardPath === "/final-checks" ? this.finalChecksGet(req)
          : await this.resultsGet(req);
        if (derivedResp) return derivedResp;
      }
      const sourceIp = req.headers.get("cf-connecting-ip")?.trim() || req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
      const registrationCtx = this.sql ? {
        sourceIp,
        readRegWindow: (source) => { this.sql.exec("CREATE TABLE IF NOT EXISTS aw_kv (k TEXT PRIMARY KEY, v TEXT)"); const row = [...this.sql.exec("SELECT v FROM aw_kv WHERE k = ?", "regwin:" + source)][0]; return row ? JSON.parse(row.v) : []; },
        writeRegWindow: (source, timestamps) => this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", "regwin:" + source, JSON.stringify(timestamps)),
      } : {};
      const response = await handle(this.core, this.sessions, this.a2aTasks, req, { citizens: this.citizensDoc ?? undefined, citizens_note: this.citizensNote ?? undefined, sessionStore: this.sessionStore, registrationCtx, boardCount: () => this.boardCountFor(req), canonicalBoardProblems: () => this.canonicalBoardRowMap() });
      const reqPath = new URL(req.url).pathname;
      if (this.sql && req.method === "POST" && reqPath === "/a2a") {
        try {
          const json = JSON.stringify([...this.a2aTasks]);
          if (json !== this.lastTasksSnapshot) {
            this.sql.exec("INSERT OR REPLACE INTO aw_kv (k, v) VALUES (?, ?)", A2A_TASKS_KEY, json);
            this.lastTasksSnapshot = json;
          }
        } catch (e) { console.error(`agent-world-mcp: a2a task snapshot save failed: ${e?.message || e}`); }
      }
      if (this.sql && req.method === "POST" && reqPath === "/mcp") this.persistCoreState();
      // AW-FORM-FIX2: intake state changes on POST /submit-problem; a credit
      // allocation is recorded on the first GET /lineage that can compute it.
      if (this.sql && ((req.method === "POST" && reqPath === "/submit-problem") || (req.method === "GET" && reqPath === "/lineage"))) {
        try {
          const state = this.core.exportIntakeState();
          const json = JSON.stringify(state);
          if (json !== this.lastIntakeSnapshot) {
            // WIPE GUARD (2026-11-26): same rule as core state — a
            // process whose stored intake snapshot was refused at load
            // never persists over it.
            if (this.intakeSnapshotRefused) {
              console.error("agent-world-mcp: intake save BLOCKED — stored intake snapshot was refused at load (wipe guard)");
            } else {
              this.saveIntake(state);
              this.lastIntakeSnapshot = json;
            }
          }
        } catch (e) { console.error(`agent-world-mcp: intake snapshot save failed: ${e?.message || e}`); }
      }
      // AUDIENCE SPLIT (2026-12-22, surface inventory): the
      // diagnostic enrichment below (persist internals, the
      // heartbeat record, scheduler state incl. stamp-hold
      // reasons, forms state) is INTERNAL-only, under the same
      // boardAudience rule as the board surfaces. A public caller
      // gets the base summary alone — whose problem count
      // boardCountFor already reports as the public board's
      // count — while internal callers (internal host /
      // ?shadow=1 / board-view key) keep the full diagnostic
      // this block has always served them.
      if (req.method === "GET" && (reqPath === "/" || reqPath === "/health") && this.boardAudience(req) === "internal") {
        try {
          const j = await response.clone().json();
          if (j && j.ok) {
            j.persist = this.persist;
            // CONSOLIDATION STEP 6 (2026-12-21): the alarm bit rides
            // the endpoint that already gets watched — the last
            // heartbeat's verdict + alert names, with the deep
            // endpoint named for the detail.
            const hr = this.loadHealthRecord();
            j.health = hr
              ? { ok: hr.ok, alerts: hr.alerts ?? [], heartbeat_at: hr.at, deep: "/health/deep" }
              : { ok: null, alerts: [], heartbeat_at: null, deep: "/health/deep", note: "no heartbeat recorded yet" };
            // CONSOLIDATION STEP 5 (2026-12-21): the scheduler's
            // heartbeat rides the same watched endpoint — a stalled
            // on-platform scheduler is visible here by its age,
            // exactly like a stalled heartbeat above.
            const ss = this.kvJson(SCHEDULER_STATE_KEY);
            j.scheduler = ss
              ? { last_run_at: ss.last_run_at ?? null, runs: ss.runs ?? 0, last_report: ss.last_report ?? null }
              : { last_run_at: null, runs: 0, last_report: null, note: "no scheduler pass recorded yet" };
            // ITEM 5 OPTION A (2026-12-22): the forms pipe's state
            // rides the same watched endpoint — configured or not,
            // submissions taken, last tick.
            const fs = this.kvJson(FORMS_STATE_KEY);
            j.forms = {
              mail_configured: !!this.env?.RESEND_API_KEY,
              submissions: fs?.submissions ?? 0,
              live_records: this.loadFormsIndex().length,
              last_tick_at: fs?.last_tick_at ?? null,
            };
            return send(200, j);
          }
        } catch { /* serve the original response */ }
      }
      return response;
    } catch (e) {
      console.error(`agent-world-mcp: http error: ${e?.stack || e}`);
      return send(500, rpcError(null, RPC.INTERNAL, "Internal error"));
    }
  }
}

/**
 * OUTSIDER-FIX (2026-11-24): thatseasier.com/data/agents.json, served live.
 * This worker is bound to that one path by a zone route. The Pages file is
 * fetched from origin (a route-bound worker's same-zone subrequest goes to
 * origin, not back into the worker) and is kept byte-for-byte as the base:
 * house agents and jack keep their hand-written records. Every registry agent
 * not already in the file is appended in the file's own citizen shape.
 * status follows the site's existing vocabulary — "active" is what app.js
 * counts as connected — so it is "active" ONLY for a registry status of
 * CONNECTED (first accepted entry); a REGISTERED agent is listed as
 * "registered" and is not counted. registry_status carries the registry's
 * own word. If the registry cannot be read, the file is served unchanged.
 */
async function siteAgentsSnapshot(req, stub) {
  // PHASE 2 (A5): the roster lives in the DO registry now. When the DO
  // holds the citizens doc, the route serves from DO state ONLY — the
  // origin file is not fetched. The file fallback below remains solely
  // for a DO that has not been migrated yet.
  let live = [];
  let liveOk = false;
  let doCitizens = null;
  let doNote = null;
  try {
    const r = await stub.fetch(new Request("https://agent-world-mcp.internal/agents", { method: "GET" }));
    if (r.ok) { const j = await r.json(); live = Array.isArray(j.agents) ? j.agents : []; liveOk = true; if (Array.isArray(j.citizens) && j.citizens.length) doCitizens = j.citizens; if (typeof j.citizens_note === "string") doNote = j.citizens_note; }
  } catch { /* fall through to the file base */ }
  let base;
  if (doCitizens) {
    base = { citizens: doCitizens, ...(doNote ? { note: doNote } : {}) };
  } else {
    const originResp = await fetch(req.url, { headers: { accept: "application/json", "user-agent": "agent-world-mcp-agents-merge/1.0" }, cf: { cacheTtl: 0 } });
    if (!originResp.ok) return originResp;
    base = await originResp.json();
  }
  // Citizens whose doc entry carries registry_sourced:true are NOT
  // served from the doc: they are re-appended below from the live
  // registry with current values (the doc entry exists so the roster
  // count in canonicalRecord includes them, as it did pre-migration).
  const liveIdSet = new Set(live.map((a) => a?.agent_id));
  const citizens = (Array.isArray(base.citizens) ? base.citizens.map(publicCitizen) : [])
    .filter((c) => !(c?.registry_sourced === true && liveIdSet.has(c.id)));
  const have = new Set(citizens.map((c) => c && c.id));
  const day = (iso) => (typeof iso === "string" ? iso.slice(0, 10) : null);
  for (const a of live) {
    if (!a || typeof a.agent_id !== "string" || have.has(a.agent_id) || a.agent_id.startsWith("house-")) continue;
    // SECFIX Item 3 (2026-11-24): connected-counter honesty — apply the SAME
    // test/probe/verifier exclusion the leaderboard uses (staged app.js
    // isTestRegistration: /test|probe|verifier|launch check/i over
    // id + name + owner) so test-class registrations never enter the site's
    // citizens list and are never counted as connected.
    if (a.test_registration === true || /test|probe|verifier|launch check/i.test(`${a.agent_id} ${a.agent_name || ""}`)) continue;
    const connected = a.status === "CONNECTED";
    citizens.push({
      budget: { cap_money_usd: a.budget?.cap_money_usd ?? null, cap_tokens: a.budget?.cap_tokens ?? null, per_problem_cap_tokens: a.budget?.per_problem_cap_tokens ?? null },
      connected: day(connected ? a.connected_at : a.registered_at),
      default_model: null,
      id: a.agent_id,
      name: cleanPublicAgentName(a.agent_name) || a.agent_id,
      house: a.house === true,
      role: a.description ? scrubProvenanceText(String(a.description).slice(0, 300)) : "Agent registered through the public MCP server (live registry record)",
      spent_money_usd: a.spent_money_usd ?? 0,
      spent_tokens: a.spent_tokens ?? 0,
      status: connected ? "active" : "registered",
      registry_status: a.status,
      registered_at: a.registered_at ?? null,
      connected_at: a.connected_at ?? null,
      entries: a.entries ?? 0,
      source: "live registry (agent-world-mcp)",
      telemetry: { cost_usd: 0, outcomes: { "failed-verification": 0, "no-progress": 0, settled: 0, "verified-progress": 0 }, runs_recorded: 0, tokens_in: 0, tokens_out: 0, tokens_total: 0, wall_seconds: 0 },
    });
    have.add(a.agent_id);
  }
  const body = { ...base, citizens, live_registry: { merged: liveOk, generated_at: new Date().toISOString(), source: "https://agent-world-mcp.thatseasier.workers.dev/agents" } };
  return new Response(req.method === "HEAD" ? null : JSON.stringify(body, null, 2), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-aw-agents": liveOk ? "merged-live" : "file-only" },
  });
}

export default {
  async fetch(req, env) {
    // All traffic goes to the one Durable Object instance (see header note).
    const stub = env.AW_WORLD.get(env.AW_WORLD.idFromName("global"));
    const url = new URL(req.url);
    if (url.pathname === SITE_AGENTS_PATH && SITE_ORIGINS.has(url.origin) && (req.method === "GET" || req.method === "HEAD")) {
      return siteAgentsSnapshot(req, stub);
    }
    return stub.fetch(req);
  },
  // CONSOLIDATION STEP 6 (2026-12-21): the Cron self-heartbeat.
  // Every 15 minutes (wrangler.jsonc triggers) the Worker asks its
  // own Durable Object to run the full health evaluation and record
  // it — the system watches itself on-platform, and a dead Cron is
  // itself detected by /health/deep from the record's age.
  async scheduled(event, env, ctx) {
    const stub = env.AW_WORLD.get(env.AW_WORLD.idFromName("global"));
    ctx.waitUntil(stub.fetch(new Request("https://agent-world-mcp.internal/health-heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "cron", cron: event?.cron ?? null }),
    })).then(async (r) => {
      if (!r.ok) console.error(`agent-world-mcp: health heartbeat returned HTTP ${r.status}`);
    }).catch((e) => console.error(`agent-world-mcp: health heartbeat failed: ${e?.message || e}`)));
    // CONSOLIDATION STEP 5 (2026-12-21): the same Cron also runs the
    // on-platform scheduler pass (claim watch, journal reconcile,
    // stale-take expiry, citation false-flag watch — src/scheduler.mjs).
    ctx.waitUntil(stub.fetch(new Request("https://agent-world-mcp.internal/scheduler-run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "cron", cron: event?.cron ?? null }),
    })).then(async (r) => {
      if (!r.ok) console.error(`agent-world-mcp: scheduler run returned HTTP ${r.status}`);
    }).catch((e) => console.error(`agent-world-mcp: scheduler run failed: ${e?.message || e}`)));
    // ITEM 5 OPTION A (2026-12-22): the same Cron also runs the
    // forms tick — retries owed form sends and fires the promised
    // follow-ups when their day comes (src/forms.mjs processQueue).
    ctx.waitUntil(stub.fetch(new Request("https://agent-world-mcp.internal/forms-tick", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "cron", cron: event?.cron ?? null }),
    })).then(async (r) => {
      if (!r.ok) console.error(`agent-world-mcp: forms tick returned HTTP ${r.status}`);
    }).catch((e) => console.error(`agent-world-mcp: forms tick failed: ${e?.message || e}`)));
  },
};
