// novelty.mjs — PULL LIST BUILD 2026-12-21 (Claude Conjectures
// pull list, items 1–3): the Novelty Pass + problem-page schema v2
// validation, as pure functions the Worker and the test suite share.
//
// THE GAP THIS FILLS (pull list item 2): the board's verification
// stack checked two things, both AFTER the fact — the citation
// checker (cited sources exist and say what's claimed) and the final
// check (a filed result reproduces). Nobody checked NOVELTY: whether
// a problem's acceptance test has already been met in the published
// literature, or whether a claimed advance is already known.
// Anthropic's Claude Conjectures funnel runs that check as a
// pre-publication gate, with independent critic agents. This module
// is our equivalent gate machinery:
//
//   * A novelty check is a structured record (validateNoveltyCheck):
//     one verdict — NOVEL / KNOWN / PARTIALLY_KNOWN / UNRESOLVED —
//     the independent checker's id, the date, the SEARCH SCOPE
//     (sources swept + the claim target/metric tested, so the check
//     is re-runnable), and citations. KNOWN and PARTIALLY_KNOWN
//     verdicts are refused without at least one citation;
//     PARTIALLY_KNOWN and UNRESOLVED are refused without a note
//     saying what is known / why the search was inconclusive. A
//     verdict is a CHECK, not a claim: it never stamps, solves, or
//     edits a result — it is recorded on the problem record as
//     last_novelty_check (written only through the /board-update
//     board_novelty section, house key, same discipline as
//     board_why / board_statement).
//
//   * The dispatch gate (noveltyGate): the scheduler's claim watch
//     consults it BEFORE opening a final-check record for a claim.
//     KNOWN blocks dispatch (checker time is not spent re-verifying
//     what the literature already has; the block is reported in the
//     pass report and the claim stands down until a NEWER novelty
//     check supersedes the verdict). No check on record = pending:
//     dispatch proceeds (the standing queue never wedges on a
//     missing advisory check) and the opened record carries the
//     pending state in the open. NOVEL / PARTIALLY_KNOWN /
//     UNRESOLVED clear dispatch, with the verdict snapshot carried
//     onto the record so the checker sees it.
//
// SCHEMA V2 (pull list item 3): validateSchemaV2Fields guards the
// /board-update board_fields section — the six Conjecture-format
// fields our problem pages lacked. significance_if_true (the
// consequence if the claim holds; distinct from why, the story),
// evidence_blocks[] (one structured block per result: data /
// method / outputs / limitations), limitations (top-level, plain
// language), decisive_external_test (the named lab experiment,
// external dataset, or measurement that would convert an in-silico
// result from computational to real), stage (the funnel lifecycle:
// Lead / Candidate / Filed / Checked — pull list item 1), and
// last_novelty_check (written by the novelty section above, never
// through board_fields). Fields are set field-scoped; an explicit
// null clears a field back to absent, so an empty state is rendered
// honestly rather than hidden.

export const NOVELTY_VERDICTS = Object.freeze(["NOVEL", "KNOWN", "PARTIALLY_KNOWN", "UNRESOLVED"]);
export const SCHEMA_V2_STAGES = Object.freeze(["Lead", "Candidate", "Filed", "Checked"]);
export const SCHEMA_V2_FIELD_NAMES = Object.freeze(["significance_if_true", "evidence_blocks", "limitations", "stage", "decisive_external_test"]);

const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const isText = (x, max) => typeof x === "string" && x.trim().length > 0 && x.length <= max;

// Validate + normalize a novelty check record. nowMs is injectable
// for tests. Returns { ok: true, check } or { ok: false, error,
// message } — the board-update section refuses on !ok, whole.
export function validateNoveltyCheck(input, nowMs = Date.now()) {
  const bad = (error, message) => ({ ok: false, error, message });
  if (!isObj(input)) return bad("invalid_novelty_check", "novelty_check must be an object");
  const { verdict, date, checker, scope, citations, note } = input;
  if (!NOVELTY_VERDICTS.includes(verdict)) {
    return bad("invalid_novelty_verdict", `verdict must be exactly one of ${NOVELTY_VERDICTS.join(" / ")}`);
  }
  const parsed = typeof date === "string" ? Date.parse(date) : NaN;
  if (!Number.isFinite(parsed)) return bad("invalid_novelty_date", "date must be an ISO date string");
  if (parsed > nowMs + 5 * 60000) return bad("invalid_novelty_date", "date may not be in the future");
  if (!isText(checker, 100)) return bad("invalid_novelty_checker", "checker must be a non-empty string of at most 100 chars (the independent critic's agent id)");
  if (!isText(scope, 4000)) return bad("invalid_novelty_scope", "scope must be a non-empty string of at most 4000 chars naming the sources swept and the claim target/metric tested — a verdict without a stated scope is not re-runnable");
  const cites = [];
  if (citations !== undefined) {
    if (!Array.isArray(citations) || citations.length > 25) return bad("invalid_novelty_citations", "citations must be an array of at most 25 items");
    for (const c of citations) {
      if (!isObj(c) || !isText(c.ref, 500)) return bad("invalid_novelty_citations", "each citation needs a ref (title / DOI / PMID / URL) of at most 500 chars");
      if (c.note !== undefined && !(typeof c.note === "string" && c.note.length <= 1000)) return bad("invalid_novelty_citations", "a citation note must be a string of at most 1000 chars");
      cites.push({ ref: c.ref, ...(c.note !== undefined ? { note: c.note } : {}) });
    }
  }
  if ((verdict === "KNOWN" || verdict === "PARTIALLY_KNOWN") && cites.length === 0) {
    return bad("invalid_novelty_citations", `${verdict} requires at least one citation — the published work the claim is measured against`);
  }
  if (note !== undefined && !(typeof note === "string" && note.length <= 2000)) {
    return bad("invalid_novelty_note", "note must be a string of at most 2000 chars");
  }
  if ((verdict === "PARTIALLY_KNOWN" || verdict === "UNRESOLVED") && !isText(note ?? "", 2000)) {
    return bad("invalid_novelty_note", `${verdict} requires a note — what is known and what remains, or why the search was inconclusive; do not round up`);
  }
  return {
    ok: true,
    check: {
      date: new Date(parsed).toISOString(),
      verdict,
      checker,
      scope,
      citations: cites,
      ...(note !== undefined ? { note } : {}),
    },
  };
}

// The dispatch gate over a board row. Pure: reads only
// row.last_novelty_check. A stored check whose verdict is not one
// of the four (a hand-shaped or legacy value) counts as no check —
// pending, never blocked: the gate blocks on a real KNOWN verdict,
// not on malformed data.
export function noveltyGate(row) {
  const check = isObj(row?.last_novelty_check) ? row.last_novelty_check : null;
  if (!check || !NOVELTY_VERDICTS.includes(check.verdict)) {
    return { state: "pending", verdict: null, check: null, reason: "no novelty check on record" };
  }
  if (check.verdict === "KNOWN") {
    return { state: "blocked", verdict: "KNOWN", check, reason: "novelty check verdict KNOWN — the claimed result is already in the published literature; final-check dispatch stands down until a newer novelty check supersedes this verdict" };
  }
  return { state: "clear", verdict: check.verdict, check, reason: `novelty check verdict ${check.verdict}` };
}

const BLOCK_TEXT_FIELDS = ["title", "data", "method", "outputs", "limitations"];

// Validate + pick the schema-v2 fields a board_fields section may
// set. Partial updates are the point (field-scoped, like the stamp
// allowlist); an explicit null clears the field. Unknown keys are
// refused whole — a typo'd field name must fail loudly, not be
// silently dropped onto the record.
export function validateSchemaV2Fields(fields) {
  const bad = (error, message) => ({ ok: false, error, message });
  if (!isObj(fields)) return bad("invalid_fields", "fields must be an object");
  const keys = Object.keys(fields);
  if (keys.length === 0) return bad("invalid_fields", "fields must name at least one schema-v2 field");
  for (const k of keys) {
    if (!SCHEMA_V2_FIELD_NAMES.includes(k)) {
      return bad("invalid_fields", `unknown schema-v2 field "${k}" — allowed: ${SCHEMA_V2_FIELD_NAMES.join(", ")} (last_novelty_check is written only through board_novelty)`);
    }
  }
  const picked = {};
  for (const k of ["significance_if_true", "limitations", "decisive_external_test"]) {
    if (fields[k] === undefined) continue;
    if (fields[k] === null) { picked[k] = null; continue; }
    if (!isText(fields[k], 4000)) return bad("invalid_fields", `${k} must be a non-empty string of at most 4000 chars (or null to clear)`);
    picked[k] = fields[k];
  }
  if (fields.stage !== undefined) {
    if (fields.stage === null) picked.stage = null;
    else if (!SCHEMA_V2_STAGES.includes(fields.stage)) return bad("invalid_fields", `stage must be exactly one of ${SCHEMA_V2_STAGES.join(" / ")} (or null to clear)`);
    else picked.stage = fields.stage;
  }
  if (fields.evidence_blocks !== undefined) {
    if (fields.evidence_blocks === null) picked.evidence_blocks = null;
    else {
      if (!Array.isArray(fields.evidence_blocks) || fields.evidence_blocks.length > 50) {
        return bad("invalid_fields", "evidence_blocks must be an array of at most 50 blocks (or null to clear)");
      }
      const blocks = [];
      for (const b of fields.evidence_blocks) {
        if (!isObj(b)) return bad("invalid_fields", "each evidence block must be an object");
        for (const k of Object.keys(b)) {
          if (!BLOCK_TEXT_FIELDS.includes(k)) return bad("invalid_fields", `unknown evidence block field "${k}" — allowed: ${BLOCK_TEXT_FIELDS.join(", ")}`);
        }
        const block = {};
        let any = false;
        for (const k of BLOCK_TEXT_FIELDS) {
          if (b[k] === undefined) continue;
          if (!isText(b[k], 4000)) return bad("invalid_fields", `evidence block ${k} must be a non-empty string of at most 4000 chars`);
          block[k] = b[k]; any = true;
        }
        if (!any) return bad("invalid_fields", "each evidence block must carry at least one of title / data / method / outputs / limitations");
        blocks.push(block);
      }
      picked.evidence_blocks = blocks;
    }
  }
  return { ok: true, fields: picked };
}
