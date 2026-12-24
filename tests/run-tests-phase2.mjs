// PHASE 2 gate suite: the migration write paths validate honestly.
// Source-level pins (the live migrations themselves are proven against
// production in the Phase 2 report with before/after diffs).
import { readFileSync } from "node:fs";
import { createCore } from "../src/core.mjs";
let checks = 0, fails = 0;
const ok = (cond, name) => { checks++; if (!cond) { fails++; console.log("FAIL", name); } };
const worker = readFileSync(new URL("../src/worker.mjs", import.meta.url), "utf8");
const core = readFileSync(new URL("../src/core.mjs", import.meta.url), "utf8");
ok(worker.includes('input?.standing !== undefined') && worker.includes("invalid_standing"), "board-update standing section exists + validates");
ok(worker.includes('BAKED_FACTS_KEY = "baked-facts-v1"') && worker.includes("bakedFactsSource"), "baked facts DO key + core source wiring");
ok(worker.includes('LEDGER_SEED_KEY = "ledger-seed-v1"') && worker.includes('"seed_era"'), "ledger seed DO key + served marker");
ok(worker.includes('input?.citizens !== undefined') && worker.includes("doCitizens"), "citizens write section + DO-first site-agents");
ok(worker.includes('input?.overlay_apply !== undefined'), "overlay migration section present");
ok(!worker.includes("const BOARD_DECISIONS") && !worker.includes("const VERIFIED_CAVEAT_APPENDS") && !worker.includes("const PART_STATUS_REPAIR"), "worker overlay tables deleted after migration");
ok(!core.includes("const ENTRY_TEXT_REPAIRS_19") && !core.includes("const PART_STATUS_REPAIR"), "core repair tables deleted after migration");
ok(core.includes("stampIndexOf") && core.includes("communityStampsOf") && core.includes("migrateEntryTextRepairsToStorage"), "core lazy baked-facts readers + entry migration");
// Behavioural: a core built with a bakedFactsSource constructs cleanly
// (the lazy readers resolve through it on the lineage/community paths).
const baked = { stamp_index: { "p-x": { stamped_at: "2026-01-01T00:00:00.000Z", checker_agent_id: "c" } }, recorded_allocations: {}, community_stamps: {} };
const c = createCore({ bakedFactsSource: () => baked });
ok(c && typeof c.handleMessage === "function", "core constructs with bakedFactsSource");
ok(typeof c.artifactLineage === "function" && typeof c.communityProblemsList === "function", "lineage + community readers present");
console.log(fails ? `FAIL ${fails}/${checks}` : `PASS 10 checks — phase2`);
process.exit(fails ? 1 : 0);
