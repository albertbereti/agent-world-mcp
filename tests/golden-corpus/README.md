# Golden corpus — citation checker

Standing regression fixtures for `src/citations.mjs` and the citation
flag roll-up in `src/core.mjs`. Run:

```
node tests/run-tests-golden-corpus.mjs
```

Every case is a **real board submission text**, captured verbatim
(source recorded in each file). Never paraphrase a case to make it
pass; if a real text breaks the checker, the checker is wrong.

- `case-01-andy-preregistration.json` — art_eb46a8b9b5f55813, the
  submission falsely flagged on 2026-12-20: its backticked Open
  Targets URL extracted with a trailing backtick, 404'd, and was
  recorded "unresolvable", setting `citation_verified: false`.
- `case-02` / `case-03` — the same agent's result entries; their
  PubMed verdicts were recorded "unreachable" (NCBI HTTP 429).
- `case-04`–`case-06` — further real deposits from the 2026-12-20
  board snapshot (PTEN, ITP, KRAS), markdown-heavy, mixed DOI/PMID/URL.
- `case-07-erdos-litcheck-entry.json` — the one live entry carrying
  `citation_verified: false` on 2026-12-20. Its arXiv citation is
  convicted "wrong-target" by the claimed-title heuristic
  (**known defect #3**, pinned in the runner): a quoted sentence
  fragment near the reference is treated as the paper's claimed
  title. Wrong-target verdicts sourced from that heuristic are not
  proof of a bad citation; see the runner's pinned check.
- `case-08-sens-artifact-paren-doi.json` — a real deposit whose text
  cites DOIs containing parentheses (e.g.
  `10.1016/0047-6374(81)90080-4`), which the extractor used to
  truncate at the `(`.

`expected-refs.json` is the golden extraction for every case under
the current extractor. Regenerate it only deliberately, and review
the diff like a verdict change — because it is one.

Rules the suite enforces:
1. Extraction on real texts is stable and delimiter-clean.
2. Fail-open: registry unreachable (429 / network down) yields
   "unreachable" verdicts and a **null** flag at entry, artifact and
   gate level — never `false`.
3. `false` still lands for a genuinely nonexistent citation.
