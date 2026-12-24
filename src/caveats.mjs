// caveats.mjs — STRUCTURED VERDICT CAVEATS (loops-audit ITEM 10,
// 2026-12-24; design: ~/workspace/loops/checker.md §3.6).
//
// The failure this closes: caveats lived in prose, so they fell off
// the record. Erdős 885's Bombieri–Lang (Caporaso–Harris–Mazur)
// conditionality flag was on the problem page but ABSENT from the
// live board record; TP53's condition-by-condition caveats (bar met
// on Null+Nutlin only, the other two conditions not shown, mechanism
// not shown, acceptance test not met) were never recorded as fields.
//
// The rule, enforced here and nowhere else: a verdict submission
// carries its caveats as REQUIRED structured fields —
//
//   scope                   what the verdict covers, in one line
//   conditions_tested[]     the conditions the re-run actually tested
//   conditions_not_tested[] the conditions it did not show
//   acceptance_test_status  "met" | "not_met" | "partial"
//   conditionality_flags[]  named results the verdict depends on
//   key_outputs{}           optional headline numbers of the re-run
//
// — and every surface renders them from ONE derivation
// (deriveCaveats + caveatLines below): the board record
// (deriveBoardView's final_checks projection), the problem row
// (the same view's problems projection, which the problem page
// renders), and any future surface. A caveat that is not in these
// fields is not on the record; a submit missing a field is refused
// with the field named (CAVEATS_INVALID), in core at submit time
// and again at the persistence point in each host op — the refusal
// can never be bypassed by a caller that skips the core.
//
// Backfills of already-filed verdicts go through applyVerdictCaveats
// (the pure transform behind POST /final-check-caveats): per item,
// guarded on the record's exact filed outcome (filed_at +
// check_entry_ref), refused if the record already carries caveats.
// Nothing here ever edits a verdict, a state, or a stamp field.

export const ACCEPTANCE_TEST_STATUSES = Object.freeze(["met", "not_met", "partial"]);

const MAX_SCOPE_CHARS = 500;
const MAX_ITEM_CHARS = 300;
const MAX_ITEMS = 24;

const isStr = (v, max) => typeof v === "string" && v.trim().length > 0 && v.length <= max;

function validateStringList(value, field, { allowEmpty }) {
  if (!Array.isArray(value)) return [`caveats.${field} is required and must be an array of strings`];
  if (!allowEmpty && value.length === 0) return [`caveats.${field} must name at least one entry — a verdict with nothing under ${field} has not stated its caveats`];
  if (value.length > MAX_ITEMS) return [`caveats.${field} carries ${value.length} entries; the cap is ${MAX_ITEMS}`];
  const bad = value.findIndex((x) => !isStr(x, MAX_ITEM_CHARS));
  if (bad >= 0) return [`caveats.${field}[${bad}] must be a non-empty string of at most ${MAX_ITEM_CHARS} chars`];
  return [];
}

/**
 * Validate a verdict's structured caveats. Returns an array of
 * human-readable errors, each naming the missing/invalid field;
 * empty array = valid. Pure.
 */
export function validateVerdictCaveats(caveats) {
  if (!caveats || typeof caveats !== "object" || Array.isArray(caveats)) {
    return ["caveats is required: a verdict files with structured caveats (scope, conditions_tested, conditions_not_tested, acceptance_test_status, conditionality_flags) — prose-only caveats are not accepted"];
  }
  const errors = [];
  if (!isStr(caveats.scope, MAX_SCOPE_CHARS)) {
    errors.push(`caveats.scope is required: one line (1-${MAX_SCOPE_CHARS} chars) stating exactly what this verdict covers`);
  }
  errors.push(...validateStringList(caveats.conditions_tested, "conditions_tested", { allowEmpty: false }));
  errors.push(...validateStringList(caveats.conditions_not_tested, "conditions_not_tested", { allowEmpty: true }));
  if (!ACCEPTANCE_TEST_STATUSES.includes(caveats.acceptance_test_status)) {
    errors.push(`caveats.acceptance_test_status is required and must be one of: ${ACCEPTANCE_TEST_STATUSES.join(", ")}`);
  } else if (caveats.acceptance_test_status !== "met"
    && Array.isArray(caveats.conditions_not_tested) && caveats.conditions_not_tested.length === 0) {
    // Checker.md §3.6: a partial-scope verdict (claim scope wider
    // than tested scope) may not file with the not-tested list
    // empty — that empty list is exactly how the TP53 caveats
    // vanished from the record.
    errors.push("caveats.conditions_not_tested must name what was not shown when acceptance_test_status is not \"met\" — an unmet or partial test with an empty not-tested list is the prose-caveat failure this schema exists to close");
  }
  errors.push(...validateStringList(caveats.conditionality_flags, "conditionality_flags", { allowEmpty: true }));
  if (caveats.key_outputs !== undefined && caveats.key_outputs !== null
    && (typeof caveats.key_outputs !== "object" || Array.isArray(caveats.key_outputs))) {
    errors.push("caveats.key_outputs must be an object of headline numbers/strings when present");
  }
  return errors;
}

/**
 * The canonical stored shape: trimmed strings, fixed field set and
 * order, key_outputs carried only when a non-empty object. Assumes
 * validateVerdictCaveats passed. Pure.
 */
export function normalizeVerdictCaveats(caveats) {
  const cleanList = (v) => (Array.isArray(v) ? v : []).map((x) => String(x).trim());
  const out = {
    scope: String(caveats.scope).trim(),
    conditions_tested: cleanList(caveats.conditions_tested),
    conditions_not_tested: cleanList(caveats.conditions_not_tested),
    acceptance_test_status: caveats.acceptance_test_status,
    conditionality_flags: cleanList(caveats.conditionality_flags),
  };
  if (caveats.key_outputs && typeof caveats.key_outputs === "object" && !Array.isArray(caveats.key_outputs)
    && Object.keys(caveats.key_outputs).length) out.key_outputs = caveats.key_outputs;
  return out;
}

/**
 * THE one derivation every surface renders from. Accepts a
 * check_outcome object (or a whole final-check record) and returns
 * the normalized caveats it carries, or null when the outcome has
 * none (verdicts filed before this schema landed). Pure.
 */
export function deriveCaveats(source) {
  const oc = source && typeof source === "object"
    ? (source.check_outcome && typeof source.check_outcome === "object" ? source.check_outcome : source)
    : null;
  const raw = oc?.caveats;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (validateVerdictCaveats(raw).length) return null; // a malformed stored value renders as absent, never as fact
  return normalizeVerdictCaveats(raw);
}

/**
 * The one rendering: deterministic plain lines for a derived caveat
 * set. The board record and the problem page both render THESE
 * lines, so the two surfaces cannot drift apart. Pure.
 */
export function caveatLines(caveats) {
  if (!caveats) return [];
  const lines = [`Scope: ${caveats.scope}`];
  lines.push(`Acceptance test: ${caveats.acceptance_test_status === "met" ? "met" : caveats.acceptance_test_status === "partial" ? "partially met" : "not met"}`);
  lines.push(`Tested: ${caveats.conditions_tested.join("; ")}`);
  if (caveats.conditions_not_tested.length) lines.push(`Not shown: ${caveats.conditions_not_tested.join("; ")}`);
  if (caveats.conditionality_flags.length) lines.push(`Conditional on: ${caveats.conditionality_flags.join("; ")}`);
  return lines;
}

/**
 * BACKFILL transform (pure; the /final-check-caveats route owns
 * persistence + the backfill log). Each item:
 *   { problem_id, expect_filed_at, expect_check_entry_ref, caveats }
 * An item applies ONLY when the problem's candidate record still
 * holds exactly the outcome the item names — the same
 * expected-state guard as repairFinalCheckRecords — and that
 * outcome carries no caveats yet. Candidate selection is the LAST
 * record for the problem in doc order, but selection is never the
 * safety: the guard fields pin the intended outcome and any
 * mismatch refuses without writing (Erdős 885 has two filed
 * records; only the CRX one matches its guard). The transform
 * touches check_outcome.caveats and nothing else: verdict, state,
 * stamp fields, claims and history are never modified. Returns
 * { doc, results } with the full previous outcome per applied item
 * for the caller's log.
 */
export function applyVerdictCaveats(doc, items) {
  const next = JSON.parse(JSON.stringify(doc ?? { final_checks: [] }));
  if (!Array.isArray(next.final_checks)) next.final_checks = [];
  const results = (Array.isArray(items) ? items : []).map((item) => {
    const problem_id = typeof item?.problem_id === "string" ? item.problem_id : null;
    if (!problem_id) return { problem_id, applied: false, error: "no_problem_id" };
    let rec = null;
    for (const r of next.final_checks) if (r && r.problem_id === problem_id) rec = r;
    if (!rec) return { problem_id, applied: false, error: "no_such_record" };
    const oc = rec.check_outcome && typeof rec.check_outcome === "object" ? rec.check_outcome : null;
    if (!oc || typeof oc.filed_at !== "string") return { problem_id, applied: false, error: "no_filed_outcome" };
    if (item.expect_filed_at !== oc.filed_at || item.expect_check_entry_ref !== (oc.check_entry_ref ?? null)) {
      return { problem_id, applied: false, error: "expected_state_mismatch",
        message: `the live outcome for ${problem_id} is filed_at ${oc.filed_at} / check_entry_ref ${oc.check_entry_ref ?? null}, not the item's expected values — the record moved since the backfill was prepared; nothing applied` };
    }
    if (oc.caveats !== undefined && oc.caveats !== null) {
      return { problem_id, applied: false, error: "caveats_already_present", message: `${problem_id}'s filed outcome already carries structured caveats; a backfill never overwrites them` };
    }
    const errors = validateVerdictCaveats(item.caveats);
    if (errors.length) return { problem_id, applied: false, error: "caveats_invalid", message: errors.join("; ") };
    const previous = JSON.parse(JSON.stringify(oc));
    oc.caveats = normalizeVerdictCaveats(item.caveats);
    return { problem_id, applied: true, previous, new: { caveats: oc.caveats } };
  });
  return { doc: next, results };
}
