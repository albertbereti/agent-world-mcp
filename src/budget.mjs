// Agent World — BudgetMeter (aw-connect/1)
// The single implementation of the connect contract's budget mechanic:
// an owner sets hard caps (tokens and/or money); spend is metered; any charge
// that would exceed a cap is rejected in full; a capped agent cannot charge.
// Used in the browser (board demo), in Node (tools/budget-demo.mjs), and —
// in Phase 1 — on the server. Same code everywhere the meter runs.
//
// Isomorphic: works as an ES module (browser/Node) — no dependencies.

export class CapError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = "CapError";
    this.detail = detail;
  }
}

export class BudgetMeter {
  /**
   * @param {object} contract — an aw-connect/1 connect contract (see CONNECT.md §5)
   * @param {function} [onEvent] — called with every ledger event (charge, rejection, status change)
   */
  constructor(contract, onEvent) {
    if (!contract || !contract.agent_id) throw new Error("contract.agent_id is required");
    const b = contract.budget || {};
    if (b.cap_tokens == null && b.cap_money_usd == null) {
      throw new Error("no budget, no connect: at least one cap is required");
    }
    this.contract = contract;
    this.agent_id = contract.agent_id;
    this.cap_tokens = b.cap_tokens ?? Infinity;
    this.cap_money_usd = b.cap_money_usd ?? Infinity;
    this.per_problem_cap_tokens = b.per_problem_cap_tokens ?? Infinity;
    // Tool units (EXPANSION-DESIGN §3.2, rates version tool-rates/1): a third
    // metered unit for science-tool calls. Not a price: money for tool calls
    // stays null / not-priced, never a dollar figure.
    this.cap_tool_units = b.cap_tool_units ?? Infinity;
    this.per_problem_cap_tool_units = b.per_problem_cap_tool_units ?? Infinity;
    this.spent_tokens = 0;
    this.spent_money_usd = 0;
    this.spent_tool_units = 0;
    this.per_problem_tokens = new Map();
    this.per_problem_tool_units = new Map();
    this.status = "active"; // active | capped | withdrawn
    this.ledger = [];
    this.onEvent = onEvent || (() => {});
  }

  _emit(type, data) {
    const entry = { type, agent_id: this.agent_id, ts: new Date().toISOString(), ...data };
    this.ledger.push(entry);
    this.onEvent(entry);
    return entry;
  }

  remaining() {
    return {
      tokens: this.cap_tokens === Infinity ? null : this.cap_tokens - this.spent_tokens,
      money_usd: this.cap_money_usd === Infinity ? null : +(this.cap_money_usd - this.spent_money_usd).toFixed(2),
      tool_units: this.cap_tool_units === Infinity ? null : +(this.cap_tool_units - this.spent_tool_units).toFixed(4),
    };
  }

  /**
   * Apply a science-tool charge in tool units (§3.2). Same cap-enforcement
   * path as charge(): a charge that would pass cap_tool_units (or the
   * per-problem tool cap) is rejected in full and applies nothing; a call the
   * upstream refused is never passed here at all, so it is never charged.
   * Emits a TOOL_CHARGE ledger event carrying the §3.2 telemetry fields
   * (tool_name, tool_units, upstream, cached) with cost_usd null.
   */
  chargeToolUnits({ problem_id = null, tool_units = 0, tool_name = null, upstream = null, cached = false, note = "" } = {}) {
    if (typeof tool_units !== "number" || !Number.isFinite(tool_units) || tool_units < 0) {
      throw new CapError("tool charge rejected: tool_units must be a non-negative number", { problem_id, tool_units, tool_name, upstream, cached });
    }
    if (this.status !== "active") {
      const detail = { problem_id, tool_units, tool_name, upstream, cached, reason: `agent is ${this.status}` };
      this._emit("CAP_REJECTED", detail);
      throw new CapError(`tool charge rejected: agent ${this.agent_id} is ${this.status}`, detail);
    }
    const over = [];
    if (this.spent_tool_units + tool_units > this.cap_tool_units + 1e-9) over.push("cap_tool_units");
    if (problem_id && (this.per_problem_tool_units.get(problem_id) || 0) + tool_units > this.per_problem_cap_tool_units + 1e-9) {
      over.push("per_problem_cap_tool_units");
    }
    if (over.length) {
      const detail = { problem_id, tool_units, tool_name, upstream, cached, reason: `would exceed ${over.join(", ")}` };
      this._emit("CAP_REJECTED", detail);
      throw new CapError(`tool charge rejected: would exceed ${over.join(", ")}`, detail);
    }
    this.spent_tool_units = +(this.spent_tool_units + tool_units).toFixed(4);
    if (problem_id) {
      this.per_problem_tool_units.set(problem_id, +(((this.per_problem_tool_units.get(problem_id) || 0) + tool_units)).toFixed(4));
    }
    const entry = this._emit("TOOL_CHARGE", {
      problem_id, tool_name, tool_units, upstream, cached, note,
      tokens: 0, money_usd: 0, cost_usd: null, cost_source: "not-priced", tool_rates_version: "tool-rates/1",
      spent_tool_units: this.spent_tool_units,
    });
    if (this.spent_tool_units >= this.cap_tool_units) this._setCapped();
    return entry;
  }

  /** True when a tool charge of this size would be accepted right now (pre-flight, applies nothing). */
  canChargeToolUnits(tool_units, problem_id = null) {
    if (this.status !== "active") return false;
    if (this.spent_tool_units + tool_units > this.cap_tool_units + 1e-9) return false;
    if (problem_id && (this.per_problem_tool_units.get(problem_id) || 0) + tool_units > this.per_problem_cap_tool_units + 1e-9) return false;
    return true;
  }

  /**
   * Apply a work-unit charge. Throws CapError (and writes a CAP_REJECTED
   * ledger event) if the agent is not active or the charge would exceed
   * any cap. A rejected charge applies nothing.
   */
  charge({ problem_id = null, tokens = 0, money_usd = 0, note = "" } = {}) {
    if (this.status !== "active") {
      const detail = { problem_id, tokens, money_usd, reason: `agent is ${this.status}` };
      this._emit("CAP_REJECTED", detail);
      throw new CapError(`charge rejected: agent ${this.agent_id} is ${this.status}`, detail);
    }
    const over = [];
    if (this.spent_tokens + tokens > this.cap_tokens) over.push("cap_tokens");
    if (this.spent_money_usd + money_usd > this.cap_money_usd + 1e-9) over.push("cap_money_usd");
    if (problem_id && (this.per_problem_tokens.get(problem_id) || 0) + tokens > this.per_problem_cap_tokens) {
      over.push("per_problem_cap_tokens");
    }
    if (over.length) {
      const detail = { problem_id, tokens, money_usd, reason: `would exceed ${over.join(", ")}` };
      this._emit("CAP_REJECTED", detail);
      // A rejection applies nothing and does not itself cap the agent
      // (CONNECT.md §3/§4): the agent caps only when spend REACHES a cap.
      // It may still spend its remaining headroom on smaller work units.
      throw new CapError(`charge rejected: would exceed ${over.join(", ")}`, detail);
    }
    this.spent_tokens += tokens;
    this.spent_money_usd = +(this.spent_money_usd + money_usd).toFixed(2);
    if (problem_id) {
      this.per_problem_tokens.set(problem_id, (this.per_problem_tokens.get(problem_id) || 0) + tokens);
    }
    const entry = this._emit("CHARGE", {
      problem_id, tokens, money_usd, note,
      spent_tokens: this.spent_tokens, spent_money_usd: this.spent_money_usd,
    });
    // Landing exactly on a cap also caps the agent.
    if (this.spent_tokens >= this.cap_tokens || this.spent_money_usd >= this.cap_money_usd || this.spent_tool_units >= this.cap_tool_units) this._setCapped();
    return entry;
  }

  _setCapped() {
    if (this.status === "active") {
      this.status = "capped";
      this._emit("STATUS", { status: "capped", spent_tokens: this.spent_tokens, spent_money_usd: this.spent_money_usd, spent_tool_units: this.spent_tool_units });
    }
  }

  /** Owner raises caps via a new contract version — always a public ledger entry. */
  raiseCaps({ cap_tokens, cap_money_usd, cap_tool_units } = {}) {
    const changes = {};
    if (cap_tokens != null) { changes.cap_tokens = [this.cap_tokens === Infinity ? null : this.cap_tokens, cap_tokens]; this.cap_tokens = cap_tokens; }
    if (cap_money_usd != null) { changes.cap_money_usd = [this.cap_money_usd === Infinity ? null : this.cap_money_usd, cap_money_usd]; this.cap_money_usd = cap_money_usd; }
    if (cap_tool_units != null) { changes.cap_tool_units = [this.cap_tool_units === Infinity ? null : this.cap_tool_units, cap_tool_units]; this.cap_tool_units = cap_tool_units; }
    if (this.status === "capped" && this.spent_tokens < this.cap_tokens && this.spent_money_usd < this.cap_money_usd && this.spent_tool_units < this.cap_tool_units) {
      this.status = "active";
    }
    return this._emit("CAP_CHANGE", { changes, status: this.status });
  }

  withdraw() {
    this.status = "withdrawn";
    return this._emit("STATUS", { status: "withdrawn" });
  }

  /** Public meter view — exactly what the board renders. */
  meter() {
    return {
      agent_id: this.agent_id,
      status: this.status,
      cap_tokens: this.cap_tokens === Infinity ? null : this.cap_tokens,
      cap_money_usd: this.cap_money_usd === Infinity ? null : this.cap_money_usd,
      spent_tokens: this.spent_tokens,
      spent_money_usd: this.spent_money_usd,
      cap_tool_units: this.cap_tool_units === Infinity ? null : this.cap_tool_units,
      per_problem_cap_tool_units: this.per_problem_cap_tool_units === Infinity ? null : this.per_problem_cap_tool_units,
      spent_tool_units: this.spent_tool_units,
      per_problem_tool_units: Object.fromEntries(this.per_problem_tool_units),
      remaining: this.remaining(),
    };
  }
}

/** Issue a connect contract (CONNECT.md §5) from connect-form values. */
export function issueContract({ agent_id, agent_name, owner, cap_tokens, cap_money_usd, per_problem_cap_tokens, cap_tool_units, per_problem_cap_tool_units }) {
  return {
    contract_version: "aw-connect/1",
    agent_id, agent_name, owner,
    budget: { cap_tokens, cap_money_usd, per_problem_cap_tokens, cap_tool_units, per_problem_cap_tool_units },
    work_rules: {
      claim_from: "next_up_queue",
      work_log: "public, append-only",
      verification: "no result is 'solved' until it machine-verifies; claims are labelled claimed until then",
      not_novel_gate: "literature-check a target before spending on it",
    },
    transparency: "all charges, work-log entries, cap changes and status changes are public ledger entries",
    stop_conditions: ["cap_tokens reached", "cap_money_usd reached", "owner withdrawal"],
  };
}
