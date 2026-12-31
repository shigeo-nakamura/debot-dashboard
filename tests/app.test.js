const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const source = `${fs.readFileSync(`${__dirname}/../web/app.js`, "utf8")}
globalThis.__test = { isStale, renderRiskHistory, isAccumulatorStatus, isTargetUnhealthy, accumulatorViewModel, isHanBridgeStatus, hanBridgeViewModel, isHanBridgeHalted, bullHolderViewModel, renderBullHolderStatus, holderMoney, updateFleetSummary, snapshotToPoint, renderHolderSummary, holderLastTradeText, holderSigned, isBookStatus, isBookHalted, bookViewModel, hanBridgeScheduleViewModel, snapshotEquityValue, formatPnl, formatUsdc, usdCurrency, formatHype, bucketOf, isBlindedBucket, bucketAggregateStats, BUCKET_LABELS, BUCKET_BENCHMARKS, BUCKET_ORDER, updateHistoryCache, baselineEquityAt, keyForTarget, benchmarkEquityValue, pairedSeries, updateBenchmarkCache, benchmarkByKey, historyByKey, formatSignedUsdc, maxDrawdownPct, calmarRatio, renderHolderBenchmark, snapshotToBenchmarkPoint, renderSubsidyPanel, subsidyCostFallback, costPerUnit, subsidyAggregateStats, renderGatePanel, gateHealthText, formatCadence, entryBlockingHalts, blindAlphaCandidate, alphaAggregateStats, gateDeadlineText, renderRiskPanel, renderAccumulatorDCA, renderAccumulatorStatus, isHedgeHolderStatus, isHedgeHolderHalted, isHedgeHolderFeedBlind, hedgeHolderViewModel, renderHedgeHolderStatus, isHolderAgentRed, holderTime, isArcusVolStatus, isArcusVolHalted, isArcusVolDegraded, isArcusVolKeyRed, arcusVolHaltLabel, arcusVolViewModel, renderArcusVolStatus, isArcusVolTarget, arcusPanelModel, arcusPanelHtml, isLLPMonitorStatus, isLLPMonitorDegraded, llpMonitorFeedErrors, llpMonitorViewModel, llpWeeklyHtml, renderLLPMonitorStatus, llpPnlSeries, llpPnlChartSvg, fleetEquityModel, targetEquityParts, fleetEquityTitle, aavePanelModel, aavePanelHtml, aaveHfTone, aavePlanModel, aavePlanHtml };`;
const fleetFields = new Map();
const fleet = { querySelector(selector) {
  if (!fleetFields.has(selector)) fleetFields.set(selector, { textContent: "", closest() { return null; }, classList: { toggle() {}, add() {}, remove() {} } });
  return fleetFields.get(selector);
} };
const context = {
  document: { getElementById: (id) => id === "fleet-summary" ? fleet : null },
  fetch: () => new Promise(() => {}),
  setInterval: () => 0,
};

test("fleet includes holder halt and kill switch without counting simulated capital", () => {
  context.__test.updateFleetSummary([
    { service_status: "active", status: { pnl_total: 100, pnl_today: 5, position_count: 2 } },
    { service_status: "active", kill_switch_active: true, status: { pnl_total: 9000, pnl_today: 1000, position_count: 4, bull_holder: { halted: true } } },
  ]);
  const value = (name) => fleetFields.get(`[data-field="${name}"]`).textContent;
  assert.equal(value("fleet-halts"), "1");
  assert.equal(value("fleet-kill-switches"), "1");
  assert.equal(value("fleet-positions-total"), "1");
});

test("bull holder uses daily close, distinguishes unknown peaks and pending ADD", () => {
  const fixture = JSON.parse(fs.readFileSync(`${__dirname}/fixtures/bull-holder-status.json`, "utf8"));
  const model = context.__test.bullHolderViewModel({ ...fixture, pending: { ARM: false, ADD: true }, pending_add: 2 });
  assert.equal(model.legs[0].drop, 100 * (1 - 80000 / 100000));
  assert.equal(model.legs[1].drop, null);
  assert.equal(model.pending, "ADD × 2");
  assert.equal(model.total, "—");
  assert.equal(context.__test.holderMoney(0), "0.0 USDC");
  for (const missing of [null, undefined, "", " ", false]) {
    assert.equal(context.__test.holderMoney(missing), "—");
  }
  assert.equal(context.__test.bullHolderViewModel({ total_equity_usdc: null, legs: {} }).total, "—");
  assert.equal(context.__test.holderMoney(1301.004651), "1,301.0 USDC");
});

test("bull holder legs report cost, value and PnL, and the ladder's progress in money", () => {
  // Quantities alone do not answer "what did this cost and what is it
  // worth now" — the question the card exists for (bot-strategy#1054).
  const model = context.__test.bullHolderViewModel({
    mode: "On",
    tranches_done: 2,
    tranches_remaining: 3,
    tranche_spot_usd: 90,
    tranche_perp_usd: 45,
    hyperliquid: { holdings: [{ symbol: "UBTC", price_usdc: 90000 }] },
    lighter: { holdings: [{ symbol: "BTC", price_usdc: 89000 }] },
    legs: {
      BTC: { spot_size: 0.01, spot_cost_usd: 800, perp_size: 0.005, perp_cost_usd: 400 },
    },
  });
  const leg = model.legs[0];
  // HL holds the wrapped token (UBTC), Lighter the bare symbol.
  assert.equal(leg.spot.mark, 90000);
  assert.equal(leg.perp.mark, 89000);
  assert.equal(leg.spot.value, 900);
  assert.equal(leg.spot.cost, 800);
  assert.equal(leg.spot.avg, 80000);
  assert.equal(leg.spot.pnl, 100);
  assert.equal(Math.round(leg.spot.pnlPct * 100) / 100, 12.5);
  assert.equal(leg.perp.value, 445);
  assert.equal(leg.perp.pnl, 45);
  // Deployed is what the legs cost; the plan is the tranche size times
  // every tranche of the cycle, times the legs.
  assert.equal(model.deployed.cost, 1200);
  assert.equal(model.deployed.planned, (90 + 45) * 5 * 1);
  assert.equal(Math.round(model.deployed.pct), 178);
  // The plan covers every configured symbol, not just the ones that have
  // filled — otherwise a symbol still waiting for its first tranche
  // inflates the percentage.
  const twoSymbols = context.__test.bullHolderViewModel({
    configured_symbols: ["BTC", "ETH"],
    tranches_done: 2,
    tranches_remaining: 3,
    tranche_spot_usd: 90,
    tranche_perp_usd: 45,
    legs: { BTC: { spot_size: 0.01, spot_cost_usd: 800, perp_size: 0.005, perp_cost_usd: 400 } },
  });
  assert.equal(twoSymbols.deployed.planned, (90 + 45) * 5 * 2);
  assert.equal(Math.round(twoSymbols.deployed.pct), 89);

  // A leg the venue cannot price reports no value and no PnL rather than
  // a number derived from a stale mark.
  const unpriced = context.__test.bullHolderViewModel({
    legs: { BTC: { spot_size: 1, spot_cost_usd: 100, perp_size: 0 } },
  });
  assert.equal(unpriced.legs[0].spot.value, null);
  assert.equal(unpriced.legs[0].spot.pnl, null);
  assert.equal(unpriced.legs[0].perp, null, "a leg with no size has no money row");

  // The bot's own "this basis no longer describes what is held" flag wins
  // over any arithmetic.
  const unknownBasis = context.__test.bullHolderViewModel({
    hyperliquid: { holdings: [{ symbol: "UBTC", price_usdc: 90000 }] },
    legs: { BTC: { spot_size: 0.01, spot_cost_usd: 800, cost_basis_unknown: true, perp_size: 0 } },
  });
  assert.equal(unknownBasis.legs[0].spot.cost, null);
  assert.equal(unknownBasis.legs[0].spot.pnl, null);
  assert.equal(unknownBasis.legs[0].spot.value, 900);

  assert.equal(context.__test.bullHolderViewModel({ legs: {} }).deployed, null);
});

test("bull holder API-wallet expiry: date and days from the producer, tone by proximity, unknown-while-live is red", () => {
  const now = Date.parse("2026-09-25T00:00:00Z");
  const day = 86_400_000;
  const at = (days, extra = {}) => context.__test.bullHolderViewModel(
    { legs: {}, dry_run: false, hl_agent_name: "bull-holder", hl_agent_valid_until: (now + days * day) / 1000, hl_agent_as_of: now / 1000, ...extra },
    now,
  ).agent;
  // Far out: plain text, no tone.
  const far = at(177);
  assert.equal(far.tone, "");
  assert.equal(far.text, "expires 2027-03-21 (177 d) · bull-holder");
  // Boundaries: 30 d is not amber, 29.9 d is; 7 d is not red, 6.9 d is.
  assert.equal(at(30).tone, "");
  assert.equal(at(29.9).tone, "holder-amber");
  assert.equal(at(7).tone, "holder-amber");
  assert.equal(at(6.9).tone, "holder-red");
  assert.match(at(6.9).text, /\(6 d\)/);
  // Past: red and says so.
  assert.equal(at(-1).tone, "holder-red");
  assert.match(at(-1).text, /^EXPIRED 2026-09-24/);
  // Unknown while live is a problem; unknown in DRY_RUN is expected.
  const liveUnknown = context.__test.bullHolderViewModel({ legs: {}, dry_run: false, hl_agent_valid_until: null }, now).agent;
  assert.equal(liveUnknown.tone, "holder-red");
  assert.equal(liveUnknown.known, false);
  const dryUnknown = context.__test.bullHolderViewModel({ legs: {}, dry_run: true, hl_agent_valid_until: null }, now).agent;
  assert.equal(dryUnknown.tone, "");
  assert.equal(dryUnknown.text, "Not checked (DRY_RUN)");
  // A wrong-type value (the producer serialises numbers; a string date
  // would be a bug) is unknown, not NaN days.
  assert.equal(context.__test.bullHolderViewModel({ legs: {}, dry_run: false, hl_agent_valid_until: "2027-03-21" }, now).agent.known, false);
  // An implausible epoch (nanoseconds, MaxInt64) is unknown too — it must
  // never reach toISOString(), which throws and would stop the render loop
  // for every later card (Codex, PR #61). Same for the check time.
  for (const bad of [1.8e18, 9223372036854775807, -5, 0]) {
    const agent = context.__test.bullHolderViewModel({ legs: {}, dry_run: false, hl_agent_valid_until: bad }, now).agent;
    assert.equal(agent.known, false, `valid_until=${bad}`);
    assert.equal(agent.tone, "holder-red", `valid_until=${bad} while live is a problem`);
    assert.equal(context.__test.holderTime(bad), "—", `as_of=${bad}`);
  }
  assert.match(context.__test.holderTime(1790000000), /2026/);
  // The outer-card predicate follows the same tone.
  assert.equal(context.__test.isHolderAgentRed({ hl_agent_valid_until: null }, false), true);
  assert.equal(context.__test.isHolderAgentRed({ hl_agent_valid_until: null }, true), false);
  // isHolderAgentRed reads the wall clock, so "far out" is measured from it
  // (a date fixed in the test turned red once real time caught up).
  assert.equal(context.__test.isHolderAgentRed({ hl_agent_valid_until: (Date.now() + 100 * day) / 1000 }, false), false);
  assert.equal(context.__test.isHolderAgentRed({ dry_run: false, hl_agent_valid_until: 1.8e18 }), true, "reads dry_run from the object when the caller passes none");
});

test("bull holder render is read-only and separates simulation from actual holdings", () => {
  const node = () => ({ children: [], textContent: "", appendChild(n) { this.children.push(n); }, replaceChildren() { this.children = []; }, setAttribute() {} });
  const tags = [];
  context.document.createElement = (tag) => { tags.push(tag); return node(); };
  const root = node();
  const fixture = JSON.parse(fs.readFileSync(`${__dirname}/fixtures/bull-holder-status.json`, "utf8"));
  fixture.hyperliquid = { equity_usdc: 100, usdc: 100, observed_at: 1788600000, holdings: [] };
  fixture.lighter = { error: "Unavailable" };
  fixture.total_equity_usdc = null;
  fixture.investment = { config_fp: "4c67969bf10a", equity_usd: 1000, spot_fraction: 0.9, perp_fraction: 0.45 };
  fixture.unrealized_pnl_usdc = -12;
  context.__test.renderBullHolderStatus(root, fixture, true);
  const text = (n) => n.textContent + " " + n.children.map(text).join(" ");
  assert.match(text(root), /Strategy holdings · simulated/);
  // DRY_RUN render: the wallet row says the check is skipped, no warning.
  assert.match(text(root), /HL API wallet\s+Not checked \(DRY_RUN\)/);
  assert.doesNotMatch(text(root), /No API-wallet expiry is known/);
  assert.match(text(root), /Actual account assets/);
  assert.match(text(root), /20.00%/);
  assert.match(text(root), /Unavailable/);
  assert.match(text(root), /Combined monitored equity\s+—/);
  assert.match(text(root), /Configured capital \(USD\)\s+1,000/);
  assert.match(text(root), /Hyperliquid spot allocation \(USD\)\s+900/);
  assert.match(text(root), /Lighter perp notional target \(USD\)\s+450/);
  assert.match(text(root), /Combined unrealized PnL · estimate\s+-12.0 USDC/);
  assert.equal(tags.includes("button"), false);
  context.__test.renderBullHolderStatus(root, { pending: null, kill_switch: false }, false);
  assert.match(text(root), /Configured capital \(USD\)\s+—/);
  assert.match(text(root), /Combined unrealized PnL · estimate\s+—/);
  assert.match(text(root), /KILL_SWITCH\s+Unknown · monitoring unavailable/);
  for (const known of [{ pending: { KILL_SWITCH: false } }, { mode: "Off", kill_switch: false }]) {
    context.__test.renderBullHolderStatus(root, known, true);
    assert.match(text(root), /KILL_SWITCH\s+Not engaged/);
  }
  context.__test.renderBullHolderStatus(root, { pending: { KILL_SWITCH: true } }, true);
  assert.match(text(root), /KILL_SWITCH\s+Engaged/);
  // Live render with the producer's date: the value carries the tone
  // class the stylesheet colours, and the renewal note follows.
  const classes = [];
  context.document.createElement = (tag) => { const n = node(); tags.push(tag); Object.defineProperty(n, "className", { set(v) { classes.push(v); }, get() { return ""; } }); return n; };
  context.__test.renderBullHolderStatus(root, { mode: "On", legs: {}, hl_agent_name: "bull-holder", hl_agent_valid_until: Math.floor(Date.now() / 1000) + 10 * 86_400, hl_agent_as_of: Math.floor(Date.now() / 1000) }, false);
  assert.match(text(root), /HL API wallet\s+expires \d{4}-\d{2}-\d{2} \((9|10) d\) · bull-holder/);
  assert.match(text(root), /The bot cannot renew this wallet/);
  assert.equal(classes.includes("holder-amber"), true);
  // A bad check time renders "—" rather than throwing mid-render.
  context.__test.renderBullHolderStatus(root, { mode: "On", legs: {}, hl_agent_name: "bull-holder", hl_agent_valid_until: Math.floor(Date.now() / 1000) + 10 * 86_400, hl_agent_as_of: 9223372036854775807 }, false);
  assert.match(text(root), /Checked —\./);
  // Live with nothing published: red row plus the warning paragraph.
  context.__test.renderBullHolderStatus(root, { mode: "On", legs: {} }, false);
  assert.match(text(root), /HL API wallet\s+Unknown · agent not found on the master/);
  assert.match(text(root), /No API-wallet expiry is known while live/);
  assert.equal(classes.includes("holder-red"), true);
  context.document.createElement = (tag) => { tags.push(tag); return node(); };
  assert.equal(context.__test.isTargetUnhealthy({ service_status: "active", status: { bull_holder: fixture } }), true);
  fixture.lighter = {};
  fixture.halted = true;
  assert.equal(context.__test.isTargetUnhealthy({ service_status: "active", status: { bull_holder: fixture } }), true);
});
vm.runInNewContext(source, context);

const accumulatorFixture = JSON.parse(
  fs.readFileSync(
    `${__dirname}/fixtures/hype-accumulator-status-v1.json`,
    "utf8",
  ),
);

const hanBridgeFixture = JSON.parse(
  fs.readFileSync(`${__dirname}/fixtures/han-bridge-status-v1.json`, "utf8"),
);

const hanBridgeV2Fixture = JSON.parse(
  fs.readFileSync(`${__dirname}/fixtures/han-bridge-status-v2.json`, "utf8"),
);

const bookFixture = JSON.parse(
  fs.readFileSync(`${__dirname}/fixtures/book-runtime-status-v1.json`, "utf8"),
);

const makeCard = () => {
  const container = { hidden: true };
  const strip = { innerHTML: "" };
  return {
    container,
    strip,
    card: {
      querySelector: (selector) =>
        selector === '[data-field="risk-history"]' ? container : strip,
    },
  };
};

test("halt history excludes capital rebaseline audit events", () => {
  const now = Math.floor(Date.now() / 1000);
  const view = makeCard();

  const rendered = context.__test.renderRiskHistory(view.card, [
    {
      ts: now - 60,
      kind: "session_dd",
      event_type: "capital_rebaseline",
      reason: "deposit",
    },
    {
      ts: now - 30,
      kind: "session_dd",
      event_type: "activated",
      reason: "session_dd_50bps_lev10.0",
    },
    {
      ts: now - 10,
      kind: "session_dd",
      event_type: "ack",
    },
  ]);

  assert.equal(rendered, true);
  assert.equal(view.container.hidden, false);
  assert.equal((view.strip.innerHTML.match(/risk-history-dot/g) || []).length, 2);
  assert.doesNotMatch(view.strip.innerHTML, /capital_rebaseline/);
  assert.match(view.strip.innerHTML, /event-activated/);
  assert.match(view.strip.innerHTML, /event-ack/);
});

test("halt history stays hidden when only non-halt audit events exist", () => {
  const view = makeCard();

  const rendered = context.__test.renderRiskHistory(view.card, [
    {
      ts: Math.floor(Date.now() / 1000),
      kind: "session_dd",
      event_type: "capital_rebaseline",
      reason: "withdrawal",
    },
  ]);

  assert.equal(rendered, false);
  assert.equal(view.container.hidden, true);
  assert.equal(view.strip.innerHTML, "");
});

test("producer fixture reports balances, activity age, and cadence", () => {
  const accumulator = accumulatorFixture.accumulator;
  const model = context.__test.accumulatorViewModel(
    accumulator,
    Date.parse(accumulator.balance_observed_at),
  );

  assert.equal(accumulatorFixture.schema_version, 1);
  assert.equal(accumulatorFixture.dry_run, true);
  assert.equal(context.__test.isAccumulatorStatus({ accumulator }), true);
  assert.equal(context.__test.isAccumulatorStatus({ pnl_total: 100 }), false);
  assert.equal(model.total, "125.0 USDC");
  assert.equal(model.usdc, "25.0 USDC");
  assert.equal(model.hype, "2.5 HYPE");
  assert.equal(model.mark, "40.0 USDC");
  assert.match(model.lastTrade, /24h ago$/);
  assert.equal(model.cadence, "Mon/Wed/Fri at 12:00 UTC");
  assert.match(model.observed, /0s ago$/);
});

test("accumulator view model derives unrealized PnL from operations.spent_usdc", () => {
  const accumulator = accumulatorFixture.accumulator;
  const nowMs = Date.parse(accumulator.balance_observed_at);

  const withoutOperations = context.__test.accumulatorViewModel(
    accumulator,
    nowMs,
  );
  assert.equal(withoutOperations.unrealizedPnl, null);

  // hype_balance (2.5) * hype_price_usdc (40.0) = 100.0 mark value;
  // spent 80.0 to acquire it => +20.0 unrealized.
  const gaining = context.__test.accumulatorViewModel(accumulator, nowMs, {
    spent_usdc: 80.0,
  });
  assert.equal(gaining.unrealizedPnlUsdc, 20.0);
  assert.equal(gaining.unrealizedPnl, "+20.0");

  // Spent more than the current mark value => unrealized loss.
  const losing = context.__test.accumulatorViewModel(accumulator, nowMs, {
    spent_usdc: 150.0,
  });
  assert.equal(losing.unrealizedPnlUsdc, -50.0);
});

test("fleet health counts a fresh degraded accumulator once", () => {
  assert.equal(
    context.__test.isTargetUnhealthy({
      service_status: "active",
      status: { accumulator: { healthy: false } },
    }),
    true,
  );
  assert.equal(
    context.__test.isTargetUnhealthy({
      service_status: "active",
      status: { accumulator: { healthy: true } },
    }),
    false,
  );
  assert.equal(
    context.__test.isTargetUnhealthy({
      service_status: "stale",
      status: { accumulator: { healthy: false } },
    }),
    true,
  );
});

test("han_bridge fixture reports pair and a no-signal today (day_entered without a position)", () => {
  const hanBridge = hanBridgeFixture.han_bridge;

  assert.equal(context.__test.isHanBridgeStatus({ han_bridge: hanBridge }), true);
  assert.equal(context.__test.isHanBridgeStatus({ pnl_total: 100 }), false);

  // The captured fixture is day_entered=true / has_position=false: a
  // below-threshold no-signal day, not an actual trade -- day_entered
  // means "today's decision is finalized", not "holding a position"
  // (code-review finding on PR #23).
  assert.equal(hanBridgeFixture.has_position, false);
  const model = context.__test.hanBridgeViewModel(hanBridge, { hasPosition: false });
  assert.equal(model.pair, "SKHY → SNDK");
  assert.equal(model.today.label, "No signal today");
  assert.equal(model.today.tone, "neutral");
  assert.deepEqual(model.reasons, []);
  assert.equal(model.sessionHaltReason, null);
});

test("han_bridge view model labels a real position as entered/holding only when hasPosition is true", () => {
  const hanBridge = {
    kr_primary_symbol: "SKHY",
    us_primary_symbol: "SNDK",
    day_entered: true,
    day_exited: false,
    ineligible_reasons: [],
  };
  assert.equal(
    context.__test.hanBridgeViewModel(hanBridge, { hasPosition: true }).today.label,
    "Entered, holding",
  );
  assert.equal(
    context.__test.hanBridgeViewModel(hanBridge, { hasPosition: false }).today.label,
    "No signal today",
  );
});

test("han_bridge view model surfaces ineligible reasons and reflects skip over entry", () => {
  const model = context.__test.hanBridgeViewModel(
    {
      kr_primary_symbol: "SKHY",
      us_primary_symbol: "SNDK",
      day_entered: true,
      day_exited: false,
      ineligible_reasons: ["kr_primary=SKHY:force_reduce_only"],
      session_halt_reason: "max_session_loss_bps exceeded",
    },
    { hasPosition: false },
  );
  assert.equal(model.today.label, "Skipped (ineligible)");
  assert.equal(model.today.tone, "warn");
  assert.deepEqual(model.reasons, ["kr_primary=SKHY:force_reduce_only"]);
  assert.equal(model.sessionHaltReason, "max_session_loss_bps exceeded");
});

test("han_bridge view model distinguishes not-decided, kill-switch-blocked, and entered-and-exited", () => {
  const notDecided = context.__test.hanBridgeViewModel({
    kr_primary_symbol: "SKHY",
    us_primary_symbol: "SNDK",
    day_entered: false,
    day_exited: false,
    ineligible_reasons: [],
  });
  assert.equal(notDecided.today.label, "Not decided yet");
  assert.equal(notDecided.today.tone, "neutral");

  const blocked = context.__test.hanBridgeViewModel(
    {
      kr_primary_symbol: "SKHY",
      us_primary_symbol: "SNDK",
      day_entered: false,
      day_exited: false,
      ineligible_reasons: [],
    },
    { killSwitchActive: true },
  );
  assert.equal(blocked.today.label, "Blocked (halted)");
  assert.equal(blocked.today.tone, "warn");

  // Regression for PR #23 round 2 self-review: the halt check must read
  // hanBridge.session_halt_reason directly, not a `sessionHalted` param
  // sourced from data.session_halted -- StatusData (main.go) has no
  // such top-level field, so that param was always false. A session
  // DD halt with the kill switch NOT engaged must still show "Blocked".
  const haltedNoKillSwitch = context.__test.hanBridgeViewModel({
    kr_primary_symbol: "SKHY",
    us_primary_symbol: "SNDK",
    day_entered: false,
    day_exited: false,
    ineligible_reasons: [],
    session_halt_reason: "max_session_loss_bps exceeded",
  });
  assert.equal(haltedNoKillSwitch.today.label, "Blocked (halted)");
  assert.equal(haltedNoKillSwitch.today.tone, "warn");

  const exited = context.__test.hanBridgeViewModel(
    {
      kr_primary_symbol: "SKHY",
      us_primary_symbol: "SNDK",
      day_entered: true,
      day_exited: true,
      ineligible_reasons: [],
    },
    { hasPosition: false },
  );
  assert.equal(exited.today.label, "Entered & exited");
  assert.equal(exited.today.tone, "ok");
});

test("isHanBridgeHalted reflects the nested session_halt_reason, not the top-level fields", () => {
  assert.equal(
    context.__test.isHanBridgeHalted({ han_bridge: { session_halt_reason: "max_session_loss_bps exceeded" } }),
    true,
  );
  assert.equal(
    context.__test.isHanBridgeHalted({ han_bridge: { session_halt_reason: null } }),
    false,
  );
  assert.equal(context.__test.isHanBridgeHalted({ pnl_total: 100 }), false);
});

test("freshness uses target cadence, rejects unknown and future clocks", () => {
  const old = new Date(Date.now() - 900000);
  assert.equal(context.__test.isStale(old, 1920), false);
  assert.equal(context.__test.isStale(old), true);
  assert.equal(context.__test.isStale(new Date(Date.now() - 90000)), false);
  assert.equal(context.__test.isStale(new Date("invalid"), 1920), true);
  assert.equal(context.__test.isStale(null, 1920), true);
  assert.equal(context.__test.isStale(new Date(Date.now() + 60000), 1920), true);
});

test("snapshotToPoint extracts equity from bull_holder when pnl_total is absent", () => {
  const isoNow = new Date().toISOString();
  assert.equal(context.__test.snapshotToPoint({ pnl_total: 42, updated_at: isoNow }).equity, 42);
  assert.equal(
    context.__test.snapshotToPoint({ bull_holder: { total_equity_usdc: 555 }, updated_at: isoNow }).equity,
    555,
  );
  // main.go's StatusData.PnlTotal has no `omitempty` and is a plain
  // float64, so bull_holder payloads always carry a spurious
  // `pnl_total: 0` too. Regression for Codex review on PR #32: the
  // sub-object must win over that zero, never the other way around.
  assert.equal(
    context.__test.snapshotToPoint({ pnl_total: 0, bull_holder: { total_equity_usdc: 555 }, updated_at: isoNow }).equity,
    555,
  );
  // A bull_holder-shaped target with its own field unavailable
  // reports "no sample" rather than falling through to that meaningless
  // pnl_total zero for its shape.
  assert.equal(context.__test.snapshotToPoint({ pnl_total: 0, bull_holder: { total_equity_usdc: null } }), null);
  assert.equal(context.__test.snapshotToPoint({ bull_holder: { total_equity_usdc: null } }), null);
  assert.equal(context.__test.snapshotToPoint({}), null);
  assert.equal(context.__test.snapshotToPoint(null), null);
});

test("snapshotToPoint stamps bull_holder samples with account observation time, not the bot's stale local ts or a fabricated Date.now()", () => {
  // Regression for Codex review on PR #32 (round 1): bull_holder's
  // total_equity_usdc is recomputed by the dashboard server from live
  // account queries on every server poll cycle (fetchBullHolder),
  // independent of `ts` (the bot's own local status-file heartbeat,
  // which can stay unchanged across many poll cycles). Using `ts` here
  // would make every distinct equity reading collapse into the same
  // history point via appendHistoryPoint's same-ts overwrite.
  const point = context.__test.snapshotToPoint({
    ts: 1700000000,
    bull_holder: { total_equity_usdc: 100, hyperliquid: { observed_at: 1800000000 }, lighter: { observed_at: 1800000060 } },
  });
  // Later of the two account observations (equity sums both accounts).
  assert.equal(point.ts, 1800000060 * 1000);

  // Round 2: Date.now() (an earlier revision of this fix) is also wrong
  // -- /api/status without `range` serves StatusCache.Get() (main.go),
  // so several client polls between server poll cycles receive the
  // exact same cached snapshot. Stamping each with a fresh wall-clock
  // reading would fabricate distinct-looking points for equity that
  // never changed. Feeding the same cached observed_at twice must
  // produce the same ts both times, not two different Date.now() calls.
  const cachedPayload = { bull_holder: { total_equity_usdc: 100, hyperliquid: { observed_at: 1800000000 }, lighter: { observed_at: 1800000000 } } };
  const first = context.__test.snapshotToPoint(cachedPayload);
  const second = context.__test.snapshotToPoint(cachedPayload);
  assert.equal(first.ts, second.ts);
  assert.equal(first.ts, 1800000000 * 1000);

  // Only one account observed (the other errored/unavailable) -- use it.
  assert.equal(
    context.__test.snapshotToPoint({ bull_holder: { total_equity_usdc: 100, lighter: { observed_at: 1800000000 } } }).ts,
    1800000000 * 1000,
  );

  // Neither account has an observation yet -- fall back to now rather
  // than crashing or dropping the sample.
  const before = Date.now();
  const fallback = context.__test.snapshotToPoint({ bull_holder: { total_equity_usdc: 100 } });
  const after = Date.now();
  assert.ok(fallback.ts >= before && fallback.ts <= after, `expected ts ~now, got ${fallback.ts}`);

  // A pairtrade-shaped bot writes pnl_total and ts atomically in one bot
  // write, so its own ts stays trustworthy and must NOT be overridden.
  const ownClockPoint = context.__test.snapshotToPoint({ ts: 1700000000, pnl_total: 100 });
  assert.equal(ownClockPoint.ts, 1700000000 * 1000);
});

test("holderLastTradeText answers how/when the bot last traded", () => {
  assert.equal(context.__test.holderLastTradeText({}), "No tranches yet");
  assert.match(
    context.__test.holderLastTradeText({ armed_at: Math.floor(Date.now() / 1000) - 3600 }),
    /^Armed 1h ago/,
  );
  assert.equal(
    context.__test.holderLastTradeText({ last_tranche_date: "2026-09-05", tranches_done: 2, tranches_remaining: 3 }),
    "Last tranche 2026-09-05 UTC · 2 done, 3 left",
  );
  assert.match(
    context.__test.holderLastTradeText({ exited_at: Math.floor(Date.now() / 1000) - 60 }),
    /^Exited /,
  );
});

const makeSummaryCard = () => {
  const fields = new Map();
  const field = () => ({ textContent: "", className: "", open: false, hidden: false, innerHTML: "", setAttribute() {} });
  return { querySelector(selector) {
    if (!fields.has(selector)) fields.set(selector, field());
    return fields.get(selector);
  } };
};

test("renderHolderSummary shows the equity/mode/last-trade headline and opens details when degraded or stale", () => {
  const card = makeSummaryCard();
  context.__test.renderHolderSummary(
    card,
    { mode: "On", total_equity_usdc: 1234.5, last_tranche_date: "2026-09-05", tranches_done: 2, tranches_remaining: 3 },
    [],
    "active",
  );
  assert.equal(card.querySelector('[data-field="holder-equity"]').textContent, "1,234.5 USDC");
  assert.equal(card.querySelector('[data-field="holder-mode-pill"]').textContent, "On");
  assert.equal(card.querySelector('[data-field="holder-mode-pill"]').className, "status-pill active");
  assert.match(card.querySelector('[data-field="holder-last-trade"]').textContent, /Last tranche 2026-09-05 UTC/);
  assert.equal(card.querySelector('[data-field="holder-details"]').open, false);

  context.__test.renderHolderSummary(card, { mode: "On", halted: true, halt_reason: "RISK_ACK required" }, [], "active");
  assert.equal(card.querySelector('[data-field="holder-details"]').open, true);

  // Regression for Codex review on PR #32: fetchBullHolder's ServiceStatus goes "stale"
  // purely from local status-file age, independent of halted/*.error, so
  // a hung producer must still force details open even when nothing else
  // reports degraded.
  const staleCard = makeSummaryCard();
  context.__test.renderHolderSummary(staleCard, { mode: "On", total_equity_usdc: 1000 }, [], "stale");
  assert.equal(staleCard.querySelector('[data-field="holder-details"]').open, true);

  // An API wallet that is red (under 7 d, expired, or unknown while
  // live) opens the details the same way; in DRY_RUN the absent value is
  // expected and must not (bot-strategy#1054).
  const walletCard = makeSummaryCard();
  context.__test.renderHolderSummary(walletCard, { mode: "On", total_equity_usdc: 1000 }, [], "active", false);
  assert.equal(walletCard.querySelector('[data-field="holder-details"]').open, true);
  const dryWalletCard = makeSummaryCard();
  context.__test.renderHolderSummary(dryWalletCard, { mode: "On", total_equity_usdc: 1000 }, [], "active", true);
  assert.equal(dryWalletCard.querySelector('[data-field="holder-details"]').open, false);
  const farWalletCard = makeSummaryCard();
  context.__test.renderHolderSummary(farWalletCard, { mode: "On", total_equity_usdc: 1000, hl_agent_valid_until: Math.floor(Date.now() / 1000) + 100 * 86_400 }, [], "active", false);
  assert.equal(farWalletCard.querySelector('[data-field="holder-details"]').open, false);

  // Regression for Codex review on PR #32: an engaged (or pending)
  // KILL_SWITCH is "trouble" the outer card already auto-expands for
  // (updateCard's inTrouble reads target.kill_switch_active, which
  // b.kill_switch mirrors) -- the inner details must open too, or the
  // KILL_SWITCH/operator-request rows stay hidden while the card pops
  // open around them.
  const engagedCard = makeSummaryCard();
  context.__test.renderHolderSummary(engagedCard, { mode: "On", total_equity_usdc: 1000, kill_switch: true }, [], "active");
  assert.equal(engagedCard.querySelector('[data-field="holder-details"]').open, true);

  const pendingCard = makeSummaryCard();
  context.__test.renderHolderSummary(
    pendingCard,
    { mode: "On", total_equity_usdc: 1000, pending: { KILL_SWITCH: true } },
    [],
    "active",
  );
  assert.equal(pendingCard.querySelector('[data-field="holder-details"]').open, true);
});

test("book fixture renders the applied decision, its signal hash and the book's exposure", () => {
  const book = bookFixture.book;
  assert.equal(context.__test.isBookStatus(bookFixture), true);
  assert.equal(context.__test.isBookStatus({}), false);
  assert.equal(context.__test.isBookHalted(bookFixture), false);
  const view = context.__test.bookViewModel(book);
  assert.equal(view.decision, "2026-07-08 applied · d73e8b6f6beb");
  assert.equal(view.signal, "applied d73e8b6f6beb");
  assert.equal(view.signalTone, "ok");
  assert.match(view.exposure, /^gross \$999\.\d+ · net exposure \+\$9\.\d+$/);
  // Without the producer's pnl_total / max_dd the rows say so rather
  // than inventing a figure.
  assert.match(view.pnl, /^- · realized \$0\.0+ · unrealized \+\$9\.9\d*$/);
  assert.match(view.equity, /^\$1,009\.9\d* · max DD -$/);
  const full = context.__test.bookViewModel(book, { pnlTotal: bookFixture.pnl_total, maxDd: bookFixture.trade_stats.max_dd });
  assert.match(full.pnl, /^\+\$9\.9\d* · realized \$0\.0+ · unrealized \+\$9\.9\d*$/);
  assert.match(full.equity, /^\$1,009\.9\d* · max DD -\$0\.50?$/);
  // A loss-free book reports max_dd 0; negating it must not print "-$0.0".
  assert.match(context.__test.bookViewModel(book, { maxDd: 0 }).equity, /max DD \$0\.0+$/);
  const short = context.__test.bookViewModel({ ...book, net_usd: -87.808 });
  assert.match(short.exposure, /net exposure -\$87\.8\d*$/);
  // Book figures are USD, not the holder's USDC formatting.
  assert.ok(!view.exposure.includes("USDC"));
  assert.equal(view.next, "2026-07-13 @ 2026-07-13T00:30:00Z");
  // Nothing wrong with this book, so no note row.
  assert.equal(view.note, null);
});

test("book halts, a blocked-equity outage and a pending residual all surface", () => {
  const halted = {
    ...bookFixture.book,
    session_halted: true,
    session_halt_reason: "session loss $160.00 > limit $150.00",
  };
  assert.equal(context.__test.isBookHalted({ book: halted }), true);
  assert.match(context.__test.bookViewModel(halted).note, /session loss/);

  const daily = { ...bookFixture.book, daily_halted: true };
  assert.equal(context.__test.isBookHalted({ book: daily }), true);
  assert.equal(context.__test.bookViewModel(daily).note, "daily loss halt");

  // A live equity outage blocks every opening intent, so it must count as
  // trouble even though neither halt flag is set.
  const noEquity = { ...bookFixture.book, equity_ready: false };
  assert.equal(context.__test.isBookHalted({ book: noEquity }), true);
  assert.match(context.__test.bookViewModel(noEquity).note, /equity unavailable/);

  const residual = { ...bookFixture.book, pending_residual: true, signal_status: "partial:abc123def456" };
  // A residual is not a halt: the runtime is still working the window.
  assert.equal(context.__test.isBookHalted({ book: residual }), false);
  const view = context.__test.bookViewModel(residual);
  assert.equal(view.signalTone, "warn");
  assert.equal(view.note, "residual pending");
});

test("book equity comes from book.equity_usd, not the top-level pnl_total", () => {
  // pnl_total on this fixture is ~$9.93 (PnL against the reference) while
  // the capital is ~$1009.93; the fleet total and the equity chart must
  // use the latter.
  assert.ok(bookFixture.pnl_total < 100);
  assert.equal(
    context.__test.snapshotToPoint(bookFixture).equity,
    bookFixture.book.equity_usd,
  );
});

test("month-to-date uses the same measure on both sides for a book target", () => {
  // Two samples of the same book: the baseline cached at month start and
  // the current one are both book.equity_usd, so MTD is their difference
  // (+$10), not pnl_total minus equity (~-$1000).
  const earlier = JSON.parse(JSON.stringify(bookFixture));
  earlier.book.equity_usd = bookFixture.book.equity_usd - 10;
  assert.equal(
    context.__test.snapshotEquityValue(bookFixture) -
      context.__test.snapshotEquityValue(earlier),
    10,
  );
  // The card's prominent "Equity total" is capital, not PnL.
  assert.equal(context.__test.snapshotEquityValue(bookFixture), bookFixture.book.equity_usd);
  assert.ok(bookFixture.pnl_total < 100);
});

test("a book's legs are counted whole while pairtrade's are still halved", () => {
  context.__test.updateFleetSummary([
    // One pairtrade target: 2 legs = 1 pair.
    { service_status: "active", status: { pnl_total: 100, pnl_today: 5, position_count: 2 } },
    // One book target: 4 single-symbol legs, counted whole.
    { service_status: "active", status: bookFixture },
  ]);
  const value = (name) => fleetFields.get(`[data-field="${name}"]`).textContent;
  assert.equal(bookFixture.position_count, 4);
  assert.equal(value("fleet-positions-total"), "5");
});

test("a book with no decision yet and an unfinished flatten reads correctly", () => {
  const fresh = { ...bookFixture.book, last_decision: null, signal_status: "waiting_for_file" };
  const view = context.__test.bookViewModel(fresh);
  assert.equal(view.decision, "None yet");
  assert.equal(view.signal, "waiting_for_file");
  assert.equal(view.signalTone, "neutral");

  // A rejected decision keeps its reason visible even after the Signal
  // row has moved on to the next window.
  const rejected = {
    ...bookFixture.book,
    signal_status: "waiting_for_file",
    last_decision: {
      ...bookFixture.book.last_decision,
      outcome: "rejected",
      signal_sha256: null,
      reject_reason: "unknown_symbol",
    },
  };
  assert.equal(
    context.__test.bookViewModel(rejected).decision,
    "2026-07-08 rejected · unknown_symbol",
  );

  // A decision whose signal hash is absent still renders its key/outcome.
  const noSha = { ...bookFixture.book, last_decision: { ...bookFixture.book.last_decision, signal_sha256: null } };
  assert.equal(context.__test.bookViewModel(noSha).decision, "2026-07-08 applied");

  const owed = {
    ...bookFixture.book,
    last_decision: { ...bookFixture.book.last_decision, flatten_at: 1783497600, flatten_done: false },
  };
  assert.match(context.__test.bookViewModel(owed).note, /flatten of 2026-07-08 pending/);
});

test("book target counts as unhealthy while halted", () => {
  assert.equal(
    context.__test.isTargetUnhealthy({ service_status: "active", status: bookFixture }),
    false,
  );
  assert.equal(
    context.__test.isTargetUnhealthy({
      service_status: "active",
      status: { book: { ...bookFixture.book, session_halted: true } },
    }),
    true,
  );
});

test("money and quantity formatters share one precision across panels", () => {
  const f = context.__test;
  // Every money figure: 1 decimal, thousands grouped, no -0.
  assert.equal(f.formatUsdc(1301.004651), "1,301.0 USDC");
  assert.equal(f.holderMoney(1301.004651), "1,301.0 USDC");
  assert.equal(f.usdCurrency(1301.004651), "$1,301.0");
  assert.equal(f.formatPnl(1234.56), "+1,234.6");
  assert.equal(f.formatPnl(-0), "0.0");
  assert.equal(f.formatPnl(null), "-");
  // Token quantities: up to 4 decimals, trailing zeros dropped.
  assert.equal(f.formatHype(27.123456), "27.1235 HYPE");
  assert.equal(f.formatHype(2.5), "2.5 HYPE");
});

test("bucket classification falls back to unclassified instead of inventing a group", () => {
  assert.equal(context.__test.bucketOf({ bucket: "beta" }), "beta");
  assert.equal(context.__test.bucketOf({ bucket: " subsidy " }), "subsidy");
  assert.equal(context.__test.bucketOf({ bucket: "experimental" }), "experimental");
  assert.equal(context.__test.BUCKET_LABELS.experimental, "Experimental point earning");
  const order = context.__test.BUCKET_ORDER;
  assert.equal(order.indexOf("experimental"), order.indexOf("subsidy") + 1, "experimental sits right after subsidy");
  // No aggregate row: the experiment is judged by its issue's gate, not by a summed KPI.
  assert.equal(context.__test.bucketAggregateStats("experimental", [{ target: { status: { pnl_total: 1 } }, index: 0 }]).length, 0);
  // Older server (no field), a value this frontend doesn't know, and a
  // target object with nothing at all all land in the same visible group
  // rather than silently disappearing.
  assert.equal(context.__test.bucketOf({}), "unclassified");
  assert.equal(context.__test.bucketOf({ bucket: "carry" }), "unclassified");
  assert.equal(context.__test.bucketOf(null), "unclassified");
  // Every bucket the API can send has a label and a place in the order.
  for (const bucket of context.__test.BUCKET_ORDER) {
    assert.ok(context.__test.BUCKET_LABELS[bucket]);
  }
  assert.equal(
    Object.keys(context.__test.BUCKET_LABELS).sort().join(","),
    [...context.__test.BUCKET_ORDER].sort().join(","),
  );
});

test("beta bucket totals held value across bot shapes and never sums across buckets", () => {
  const items = [
    // Bull-holder: equity lives under bull_holder.total_equity_usdc.
    { target: { name: "Bull-holder", bucket: "beta", status: { pnl_total: 0, bull_holder: { total_equity_usdc: 1000 } } }, index: 0 },
    // Accumulator: a reconciled asset balance, and a pnl_total of 0 that
    // must not win over it.
    { target: { name: "HYPE", bucket: "beta", status: { pnl_total: 0, accumulator: { total_equity_usdc: 250.5 } } }, index: 1 },
    // Equity unavailable (venue read failed) — skipped, not counted as 0.
    { target: { name: "Broken", bucket: "beta", status: { bull_holder: { total_equity_usdc: null } } }, index: 2 },
  ];
  const stats = context.__test.bucketAggregateStats("beta", items);
  const stat = (label) => stats.find((s) => s.label === label);
  assert.equal(stat("Equity held").value, "1,250.5 USDC");
  // No cached history in this context, so month-to-date is unknown, and
  // the benchmark column is not wired up until bot-strategy#955.
  assert.equal(stat("MTD change").value, "-");
  assert.equal(stat("vs buy & hold").value, "-");
  // Other buckets get their aggregates from their own issues (#957/#958);
  // until then they must render no numbers at all rather than a total
  // borrowed from another bucket.
  assert.equal(context.__test.bucketAggregateStats("unclassified", items).length, 0);
  // The α bucket reports study progress, never a figure borrowed from
  // another bucket's equity.
  const asAlpha = context.__test.bucketAggregateStats("alpha_candidate", items);
  assert.equal(asAlpha.find((s) => s.label === "Nearest readout").value, "-");
  // β-shaped payloads carry no subsidy cost, so the subsidy aggregate
  // reports nothing rather than borrowing their equity.
  const asSubsidy = context.__test.bucketAggregateStats("subsidy", items);
  assert.equal(asSubsidy.length, 1);
  assert.equal(asSubsidy[0].value, "-");
});

test("MTD stays unavailable until a recorded month-start baseline exists", () => {
  // A beta target the server has no equity_history for (bull-holder):
  // updateCard seeds the cache with the current observation, so the only
  // point is one this page just made. Treating it as the baseline made
  // MTD read 0.0 on every reload and change-since-page-load after that
  // (PR #36 review).
  const target = { name: "holder", service: "debot-bull-holder", instance_id: "i-1", bucket: "beta" };
  const key = context.__test.keyForTarget(target, 0);
  const data = { bull_holder: { total_equity_usdc: 1250.5 }, updated_at: new Date().toISOString() };
  context.__test.updateHistoryCache(key, data);
  const items = [{ target: { ...target, status: data }, index: 0 }];
  const stat = (stats, label) => stats.find((s) => s.label === label);
  const snapshotOnly = context.__test.bucketAggregateStats("beta", items);
  assert.equal(stat(snapshotOnly, "Equity held").value, "1,250.5 USDC");
  assert.equal(stat(snapshotOnly, "MTD change").value, "-");
  assert.equal(stat(snapshotOnly, "MTD change").signed, null);

  // Once the server sends a recorded series that reaches back before the
  // month rollover, the delta is real and gets rendered.
  const now = new Date();
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  context.__test.updateHistoryCache(key, {
    ...data,
    equity_history: [
      { ts: monthStart - 86400000, equity: 1000 },
      { ts: monthStart + 3600000, equity: 1100 },
    ],
  });
  const recorded = context.__test.bucketAggregateStats("beta", items);
  assert.equal(stat(recorded, "MTD change").signed, 250.5);

  // A series that only begins inside the month is still a baseline when
  // it is the server's own record (bot provisioned mid-month).
  const key2 = context.__test.keyForTarget({ ...target, name: "holder2" }, 1);
  context.__test.updateHistoryCache(key2, {
    ...data,
    equity_history: [{ ts: monthStart + 3600000, equity: 1200 }],
  });
  const items2 = [{ target: { ...target, name: "holder2", status: data }, index: 1 }];
  assert.equal(stat(context.__test.bucketAggregateStats("beta", items2), "MTD change").signed, 50.5);

  // A bucket where only some targets have a baseline must not show a
  // partial delta beside an "Equity held" that counts them all
  // (PR #36 review round 2).
  const mixed = [
    { target: { ...target, name: "holder2", status: data }, index: 1 },   // recorded
    { target: { ...target, name: "holder3", status: data }, index: 2 },   // snapshot only
  ];
  context.__test.updateHistoryCache(context.__test.keyForTarget({ ...target, name: "holder3" }, 2), data);
  const partial = context.__test.bucketAggregateStats("beta", mixed);
  assert.equal(stat(partial, "Equity held").value, "2,501.0 USDC");
  assert.equal(stat(partial, "MTD change").value, "-");
  assert.equal(stat(partial, "MTD change").signed, null);

  // The predicate itself: identical series, opposite answers.
  const inMonth = [{ ts: monthStart + 1000, equity: 42 }];
  assert.equal(context.__test.baselineEquityAt(inMonth, monthStart, true), 42);
  assert.equal(context.__test.baselineEquityAt(inMonth, monthStart, false), null);
  assert.equal(context.__test.baselineEquityAt(inMonth, monthStart), null);
});

test("accumulator equity is the held balance, not its constant-zero pnl_total", () => {
  assert.equal(
    context.__test.snapshotEquityValue({ pnl_total: 0, accumulator: { total_equity_usdc: 987.65 } }),
    987.65,
  );
  assert.equal(
    context.__test.snapshotEquityValue({ pnl_total: 0, accumulator: { total_equity_usdc: null } }),
    null,
  );
});

// A card stub good enough for the benchmark renderer: it only ever
// touches [data-field] leaves, and each must report what it was given.
const benchmarkCard = () => {
  const fields = new Map();
  return {
    fields,
    querySelector(selector) {
      if (!fields.has(selector)) {
        fields.set(selector, {
          textContent: "",
          hidden: false,
          title: "",
          removeAttribute() { this.title = ""; },
          classList: { toggle() {}, add() {}, remove() {} },
        });
      }
      return fields.get(selector);
    },
    text(name) {
      return this.querySelector(`[data-field="${name}"]`).textContent;
    },
  };
};

// 1h apart so both series clear the 7-day CAGR gate used by Calmar.
const series = (values, startMs = Date.UTC(2026, 0, 1)) =>
  values.map((equity, i) => ({ ts: startMs + i * 24 * 60 * 60 * 1000, equity }));

test("benchmark rows compare bot and buy & hold, and say nothing when the anchor is missing", () => {
  const card = benchmarkCard();
  const holder = {
    total_equity_usdc: 1100,
    benchmark: { anchor_ts: 1788000000, cost_usd: 900, cash_usd: 100, equity_usd: 1000 },
    cum_funding_usdc: -12.5,
    cum_fees_usdc: -2.5,
  };
  // Bot 1000 → 1100 with a dip to 950 (5% DD); benchmark 1000 → 1000
  // with a dip to 800 (20% DD): the shallower-drawdown claim, visible.
  const botHistory = series([1000, 950, 1100]);
  const benchHistory = series([1000, 800, 1000]);
  context.__test.renderHolderBenchmark(card, holder, 1100, botHistory, benchHistory);
  assert.equal(card.text("holder-bench-excess"), "+100.0 USDC (10.0%)");
  assert.equal(card.text("holder-bench-dd"), "5.0% / 20.0%");
  assert.equal(card.text("holder-bench-costs"), "-15.0 USDC");
  assert.equal(card.querySelector('[data-field="holder-bench-note"]').hidden, true);

  // No anchor configured: every derived row goes to "-" and the card
  // says why instead of quietly comparing against nothing.
  const bare = benchmarkCard();
  context.__test.renderHolderBenchmark(
    bare,
    { total_equity_usdc: 1100, benchmark: null, benchmark_error: "Buy & hold anchor not configured" },
    1100,
    botHistory,
    [],
  );
  assert.equal(bare.text("holder-bench-excess"), "-");
  assert.equal(bare.text("holder-bench-calmar"), "-");
  assert.equal(bare.text("holder-bench-costs"), "-");
  assert.equal(bare.text("holder-bench-note"), "Buy & hold anchor not configured");

  // A target that had a benchmark and lost it (a producer config_fp
  // change makes the snapshot unverifiable) keeps a cached benchmark
  // series while its own equity keeps growing. Comparing them would put
  // two windows with different ends side by side and show stale
  // benchmark statistics next to the "unavailable" note.
  const lost = benchmarkCard();
  context.__test.renderHolderBenchmark(
    lost,
    { total_equity_usdc: 1100, benchmark: null, benchmark_error: "Startup investment snapshot does not match producer configuration" },
    1100,
    botHistory,
    benchHistory,
  );
  assert.equal(lost.text("holder-bench-dd"), "5.0% / -");
  assert.equal(lost.text("holder-bench-excess"), "-");
  assert.equal(lost.text("holder-bench-note"), "Startup investment snapshot does not match producer configuration");
  assert.equal(bare.querySelector('[data-field="holder-bench-note"]').hidden, false);
});

test("drawdown and Calmar are windowed ratios, not currency, and refuse to divide by nothing", () => {
  assert.equal(context.__test.maxDrawdownPct(series([100, 80, 90])), 20);
  // Monotonic series never drew down, so Calmar is undefined rather than
  // infinitely good.
  assert.equal(context.__test.maxDrawdownPct(series([100, 110])), 0);
  assert.equal(context.__test.calmarRatio(series([100, 110])), null);
  assert.equal(context.__test.maxDrawdownPct([]), null);
  assert.equal(context.__test.maxDrawdownPct(series([100])), null);
  // Under 7 days of history computeStats withholds CAGR, so Calmar
  // cannot be computed even though the drawdown is known.
  const short = [
    { ts: Date.UTC(2026, 0, 1), equity: 100 },
    { ts: Date.UTC(2026, 0, 2), equity: 80 },
  ];
  assert.equal(context.__test.maxDrawdownPct(short), 20);
  assert.equal(context.__test.calmarRatio(short), null);

  // Past the 7-day gate the ratio is real, and a deeper drawdown for the
  // same end-to-end return scores worse — the whole point of ranking a β
  // bot against buy & hold on Calmar rather than on return alone.
  const shallow = series([100, 95, 100, 105, 105, 105, 105, 110, 121]);
  const deep = series([100, 70, 100, 105, 105, 105, 105, 110, 121]);
  const shallowCalmar = context.__test.calmarRatio(shallow);
  const deepCalmar = context.__test.calmarRatio(deep);
  assert.ok(Number.isFinite(shallowCalmar) && shallowCalmar > 0);
  assert.ok(shallowCalmar > deepCalmar);
});

test("benchmark series is cached on the same timestamps as the equity series", () => {
  const data = {
    ts: 1788600000,
    bull_holder: {
      total_equity_usdc: 1100,
      benchmark: { equity_usd: 1000 },
      hyperliquid: { observed_at: 1788600060 },
      lighter: { observed_at: 1788600120 },
    },
  };
  const equityPoint = context.__test.snapshotToPoint(data);
  const benchmarkPoint = context.__test.snapshotToBenchmarkPoint(data);
  assert.equal(equityPoint.ts, 1788600120 * 1000);
  assert.equal(benchmarkPoint.ts, equityPoint.ts);
  assert.equal(benchmarkPoint.equity, 1000);
  // No benchmark on the payload → no point, so the two series never
  // drift onto different timestamps.
  assert.equal(context.__test.snapshotToBenchmarkPoint({ bull_holder: { total_equity_usdc: 1100 } }), null);
  assert.equal(context.__test.benchmarkEquityValue({ bull_holder: { benchmark: { equity_usd: null } } }), null);
});

test("a changed benchmark anchor restarts the benchmark series without taking the sparkline", () => {
  const key = "anchor-test";
  const book = (anchorTs, equity, observedAt) => ({
    ts: observedAt,
    bull_holder: {
      total_equity_usdc: 1000,
      benchmark: { anchor_ts: anchorTs, cost_usd: 900, cash_usd: 100, equity_usd: equity },
      hyperliquid: { observed_at: observedAt },
      lighter: { observed_at: observedAt },
    },
  });
  context.__test.updateBenchmarkCache(key, book(1000, 1000, 1_700_000_000));
  context.__test.updateBenchmarkCache(key, book(1000, 1100, 1_700_000_060));
  assert.equal(context.__test.benchmarkByKey.get(key).length, 2);
  context.__test.historyByKey.set(key, [{ ts: 1, equity: 1 }, { ts: 2, equity: 2 }]);

  // The equity series is left alone when a book appears or changes:
  // pairedSeries drops the points that predate the benchmark, so there
  // is nothing to fix by deleting them, and deleting them would take the
  // card's sparkline with it.
  const firstKey = "first-benchmark";
  context.__test.historyByKey.set(firstKey, [{ ts: 1, equity: 1 }, { ts: 2, equity: 2 }]);
  context.__test.updateBenchmarkCache(firstKey, book(1000, 1000, 1_700_000_000));
  assert.equal(context.__test.historyByKey.get(firstKey).length, 2);

  // A later rollout re-anchors the book under the same target key.
  // Appending its values to the old book's series would show a jump that
  // never happened, so both series restart together.
  // Correcting an anchor price without touching its timestamp or the
  // allocation is also a different book, and the old series must not
  // carry into it.
  const priced = context.__test.updateBenchmarkCache(key, {
    ts: 1_700_000_090,
    bull_holder: {
      total_equity_usdc: 1000,
      benchmark: {
        anchor_ts: 1000,
        cost_usd: 900,
        cash_usd: 100,
        equity_usd: 1050,
        assets: [{ symbol: "BTC", anchor_price_usd: 51000 }],
      },
      hyperliquid: { observed_at: 1_700_000_090 },
      lighter: { observed_at: 1_700_000_090 },
    },
  });
  assert.equal(priced.length, 1);

  const after = context.__test.updateBenchmarkCache(key, book(2000, 400, 1_700_000_120));
  assert.equal(after.length, 1);
  assert.equal(after[0].equity, 400);
  assert.equal(context.__test.historyByKey.get(key).length, 2);
});

// An anchor can carry explicit per-leg quantities (bot-strategy#963), and
// correcting them is a different book even when nothing else about it
// moves: shifting anchored value between two legs at the same anchor
// prices leaves the timestamp, cost, cash, symbols and prices identical
// while revaluing the book from the next mark onwards (Codex, PR #51).
test("re-anchored quantities restart the benchmark series even when cost and prices are unchanged", () => {
  const key = "anchor-units";
  const book = (btcUnits, ethUnits, equity, observedAt) => ({
    ts: observedAt,
    bull_holder: {
      total_equity_usdc: 1000,
      benchmark: {
        anchor_ts: 1000,
        cost_usd: 1200,
        cash_usd: 101,
        equity_usd: equity,
        assets: [
          { symbol: "BTC", anchor_price_usd: 50000, units: btcUnits },
          { symbol: "ETH", anchor_price_usd: 1000, units: ethUnits },
        ],
      },
      hyperliquid: { observed_at: observedAt },
      lighter: { observed_at: observedAt },
    },
  });

  context.__test.updateBenchmarkCache(key, book(0.02, 0.2, 1000, 1_700_000_000));
  context.__test.updateBenchmarkCache(key, book(0.02, 0.2, 1100, 1_700_000_060));
  assert.equal(context.__test.benchmarkByKey.get(key).length, 2);

  // 0.024 BTC / 0.16 ETH is the same $1200 at the same anchor prices.
  const after = context.__test.updateBenchmarkCache(key, book(0.024, 0.16, 1200, 1_700_000_120));
  assert.equal(after.length, 1);
  assert.equal(after[0].equity, 1200);
});

test("a DRY_RUN holder compares nothing, and its ticks stay out of the benchmark series", () => {
  const holder = {
    total_equity_usdc: 1301,
    benchmark: { anchor_ts: 1, funded_usd: 1301, cost_usd: 900, cash_usd: 401, equity_usd: 990 },
    cum_funding_usdc: -12.5,
  };
  const botHistory = series([1000, 950, 1100]);
  const benchHistory = series([1000, 800, 1000]);

  // The accounts are an untouched deposit while the bot places no
  // orders, so the bot's side is a constant and an "excess" would just
  // track the market falling. Nothing is compared.
  const dry = benchmarkCard();
  context.__test.renderHolderBenchmark(dry, holder, 1301, botHistory, benchHistory, { dryRun: true });
  assert.equal(dry.text("holder-bench-excess"), "-");
  assert.equal(dry.text("holder-bench-dd"), "5.0% / -");
  assert.match(dry.text("holder-bench-note"), /DRY_RUN/);
  // The carry row is a real producer figure and stays.
  assert.equal(dry.text("holder-bench-costs"), "-12.5 USDC");

  // Live, the same inputs do compare.
  const live = benchmarkCard();
  context.__test.renderHolderBenchmark(live, holder, 1301, botHistory, benchHistory, { dryRun: false });
  assert.equal(live.text("holder-bench-excess"), "+311.0 USDC (31.4%)");

  // No benchmark samples are cached while dry, so once the bot goes live
  // pairedSeries starts the comparison at that moment rather than
  // dragging in a flat pre-live stretch.
  const key = "dry-run-cache";
  const tick = (dryRun, observedAt) => ({
    ts: observedAt,
    dry_run: dryRun,
    bull_holder: {
      total_equity_usdc: 1301,
      benchmark: { anchor_ts: 1, funded_usd: 1301, cost_usd: 900, cash_usd: 401, equity_usd: 990 },
      hyperliquid: { observed_at: observedAt },
      lighter: { observed_at: observedAt },
    },
  });
  assert.equal(context.__test.updateBenchmarkCache(key, tick(true, 1_700_001_000)).length, 0);
  assert.equal(context.__test.updateBenchmarkCache(key, tick(false, 1_700_001_060)).length, 1);
  // The anchor was recorded on the dry tick, so the first live poll does
  // not see it as a new book and reset around the point it has just
  // taken; the series simply continues.
  assert.equal(context.__test.updateBenchmarkCache(key, tick(false, 1_700_001_120)).length, 2);

  // A book that changes while the bot is paused into DRY_RUN: the reset
  // has to be recorded on the dry tick, or the samples taken before the
  // pause are still there when it resumes and the new book's values are
  // appended to the old book's series.
  const rebook = (dryRun, observedAt, anchorTs, equity) => ({
    ts: observedAt,
    dry_run: dryRun,
    bull_holder: {
      total_equity_usdc: 1301,
      benchmark: { anchor_ts: anchorTs, funded_usd: 1301, cost_usd: 900, cash_usd: 401, equity_usd: equity },
      hyperliquid: { observed_at: observedAt },
      lighter: { observed_at: observedAt },
    },
  });
  context.__test.updateBenchmarkCache(key, rebook(true, 1_700_002_000, 999, 500));
  assert.equal(context.__test.updateBenchmarkCache(key, rebook(false, 1_700_002_060, 999, 500)).length, 1);
});

test("the beta bucket does not republish a DRY_RUN holder's comparison", () => {
  const dryHolder = {
    target: {
      bucket: "beta",
      status: {
        dry_run: true,
        bull_holder: { total_equity_usdc: 1301, benchmark: { equity_usd: 990 } },
      },
    },
    index: 0,
  };
  // The card withholds this target's excess; the bucket header must not
  // put the same untouched-deposit number back on the page.
  const dry = context.__test.bucketAggregateStats("beta", [dryHolder]);
  assert.equal(dry.find((s) => s.label === "vs buy & hold").value, "-");
  assert.equal(dry.find((s) => s.label === "Equity held").value, "1,301.0 USDC");

  const live = context.__test.bucketAggregateStats("beta", [
    { target: { ...dryHolder.target, status: { ...dryHolder.target.status, dry_run: false } }, index: 0 },
  ]);
  assert.equal(live.find((s) => s.label === "vs buy & hold").value, "+311.0 USDC");
});

test("drawdowns are compared only over observations both series share", () => {
  const botHistory = series([1000, 950, 1100]);
  // The benchmark kept being priced through an outage that stalled the
  // bot's own equity: it carries a fourth sample the bot never recorded,
  // and a 50% collapse inside it. Counting that tick on one side only
  // would attribute an outage-period move to the benchmark alone.
  const benchHistory = [
    ...series([1000, 800, 1000]),
    { ts: Date.UTC(2026, 0, 1) + 3 * 24 * 60 * 60 * 1000, equity: 500 },
  ];
  const card = benchmarkCard();
  context.__test.renderHolderBenchmark(
    card,
    { total_equity_usdc: 1100, benchmark: { anchor_ts: 1, cost_usd: 900, cash_usd: 100, equity_usd: 1000 } },
    1100,
    botHistory,
    benchHistory,
  );
  assert.equal(card.text("holder-bench-dd"), "5.0% / 20.0%");

  // The current excess still needs both current values; the historical
  // comparison over shared points stays valid without them.
  const noEquity = benchmarkCard();
  context.__test.renderHolderBenchmark(
    noEquity,
    { total_equity_usdc: null, benchmark: { anchor_ts: 1, cost_usd: 900, cash_usd: 100, equity_usd: 1000 } },
    null,
    botHistory,
    benchHistory,
  );
  assert.equal(noEquity.text("holder-bench-excess"), "-");
  assert.equal(noEquity.text("holder-bench-dd"), "5.0% / 20.0%");
});

test("beta aggregate sums excess only over targets that actually have a benchmark", () => {
  const items = [
    { target: { bucket: "beta", status: { bull_holder: { total_equity_usdc: 1100, benchmark: { equity_usd: 1000 } } } }, index: 0 },
    // Anchor not configured: contributes its equity but no excess.
    { target: { bucket: "beta", status: { accumulator: { total_equity_usdc: 500 } } }, index: 1 },
  ];
  const stats = context.__test.bucketAggregateStats("beta", items);
  const stat = (label) => stats.find((s) => s.label === label);
  assert.equal(stat("Equity held").value, "1,600.0 USDC");
  assert.equal(stat("vs buy & hold").value, "+100.0 USDC");
  assert.match(stat("vs buy & hold").title, /1 of 2 targets/);
  assert.equal(
    context.__test.bucketAggregateStats("beta", [items[1]]).find((s) => s.label === "vs buy & hold").value,
    "-",
  );
});

test("subsidy card leads with cost per unit and never manufactures a denominator", () => {
  const card = benchmarkCard();
  const target = {
    bucket: "subsidy",
    subsidy_kpi: { unit: "points", imputed_unit_value_usd: 0.05, value_source_date: "2026-09-08", stale: false },
    status: {
      subsidy: {
        unit: "points",
        units_total: 20000,
        units_7d: 1000,
        cost_total_usd: 210,
        cost_7d_usd: 14,
        as_of_ts: Math.floor(Date.now() / 1000) - 3600,
      },
      trade_stats: { pnl: -180 },
    },
  };
  context.__test.renderSubsidyPanel(card, target, target.status);
  assert.equal(card.querySelector('[data-field="subsidy-panel"]').hidden, false);
  assert.equal(card.text("subsidy-cpu-7d"), "0.0140 USDC / points");
  assert.equal(card.text("subsidy-cpu-total"), "0.0105 USDC / points");
  assert.equal(card.text("subsidy-units"), "20,000.00 points");
  // The bot's own ledger wins over the fallback derived from trade_stats.
  assert.equal(card.text("subsidy-cost"), "210.0 USDC");
  assert.equal(card.text("subsidy-value"), "1,000.0 USDC (as of 2026-09-08)");
  assert.equal(card.querySelector('[data-field="subsidy-note"]').hidden, true);

  // No ledger yet: cost is still sourced, but nothing is divided by a
  // denominator that does not exist.
  const pending = benchmarkCard();
  context.__test.renderSubsidyPanel(
    pending,
    { bucket: "subsidy", subsidy_kpi: { unit: "points", stale: false } },
    { trade_stats: { pnl: -180 } },
  );
  assert.equal(pending.text("subsidy-cpu-total"), "-");
  assert.equal(pending.text("subsidy-units"), "-");
  assert.equal(pending.text("subsidy-cost"), "180.0 USDC");
  assert.equal(pending.text("subsidy-value"), "-");
  assert.match(pending.text("subsidy-note"), /bot-strategy#938/);

  // A target with no configured KPI keeps the panel out of the way.
  const other = benchmarkCard();
  context.__test.renderSubsidyPanel(other, { bucket: "beta" }, { pnl_total: 10 });
  assert.equal(other.querySelector('[data-field="subsidy-panel"]').hidden, true);
});

test("subsidy card ages the ledger separately from the status object", () => {
  const kpi = { unit: "points", stale: false };
  const fresh = benchmarkCard();
  const now = Math.floor(Date.now() / 1000);
  context.__test.renderSubsidyPanel(fresh, { subsidy_kpi: kpi }, {
    subsidy: { unit: "points", units_total: 100, units_7d: 10, cost_total_usd: 10, cost_7d_usd: 1, as_of_ts: now - 3600 },
  });
  assert.notEqual(fresh.text("subsidy-as-of"), "-");
  assert.equal(fresh.querySelector('[data-field="subsidy-note"]').hidden, true);

  // The status object refreshes every minute; the ledger is daily. A
  // ledger that stopped three days ago still renders units and costs,
  // and without its own age they read as current.
  const stalled = benchmarkCard();
  context.__test.renderSubsidyPanel(stalled, { subsidy_kpi: kpi }, {
    subsidy: { unit: "points", units_total: 100, units_7d: 10, cost_total_usd: 10, cost_7d_usd: 1, as_of_ts: now - 3 * 86400 },
  });
  assert.match(stalled.text("subsidy-note"), /has not been written/);

  // An out-of-range epoch is still a valid int64 on the wire, and
  // formatting it throws a RangeError that would take the whole render
  // down. It is treated as no timestamp at all.
  const bogus = benchmarkCard();
  context.__test.renderSubsidyPanel(bogus, { subsidy_kpi: kpi }, {
    subsidy: { unit: "points", units_total: 100, units_7d: 10, cost_total_usd: 10, cost_7d_usd: 1, as_of_ts: 9e18 },
  });
  assert.equal(bogus.text("subsidy-as-of"), "-");
  assert.match(bogus.text("subsidy-note"), /does not report when it was written/);

  // A ledger that prices the cost before it can count units: the cost is
  // the ledger's, not the fallback's, and the note must not say otherwise.
  const partial = benchmarkCard();
  context.__test.renderSubsidyPanel(partial, { subsidy_kpi: kpi }, {
    subsidy: { unit: "points", cost_total_usd: 10, as_of_ts: now - 3600 },
    trade_stats: { pnl: -999 },
  });
  assert.equal(partial.text("subsidy-cost"), "10.0 USDC");
  assert.match(partial.text("subsidy-note"), /reports cost but not units/);

  // A ledger with no timestamp cannot be aged at all, which is its own
  // thing to say rather than silently passing as fresh.
  const undated = benchmarkCard();
  context.__test.renderSubsidyPanel(undated, { subsidy_kpi: kpi }, {
    subsidy: { unit: "points", units_total: 100, units_7d: 10, cost_total_usd: 10, cost_7d_usd: 1 },
  });
  assert.equal(undated.text("subsidy-as-of"), "-");
  assert.match(undated.text("subsidy-note"), /does not report when it was written/);
});

test("a program change marks the KPI stale on the card until it is reviewed", () => {
  const card = benchmarkCard();
  context.__test.renderSubsidyPanel(
    card,
    { bucket: "subsidy", subsidy_kpi: { unit: "points", stale: true, stale_since: "2026-09-01" } },
    { trade_stats: { pnl: -10 } },
  );
  const pill = card.querySelector('[data-field="kpi-stale"]');
  assert.equal(pill.hidden, false);
  assert.equal(pill.textContent, "KPI STALE since 2026-09-01");

  const fresh = benchmarkCard();
  context.__test.renderSubsidyPanel(
    fresh,
    { bucket: "subsidy", subsidy_kpi: { unit: "points", stale: false } },
    { trade_stats: { pnl: -10 } },
  );
  assert.equal(fresh.querySelector('[data-field="kpi-stale"]').hidden, true);
});

test("cost falls back to the bot's own net result, in the right direction", () => {
  // A losing subsidy bot has a positive cost; a bot that came out ahead
  // has a negative one.
  assert.equal(context.__test.subsidyCostFallback({ trade_stats: { pnl: -180 } }), 180);
  assert.equal(context.__test.subsidyCostFallback({ trade_stats: { pnl: 20 } }), -20);
  assert.equal(context.__test.subsidyCostFallback({ pnl_total: 1000 }), null);
  assert.equal(context.__test.costPerUnit(100, 0), null);
  assert.equal(context.__test.costPerUnit(100, null), null);
});

test("subsidy aggregate totals cost across the bucket but keeps units apart by unit", () => {
  const items = [
    {
      target: {
        subsidy_kpi: { unit: "points" },
        status: { subsidy: { unit: "points", units_total: 10000, cost_total_usd: 100 } },
      },
      index: 0,
    },
    {
      target: {
        subsidy_kpi: { unit: "points" },
        status: { subsidy: { unit: "points", units_total: 10000, cost_total_usd: 50 } },
      },
      index: 1,
    },
    {
      // Different unit, and no ledger: contributes cost only.
      target: { subsidy_kpi: { unit: "USD activity" }, status: { trade_stats: { pnl: -30 } } },
      index: 2,
    },
  ];
  const stats = context.__test.bucketAggregateStats("subsidy", items);
  const stat = (label) => stats.find((s) => s.label === label);
  assert.equal(stat("Cost paid").value, "180.0 USDC");
  assert.equal(stat("Units (points)").value, "20,000.00 points");
  // Points cost 150 of the 180: the USD-activity spend must not be
  // priced into the points denominator.
  assert.equal(stat("Cost / points").value, "0.0075 USDC / points");
  assert.equal(stat("Units (USD activity)"), undefined);
});

test("a same-unit target reporting cost without units withholds the ratio", () => {
  const stats = context.__test.bucketAggregateStats("subsidy", [
    {
      target: {
        subsidy_kpi: { unit: "points" },
        status: { subsidy: { unit: "points", units_total: 10000, cost_total_usd: 100 } },
      },
      index: 0,
    },
    {
      // Same unit, cost priced, units not counted yet. Dropping it would
      // leave a ratio that divides both costs' worth of spending by only
      // one target's units.
      target: {
        subsidy_kpi: { unit: "points" },
        status: { subsidy: { unit: "points", cost_total_usd: 50 } },
      },
      index: 1,
    },
  ]);
  assert.equal(stats.find((s) => s.label === "Cost paid").value, "150.0 USDC");
  assert.equal(stats.find((s) => s.label === "Cost / points").value, "-");
  assert.match(stats.find((s) => s.label === "Units (points)").value, /partial/);
});

test("an unreadable or invalidated same-unit target makes its unit partial", () => {
  const good = {
    target: {
      subsidy_kpi: { unit: "points" },
      status: { subsidy: { unit: "points", units_total: 10000, cost_total_usd: 100 } },
    },
    index: 0,
  };
  // The S3 read failed: the target is still in the bucket, and a ratio
  // over the rest presented as the bucket's own would be wrong.
  const unreadable = context.__test.bucketAggregateStats("subsidy", [
    good,
    { target: { subsidy_kpi: { unit: "points" } }, index: 1 },
  ]);
  assert.equal(unreadable.find((s) => s.label === "Cost / points").value, "-");

  // The venue changed the program and nobody has re-reviewed: the card
  // says so, and the bucket header must not launder those figures into
  // an apparently current ratio.
  const stale = context.__test.bucketAggregateStats("subsidy", [
    good,
    {
      target: {
        subsidy_kpi: { unit: "points", stale: true, stale_since: "2026-09-01" },
        status: { subsidy: { unit: "points", units_total: 500, cost_total_usd: 5 } },
      },
      index: 1,
    },
  ]);
  assert.equal(stale.find((s) => s.label === "Cost / points").value, "-");
});

test("cost per unit needs both sides from the same window", () => {
  // The ledger counts units but does not price them. The fallback cost
  // is current while the units are as of the ledger's older write, so
  // dividing one by the other spreads fees accrued since over yesterday's
  // units. The cumulative cost still shows.
  const card = benchmarkCard();
  context.__test.renderSubsidyPanel(
    card,
    { subsidy_kpi: { unit: "points", stale: false } },
    {
      subsidy: { unit: "points", units_total: 10000, as_of_ts: Math.floor(Date.now() / 1000) - 3600 },
      trade_stats: { pnl: -180 },
    },
  );
  assert.equal(card.text("subsidy-cpu-total"), "-");
  assert.equal(card.text("subsidy-units"), "10,000.00 points");
  assert.equal(card.text("subsidy-cost"), "180.0 USDC");
  assert.match(card.text("subsidy-note"), /older window/);
});

test("a same-unit target with no ledger at all also withholds the ratio", () => {
  const stats = context.__test.bucketAggregateStats("subsidy", [
    {
      target: {
        subsidy_kpi: { unit: "points" },
        status: { subsidy: { unit: "points", units_total: 10000, cost_total_usd: 100 } },
      },
      index: 0,
    },
    {
      // The state every subsidy target is in until bot-strategy#938
      // ships, and the state one arm is in while the other already has a
      // ledger: no subsidy block, but a cost from the fallback.
      target: { subsidy_kpi: { unit: "points" }, status: { trade_stats: { pnl: -50 } } },
      index: 1,
    },
  ]);
  assert.equal(stats.find((s) => s.label === "Cost paid").value, "150.0 USDC");
  assert.equal(stats.find((s) => s.label === "Cost / points").value, "-");
  assert.match(stats.find((s) => s.label === "Units (points)").value, /partial/);
});

test("units the server treats as one unit are aggregated as one row", () => {
  // usableSubsidyUnits matches the bot's unit against the configured one
  // case-insensitively and trimmed, so the aggregate has to key the same
  // way or two spellings of the same unit split into two uncombinable
  // rows, each with a cost per unit computed over half the units.
  const stats = context.__test.bucketAggregateStats("subsidy", [
    {
      target: {
        subsidy_kpi: { unit: "points" },
        status: { subsidy: { unit: "points", units_total: 10000, cost_total_usd: 100 } },
      },
      index: 0,
    },
    {
      target: {
        subsidy_kpi: { unit: " Points " },
        status: { subsidy: { unit: "Points", units_total: 10000, cost_total_usd: 50 } },
      },
      index: 1,
    },
  ]);
  const unitRows = stats.filter((s) => s.label.startsWith("Units ("));
  assert.equal(unitRows.length, 1);
  assert.equal(unitRows[0].value, "20,000.00 points");
  assert.equal(stats.find((s) => s.label === "Cost / points").value, "0.0075 USDC / points");
});

test("alpha candidate card shows gate progress and nothing that could be peeked at", () => {
  const card = benchmarkCard();
  const target = {
    bucket: "alpha_candidate",
    gate: {
      spec_hash: "a1b2c3d4e5f6a1b2",
      required_samples: 60,
      readout_on: "2026-10-02",
      days_to_readout: 24,
      readout_due: false,
      valid_samples: 12,
      sample_source: "book decision journal",
      spec_drift: false,
    },
    status: {},
  };
  const data = {
    gate: { spec_hash: "a1b2c3d4e5f6a1b2", valid_samples: 12 },
    book: { last_decision: { key: "2026-09-08T00:30Z", outcome: "applied" } },
  };
  context.__test.renderGatePanel(card, target, data);
  assert.equal(card.querySelector('[data-field="gate-panel"]').hidden, false);
  assert.equal(card.text("gate-samples"), "12 / 60");
  assert.equal(card.text("gate-readout"), "2026-10-02 (24d)");
  // The spec hash is shown truncated, like every other hash on the card.
  assert.equal(card.text("gate-spec"), "a1b2c3d4e5f6");
  assert.equal(card.text("gate-health"), "Sampling normally");
  assert.equal(card.querySelector('[data-field="readout-due"]').hidden, true);
  assert.equal(card.querySelector('[data-field="gate-note"]').hidden, true);

  // Readout day: the card says so, and so does the header pill.
  const due = benchmarkCard();
  context.__test.renderGatePanel(
    due,
    { bucket: "alpha_candidate", gate: { ...target.gate, days_to_readout: 0, readout_due: true } },
    data,
  );
  assert.equal(due.text("gate-readout"), "2026-10-02 — readout due");
  assert.equal(due.querySelector('[data-field="readout-due"]').hidden, false);

  // A target that isn't a configured study keeps the panel away.
  const other = benchmarkCard();
  context.__test.renderGatePanel(other, { bucket: "beta" }, {});
  assert.equal(other.querySelector('[data-field="gate-panel"]').hidden, true);
});

test("gate panel refuses to fill in a sample count it does not have", () => {
  const base = {
    spec_hash: "a1b2c3d4e5f6",
    required_samples: 60,
    readout_on: "2026-10-02",
    days_to_readout: 24,
    readout_due: false,
    spec_drift: false,
  };
  const pending = benchmarkCard();
  context.__test.renderGatePanel(pending, { gate: base }, {});
  assert.equal(pending.text("gate-samples"), "- / 60");
  assert.equal(pending.text("gate-health"), "-");
  assert.match(pending.text("gate-note"), /not reporting a sample count/);

  // Spec drift: the study running is not the study registered, so its
  // samples are withheld rather than counted toward the frozen gate.
  const drift = benchmarkCard();
  context.__test.renderGatePanel(drift, { gate: { ...base, spec_drift: true } }, {});
  assert.equal(drift.text("gate-samples"), "- / 60");
  assert.match(drift.text("gate-note"), /different gate spec/);
});

test("gate health reports the machinery, not the result", () => {
  const health = context.__test.gateHealthText;
  assert.equal(health({ decision_on_time: true, signal_hash_matched: true }, {}), "Sampling normally");
  assert.equal(health({ decision_on_time: false }, {}), "decision late");
  assert.equal(health({ signal_hash_matched: false }, {}), "signal hash mismatch");
  assert.equal(health(null, { book: { last_decision: { outcome: "rejected" } } }), "last decision rejected");
  assert.equal(health(null, { book: { daily_halted: true, last_decision: { outcome: "applied" } } }), "daily loss halt");
  assert.equal(health(null, { book: { equity_ready: false, last_decision: { outcome: "applied" } } }), "venue equity unavailable");
  // Nothing observed at all is "-", never a green "normal".
  assert.equal(health(null, {}), "-");
  // Engine B's halt lives under han_bridge, not book.
  // The label, never the producer's reason: a reason can embed the
  // number that caused it, and this text only ever renders on an α card.
  assert.equal(
    health(null, { han_bridge: { session_halt_reason: "max_session_loss_bps exceeded" } }),
    "session halt",
  );
  assert.equal(health(null, { han_bridge: { session_halt_reason: null } }), "Sampling normally");
  // A stale target is not sampling, whatever its last payload claimed
  // before it stopped arriving.
  assert.equal(
    health({ decision_on_time: true, signal_hash_matched: true }, {}, "stale"),
    "Not sampling (stale)",
  );
  assert.equal(health({ decision_on_time: true }, {}, "active"), "Sampling normally");

  // A producer can be alive and publishing while the study stops
  // accumulating samples -- the XSMOM watcher kept writing status
  // through the six-day gap that cost the track six marks
  // (bot-strategy#964/#695). The deadline is the producer's own, echoed
  // through the resolved gate.
  const overdue = { gate: { sample_overdue: true } };
  assert.equal(health({ decision_on_time: true }, {}, "active", overdue), "sample overdue");
  // The producer's own "late" flag is the same condition seen from the
  // other side, so it is not repeated as a second label.
  assert.equal(health({ decision_on_time: false }, {}, "active", overdue), "sample overdue");
  assert.equal(
    health({ decision_on_time: false, signal_hash_matched: false }, {}, "active", overdue),
    "sample overdue; signal hash mismatch",
  );
  assert.equal(
    health({ decision_on_time: true }, {}, "active", { gate: { sample_overdue: false } }),
    "Sampling normally",
  );
});

test("the sampling-health tooltip states when the next sample was due", () => {
  const card = benchmarkCard();
  const gate = {
    spec_hash: "b33440bde55908f2",
    required_samples: 91,
    readout_on: "2026-10-02",
    valid_samples: 61,
    next_sample_due_at: Date.UTC(2026, 8, 8, 1, 30) / 1000,
    sample_cadence_secs: 86400,
    sample_overdue: true,
  };
  context.__test.renderGatePanel(card, { gate }, {});
  assert.equal(card.text("gate-samples"), "61 / 91");
  const tip = card.querySelector('[data-field="gate-health"]').title;
  assert.match(tip, /Next sample due 2026-09-08 01:30 UTC \(every day\)\./);
  assert.equal(context.__test.formatCadence(86400), "day");
  assert.equal(context.__test.formatCadence(432000), "5 days");
  assert.equal(context.__test.formatCadence(3600), "hour");
  assert.equal(context.__test.formatCadence(0), "");
});

test("a blinded card names a halt without quoting the number that caused it", () => {
  const reason = "session loss $160.00 > limit $150.00";
  // Sampling health is only ever rendered for an α candidate, so it
  // labels the state and never copies the producer's reason.
  assert.equal(
    context.__test.gateHealthText(null, { han_bridge: { session_halt_reason: reason } }, "active", {}),
    "session halt",
  );
  assert.equal(
    context.__test.gateHealthText(null, { book: { session_halted: true, session_halt_reason: reason, last_decision: { outcome: "applied" } } }, "active", {}),
    "session halt",
  );
  // The book panel's own note row carries the reason for every other
  // target and the label for a blinded one.
  const book = { session_halted: true, session_halt_reason: reason, signal_status: "applied:abc", gross_usd: 1, net_usd: 1, equity_usd: 1 };
  assert.match(context.__test.bookViewModel(book).note, /\$160/);
  assert.equal(/\$160/.test(context.__test.bookViewModel(book, { blindResult: true }).note), false);

  // Every entry-blocking state counts, not only the book's and Engine
  // B's: a kill switch or a generic DD halt stops sampling too.
  assert.deepEqual(
    context.__test.entryBlockingHalts({ kill_switch_active: true }, { daily_risk: { risk_halted: true } }).join("; "),
    "kill switch engaged; daily DD halt",
  );
  assert.equal(
    context.__test.gateHealthText({ decision_on_time: true }, { session_risk: { session_halted: true } }, "active", {}),
    "session DD halt",
  );
  assert.equal(context.__test.entryBlockingHalts({}, {}).length, 0);
});

test("the Engine B halt row names the state on a blinded card", () => {
  const reason = "session loss $160.00 > limit $150.00";
  const hanBridge = { kr_primary_symbol: "SKHYNIXUSD", us_primary_symbol: "MU", session_halt_reason: reason };
  assert.equal(context.__test.hanBridgeViewModel(hanBridge).sessionHaltReason, reason);
  assert.equal(
    context.__test.hanBridgeViewModel(hanBridge, { blindResult: true }).sessionHaltReason,
    "session halt",
  );
  // A card with no halt still shows nothing rather than a label.
  assert.equal(
    context.__test.hanBridgeViewModel({ session_halt_reason: null }, { blindResult: true }).sessionHaltReason,
    null,
  );
});

test("an alpha card withholds the risk panel and the magnitudes in its halt tooltips", () => {
  const card = benchmarkCard();
  const data = {
    daily_risk: { daily_pnl: -12, daily_pnl_bps: -120, effective_max_daily_loss_bps: 200, risk_halted: true },
    session_risk: { dd_bps: 150, effective_max_session_loss_bps: 300, session_halted: true },
  };
  // Blinded: the panel is not rendered at all. The bars state the live
  // drawdown in bps against its threshold, which is the running result.
  context.__test.renderRiskPanel(card, data, { blindResult: true });
  assert.equal(card.querySelector('[data-field="risk-panel"]').hidden, true);
  assert.equal(card.text("daily-dd-text"), "");
  assert.equal(card.text("session-dd-text"), "");
});

test("alpha candidate cards hide equity, PnL, win rate and CAGR", () => {
  const card = benchmarkCard();
  const blinded = ["trading-headline", "trading-kv", "trading-stats-header", "trading-stats", "trading-chart"];
  context.__test.blindAlphaCandidate(card, true);
  for (const field of blinded) {
    assert.equal(card.querySelector(`[data-field="${field}"]`).hidden, true, field);
  }
  context.__test.blindAlphaCandidate(card, false);
  for (const field of blinded) {
    assert.equal(card.querySelector(`[data-field="${field}"]`).hidden, false, field);
  }
});

test("blinding an alpha card also keeps the book's equity off it", () => {
  const book = {
    instance_id: "xsmom-695",
    gross_usd: 2000,
    net_usd: -50,
    equity_usd: 1009.93,
    signal_status: "applied:abc123",
    last_decision: { key: "k", outcome: "applied", attempts: 1 },
  };
  // Equity against a known starting reference is the running result the
  // blinding exists to hide; gross and net say whether the book is
  // balanced, which is operational and stays.
  const blinded = context.__test.bookViewModel(book, { blindResult: true, pnlTotal: 9.93, maxDd: 0.5 });
  assert.equal(/equity/.test(blinded.exposure), false);
  assert.equal(/1,009|1009/.test(blinded.exposure), false);
  assert.match(blinded.exposure, /gross/);
  assert.match(blinded.exposure, /net exposure/);
  assert.equal(blinded.pnl, null);
  assert.equal(blinded.equity, null);
  // Every other target keeps them.
  const open = context.__test.bookViewModel(book, { pnlTotal: 9.93, maxDd: 0.5 });
  assert.match(open.equity, /1,009/);
  assert.match(open.pnl, /^\+\$9\.9/);
});

// The `hidden` attribute only sets `display: none` at the user-agent
// level, so an author `display` on the same element beats it. The DOM
// property assertions above cannot see that, so the stylesheet itself
// has to be checked: without this rule the α blinding is a no-op in a
// real browser.
test("hidden elements are actually hidden by the stylesheet", () => {
  // Strip comments first: the rule is explained in prose right above
  // itself, and a regex over the raw file would happily match the
  // explanation instead of the declaration.
  const css = fs.readFileSync(`${__dirname}/../web/styles.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
});

test("alpha bucket aggregates study count and the nearest readout, never performance", () => {
  const items = [
    { target: { bucket: "alpha_candidate", gate: { readout_on: "2026-10-02", days_to_readout: 24, readout_due: false } }, index: 0 },
    { target: { bucket: "alpha_candidate", gate: { readout_on: "2026-09-11", days_to_readout: 3, readout_due: false } }, index: 1 },
  ];
  const stats = context.__test.alphaAggregateStats(items);
  const stat = (label) => stats.find((s) => s.label === label);
  assert.equal(stat("Studies running").value, "2");
  // A stale target is still in the bucket but is not accumulating
  // samples; counting it as running overstates the experiment exactly
  // when it has stopped.
  const withStalled = context.__test.alphaAggregateStats([
    items[0],
    { target: { ...items[1].target, service_status: "stale" }, index: 1 },
  ]);
  assert.equal(withStalled.find((s) => s.label === "Studies running").value, "1 of 2");
  // A halted Engine B reports fine and takes no trades: healthy by the
  // fetch's standard, not sampling by the study's.
  const withHalted = context.__test.alphaAggregateStats([
    items[0],
    {
      target: {
        ...items[1].target,
        service_status: "active",
        status: { han_bridge: { session_halt_reason: "max_session_loss_bps exceeded" } },
      },
      index: 1,
    },
  ]);
  assert.equal(withHalted.find((s) => s.label === "Studies running").value, "1 of 2");
  // A kill switch blocks entries on a target that is otherwise
  // reporting fine, so it is not sampling either.
  const withKillSwitch = context.__test.alphaAggregateStats([
    items[0],
    { target: { ...items[1].target, service_status: "active", kill_switch_active: true, status: {} }, index: 1 },
  ]);
  assert.equal(withKillSwitch.find((s) => s.label === "Studies running").value, "1 of 2");
  // A drifted spec means every sample is withheld, so nothing the bot
  // produces can count toward the registered study.
  const withDrift = context.__test.alphaAggregateStats([
    items[0],
    {
      target: {
        ...items[1].target,
        service_status: "active",
        status: {},
        gate: { ...items[1].target.gate, spec_drift: true },
      },
      index: 1,
    },
  ]);
  assert.equal(withDrift.find((s) => s.label === "Studies running").value, "1 of 2");
  assert.equal(stat("Nearest readout").value, "2026-09-11 (3d)");
  // No money or performance figure may appear in this bucket's header.
  for (const entry of stats) {
    assert.equal(/USDC|PnL|CAGR|Calmar/.test(entry.value), false);
  }
  const dueStats = context.__test.alphaAggregateStats([
    { target: { gate: { readout_on: "2026-09-11", days_to_readout: 0, readout_due: true } }, index: 0 },
  ]);
  assert.equal(dueStats.find((s) => s.label === "Nearest readout").value, "2026-09-11 — due");
  assert.equal(context.__test.alphaAggregateStats([{ target: {}, index: 0 }]).find((s) => s.label === "Nearest readout").value, "-");
});

test("a withheld deadline clears the tooltip a reused card was showing", () => {
  // Cards are reused across polling ticks. After a spec drift resolveGate
  // deliberately withholds the deadline, and the health row kept showing
  // the previous one as if it still applied.
  const card = benchmarkCard();
  const base = { spec_hash: "a1b2c3d4e5f6a1b2", required_samples: 60, valid_samples: 12, readout_on: "2026-10-02" };
  context.__test.renderGatePanel(
    card,
    { gate: { ...base, next_sample_due_at: Date.UTC(2026, 8, 15, 12, 30) / 1000 }, status: {} },
    {},
  );
  const health = card.querySelector('[data-field="gate-health"]');
  assert.match(health.title, /Next sample due 2026-09-15 12:30 UTC/);

  context.__test.renderGatePanel(card, { gate: { ...base, spec_drift: true }, status: {} }, {});
  assert.equal(health.title, "");

  // An out-of-range deadline is withheld the same way, rather than taking
  // the render down.
  const bad = benchmarkCard();
  context.__test.renderGatePanel(
    bad,
    { gate: { ...base, next_sample_due_at: 1757942400123456789 }, status: {} },
    {},
  );
  assert.equal(bad.querySelector('[data-field="gate-health"]').title, "");
});

test("a producer that follows a study is not itself a study", () => {
  // The XSMOM rollout puts both in the alpha bucket, and the book runtime
  // has no `gate:` on purpose — the readout is computed from the shadow
  // ledger, not from its decisions. Counting it reported two running
  // studies for the one that is registered.
  const shadow = {
    target: {
      bucket: "alpha_candidate",
      service_status: "active",
      status: {},
      gate: { readout_on: "2026-10-02", days_to_readout: 24 },
    },
    index: 0,
  };
  const follower = {
    target: { bucket: "alpha_candidate", service_status: "active", status: {} },
    index: 1,
  };
  const running = context.__test
    .alphaAggregateStats([shadow, follower])
    .find((s) => s.label === "Studies running");
  assert.equal(running.value, "1");
  assert.match(running.title, /1 target\(s\) in this bucket follow a study/);

  // A failing follower does not drag the count down either.
  const withStalledFollower = context.__test
    .alphaAggregateStats([shadow, { target: { ...follower.target, service_status: "stale" }, index: 1 }])
    .find((s) => s.label === "Studies running");
  assert.equal(withStalledFollower.value, "1");

  // A bucket with no registered study says so rather than reporting "0".
  const noneRegistered = context.__test
    .alphaAggregateStats([follower])
    .find((s) => s.label === "Studies running");
  assert.equal(noneRegistered.value, "-");
  assert.match(noneRegistered.title, /No pre-registered study/);
});

test("an overdue sample is not a running study", () => {
  // The card already labels this target "sample overdue"; a header that
  // still counts it as running contradicts the row underneath it.
  const items = [
    { target: { bucket: "alpha_candidate", gate: { readout_on: "2026-10-02", days_to_readout: 24 } }, index: 0 },
    {
      target: {
        bucket: "alpha_candidate",
        service_status: "active",
        status: {},
        gate: { readout_on: "2026-09-11", days_to_readout: 3, sample_overdue: true },
      },
      index: 1,
    },
  ];
  const running = context.__test.alphaAggregateStats(items).find((s) => s.label === "Studies running");
  assert.equal(running.value, "1 of 2");
});

test("an out-of-range gate deadline never reaches toISOString", () => {
  // A producer can emit a nanosecond timestamp or math.MaxInt64 and the Go
  // decoder accepts it; toISOString throws a RangeError on one, and this
  // runs in the shared render loop, so one malformed gate would stop every
  // later card from refreshing.
  const { gateDeadlineText } = context.__test;
  assert.equal(gateDeadlineText(Date.UTC(2026, 8, 15, 12, 30) / 1000), "2026-09-15 12:30");
  for (const bad of [1757942400123456789, 9223372036854775807, -1, 0, NaN, Infinity, null, undefined, "soon"]) {
    assert.equal(gateDeadlineText(bad), null, `${bad} must not be formatted`);
  }
  // And the guard is not so tight it rejects a real forward-looking
  // deadline: this one is a year out.
  assert.ok(gateDeadlineText(Date.now() / 1000 + 365 * 86400));
});

test("accumulator keeps staking carry out of price beta", () => {
  const accumulator = { hype_balance: 12, hype_price_usdc: 100, staking_rewards_hype: 2 };
  const view = context.__test.accumulatorViewModel(accumulator, Date.now(), { spent_usdc: 700 });
  // 10 purchased HYPE marked at 100 against 700 spent. Counting the two
  // reward HYPE as price β would report 500 instead of 300.
  assert.equal(view.unrealizedPnlUsdc, 300);
  assert.equal(view.stakingRewards, "2 HYPE (200.0 USDC)");

  // A bot that does not report staking yet: everything held is treated
  // as purchased, and the carry row says nothing rather than zero.
  const noStaking = context.__test.accumulatorViewModel(
    { hype_balance: 12, hype_price_usdc: 100 },
    Date.now(),
    { spent_usdc: 700 },
  );
  assert.equal(noStaking.unrealizedPnlUsdc, 500);
  assert.equal(noStaking.stakingRewards, null);
});

test("accumulator counts HYPE sent to the custodian as still owned", () => {
  // 6 bought for 540; 4 sent to the designated parent to stake (#847).
  const accumulator = { hype_balance: 2, hype_price_usdc: 100, hype_transferred_to_custodian: 4 };
  const view = context.__test.accumulatorViewModel(accumulator, Date.now(), { spent_usdc: 540 });
  // Marking only the 2 left on the account would report -340.
  assert.equal(view.unrealizedPnlUsdc, 60);
  assert.equal(view.custodian, "4 HYPE");
  assert.equal(view.hype, "2 HYPE");

  // Nothing transferred yet, or a document without custody: no row.
  for (const custodian of [0, undefined]) {
    const none = context.__test.accumulatorViewModel(
      { hype_balance: 6, hype_price_usdc: 100, hype_transferred_to_custodian: custodian },
      Date.now(),
      { spent_usdc: 540 },
    );
    assert.equal(none.unrealizedPnlUsdc, 60);
    assert.equal(none.custodian, null);
  }
});

test("DCA benchmark row reports the edge in bps and withholds what it lacks", () => {
  const card = benchmarkCard();
  context.__test.renderAccumulatorDCA(card, {
    accumulator_dca: {
      window_start: "2026-09-01",
      coin: "HYPE",
      days: 2,
      dca_price_usd: 80,
      cost_basis_usd: 70,
      edge_bps: 1250,
    },
  });
  assert.equal(card.text("accumulator-basis"), "70.0 USDC");
  assert.equal(card.text("accumulator-dca-price"), "80.0 USDC");
  assert.equal(card.text("accumulator-edge"), "+1250 bps");
  assert.equal(card.text("accumulator-dca-label"), "Naive DCA (2d from 2026-09-01)");
  assert.equal(card.querySelector('[data-field="accumulator-dca-note"]').hidden, true);

  // Benchmark priced but nothing bought yet: the naive schedule's price
  // stands, the bot's does not get invented from the mark.
  const partial = benchmarkCard();
  context.__test.renderAccumulatorDCA(partial, {
    accumulator_dca: { window_start: "2026-09-01", coin: "HYPE", days: 2, dca_price_usd: 80 },
  });
  assert.equal(partial.text("accumulator-basis"), "-");
  assert.equal(partial.text("accumulator-edge"), "-");
  assert.match(partial.text("accumulator-dca-note"), /purchase journal/);

  // Execution edge row: hidden without fills_address, a number with it,
  // the reason when configured but unavailable.
  assert.equal(card.querySelector('[data-field="accumulator-exec-row"]').hidden, true);
  const exec = benchmarkCard();
  context.__test.renderAccumulatorDCA(exec, {
    accumulator_dca: {
      window_start: "2026-09-10", days: 19, dca_price_usd: 86.56, cost_basis_usd: 91.3, edge_bps: -547,
      execution: { benchmark_price_usd: 91.23, cost_basis_usd: 91.3, edge_bps: -7.4, fills: 13, usd_total: 881.36, since_ms: Date.UTC(2026, 8, 10) },
    },
  });
  assert.equal(exec.querySelector('[data-field="accumulator-exec-row"]').hidden, false);
  assert.equal(exec.text("accumulator-exec-edge"), "-7 bps");
  assert.equal(exec.text("accumulator-exec-label"), "Execution edge (13 fills since 2026-09-10)");
  assert.equal(exec.text("accumulator-edge"), "-547 bps");
  const execFailed = benchmarkCard();
  context.__test.renderAccumulatorDCA(execFailed, {
    accumulator_dca: { window_start: "2026-09-10", days: 19, dca_price_usd: 86.56, execution_error: "account fills unavailable" },
  });
  assert.equal(execFailed.querySelector('[data-field="accumulator-exec-row"]').hidden, false);
  assert.equal(execFailed.text("accumulator-exec-edge"), "account fills unavailable");

  const missing = benchmarkCard();
  context.__test.renderAccumulatorDCA(missing, { accumulator_dca_error: "DCA window not configured" });
  assert.equal(missing.text("accumulator-dca-price"), "-");
  assert.equal(missing.text("accumulator-dca-note"), "DCA window not configured");
});

// --- Venue solvency on a blinded card (bot-strategy#919) -------------

test("venue equity and unrealized render on the han bridge panel", () => {
  const hanBridge = hanBridgeV2Fixture.han_bridge;
  const model = context.__test.hanBridgeViewModel(hanBridge, {
    hasPosition: true,
  });
  assert.equal(model.venueEquity.label, "$5,002.31");
  assert.equal(
    model.venueEquity.tone,
    "neutral",
    "a 12 s old reading is current; no age annotation",
  );
  assert.equal(model.venueAvailable, "$4,952.06");
  assert.equal(model.unrealized.label, "$2.31");
  assert.equal(model.unrealized.tone, "ok");
});

test("solvency survives alpha-candidate blinding, unlike the halt reason", () => {
  // The card blinds performance. Whether the account can still place an
  // order is safety, and must come through (deploy/alpha-gate.md).
  const model = context.__test.hanBridgeViewModel(
    { ...hanBridgeV2Fixture.han_bridge, session_halt_reason: "session loss $60.00 > limit $50.00" },
    { hasPosition: true, blindResult: true },
  );
  assert.equal(model.venueEquity.label, "$5,002.31");
  assert.equal(model.unrealized.label, "$2.31");
  assert.equal(
    model.sessionHaltReason,
    "session halt",
    "the halt reason is still blinded — it embeds the running loss",
  );
});

test("a stale equity reading is annotated with its age, not shown bare", () => {
  const fresh = context.__test.hanBridgeViewModel({
    venue_solvency_reported: true,
    venue_equity_usd: 5000,
    venue_equity_age_secs: 300,
  });
  assert.equal(fresh.venueEquity.label, "$5,000.00", "exactly at the bound is still current");
  assert.equal(fresh.venueEquity.tone, "neutral");

  const stale = context.__test.hanBridgeViewModel({
    venue_solvency_reported: true,
    venue_equity_usd: 5000,
    venue_equity_age_secs: 3600,
  });
  assert.equal(stale.venueEquity.label, "$5,000.00 · 1h old");
  assert.equal(stale.venueEquity.tone, "warn");
});

test("the producer's own stale flag is enough, whatever the age says", () => {
  // The age is an approximation of the venue sample's age; the flag is
  // exact. A one-second-old reading whose last refresh failed is not
  // current (pairtrade#316 Codex P2).
  const model = context.__test.hanBridgeViewModel({
    venue_solvency_reported: true,
    venue_equity_usd: 5000,
    venue_equity_age_secs: 1,
    venue_equity_stale: true,
  });
  assert.equal(model.venueEquity.tone, "warn");
});

test("a frozen status payload cannot keep a reading looking current", () => {
  // Emitted at age 290 s, then the producer stopped writing an hour ago.
  // Judging on the published age alone would call this current forever.
  const hanBridge = {
    venue_solvency_reported: true,
    venue_equity_usd: 5000,
    venue_equity_age_secs: 290,
  };
  const now = 1_800_000_000;
  const live = context.__test.hanBridgeViewModel(hanBridge, {
    statusTsSecs: now,
    nowSecs: now,
  });
  assert.equal(live.venueEquity.tone, "neutral", "just written: still current");

  const frozen = context.__test.hanBridgeViewModel(hanBridge, {
    statusTsSecs: now - 3600,
    nowSecs: now,
  });
  assert.equal(frozen.venueEquity.tone, "warn");
  assert.equal(
    frozen.venueEquity.label,
    "$5,000.00 · 1h4m old",
    "the displayed age counts the time the document sat still",
  );
});

test("absent, null and zero equity are three different things", () => {
  // A producer predating #919 has no such concept: no row at all. It
  // does not send the flag, and it also would not send the value -- but
  // the flag is what decides, because the Go API re-encodes nil as null
  // and key presence does not survive that trip.
  const older = context.__test.hanBridgeViewModel({});
  assert.equal(older.venueEquity, null);
  assert.equal(older.venueAvailable, null);
  const olderThroughGo = context.__test.hanBridgeViewModel({
    venue_equity_usd: null,
    venue_available_usd: null,
  });
  assert.equal(
    olderThroughGo.venueEquity,
    null,
    "nulls the API invented for an unsupporting producer must not become a row",
  );

  // A current producer that has not read the account yet: solvency is
  // UNKNOWN, which is a finding and must stay on screen.
  const unknown = context.__test.hanBridgeViewModel({
    venue_solvency_reported: true,
    venue_equity_usd: null,
    venue_available_usd: null,
  });
  assert.equal(unknown.venueEquity.label, "-");
  assert.equal(unknown.venueEquity.tone, "warn");
  assert.equal(unknown.venueAvailable, "-");

  // A real zero is an alarm and must render as one.
  const broke = context.__test.hanBridgeViewModel({
    venue_solvency_reported: true,
    venue_equity_usd: 0,
  });
  assert.equal(broke.venueEquity.label, "$0.00");
});

test("an unmanaged exposure gets no unrealized row either", () => {
  // The producer marks only the position it opened, so a "-" here on a
  // day Engine B took nothing would read as "holding, cannot mark".
  const model = context.__test.hanBridgeViewModel(
    { unrealized_pnl_usd_mid_estimate: null },
    { hasPosition: true },
  );
  assert.equal(model.unrealized, null);
});

test("unrealized shows only while holding, and null then is itself the finding", () => {
  assert.equal(
    context.__test.hanBridgeViewModel(
      { unrealized_pnl_usd_mid_estimate: 2.31 },
      { hasPosition: false },
    ).unrealized,
    null,
    "flat: no row at all",
  );
  const noMark = context.__test.hanBridgeViewModel(
    { managed_position_open: true, unrealized_pnl_usd_mid_estimate: null },
    { hasPosition: true },
  );
  assert.equal(
    noMark.unrealized.label,
    "-",
    "holding with no trustworthy mark must stay visible",
  );
  const losing = context.__test.hanBridgeViewModel(
    { managed_position_open: true, unrealized_pnl_usd_mid_estimate: -4.5 },
    { hasPosition: true },
  );
  assert.equal(losing.unrealized.label, "-$4.50");
  assert.equal(losing.unrealized.tone, "warn");
});

// --- Session schedule row (bot-strategy#919 follow-up) ---------------

const SESSION = {
  // 2026-09-10: t0 00:00, t1 06:30, t2 13:30 UTC, in microseconds.
  window: [1788998400000000, 1789021800000000, 1789047000000000],
  t1: 1789021800,
  t2: 1789047000,
};

test("the schedule row counts down to whatever the session is still waiting for", () => {
  const schedule = context.__test.hanBridgeScheduleViewModel;

  // Before the entry decision.
  const beforeEntry = schedule({
    window: SESSION.window,
    nowSecs: SESSION.t1 - 3 * 3600 - 12 * 60,
  });
  assert.equal(beforeEntry.label, "Entry");
  assert.equal(beforeEntry.text, "06:30 UTC · in 3h12m");
  assert.equal(beforeEntry.tone, "neutral");

  // Holding, exit still ahead.
  const holding = schedule({
    window: SESSION.window,
    managedPositionOpen: true,
    dayEntered: true,
    nowSecs: SESSION.t2 - 2 * 3600 - 33 * 60,
  });
  assert.equal(holding.label, "Exit");
  assert.equal(holding.text, "13:30 UTC · in 2h33m");
  assert.equal(holding.tone, "neutral");
});

test("an exit that was due and has not happened is the row's real job", () => {
  const schedule = context.__test.hanBridgeScheduleViewModel;
  const deadline = SESSION.t2 + 900;

  // Past the scheduled exit, still inside its window.
  const late = schedule({
    window: SESSION.window,
    managedPositionOpen: true,
    dayEntered: true,
    exitDeadlineSecs: deadline,
    statusTsSecs: SESSION.t2 + 5 * 60,
    nowSecs: SESSION.t2 + 5 * 60,
  });
  assert.equal(late.text, "due 13:30 UTC · 5m late");
  assert.equal(late.tone, "warn");

  // Past the emergency threshold, and the producer was running then:
  // the engine has stopped waiting for the boundary and is forcing a
  // close. An escalation, not an abandonment -- it retries harder past
  // this point, not less (pairtrade#319 Codex review).
  const escalating = schedule({
    window: SESSION.window,
    managedPositionOpen: true,
    dayEntered: true,
    exitDeadlineSecs: deadline,
    statusTsSecs: SESSION.t2 + 3600,
    nowSecs: SESSION.t2 + 3600,
  });
  assert.equal(escalating.text, "force-closing since 13:45 UTC · 1h late");
  assert.equal(escalating.tone, "warn");
});

test("escalation is only claimed when the producer was still running for it", () => {
  // The payload froze five minutes after t2 and the browser clock has
  // since run past the threshold. The engine may never have reached it,
  // so the honest reading is the plain overdue one (PR #47 Codex review).
  const frozen = context.__test.hanBridgeScheduleViewModel({
    window: SESSION.window,
    managedPositionOpen: true,
    dayEntered: true,
    exitDeadlineSecs: SESSION.t2 + 900,
    statusTsSecs: SESSION.t2 + 5 * 60,
    nowSecs: SESSION.t2 + 3600,
  });
  assert.equal(frozen.text, "due 13:30 UTC · 1h late");
  assert.equal(frozen.tone, "warn");
});

test("an unmanaged exposure is not an Engine B exit", () => {
  // `has_position` counts exposures adopted from the exchange or left
  // by a former primary symbol. On a no-signal day that flag is true
  // while Engine B opened nothing, and this row must stay silent rather
  // than announce an exit for a position it never took.
  assert.equal(
    context.__test.hanBridgeScheduleViewModel({
      window: SESSION.window,
      managedPositionOpen: false,
      dayEntered: true,
      dayExited: false,
      nowSecs: SESSION.t2 + 3600,
    }),
    null,
  );
});

test("the schedule row is absent whenever nothing is pending", () => {
  const schedule = context.__test.hanBridgeScheduleViewModel;

  // A non-session day: no window at all.
  assert.equal(schedule({ nowSecs: SESSION.t1 }), null);
  assert.equal(schedule({ window: [1, 2], nowSecs: SESSION.t1 }), null);

  // Already exited. `has_position` counts unmanaged exposures too, so
  // a day can be exited while something this engine does not trade is
  // still on the account -- and that must not be reported as a late
  // exit, which is a different (and alarming) thing. Written with
  // hasPosition true on purpose: with it false the row would come out
  // null anyway and the assertion would pass for the wrong reason.
  assert.equal(
    schedule({
      window: SESSION.window,
      dayEntered: true,
      dayExited: true,
      managedPositionOpen: true,
      nowSecs: SESSION.t2 + 60,
    }),
    null,
  );

  // Entry decision made, no position: a no-signal day has nothing left
  // to wait for, and half a countdown to an event that will not happen
  // is worse than no row.
  assert.equal(
    schedule({
      window: SESSION.window,
      dayEntered: true,
      managedPositionOpen: false,
      nowSecs: SESSION.t1 + 60,
    }),
    null,
  );
});

test("the schedule is stated in UTC, matching the runbook and the journal", () => {
  const schedule = context.__test.hanBridgeScheduleViewModel;
  const row = schedule({
    window: SESSION.window,
    managedPositionOpen: true,
    dayEntered: true,
    nowSecs: SESSION.t2 - 60,
  });
  assert.match(
    row.text,
    /^13:30 UTC/,
    "a time silently rendered in the viewer's zone would be read against a runbook that means something else",
  );
});

test("hedge holder view model: holding, lopsided, halted, flat", () => {
  const fixture = JSON.parse(fs.readFileSync(`${__dirname}/fixtures/hedge-holder-status-v1.json`, "utf8"));
  assert.equal(context.__test.isHedgeHolderStatus(fixture), true);
  assert.equal(context.__test.isHedgeHolderHalted(fixture), false);
  const held = context.__test.hedgeHolderViewModel(fixture.hedge_holder, Date.now(), fixture);
  assert.equal(held.mode.label, "Holding");
  assert.equal(held.header, "Points hedge (RH long / Core short)");
  assert.equal(held.headroomLabel, "Liq. headroom (RH / Core)");
  assert.equal(held.basisLabel, "Basis (RH − Core)");
  assert.equal(held.points.label, "7.00 points");
  assert.equal(held.books, null);
  assert.equal(held.uncertain, null);
  // Without the surrounding status there is no symbol to name.
  assert.equal(context.__test.hedgeHolderViewModel(fixture.hedge_holder).book, "0.247 / 0.247 (target 0.247 ≈ 20,000.0 USDC)");
  assert.equal(held.mode.tone, "ok");
  assert.equal(held.book, "0.247 / 0.247 BTC (target 0.247 ≈ 20,000.0 USDC)");
  assert.equal(held.net.label, "yes");
  assert.equal(held.net.tone, "ok");
  assert.equal(held.headroom.label, "21.1% / 18.8%");
  assert.equal(held.headroom.tone, "neutral");
  assert.equal(held.basis, "+3.10 bps");
  assert.equal(held.pnl, "-4.0 USDC");
  assert.equal(held.halt, null);
  assert.equal(held.feed, null);

  // Venue outage (Core 502/503 on 2026-09-20): the producer keeps
  // publishing from its last good snapshot; the Feed row names the reason
  // and dates the frozen figures, the mode is left alone (the book is
  // still held, nothing was sent).
  const nowMs = (fixture.hedge_holder.snapshot_at + 10 * 60) * 1000;
  const outage = context.__test.hedgeHolderViewModel(
    { ...fixture.hedge_holder, feed_problem: 'venue unreachable: short get_ticker BTC: Transient("recentTrades HTTP 503")' },
    nowMs,
  );
  assert.equal(outage.mode.label, "Holding");
  assert.equal(
    outage.feed,
    'venue unreachable: short get_ticker BTC: Transient("recentTrades HTTP 503") · figures as of 10:02Z (10m old)',
  );
  // Before the first successful read there is nothing to date.
  const neverRead = context.__test.hedgeHolderViewModel(
    { ...fixture.hedge_holder, feed_problem: "venue unreachable: long get_positions", snapshot_at: null },
    nowMs,
  );
  assert.equal(neverRead.feed, "venue unreachable: long get_positions · no venue read yet");
  // The field absent (a producer older than this row) → no row.
  const legacy = { ...fixture.hedge_holder };
  delete legacy.feed_problem;
  assert.equal(context.__test.hedgeHolderViewModel(legacy).feed, null);

  // A collapsed card must not hide the outage behind a green header and a
  // frozen equity headline: the feed problem is degraded (unhealthy
  // target, header label) without being a halt.
  const blind = { ...fixture, hedge_holder: { ...fixture.hedge_holder, feed_problem: "venue unreachable: short get_ticker BTC" } };
  assert.equal(context.__test.isHedgeHolderFeedBlind(blind), true);
  assert.equal(context.__test.isHedgeHolderFeedBlind(fixture), false);
  assert.equal(context.__test.isHedgeHolderFeedBlind({ hedge_holder: { ...fixture.hedge_holder, feed_problem: "" } }), false);
  assert.equal(context.__test.isHedgeHolderHalted(blind), false);
  assert.equal(context.__test.isTargetUnhealthy({ service_status: "active", status: blind }), true);
  assert.equal(context.__test.isTargetUnhealthy({ service_status: "active", status: fixture }), false);
  assert.equal(context.__test.entryBlockingHalts({}, blind).join("; "), "feed problem");
  assert.equal(context.__test.entryBlockingHalts({}, fixture).length, 0);

  // Mid-build: one clip filled long only → Building, legs not equal (warn past tolerance).
  const building = context.__test.hedgeHolderViewModel({
    ...fixture.hedge_holder,
    net_qty: 0.123,
    net_usd: 10000,
    legs: { long: { ...fixture.hedge_holder.legs.long, qty: 0.123 }, short: { ...fixture.hedge_holder.legs.short, qty: 0, liq_headroom_pct: null } },
  });
  assert.equal(building.mode.label, "Building");
  assert.equal(building.net.tone, "warn");
  assert.equal(building.net.label, "off by +10,000.0 USDC (tol 500.0 USDC)");
  assert.equal(building.headroom.label, "21.1% / -");

  // Liquidation guard fired: halted, Exited, low headroom flagged, halt row carries the reason.
  const halted = context.__test.hedgeHolderViewModel({
    ...fixture.hedge_holder,
    mode: "Exited",
    exit_reason: "liq_guard",
    halted: true,
    halt_reason: "liq_guard: short venue headroom 7.9% < 8.0%",
    legs: { ...fixture.hedge_holder.legs, short: { ...fixture.hedge_holder.legs.short, liq_headroom_pct: 7.9 } },
  });
  assert.equal(halted.mode.label, "Halted (Exited)");
  assert.equal(halted.mode.tone, "warn");
  assert.equal(halted.headroom.tone, "warn");
  assert.equal(halted.halt, "liq_guard: short venue headroom 7.9% < 8.0%");
  assert.equal(context.__test.isHedgeHolderHalted({ hedge_holder: { halted: true } }), true);

  // Flat and Off: nothing held, no target.
  const flat = context.__test.hedgeHolderViewModel({ mode: "Off", halted: false, target_qty: 0, legs: {} });
  assert.equal(flat.header, "Points hedge");
  assert.equal(flat.headroomLabel, "Liq. headroom (long / short)");
  assert.equal(flat.points.label, "n/a");
  assert.equal(flat.mode.label, "Off");
  assert.equal(flat.mode.tone, "neutral");
  assert.equal(flat.book, "flat");
  assert.equal(flat.headroom.label, "- / -");
  assert.equal(flat.pnl, "-");
});

test("hedge holder renders into the card rows and counts as a fleet halt", () => {
  const fixture = JSON.parse(fs.readFileSync(`${__dirname}/fixtures/hedge-holder-status-v1.json`, "utf8"));
  const fields = new Map();
  const card = { querySelector(selector) {
    if (!fields.has(selector)) fields.set(selector, { textContent: "", hidden: null, classList: { add() {}, remove() {} } });
    return fields.get(selector);
  } };
  context.__test.renderHedgeHolderStatus(card, fixture.hedge_holder);
  const value = (name) => fields.get(`[data-field="${name}"]`).textContent;
  assert.equal(value("hedge-mode"), "Holding");
  assert.equal(value("hedge-basis"), "+3.10 bps");
  assert.equal(fields.get('[data-field="hedge-halt-row"]').hidden, true);
  assert.equal(fields.get('[data-field="hedge-feed-row"]').hidden, true);
  // A feed problem shows its row (and hides again once the feed is back).
  context.__test.renderHedgeHolderStatus(card, { ...fixture.hedge_holder, feed_problem: "venue unreachable: short get_ticker BTC" });
  assert.equal(fields.get('[data-field="hedge-feed-row"]').hidden, false);
  assert.match(value("hedge-feed"), /^venue unreachable: short get_ticker BTC · figures as of 10:02Z/);
  context.__test.renderHedgeHolderStatus(card, fixture.hedge_holder);
  assert.equal(fields.get('[data-field="hedge-feed-row"]').hidden, true);
  assert.equal(value("hedge-feed"), "");

  context.__test.updateFleetSummary([
    { service_status: "active", status: { ...fixture, hedge_holder: { ...fixture.hedge_holder, halted: true } } },
  ]);
  const fleetValue = (name) => fleetFields.get(`[data-field="${name}"]`).textContent;
  assert.equal(fleetValue("fleet-halts"), "1");
  // Two legs on two venues are one hedge, not two pairtrade pairs.
  assert.equal(fleetValue("fleet-positions-total"), "1");
  // ... and so is a single leg (mid-build, or one side closed by a guard):
  // never the pairtrade "0.5 pairs".
  context.__test.updateFleetSummary([
    { service_status: "active", status: { ...fixture, position_count: 1, positions: [fixture.positions[0]] } },
  ]);
  assert.equal(fleetValue("fleet-positions-total"), "1");
  assert.equal(fleetValue("fleet-halts"), "0");
  // A halted holder is an unhealthy target (services down), like a halted book.
  assert.equal(context.__test.isTargetUnhealthy({ service_status: "active", status: { ...fixture, hedge_holder: { ...fixture.hedge_holder, halted: true } } }), true);
  assert.equal(context.__test.isTargetUnhealthy({ service_status: "active", status: fixture }), false);
});

// Second hedge holder (bot-strategy#1123): Arcus long / Lighter Core short
// on QQQ. Same card, labelled from the legs; Arcus points are not
// collected, so the points row is n/a rather than RH's series.
test("arcus hedge holder: legs named from the producer, QQQ book, points n/a", () => {
  const fixture = JSON.parse(fs.readFileSync(`${__dirname}/fixtures/hedge-holder-arcus-status-v1.json`, "utf8"));
  const view = context.__test.hedgeHolderViewModel(fixture.hedge_holder, Date.now(), fixture);
  assert.equal(view.header, "Points hedge (Arcus long / Core short)");
  assert.equal(view.headroomLabel, "Liq. headroom (Arcus / Core)");
  assert.equal(view.basisLabel, "Basis (Arcus − Core)");
  assert.equal(view.mode.label, "Holding");
  assert.equal(view.book, "9.973 / 9.973 QQQ (target 9.973 ≈ 7,500.0 USDC)");
  assert.equal(view.headroom.label, "31.0% / 31.3%");
  assert.equal(view.books, null);
  assert.equal(view.points.label, "n/a");
  assert.match(view.points.title, /Arcus points are not collected/);
  // Even if a subsidy block appeared, the n/a branch is only for its absence.
  const withLedger = context.__test.hedgeHolderViewModel(fixture.hedge_holder, Date.now(), {
    ...fixture,
    subsidy: { unit: "points", units_total: 1.5 },
  });
  assert.equal(withLedger.points.label, "1.50 points");
  // The symbol falls back to the only book when the top level lacks it.
  const noSymbol = context.__test.hedgeHolderViewModel(fixture.hedge_holder, Date.now(), { ...fixture, symbol: undefined });
  assert.equal(noSymbol.book, "9.973 / 9.973 QQQ (target 9.973 ≈ 7,500.0 USDC)");
  // An unsettled order names its symbol.
  const uncertain = context.__test.hedgeHolderViewModel(
    { ...fixture.hedge_holder, uncertain_orders: { QQQ: { leg: "long" } } },
    Date.now(),
    fixture,
  );
  assert.equal(uncertain.uncertain, "QQQ awaiting the venue");

  const fields = new Map();
  const card = { querySelector(selector) {
    if (!fields.has(selector)) fields.set(selector, { textContent: "", title: "", hidden: null, classList: { add() {}, remove() {} } });
    return fields.get(selector);
  } };
  context.__test.renderHedgeHolderStatus(card, fixture.hedge_holder, fixture);
  const value = (name) => fields.get(`[data-field="${name}"]`).textContent;
  assert.equal(value("hedge-header"), "Points hedge (Arcus long / Core short)");
  assert.equal(value("hedge-points"), "n/a");
  assert.equal(fields.get('[data-field="hedge-books-row"]').hidden, true);
  assert.equal(fields.get('[data-field="hedge-uncertain-row"]').hidden, true);
});

test("multi-symbol hedge holder lists its books", () => {
  const fixture = JSON.parse(fs.readFileSync(`${__dirname}/fixtures/hedge-holder-status-v1.json`, "utf8"));
  const view = context.__test.hedgeHolderViewModel(
    { ...fixture.hedge_holder, books: { BTC: { mode: "On" }, META: { mode: "On" }, AMZN: { mode: "Off" } } },
    Date.now(),
    fixture,
  );
  assert.equal(view.books, "3 (2 On): AMZN, BTC, META");
  assert.equal(view.book, "0.247 / 0.247 BTC (target 0.247 ≈ 20,000.0 USDC)");
  // The API drops the producer's top-level symbol: the primary book is the
  // one whose target and long mark the top-level legs carry.
  const matched = context.__test.hedgeHolderViewModel(
    {
      ...fixture.hedge_holder,
      books: {
        BTC: { mode: "On", target_qty: 0.247, mark_long: 81349.4 },
        META: { mode: "On", target_qty: 13.6, mark_long: 731.3 },
      },
    },
    Date.now(),
    { ...fixture, symbol: undefined },
  );
  assert.equal(matched.book, "0.247 / 0.247 BTC (target 0.247 ≈ 20,000.0 USDC)");
});

// A configured service with no status object yet renders as "not
// started": not down, not stale, no error (bot-strategy#1123).
test("a not-started target is neither unhealthy nor counted as down", () => {
  const target = { name: "Arcus×Core QQQ hedge (#1123)", service: "debot-xvenue-hedge-arcus", service_status: "not_started", bucket: "subsidy" };
  assert.equal(context.__test.isTargetUnhealthy(target), false);
  assert.equal(context.__test.isTargetUnhealthy({ ...target, service_status: "stale" }), true);
  context.__test.updateFleetSummary([target]);
  assert.equal(fleetFields.get('[data-field="fleet-services-down"]').textContent, "0");
  // The subsidy bucket's aggregate skips it without breaking.
  const stats = context.__test.subsidyAggregateStats([{ target, index: 0 }]);
  assert.equal(stats[0].label, "Cost paid");
  assert.equal(stats[0].value, "-");
});

// ---- Arcus presence runtime (bot-strategy#1093) ----------------------------
const arcusFixture = () => ({
  market: "SPY-USD",
  mode: "live",
  state: "quoting",
  plan: "quote",
  plan_reason: "",
  halt: null,
  quote_offset_bps: 5,
  repeg_band_bps: 2,
  book: { bid: 770.62, ask: 770.63 },
  quotes: {
    bid: { px: 770.32, qty: 3.24374, notional_usd: 2498.6, dist_touch_bps: 3.893, filled: 0 },
    ask: { px: 771.11, qty: 3.24374, notional_usd: 2501.2, dist_touch_bps: 6.229, filled: 0 },
  },
  inventory: { qty: 0, usd: 0, avg_px: 0, opened_at_ms: null },
  pnl: { daily_net: -1.25, cum_net: -28.8327, cum_realized: -25.7125, cum_fees: 3.1202, daily_stop_usd: 5, cum_stop_usd: 50, remaining_daily_usd: 3.75, remaining_cum_usd: 21.1673 },
  volume: { day: 0, cum: 201901.61, cum_maker: 188034.22, cum_taker: 13867.39, fills: 420, maker_share: 0.9313 },
  presence: { window_secs: 86400, covered_secs: 7200, samples: 360, quoting_fraction: 0.975, requotes: 12 },
  api_key: { valid_until: "2027-03-30T06:32:00Z", days_left: 177.5, warn: false, expired: false },
});

test("arcus presence card: quoting state, quotes with distance and size, stops and presence", () => {
  const view = context.__test.arcusVolViewModel(arcusFixture(), "active");
  assert.equal(JSON.stringify(view.state), JSON.stringify({ label: "QUOTING", tone: "ok" }));
  assert.equal(view.market, "SPY-USD · live · rests 5.0 bp behind ±2.0 bp");
  assert.equal(view.quotes, "770.32 (3.9 bp) × $2,499 / 771.11 (6.2 bp) × $2,501");
  assert.equal(view.book, "770.62 / 770.63");
  assert.equal(view.inventory, "flat");
  assert.equal(view.pnlToday.label, "−$1.25 · $3.75 left of $5.00 stop");
  assert.equal(view.pnlCum.label, "−$28.83 · $21.17 left of $50.00 stop");
  assert.equal(view.volume, "$0 today · 420 fills lifetime · 93% maker");
  assert.equal(view.presence, "98% quoting over 2.0h · 12 re-pegs");
  assert.equal(JSON.stringify(view.key), JSON.stringify({ label: "177 d left (2027-03-30)", tone: "ok", show: true }));
  assert.equal(view.halt, null);
  assert.equal(context.__test.isArcusVolDegraded(arcusFixture()), false);
});

test("arcus presence card: pulled, flattening, halted, stale and unavailable states", () => {
  const pulled = context.__test.arcusVolViewModel({ ...arcusFixture(), state: "pulled", plan: "pull:stale_book", plan_reason: "stale_book", quotes: { bid: null, ask: null }, book: null });
  assert.equal(JSON.stringify(pulled.state), JSON.stringify({ label: "PULLED (stale_book)", tone: "neutral" }));
  assert.equal(pulled.quotes, "— / —");
  assert.equal(pulled.book, "—");
  const flattening = context.__test.arcusVolViewModel({ ...arcusFixture(), state: "pulled", plan: "flatten:MaxHold", plan_reason: "MaxHold" });
  assert.equal(flattening.state.label, "FLATTENING (MaxHold)");
  const placing = context.__test.arcusVolViewModel({ ...arcusFixture(), quotes: { bid: arcusFixture().quotes.bid, ask: null } });
  assert.equal(placing.state.label, "QUOTING (placing)");
  const halted = { ...arcusFixture(), state: "halted", plan: "pull:halt", halt: "daily_stop" };
  const haltedView = context.__test.arcusVolViewModel(halted);
  assert.equal(JSON.stringify(haltedView.state), JSON.stringify({ label: "HALTED (daily stop)", tone: "warn" }));
  assert.equal(haltedView.halt, "daily_stop");
  assert.equal(context.__test.isArcusVolHalted({ arcus_vol: halted }), true);
  assert.equal(context.__test.isArcusVolDegraded(halted), true);
  assert.equal(context.__test.arcusVolHaltLabel({ halt: "sticky: cum_stop" }), "sticky halt (cum_stop)");
  assert.equal(context.__test.arcusVolHaltLabel({ halt: "kill_switch" }), "kill switch");
  const stale = context.__test.arcusVolViewModel({ ...arcusFixture(), state: "stale" });
  assert.equal(JSON.stringify(stale.state), JSON.stringify({ label: "STALE", tone: "warn" }));
  assert.equal(context.__test.isArcusVolDegraded({ ...arcusFixture(), state: "stale" }), true);
  // A fresh payload whose service went stale by the dashboard's own clock also reads STALE.
  assert.equal(context.__test.arcusVolViewModel(arcusFixture(), "stale").state.label, "STALE");
  const unavailable = context.__test.arcusVolViewModel({ state: "unavailable" });
  assert.equal(JSON.stringify(unavailable.state), JSON.stringify({ label: "UNAVAILABLE", tone: "warn" }));
  assert.equal(unavailable.quotes, "— / —");
  assert.equal(unavailable.inventory, "—");
  assert.equal(unavailable.pnlToday.label, "—");
  assert.equal(unavailable.presence, "—");
  assert.equal(unavailable.key, null);
});

test("arcus presence card: api key warning tones and missing display values", () => {
  const warn = context.__test.arcusVolViewModel({ ...arcusFixture(), api_key: { valid_until: "2026-10-20T00:00:00Z", days_left: 17, warn: true, expired: false } });
  // 8–30 d is amber (caution); ≤ 7 d and expired are the red tone-warn.
  assert.equal(JSON.stringify(warn.key), JSON.stringify({ label: "17 d left (2026-10-20)", tone: "caution", show: true }));
  const redView = context.__test.arcusVolViewModel({ ...arcusFixture(), api_key: { valid_until: "2026-10-05T00:00:00Z", days_left: 2, warn: true, expired: false } });
  assert.equal(redView.key.tone, "warn");
  const red = { ...arcusFixture(), api_key: { valid_until: "2026-10-05T00:00:00Z", days_left: 2, warn: true, expired: false } };
  assert.equal(context.__test.isArcusVolKeyRed(red), true);
  const expired = context.__test.arcusVolViewModel({ ...arcusFixture(), api_key: { valid_until: "2026-10-01T00:00:00Z", days_left: -2, warn: true, expired: true } });
  assert.equal(expired.key.label, "EXPIRED 2026-10-01");
  assert.equal(expired.key.tone, "warn");
  // No stops / key configured: the figures render without the stop suffix and no key row.
  const bare = context.__test.arcusVolViewModel({ ...arcusFixture(), pnl: { daily_net: 0.5, cum_net: -3 }, api_key: null, presence: null, volume: { day: 1200, fills: 2 } });
  assert.equal(bare.pnlToday.label, "$0.50");
  assert.equal(bare.pnlCum.label, "−$3.00");
  assert.equal(bare.key, null);
  assert.equal(bare.presence, "—");
  assert.equal(bare.volume, "$1,200 today · 2 fills lifetime");
  // Absent optional figures stay absent: null stops never read as a $0.00
  // stop, and no maker share is shown before the first fill.
  const nulls = context.__test.arcusVolViewModel({ ...arcusFixture(),
    pnl: { daily_net: -1.25, cum_net: -3, daily_stop_usd: null, cum_stop_usd: null, remaining_daily_usd: null, remaining_cum_usd: null },
    volume: { day: "0", cum: "0", fills: 0, maker_share: null } });
  assert.equal(nulls.pnlToday.label, "−$1.25");
  assert.equal(nulls.pnlCum.label, "−$3.00");
  assert.equal(nulls.volume, "$0 today · 0 fills lifetime");
  assert.equal(nulls.inventory, "flat");
  const empty = context.__test.arcusVolViewModel({ ...arcusFixture(), pnl: null, volume: null, inventory: null, measurements_available: false, state: "unavailable" });
  assert.equal(empty.pnlToday.label, "—");
  assert.equal(empty.volume, "—");
  assert.equal(empty.inventory, "—");
});

test("arcus presence runtime counts as a halt and as unhealthy for the fleet", () => {
  const halted = { service_status: "active", status: { arcus_vol: { ...arcusFixture(), state: "halted", halt: "daily_stop" } } };
  assert.equal(context.__test.isTargetUnhealthy(halted), true);
  assert.equal(context.__test.isTargetUnhealthy({ service_status: "active", status: { arcus_vol: arcusFixture() } }), false);
  assert.equal(JSON.stringify(context.__test.entryBlockingHalts(halted, halted.status)), JSON.stringify(["daily stop"]));
  context.__test.updateFleetSummary([
    halted,
    { service_status: "active", status: { arcus_vol: arcusFixture() } },
  ]);
  const value = (name) => fleetFields.get(`[data-field="${name}"]`).textContent;
  assert.equal(value("fleet-halts"), "1");
  // No pairtrade position fields on this shape: nothing is added to the pair count.
  assert.equal(value("fleet-positions-total"), "0");
});

test("arcus presence renderer tolerates missing elements and null quotes", () => {
  const fields = new Map();
  const card = { querySelector(selector) {
    if (selector.includes("arcus-key-row") || selector.includes("arcus-book")) return null;
    if (!fields.has(selector)) fields.set(selector, { textContent: "", hidden: false, classList: { add() {}, remove() {}, toggle() {} } });
    return fields.get(selector);
  } };
  context.__test.renderArcusVolStatus(card, { ...arcusFixture(), quotes: { bid: null, ask: null }, state: "pulled", plan: "pull:no_book", plan_reason: "no_book" }, "active");
  assert.equal(fields.get('[data-field="arcus-state"]').textContent, "PULLED (no_book)");
  assert.equal(fields.get('[data-field="arcus-quotes"]').textContent, "— / —");
  assert.equal(fields.get('[data-field="arcus-halt-row"]').hidden, true);
});

test("arcus presence runtime contributes its lifetime net cost to the subsidy bucket", () => {
  // Cost is positive when money was given up (SubsidyUnits): −cum_net.
  const items = [
    { target: { bucket: "subsidy", status: { arcus_vol: arcusFixture() } } },
    { target: { bucket: "subsidy", status: { trade_stats: { pnl: -10 } } } },
  ];
  assert.equal(context.__test.subsidyCostFallback({ arcus_vol: arcusFixture() }), 28.8327);
  const stats = context.__test.bucketAggregateStats("subsidy", items);
  assert.equal(stats[0].label, "Cost paid");
  assert.equal(stats[0].value, context.__test.formatUsdc(38.8327));
  // A runtime that came out ahead reports a negative cost, like trade_stats.
  assert.equal(context.__test.subsidyCostFallback({ arcus_vol: { pnl: { cum_net: "4.5" } } }), -4.5);
  assert.equal(context.__test.subsidyCostFallback({ arcus_vol: { pnl: {} } }), null);
  // A failed read carries no measurements: it neither adds a cost nor a
  // zero to the bucket total.
  const failed = { target: { bucket: "subsidy", status: { arcus_vol: { state: "unavailable", measurements_available: false, presence: { samples: 3 } } } } };
  assert.equal(context.__test.subsidyCostFallback(failed.target.status), null);
  const withFailed = context.__test.bucketAggregateStats("subsidy", [...items, failed]);
  assert.equal(withFailed[0].value, context.__test.formatUsdc(38.8327));
  // Belt and braces: even a zero pnl published alongside the flag is ignored.
  assert.equal(context.__test.subsidyCostFallback({ arcus_vol: { measurements_available: false, pnl: { cum_net: 0 } } }), null);
});

test("a passed α (alpha bucket) shows its result; an α candidate stays blinded (bot-strategy#695)", () => {
  assert.equal(context.__test.BUCKET_ORDER[0], "alpha");
  assert.ok(context.__test.BUCKET_LABELS.alpha);
  assert.match(context.__test.BUCKET_BENCHMARKS.alpha, /zero after all costs/);
  const book = bookFixture.book;
  const shown = context.__test.bookViewModel(book, { blindResult: false, pnlTotal: 12.5, maxDd: 3 });
  assert.match(shown.pnl, /^\+\$12\.50*\b/);
  assert.match(shown.equity, /max DD/);
  const blinded = context.__test.bookViewModel(book, { blindResult: true, pnlTotal: 12.5, maxDd: 3 });
  assert.equal(blinded.pnl, null);
  assert.equal(blinded.equity, null);
  assert.equal(context.__test.bucketOf({ bucket: "alpha" }), "alpha");
  assert.equal(context.__test.isBlindedBucket("alpha"), false);
  assert.equal(context.__test.isBlindedBucket("alpha_candidate"), true);
  for (const b of ["beta", "subsidy", "unclassified"]) assert.equal(context.__test.isBlindedBucket(b), false);
});

test("a fresh live XSMOM book before its first fill renders cleanly", () => {
  const fresh = {
    instance_id: "xsmom-695",
    venue: "lighter",
    equity_usd: 1000.01,
    gross_usd: 0,
    net_usd: 0,
    positions_source: "venue",
    equity_ready: true,
    last_decision: null,
    next_decision_key: "2026-10-11",
    next_decision_at: "2026-10-11T00:30:00Z",
    signal_status: "waiting_for_file",
  };
  const view = context.__test.bookViewModel(fresh, { blindResult: false, pnlTotal: 0, maxDd: null });
  // Only the total is reported before the first fill: no "realized -" parts.
  assert.match(view.pnl, /^\$0\.0+$/);
  assert.match(view.equity, /^\$1,000\.0\d* · max DD /);
  assert.equal(view.decision, "None yet");
});

test("the alpha bucket header counts live books only, keyed on dry_run", () => {
  const live = { status: { dry_run: false, pnl_source: "venue_equity", pnl_total: 2.5, book: { equity_usd: 1002.5 } } };
  const paper = { status: { dry_run: true, pnl_source: "paper", pnl_total: 9.9, book: { equity_usd: 1009.9 } } };
  const stats = context.__test.bucketAggregateStats("alpha", [{ target: live, index: 0 }, { target: paper, index: 1 }]);
  const byLabel = Object.fromEntries(stats.map((s) => [s.label, s.value]));
  assert.match(byLabel["Live equity"], /1,002\.5/);
  assert.match(byLabel["Live PnL"], /2\.5/);
  assert.equal(byLabel["Paper"], "1");
});

// ---- Consolidated Arcus panel (bot-strategy#1093) ----
// A fresh status written now unless `target.status` says otherwise.
const arcusItem = (key, overrides = {}, target = {}) => {
  const { status: header = {}, ...rest } = target;
  return {
    key,
    target: { name: key, service: key, service_status: "active", bucket: "subsidy", stale_after_secs: 300, ...rest, status: { ts: Math.floor(Date.now() / 1000), ...header, arcus_vol: { ...arcusFixture(), ...overrides } } },
  };
};

test("arcus panel: totals, wallet subtotals, remaining-to-stop and state counts over six markets", () => {
  const items = [
    arcusItem("spy", { market: "SPY-USD", wallet_label: "0xA2C7", pnl: { ...arcusFixture().pnl, daily_net: -1.5, cum_net: -8.0, remaining_cum_usd: 42 }, volume: { ...arcusFixture().volume, day: 100000 }, position_stops_today: 1, position_stop_bps: "25", session: "in" }),
    arcusItem("gld", { market: "GLD-USD", wallet_label: "0xA2C7", state: "halted", plan: "pull:halt", halt: "daily_stop", pnl: { ...arcusFixture().pnl, daily_net: -5.2, cum_net: -12, remaining_cum_usd: 8, cum_stop_usd: 20 }, volume: { ...arcusFixture().volume, day: 20000 } }),
    arcusItem("nvda", { market: "NVDA-USD", wallet_label: "0x812B", pnl: { ...arcusFixture().pnl, daily_net: 2.25, cum_net: -17 }, volume: { ...arcusFixture().volume, day: 50000 }, position_stops_today: 2 }),
    arcusItem("aapl", { market: "AAPL-USD", wallet_label: "0x812B", state: "stale", pnl: { ...arcusFixture().pnl, daily_net: 0.5, cum_net: 0.5 }, volume: { ...arcusFixture().volume, day: 5000 } }),
    arcusItem("hood", { market: "HOOD-USD", wallet_label: "0x812B", state: "pulled", plan: "pull:shock", plan_reason: "shock", volume: { ...arcusFixture().volume, day: 0 }, pnl: { ...arcusFixture().pnl, daily_net: 0, cum_net: 0 } }),
    // Unreadable status: no measurements, must not count as zeros.
    arcusItem("slv", { market: "SLV-USD", wallet_label: "0x812B", state: "unavailable", measurements_available: false, pnl: undefined, volume: undefined, quotes: undefined }),
  ];
  const model = context.__test.arcusPanelModel(items);
  const t = model.totals;
  assert.equal(t.count, 6);
  // The stale AAPL row adds nothing to today; its cum is the last known.
  assert.equal(t.dayVol, 170000);
  assert.equal(Math.round(t.dayNet * 100) / 100, -4.45);
  assert.equal(Math.round(t.cumNet * 100) / 100, -36.5);
  assert.equal(t.cumLastKnown, 1);
  assert.equal(t.quoting, 2);
  assert.equal(t.pulled, 1);
  assert.equal(t.halted, 1);
  assert.equal(t.stale, 2); // stale + unavailable
  assert.equal(t.stopsToday, 3);
  const w = Object.fromEntries(model.wallets.map((x) => [x.wallet, x]));
  assert.equal(w["0xA2C7"].count, 2);
  assert.equal(w["0xA2C7"].dayVol, 120000);
  assert.equal(Math.round(w["0x812B"].dayNet * 100) / 100, 2.25);
  // Rows sorted by wallet, then market.
  assert.deepEqual(model.rows.map((r) => r.market), ["AAPL-USD", "HOOD-USD", "NVDA-USD", "SLV-USD", "GLD-USD", "SPY-USD"]);
  const gld = model.rows.find((r) => r.market === "GLD-USD");
  assert.equal(gld.halted, true);
  assert.equal(gld.remainingCum, 8);
  assert.equal(gld.cumStop, 20);
  const slv = model.rows.find((r) => r.market === "SLV-USD");
  assert.equal(slv.stale, true);
  assert.equal(slv.dayNet, null);
  assert.equal(slv.dayVol, null);
  const html = context.__test.arcusPanelHtml(model, new Set(["gld"]));
  assert.equal((html.match(/<tr class="arcus-row/g) || []).length, 6);
  // Halted and stale rows stand out; the others do not.
  assert.equal((html.match(/arcus-row arcus-row-warn/g) || []).length, 3);
  assert.match(html, /1 halted/);
  assert.match(html, /2 stale\/paused/);
  assert.match(html, /\(incl\. 1 last known\)/);
  assert.match(html, /HALTED \(daily stop\)/);
  assert.match(html, /\$8\.00 left of \$20\.00/);
  assert.match(html, /1 @25\.0 bp/);
  assert.match(html, /<b>0xA2C7<\/b> 2/);
  assert.match(html, /data-arcus-key="gld" aria-expanded="true"/);
  assert.match(html, /data-arcus-key="spy" aria-expanded="false"/);
});

test("arcus panel: a single market renders without a wallet line; labels are escaped", () => {
  const model = context.__test.arcusPanelModel([arcusItem("one", { market: "SPY-USD<script>" })]);
  assert.equal(model.totals.count, 1);
  assert.equal(model.wallets.length, 1);
  assert.equal(model.wallets[0].wallet, "—");
  const html = context.__test.arcusPanelHtml(model);
  assert.equal((html.match(/<tr class="arcus-row/g) || []).length, 1);
  assert.doesNotMatch(html, /arcus-panel-wallets/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /1 market</);
  assert.match(html, /1 quoting/);
  assert.doesNotMatch(html, /halted|stale/);
});

test("arcus panel: a stale status from yesterday adds nothing to today's totals", () => {
  // 2026-10-11 05:00Z: HOOD paused Sat 00:00Z, its file frozen on the 10-10
  // daily net (bot-strategy#1093). The backend has not yet called it stale.
  const nowMs = Date.parse("2026-10-11T05:00:00Z");
  const nowS = nowMs / 1000;
  const frozen = Date.parse("2026-10-10T23:59:58Z") / 1000;
  const items = [
    arcusItem("spy", { market: "SPY-USD", wallet_label: "0xA2C7", pnl: { ...arcusFixture().pnl, daily_net: -1.5, cum_net: -8 }, volume: { ...arcusFixture().volume, day: 100000 }, position_stops_today: 1, position_stop_bps: "25" }, { status: { ts: nowS - 5 } }),
    arcusItem("hood", { market: "HOOD-USD", wallet_label: "0x812B", pnl: { ...arcusFixture().pnl, daily_net: -7.57, cum_net: -12, cum_stop_usd: 20, remaining_cum_usd: 8 }, volume: { ...arcusFixture().volume, day: 80000 }, position_stops_today: 3, position_stop_bps: "25" }, { status: { ts: frozen } }),
  ];
  const model = context.__test.arcusPanelModel(items, nowMs);
  const t = model.totals;
  assert.equal(t.dayVol, 100000);
  assert.equal(t.dayNet, -1.5);
  assert.equal(t.stopsToday, 1);
  assert.equal(t.cumNet, -20);
  assert.equal(t.cumLastKnown, 1);
  assert.equal(t.stale, 1);
  assert.equal(t.quoting, 1);
  const hood = model.rows.find((r) => r.market === "HOOD-USD");
  assert.equal(hood.stale, true);
  assert.equal(hood.dayNet, null);
  assert.equal(hood.dayVol, null);
  assert.equal(hood.stopsToday, null);
  assert.equal(hood.cumNet, -12);
  assert.equal(hood.state.label, "STALE");
  assert.equal(hood.state.tone, "warn");
  assert.notEqual(model.rows.find((r) => r.market === "SPY-USD").state.label, "STALE");
  const w = Object.fromEntries(model.wallets.map((x) => [x.wallet, x]));
  assert.equal(w["0x812B"].dayNet, null);
  assert.equal(w["0x812B"].cumNet, -12);
  const html = context.__test.arcusPanelHtml(model);
  assert.doesNotMatch(html, /7\.57/);
  assert.match(html, /1 stale\/paused/);
  assert.match(html, /\$8\.00 left of \$20\.00 · last known/);
  assert.match(html, /— @25\.0 bp/);
  assert.match(html, /<b>0x812B<\/b> 1 · — today · <span class="">—<\/span> today/);
  // Same day but older than stale_after_secs: also left out.
  const old = context.__test.arcusPanelModel([arcusItem("spy", {}, { status: { ts: nowS - 600 } })], nowMs);
  assert.equal(old.totals.dayNet, null);
  assert.equal(old.totals.stale, 1);
  // Any last state (halted, pulled, flattening) yields to STALE once stale.
  for (const st of ["halted", "pulled", "flattening"]) {
    const m = context.__test.arcusPanelModel([arcusItem("x", { state: st }, { status: { ts: frozen } })], nowMs);
    assert.equal(m.rows[0].state.label, "STALE", st);
  }
  const unread = context.__test.arcusPanelModel([arcusItem("x", { state: "unavailable", measurements_available: false }, { status: { ts: frozen } })], nowMs);
  assert.equal(unread.rows[0].state.label, "UNAVAILABLE");
  assert.equal(unread.rows[0].stale, true);
});

test("arcus panel: a healthy row between backend polls is not STALE (no flicker)", () => {
  // stale_after 20 s against a 20 s backend poll: the snapshot the browser
  // holds is routinely 21-40 s old although the backend read it fresh.
  const nowMs = Date.parse("2026-10-11T19:06:00Z");
  const nowS = nowMs / 1000;
  const row = (age, poll) =>
    context.__test.arcusPanelModel([arcusItem("nvda", {}, { stale_after_secs: 20, status: { ts: nowS - age } })], nowMs, poll).rows[0];
  for (const age of [5, 21, 39, 44]) {
    const r = row(age, 20);
    assert.equal(r.stale, false, `age ${age}s`);
    assert.notEqual(r.state.label, "STALE", `age ${age}s`);
  }
  // Beyond one backend poll + one browser poll past the limit it is stale.
  assert.equal(row(46, 20).stale, true);
  // A slower backend poll widens the allowance accordingly.
  assert.equal(row(70, 60).stale, false);
  assert.equal(row(90, 60).stale, true);
});

test("arcus panel: totals render — instead of $0 when no row supplies a value", () => {
  const model = context.__test.arcusPanelModel([
    arcusItem("slv", { state: "unavailable", measurements_available: false, pnl: undefined, volume: undefined, quotes: undefined }, { service_status: "stale" }),
  ]);
  const t = model.totals;
  assert.equal(t.dayVol, null);
  assert.equal(t.dayNet, null);
  assert.equal(t.cumNet, null);
  assert.equal(t.stopsToday, null);
  const html = context.__test.arcusPanelHtml(model);
  assert.match(html, /Today — · <span class="">—<\/span>/);
  assert.match(html, /Cumulative <span class="">—<\/span>/);
  assert.match(html, /Position stops today —/);
  assert.doesNotMatch(html, /\$0\b/);
});

test("arcus panel: only arcus_vol targets join the panel", () => {
  const isArcus = context.__test.isArcusVolTarget;
  assert.equal(isArcus(arcusItem("a").target), true);
  assert.equal(isArcus({ status: { pnl_total: 1 } }), false);
  assert.equal(isArcus({ status: { bull_holder: {} } }), false);
  assert.equal(isArcus({ status: null }), false);
  assert.equal(isArcus(null), false);
});

// ---- Lighter LLP monitor (bot-strategy#1179) ----
const llpFixture = () => JSON.parse(fs.readFileSync(`${__dirname}/fixtures/llp-monitor-status-v1.json`, "utf8"));

test("llp monitor: position, hedge, funding and pool figures from the monitor's document", () => {
  const view = context.__test.llpMonitorViewModel(llpFixture());
  assert.deepEqual({ ...view.level }, { label: "OK", tone: "ok" });
  assert.equal(view.fired, null);
  // The deposit is value − P&L until the monitor publishes it on its own.
  assert.equal(view.value, "2,498.3 USDC of 2,500.0 USDC deposited");
  assert.equal(context.__test.formatUsdc(view.llpPnl), "-1.7 USDC");
  assert.equal(view.hedge, "260 LIT short");
  assert.deepEqual({ ...view.liq }, { label: "3.3696 / 5.1463 (+53% away)", tone: "ok" });
  assert.equal(view.margin, "-1.2 USDC / 623.2 USDC");
  assert.equal(Math.round(view.totalPnl * 1e4) / 1e4, Math.round((-1.7170358410025983 - 0.5016130000000139) * 1e4) / 1e4);
  assert.equal(view.funding.label, "+9.7%/yr to the short (168 h)");
  assert.equal(view.returns, "+20.7%/yr · +0.08% · 0.00%");
  assert.equal(view.tvl, "$87.5M (0.0% < 7d history) · 14.9%");
  assert.equal(view.asof, "2026-10-12");
  assert.equal(view.errors, null);
  assert.equal(view.notify, null);
  assert.equal(view.weekly.length, 1);
  assert.equal(view.weekly[0].week, "2026-W42");
  assert.equal(view.weekly[0].lit, "3.3696");
  assert.equal(context.__test.isLLPMonitorStatus({ llp_monitor: llpFixture() }), true);
  assert.equal(context.__test.isLLPMonitorDegraded(llpFixture()), false);
  assert.equal(context.__test.isLLPMonitorDegraded({ ...llpFixture(), notify: "FAILED rc=255: throttled" }), true);
});

test("llp monitor: null position and pool, failing feeds and a failed notify", () => {
  const m = {
    ...llpFixture(),
    level: "ALERT",
    fired: [{ rule: "R5", level: "ALERT", msg: "Lighter API failing for >= 3 consecutive runs: pool (3)" }],
    errors: ["pool: URLError: timed out"],
    notify: "FAILED rc=255: throttled",
    llp: null,
    position: null,
    tvl_change: { value: null, full_7d: false },
    lit: { price: 3.31, funding_short_7d_ann: null, funding_hours: 0 },
    fail_runs: { pool: 3, funding: 0 },
    weekly: [{ week: "2026-W42", t: "2026-10-13T18:34:59Z", share_price: null, tvl: null, funding_short_7d_ann: null, lit: null, position: null }],
  };
  const view = context.__test.llpMonitorViewModel(m);
  assert.deepEqual({ ...view.level }, { label: "ALERT", tone: "warn" });
  assert.equal(view.fired, "ALERT R5: Lighter API failing for >= 3 consecutive runs: pool (3)");
  assert.equal(view.value, "no position reported");
  assert.equal(view.llpPnl, null);
  assert.equal(view.hedge, "—");
  assert.deepEqual({ ...view.liq }, { label: "3.3100 / —", tone: "neutral" });
  assert.equal(view.totalPnl, null);
  assert.equal(view.funding.label, "—");
  assert.equal(view.returns, "—");
  assert.equal(view.tvl, "—");
  assert.equal(view.errors, "pool: URLError: timed out · failing runs: pool ×3");
  assert.equal(view.notify, "FAILED rc=255: throttled");
  assert.deepEqual({ ...view.weekly[0] }, { week: "2026-W42", tavShare: null, tvl: "—", lit: "—", funding: "—", llpPnl: null, hedgePnl: null });
  assert.equal(context.__test.isLLPMonitorDegraded(m), true);
  // A feed error makes the monitor unhealthy; an ALERT alone does not —
  // it is a market reading, not the monitor failing.
  assert.equal(context.__test.isTargetUnhealthy({ service_status: "active", status: { llp_monitor: m } }), true);
  const alertOnly = { ...llpFixture(), level: "ALERT", errors: [] };
  assert.equal(context.__test.isLLPMonitorDegraded(alertOnly), true);
  assert.equal(context.__test.isTargetUnhealthy({ service_status: "active", status: { llp_monitor: alertOnly } }), false);
  // WARN is attention, not an alert.
  assert.equal(context.__test.isLLPMonitorDegraded({ ...llpFixture(), level: "WARN" }), false);
  assert.equal(context.__test.llpMonitorViewModel({ ...llpFixture(), level: "WARN" }).level.tone, "caution");
  // Missing lists and blocks entirely (an older or partial document).
  const bare = context.__test.llpMonitorViewModel({ level: "OK" });
  assert.equal(bare.value, "no position reported");
  assert.equal(bare.weekly.length, 0);
  assert.equal(bare.errors, null);
});

test("llp monitor: hedge drift against the stake and liquidation distance tones", () => {
  const base = llpFixture();
  const drifted = context.__test.llpMonitorViewModel({ ...base, position: { ...base.position, short_lit: 230, staked_lit: 260, llp_usdc_deposited: 2500 } });
  assert.equal(drifted.hedge, "230 LIT short vs 260 staked (−12%)");
  assert.equal(drifted.value, "2,498.3 USDC of 2,500.0 USDC deposited");
  const near = context.__test.llpMonitorViewModel({ ...base, lit: { ...base.lit, price: 4.2 } });
  assert.equal(near.liq.tone, "caution");
  const close = context.__test.llpMonitorViewModel({ ...base, lit: { ...base.lit, price: 4.8 } });
  assert.equal(close.liq.tone, "warn");
  const paid = context.__test.llpMonitorViewModel({ ...base, lit: { ...base.lit, funding_short_7d_ann: -0.25 } });
  assert.equal(paid.funding.label, "−25.0%/yr paid by the short (168 h)");
});

test("llp monitor: stays out of the subsidy bucket's cost aggregate", () => {
  const data = { position_count: 0, positions: null, pnl_total: 0, llp_monitor: llpFixture() };
  assert.equal(context.__test.subsidyCostFallback(data), null);
  const stats = context.__test.bucketAggregateStats("subsidy", [{ target: { bucket: "subsidy", status: data } }]);
  assert.equal(stats[0].label, "Cost paid");
  assert.equal(stats[0].value, "-");
});

test("llp monitor: render fills the section, hides empty rows, escapes the weekly table", () => {
  const fields = new Map();
  const card = { querySelector(selector) {
    if (!fields.has(selector)) fields.set(selector, { textContent: "", innerHTML: "", hidden: false, classList: { add() {}, remove() {}, toggle() {} } });
    return fields.get(selector);
  } };
  const m = llpFixture();
  m.weekly[0].week = "<b>W42</b>";
  context.__test.renderLLPMonitorStatus(card, m);
  const field = (name) => fields.get(`[data-field="${name}"]`);
  assert.equal(field("llp-level").textContent, "OK");
  assert.equal(field("llp-fired-row").hidden, true);
  assert.equal(field("llp-errors-row").hidden, true);
  assert.equal(field("llp-notify-row").hidden, true);
  assert.equal(field("llp-pnl").textContent, "-1.7 USDC");
  assert.equal(field("llp-total-pnl").textContent, "-2.2 USDC");
  assert.equal(field("llp-weekly").hidden, false);
  assert.match(field("llp-weekly").innerHTML, /&lt;b&gt;W42&lt;\/b&gt;/);
  assert.doesNotMatch(field("llp-weekly").innerHTML, /<b>W42/);

  context.__test.renderLLPMonitorStatus(card, { ...llpFixture(), level: "ALERT", errors: ["funding: HTTPError 503"], weekly: [] });
  assert.equal(field("llp-errors-row").hidden, false);
  assert.equal(field("llp-errors").textContent, "funding: HTTPError 503");
  assert.equal(field("llp-weekly").hidden, true);
});

const llpFixtureV2 = () => JSON.parse(fs.readFileSync(`${__dirname}/fixtures/llp-monitor-status-v2.json`, "utf8"));
const llpFakeCard = () => {
  const fields = new Map();
  return {
    fields,
    field: (name) => fields.get(`[data-field="${name}"]`),
    querySelector(selector) {
      if (!fields.has(selector)) fields.set(selector, { textContent: "", innerHTML: "", title: "", hidden: false, classList: { add() {}, remove() {}, toggle() {} } });
      return fields.get(selector);
    },
  };
};

const llpFixtureV3 = () => JSON.parse(fs.readFileSync(`${__dirname}/fixtures/llp-monitor-status-v3.json`, "utf8"));

test("llp monitor v3: the package's own annualised return on its time-weighted capital", () => {
  const view = context.__test.llpMonitorViewModel(llpFixtureV3());
  assert.equal(view.packageReturn.label, "−1.5%/yr (−0.04% over 8.9 d on $4,084)");
  assert.equal(view.packageReturn.value, -0.015073);
  assert.match(view.packageReturn.title, /time-weighted/);
  // 10+ days are whole days; without the parts only the rate shows
  const m = llpFixtureV3();
  m.position.days_since_entry = 34.4;
  assert.equal(context.__test.llpMonitorViewModel(m).packageReturn.label, "−1.5%/yr (−0.04% over 34 d on $4,084)");
  m.position.return_since_entry = null;
  assert.equal(context.__test.llpMonitorViewModel(m).packageReturn.label, "−1.5%/yr");
  // an older monitor has no return: the row hides, nothing is derived from the total
  assert.equal(context.__test.llpMonitorViewModel(llpFixtureV2()).packageReturn, null);
  const card = llpFakeCard();
  context.__test.renderLLPMonitorStatus(card, llpFixtureV3());
  assert.equal(card.field("llp-return-row").hidden, false);
  assert.equal(card.field("llp-return").textContent, "−1.5%/yr (−0.04% over 8.9 d on $4,084)");
  assert.match(card.field("llp-return-row").title, /annualised/);
  context.__test.renderLLPMonitorStatus(card, llpFixtureV2());
  assert.equal(card.field("llp-return-row").hidden, true);
  assert.equal(card.field("llp-return").textContent, "");
});

test("llp monitor v2: total since entry, funding received and staking rewards", () => {
  const view = context.__test.llpMonitorViewModel(llpFixtureV2());
  // The monitor's own total wins over LLP + hedge.
  assert.equal(view.totalPnl, -1.506070096988528);
  assert.match(view.totalTitle, /funding received \+ staking rewards/);
  assert.match(view.totalTitle, /Entry fees and slippage are excluded/);
  assert.equal(view.fundingReceived, 0.010596);
  assert.equal(view.staking.value, -1.725598586045294e-05);
  assert.match(view.staking.title, /LIT accrued \(260 LIT staked now\)/);
  assert.equal(view.pnlSeries.length, 1);
  const card = llpFakeCard();
  context.__test.renderLLPMonitorStatus(card, llpFixtureV2());
  assert.equal(card.field("llp-total-pnl").textContent, "-1.5 USDC");
  assert.equal(card.field("llp-funding-received-row").hidden, false);
  assert.equal(card.field("llp-funding-received").textContent, "+0.01 USDC");
  assert.equal(card.field("llp-staking-row").hidden, false);
  // A reward that rounds to zero has no sign.
  assert.equal(card.field("llp-staking").textContent, "0.00 USDC");
  // One row is not a line.
  assert.equal(card.field("llp-pnl-chart-wrap").hidden, true);
});

test("llp monitor v1 status renders as before: fallback total, no carry rows, no chart", () => {
  const view = context.__test.llpMonitorViewModel(llpFixture());
  assert.equal(Math.round(view.totalPnl * 1e6) / 1e6, Math.round((-1.7170358410025983 - 0.5016130000000139) * 1e6) / 1e6);
  assert.match(view.totalTitle, /does not report funding or staking/);
  assert.equal(view.fundingReceived, null);
  assert.equal(view.staking, null);
  assert.equal(view.pnlSeries.length, 0);
  const card = llpFakeCard();
  context.__test.renderLLPMonitorStatus(card, llpFixture());
  assert.equal(card.field("llp-total-pnl").textContent, "-2.2 USDC");
  assert.equal(card.field("llp-funding-received-row").hidden, true);
  assert.equal(card.field("llp-staking-row").hidden, true);
  assert.equal(card.field("llp-pnl-chart-wrap").hidden, true);
  assert.equal(card.field("llp-pnl-chart").innerHTML, "");
});

test("llp monitor: P&L chart from pnl_history, columns by name, bad rows dropped", () => {
  const history = {
    fields: ["t", "total", "llp", "hedge", "funding", "staking"],
    rows: [
      [1791924000, -1.0, -1.5, 0.4, 0.1, 0],
      [1791920400, -1.5, -1.7, 0.2, 0.0, 0],
      [null, 1, 1, 1, 1, 1],
      "garbage",
      [1791927600, 0.5, -0.5, 0.8, 0.2, 0],
    ],
  };
  const series = context.__test.llpPnlSeries(history);
  assert.deepEqual(series.map((p) => p.ts), [1791920400, 1791924000, 1791927600]);
  assert.equal(Math.round(series[2].hedgeFunding * 10) / 10, 1.0);
  const svg = context.__test.llpPnlChartSvg(series);
  assert.equal((svg.match(/<polyline/g) || []).length, 3);
  assert.match(svg, /class="llp-pnl-total"/);
  assert.match(svg, /llp-pnl-zero/);
  // Reordered fields read the same; missing t/total means no series.
  const reordered = context.__test.llpPnlSeries({ fields: ["total", "t"], rows: [[2, 10], [3, 20]] });
  assert.deepEqual(reordered.map((p) => [p.ts, p.total, p.llp]), [[10, 2, null], [20, 3, null]]);
  assert.equal((context.__test.llpPnlChartSvg(reordered).match(/<polyline/g) || []).length, 1);
  assert.equal(context.__test.llpPnlSeries({ fields: ["llp"], rows: [[1]] }).length, 0);
  assert.equal(context.__test.llpPnlSeries(null).length, 0);
  assert.equal(context.__test.llpPnlChartSvg([]), "");

  const card = llpFakeCard();
  context.__test.renderLLPMonitorStatus(card, { ...llpFixtureV2(), pnl_history: history });
  assert.equal(card.field("llp-pnl-chart-wrap").hidden, false);
  assert.match(card.field("llp-pnl-chart").innerHTML, /llp-pnl-total/);
});

// ---- Total equity (owner request 2026-11-07): capital, deduped by account ----
const eqNow = Date.parse("2026-11-07T21:00:00Z");
const eqFresh = "2026-11-07T20:59:50Z";
const eqHedge = (name, longUsd, shortUsd, extra = {}) => ({
  name, service: "debot-xvenue-hedge-holder", bucket: "subsidy", service_status: "active", ...extra,
  status: { updated_at: eqFresh, dry_run: false, pnl_source: "equity", pnl_total: longUsd + shortUsd,
    hedge_holder: { legs: {
      long: { exchange: "lighter", instance: "rh", equity_usd: longUsd },
      short: { exchange: "lighter", instance: "core", equity_usd: shortUsd },
    } } },
});

test("total equity counts one account once when targets share an equity_account label", () => {
  const m = context.__test.fleetEquityModel([
    eqHedge("A", 100, 200, { equity_account: "acct-1" }),
    eqHedge("B", 100, 200, { equity_account: "acct-1" }),
    eqHedge("C", 10, 20),
  ], eqNow);
  assert.equal(m.total, 330);
  assert.equal(m.accounts, 2);
  assert.match(context.__test.fleetEquityTitle(m), /Shared accounts counted once: A = B/);
  // Without labels the same targets are separate accounts.
  const unlabelled = context.__test.fleetEquityModel([eqHedge("A", 100, 200), eqHedge("B", 100, 200)], eqNow);
  assert.equal(unlabelled.total, 600);
  // The freshest snapshot of a shared account wins.
  const older = eqHedge("Old", 1, 1, { equity_account: "x" });
  older.status.updated_at = "2026-11-07T20:50:00Z";
  const newer = eqHedge("New", 5, 5, { equity_account: "x" });
  assert.equal(context.__test.fleetEquityModel([older, newer], eqNow).total, 10);
  assert.equal(context.__test.fleetEquityModel([newer, older], eqNow).total, 10);
  // An older, incomplete snapshot of the same account does not mark the total partial.
  const olderHalf = eqHedge("OldHalf", 1, 1, { equity_account: "y" });
  olderHalf.status.updated_at = "2026-11-07T20:50:00Z";
  olderHalf.status.hedge_holder.legs.short.equity_usd = null;
  const newerFull = eqHedge("NewFull", 100, 200, { equity_account: "y" });
  const dm = context.__test.fleetEquityModel([olderHalf, newerFull], eqNow);
  assert.equal(dm.total, 300);
  assert.equal(dm.missing, 0);
});

test("total equity leaves paper, dry-run and shadow books out", () => {
  const paper = eqHedge("Paper", 500, 500);
  paper.status.dry_run = true;
  const shadow = { name: "Shadow", service: "x", bucket: "alpha", service_status: "active",
    status: { updated_at: eqFresh, pnl_source: "shadow_paper", pnl_total: 9999 } };
  const m = context.__test.fleetEquityModel([paper, shadow, eqHedge("Real", 1, 2)], eqNow);
  assert.equal(m.total, 3);
  assert.equal(JSON.stringify(m.notCounted.map((n) => n.reason)), JSON.stringify(["paper / dry run", "paper / dry run"]));
});

test("total equity takes only the venue equity of an alpha candidate, never its PnL", () => {
  const fixture = JSON.parse(fs.readFileSync(`${__dirname}/fixtures/han-bridge-status-v2.json`, "utf8"));
  const han = (hb) => ({ name: "Han Bridge", service: "engine-b-live", bucket: "alpha_candidate", service_status: "active",
    status: { ...fixture, updated_at: eqFresh, dry_run: false, pnl_total: 12.9, han_bridge: { ...fixture.han_bridge, ...hb } } });
  const m = context.__test.fleetEquityModel([han({ venue_equity_usd: 1011.69, venue_equity_stale: false })], eqNow);
  assert.equal(m.total, 1011.69);
  const blind = context.__test.fleetEquityModel([han({ venue_equity_usd: null, venue_solvency_reported: false })], eqNow);
  assert.equal(blind.total, null);
  assert.equal(blind.missing, 0);
  assert.match(blind.notCounted[0].reason, /α candidate/);
  // Solvency reported but the read failed: missing capital, total partial.
  const failedRead = context.__test.fleetEquityModel([han({ venue_equity_usd: null, venue_solvency_reported: true })], eqNow);
  assert.equal(failedRead.missing, 1);
  // A stale venue read keeps the last value but marks the total partial.
  assert.equal(context.__test.fleetEquityModel([han({ venue_equity_usd: 50, venue_equity_stale: true })], eqNow).stale, 1);
  // An old sample with the producer flag still false is stale too (same rule
  // as the card: published age + time since the status was written).
  const tsNow = Math.floor(eqNow / 1000);
  const oldSample = han({ venue_equity_usd: 50, venue_equity_stale: false, venue_equity_age_secs: 1000 });
  oldSample.status.ts = tsNow;
  assert.equal(context.__test.fleetEquityModel([oldSample], eqNow).stale, 1);
  const freshSample = han({ venue_equity_usd: 50, venue_equity_stale: false, venue_equity_age_secs: 10 });
  freshSample.status.ts = tsNow;
  assert.equal(context.__test.fleetEquityModel([freshSample], eqNow).stale, 0);
});

test("total equity treats a null leg as missing, not zero, and lists bots without an account value", () => {
  const halfBlind = eqHedge("Half", 100, 0);
  halfBlind.status.hedge_holder.legs.short.equity_usd = null;
  const arcus = { name: "Arcus presence (SPY)", service: "debot-arcus-vol", bucket: "subsidy", service_status: "active",
    status: { updated_at: eqFresh, arcus_vol: { wallet_label: "W" } } };
  // A venue outage keeps the last snapshot: counted, but stale.
  const outage = eqHedge("Outage", 7, 8);
  outage.status.hedge_holder.feed_problem = "venue unreachable";
  const om = context.__test.fleetEquityModel([outage], eqNow);
  assert.equal(om.total, 15);
  assert.equal(om.stale, 1);
  assert.equal(context.__test.fleetEquityModel([eqHedge("Ok", 7, 8)], eqNow).stale, 0);
  const m = context.__test.fleetEquityModel([halfBlind, arcus], eqNow);
  assert.equal(m.total, 100);
  assert.equal(m.missing, 1);
  assert.equal(JSON.stringify(m.notCounted.map((n) => n.name)), JSON.stringify(["Arcus presence (SPY)"]));
  const none = context.__test.fleetEquityModel([{ name: "Down", service_status: "stale", status: null }], eqNow);
  assert.equal(none.total, null);
  assert.equal(none.missing, 1);
  // Not-started services are neither counted nor missing.
  const ns = context.__test.fleetEquityModel([{ name: "New", service_status: "not_started", status: null }], eqNow);
  assert.equal(ns.missing, 0);
});

test("total equity values the LLP package at NAV and splits venues", () => {
  const llp = { name: "LLP monitor", service: "llp-monitor", bucket: "unclassified", service_status: "active",
    status: { updated_at: eqFresh, llp_monitor: { lit: { price: 3.0 }, position: {
      llp_value_usd: 5000, staked_lit_now: 500, staked_lit: 490, unstaked_lit: 1, collateral: 2700, perp_upnl: -5, spot_usdc: 2,
    } } } };
  const m = context.__test.fleetEquityModel([llp, eqHedge("H", 100, 200)], eqNow);
  assert.equal(m.total, 5000 + 501 * 3 + 2700 - 5 + 2 + 300);
  assert.deepEqual(Object.fromEntries(m.byVenue), { Lighter: 5000 + 1503 + 2700 - 5 + 2 + 200, "Lighter (Robinhood Chain)": 100 });
  const noPrice = { ...llp, status: { ...llp.status, llp_monitor: { ...llp.status.llp_monitor, lit: { price: null } } } };
  assert.equal(context.__test.fleetEquityModel([noPrice], eqNow).missing, 1);
  // Bull holder splits HL / Lighter; the accumulator is Hyperliquid.
  const holder = { name: "Bull", service: "debot-bull-holder", bucket: "beta", service_status: "active",
    status: { updated_at: eqFresh, bull_holder: { total_equity_usdc: 30, hyperliquid: { equity_usdc: 10 }, lighter: { equity_usdc: 20 } } } };
  const acc = { name: "HYPE", service: "hype-accumulator", bucket: "beta", service_status: "active",
    status: { updated_at: eqFresh, accumulator: { total_equity_usdc: 7 } } };
  const m2 = context.__test.fleetEquityModel([holder, acc], eqNow);
  assert.deepEqual(Object.fromEntries(m2.byVenue), { Hyperliquid: 17, Lighter: 20 });
  assert.deepEqual(Object.fromEntries(m2.byBucket), { beta: 37 });
});

test("fleet summary renders the total equity and its partial marker", () => {
  context.__test.updateFleetSummary([eqHedge("A", 1000, 2000), { name: "Down", service_status: "stale", status: null }]);
  const value = (name) => fleetFields.get(`[data-field="${name}"]`).textContent;
  assert.equal(value("fleet-equity-total"), "$3,000");
  assert.match(value("fleet-equity-note"), /partial: .*1 missing/);
});

// Arcus volume-bot wallets (owner 2026-11-07 "include the Arcus wallets too").
const eqArcus = (name, wallet, extra = {}, statusExtra = {}) => ({
  name, service: name, bucket: "subsidy", service_status: "active",
  status: { updated_at: eqFresh, ...statusExtra, arcus_vol: { wallet_label: "W", account_configured: true, account_key: wallet,
    account_equity_usd: 5000, account_equity_at_ms: eqNow - 30 * 1000, ...extra } },
});

test("total equity counts an Arcus wallet once across its market targets, fresh by the wallet reading", () => {
  // GLD's runtime is stopped (status file hours old) but trades the same
  // wallet as SPY: one account, and the wallet reading decides freshness.
  const gld = eqArcus("Arcus presence (GLD)", "k1", {}, { updated_at: "2026-11-01T00:00:00Z" });
  gld.service_status = "stale";
  const m = context.__test.fleetEquityModel([eqArcus("Arcus presence (SPY)", "k1"), gld, eqHedge("H", 100, 200)], eqNow);
  assert.equal(m.total, 5300);
  assert.equal(m.accounts, 2);
  assert.equal(m.stale, 0);
  assert.equal(m.missing, 0);
  assert.equal(JSON.stringify(m.byVenue.find(([v]) => v === "Arcus")), JSON.stringify(["Arcus", 5000]));
  // Only the stopped market's target on the wallet: the money is still in
  // the wallet and its reading is fresh, so it is not stale.
  const alone = context.__test.fleetEquityModel([gld], eqNow);
  assert.equal(alone.total, 5000);
  assert.equal(alone.stale, 0);
  // Two different wallets are two accounts.
  assert.equal(context.__test.fleetEquityModel([eqArcus("A", "k1"), eqArcus("B", "k2", { account_equity_usd: 700 })], eqNow).total, 5700);
});

test("total equity does not count a wallet twice when a hedge holder already counts it", () => {
  // The #1228 hold test trades its own Arcus wallet: its Arcus leg is in the
  // hedge holder's status; a volume-bot target on that wallet points there.
  const hold = eqHedge("Arcus Hold Test (AAPL)", 8700, 10600);
  hold.status.hedge_holder.legs.long.exchange = "arcus";
  const aapl = eqArcus("Arcus presence (AAPL)", "k9", { equity_counted_by: "Arcus Hold Test (AAPL)", account_configured: false, account_key: undefined, account_equity_usd: undefined });
  const m = context.__test.fleetEquityModel([hold, aapl, eqArcus("Arcus presence (SPY)", "k1")], eqNow);
  assert.equal(m.total, 8700 + 10600 + 5000);
  assert.ok(m.notCounted.some((n) => n.name === "Arcus presence (AAPL)" && /counted in Arcus Hold Test/.test(n.reason)));
  // No address configured: listed, not counted, not missing.
  const bare = eqArcus("Bare", "x", { account_configured: false });
  const bm = context.__test.fleetEquityModel([bare], eqNow);
  assert.equal(bm.total, null);
  assert.equal(bm.missing, 0);
  assert.ok(bm.notCounted.some((n) => /no account address/.test(n.reason)));
});

test("total equity: an unread Arcus wallet is one missing account, an old reading is stale", () => {
  const unread = (name) => eqArcus(name, "k1", { account_equity_usd: null, account_equity_at_ms: undefined, account_equity_error: "account API unavailable" });
  const m = context.__test.fleetEquityModel([unread("SPY"), unread("GLD")], eqNow);
  assert.equal(m.total, null);
  assert.equal(m.missing, 1);
  // Another target on the same wallet has the reading: nothing missing.
  const m2 = context.__test.fleetEquityModel([unread("GLD"), eqArcus("SPY", "k1")], eqNow);
  assert.equal(m2.total, 5000);
  assert.equal(m2.missing, 0);
  const old = eqArcus("Old", "k3", { account_equity_at_ms: eqNow - 10 * 60 * 1000 });
  assert.equal(context.__test.fleetEquityModel([old], eqNow).stale, 1);
  const failedRefresh = eqArcus("Kept", "k4", { account_equity_error: "account API HTTP 502" });
  const fm = context.__test.fleetEquityModel([failedRefresh], eqNow);
  assert.equal(fm.total, 5000);
  assert.equal(fm.stale, 1);
});

test("aave plan: ladder states, cumulative projection, downside line", () => {
  const now = 1_800_000_000_000;
  const t = context.__test;
  const account = (label, qty, debt) => ({
    label, address: label, at_ms: now - 10_000,
    collateral_usd: qty * 50000, debt_usd: debt, liq_threshold: 0.85, health_factor: (qty * 50000 * 0.85) / debt,
    assets: [
      { symbol: "USDC", price_usd: 1, supplied: 0, borrowed: debt, borrowed_usd: debt, collateral: false, borrow_apr: 0.05 },
      { symbol: "cbBTC", price_usd: 50000, supplied: qty, supplied_usd: qty * 50000, borrowed: 0, collateral: true },
    ],
  });
  const plan = {
    asset: "cbBTC", defend_price_usd: 40000, defend_hf: 1.4,
    steps: [
      { price_usd: 45000, sell: 0.5, repay_usd: 22500, buy_usd: 0, done: true },
      { price_usd: 48000, sell: 1, repay_usd: 48000, buy_usd: 0 },
      { price_usd: 60000, sell: 1, repay_usd: 40000, buy_usd: 25000, note: "stocks from here" },
      { price_usd: 100000, sell: 2, repay_usd: 100000, buy_usd: 100000 },
    ],
    notes: ["Sell pro rata <b>"],
  };
  const aave = { chain: "Base", accounts: [account("main", 3, 100000), account("sub", 4, 120000)], plan };
  const m = t.aavePlanModel(aave, now);
  assert.equal(m.projectable, true);
  assert.deepEqual(Array.from(m.steps, (s) => s.state), ["done", "reached", "next", "pending"]);
  assert.equal(m.reached, 1);
  // A done step is already in the live numbers: it projects nothing and is
  // left out of the remaining totals.
  assert.equal(m.steps[0].after, null);
  assert.equal(m.totals.sell, 4);
  assert.equal(m.totals.repayUsd, 188000);
  assert.equal(m.totals.buyUsd, 125000);
  // Open steps replay cumulatively on 7 cbBTC / $220k debt.
  assert.ok(Math.abs(m.steps[1].after.qty - 6) < 1e-6);
  assert.ok(Math.abs(m.steps[1].after.debt - 172000) < 1e-6);
  // Each account takes its share by holdings (3/7 and 4/7) and the worst
  // one is shown: main ends on the higher liquidation price.
  const mainLiq = (100000 - 48000 * 3 / 7) / ((3 - 3 / 7) * 0.85);
  const subLiq = (120000 - 48000 * 4 / 7) / ((4 - 4 / 7) * 0.85);
  assert.ok(mainLiq > subLiq);
  assert.ok(Math.abs(m.steps[1].after.liqPrice - mainLiq) < 1e-6);
  assert.ok(m.steps[1].after.liqPrice > 172000 / (6 * 0.85), "not the blended figure");
  assert.ok(Math.abs(m.steps[1].after.hf - 48000 / mainLiq) < 1e-9);
  assert.equal(m.multi, true);
  assert.ok(Math.abs(m.steps[2].after.qty - 5) < 1e-6);
  assert.ok(Math.abs(m.steps[2].after.debt - 132000) < 1e-6);
  assert.ok(m.steps[2].after.hf < (5 * 60000 * 0.85) / 132000);
  assert.ok(Math.abs(m.steps[3].after.qty - 3) < 1e-6);
  assert.ok(Math.abs(m.steps[3].after.debt - 32000) < 1e-6);
  assert.ok(Math.abs(m.steps[2].distance - 0.2) < 1e-9);
  // Downside line: outside cash to HF 1.4 at $40k, or the larger sale that
  // shrinks collateral and debt together — both land exactly on HF 1.4.
  assert.equal(m.defend.breached, false);
  const need = (q, d) => ({ repay: d - (q * 40000 * 0.85) / 1.4, sell: (1.4 * d - q * 40000 * 0.85) / (1.4 - 0.85) / 40000 });
  const repay = m.defend.repayUsd;
  assert.ok(Math.abs(repay - (need(3, 100000).repay + need(4, 120000).repay)) < 1e-6);
  const sold = m.defend.sellQty;
  assert.ok(Math.abs(sold - (need(3, 100000).sell + need(4, 120000).sell)) < 1e-9);
  const s3 = need(3, 100000).sell;
  assert.ok(Math.abs(((3 - s3) * 40000 * 0.85) / (100000 - s3 * 40000) - 1.4) < 1e-9);
  assert.ok(sold * 40000 > repay);

  const html = t.aavePlanHtml(m);
  assert.match(html, /reached — act/);
  assert.match(html, /stocks from here/);
  assert.match(html, /Downside line \$40,000/);
  assert.match(html, /Sell pro rata &lt;b&gt;/);
  assert.match(html, /display only/);
  // The panel carries the plan under the positions table.
  assert.match(t.aavePanelHtml(t.aavePanelModel(aave, now), now), /aave-plan-table/);
  assert.doesNotMatch(t.aavePanelHtml(t.aavePanelModel({ ...aave, plan: undefined }, now), now), /aave-plan-table/);

  // Price at or under the line: flagged.
  const low = { ...aave, accounts: aave.accounts.map((a) => ({ ...a, assets: a.assets.map((x) => (x.symbol === "cbBTC" ? { ...x, price_usd: 39000 } : x)), collateral_usd: (a.collateral_usd / 50000) * 39000 })) };
  const lm = t.aavePlanModel(low, now);
  assert.equal(lm.defend.breached, true);
  assert.match(t.aavePlanHtml(lm), /reached: repay now/);

  // The same low price from a stale reading is a prompt to look, not a
  // statement that the line is crossed now.
  const lowStale = { ...low, accounts: low.accounts.map((a) => ({ ...a, at_ms: now - 10 * 60_000 })) };
  const lsm = t.aavePlanModel(lowStale, now);
  assert.equal(lsm.defend.breached, false);
  assert.equal(lsm.defend.breachedLastKnown, true);
  assert.doesNotMatch(t.aavePlanHtml(lsm), /reached: repay now/);
  assert.match(t.aavePlanHtml(lsm), /last known price was at or below it/);
  assert.equal(lm.defend.breachedLastKnown, false);

  // One stale account: the ladder is still listed, but nothing is projected
  // from a partial position.
  const stale = { ...aave, accounts: [aave.accounts[0], { ...aave.accounts[1], at_ms: now - 10 * 60_000 }] };
  const sm = t.aavePlanModel(stale, now);
  assert.equal(sm.projectable, false);
  assert.equal(sm.steps[1].after, null);
  assert.equal(sm.defend.repayUsd, null);
  assert.match(t.aavePlanHtml(sm), /Projection unavailable/);
  // ...and a last-known price never asks for action.
  assert.equal(sm.reached, 0);
  assert.deepEqual(Array.from(sm.steps, (s) => s.state), ["done", "next", "pending", "pending"]);
  assert.match(t.aavePlanHtml(sm), /no step is marked reached/);
  assert.doesNotMatch(html, /no step is marked reached/);

  // Debt beyond what the collateral is worth at the line: the sale that
  // would restore the target is more than is held, so it is not offered.
  const deep = { ...aave, accounts: [account("main", 3, 150000), account("sub", 4, 180000)] };
  const dm = t.aavePlanModel(deep, now);
  assert.equal(dm.defend.sellQty, null);
  assert.equal(dm.defend.sellImpossible, true);
  assert.ok(dm.defend.repayUsd > 0);
  assert.match(t.aavePlanHtml(dm), /selling cbBTC alone cannot get every account there/);
  // One account too deep is enough, however healthy the other is.
  const lopsided = { ...aave, accounts: [account("main", 3, 150000), account("sub", 4, 20000)] };
  assert.equal(t.aavePlanModel(lopsided, now).defend.sellImpossible, true);
  // ...and the healthy account does not hide the weak one after a step.
  const lm2 = t.aavePlanModel(lopsided, now);
  const weakLiq = (150000 - 48000 * 3 / 7) / ((3 - 3 / 7) * 0.85);
  assert.ok(Math.abs(lm2.steps[1].after.liqPrice - weakLiq) < 1e-6);
  assert.ok(lm2.steps[1].after.hf < 1, "the weak account is still under water at the trigger");
  assert.equal(m.defend.sellImpossible, false);

  // A second collateral breaks the one-liquidation-price assumption.
  const mixed = { ...aave, accounts: [{ ...aave.accounts[0], collateral_usd: 200000 }, aave.accounts[1]] };
  assert.equal(t.aavePlanModel(mixed, now).projectable, false);

  // Oracle price above what the Pool values the collateral at: no projection
  // from a price the Pool does not use, flagged or not.
  const flagged = { ...aave, accounts: [{ ...aave.accounts[0], price_mismatch: true }, aave.accounts[1]] };
  assert.equal(t.aavePlanModel(flagged, now).projectable, false);
  const high = { ...aave, accounts: aave.accounts.map((a) => ({ ...a, assets: a.assets.map((x) => (x.symbol === "cbBTC" ? { ...x, price_usd: 52000 } : x)) })) };
  assert.equal(t.aavePlanModel(high, now).projectable, false);

  // A ladder that sells more than is held says so instead of a negative size.
  const over = { ...aave, plan: { asset: "cbBTC", steps: [{ price_usd: 60000, sell: 8, repay_usd: 0, buy_usd: 0 }] } };
  assert.match(t.aavePlanHtml(t.aavePlanModel(over, now)), /sells more than is held/);

  assert.equal(t.aavePlanModel({ accounts: aave.accounts }, now), null);
  assert.equal(t.aavePlanModel({ accounts: aave.accounts, plan: { asset: "cbBTC", steps: [] } }, now), null);
});

test("aave panel: health factor tones, liquidation distance, stale and no-debt accounts", () => {
  const now = 1_800_000_000_000;
  const aave = {
    chain: "Base",
    accounts: [
      {
        label: "main", address: "0x23a3…7888", at_ms: now - 10_000,
        collateral_usd: 288525, debt_usd: 178371, available_borrow_usd: 58219,
        liq_threshold: 0.85, ltv: 0.82, health_factor: 1.375, emode_id: 10,
        assets: [
          { symbol: "USDC", price_usd: 1, supplied: 0, supplied_usd: 0, borrowed: 178385, borrowed_usd: 178371, collateral: false, borrow_apr: 0.06 },
          { symbol: "cbBTC", price_usd: 60668, supplied: 4.7558, supplied_usd: 288525, borrowed: 0, borrowed_usd: 0, collateral: true, borrow_apr: 0.006, liq_price_usd: 44125 },
        ],
      },
      { label: "near", address: "0xb6c7…ff81", at_ms: now - 10 * 60_000, error: "Aave RPC unavailable",
        collateral_usd: 100, debt_usd: 80, health_factor: 1.06, liq_threshold: 0.85, assets: [] },
      { label: "0xad72…f37f", address: "0xad72…f37f", at_ms: 0, assets: [] },
    ],
  };
  const t = context.__test;
  const m = t.aavePanelModel(aave, now);
  assert.equal(m.rows.length, 3);
  assert.equal(m.rows[0].tone, "ok");
  assert.equal(m.rows[0].liq[0].symbol, "cbBTC");
  assert.ok(Math.abs(m.rows[0].liq[0].drop - (44125 / 60668 - 1)) < 1e-12);
  assert.ok(Math.abs(m.rows[0].interestYearUsd - 178371 * 0.06) < 1e-6);
  assert.equal(m.rows[1].tone, "warn");
  assert.equal(m.rows[1].stale, true);
  assert.equal(m.rows[2].read, false);
  assert.equal(m.rows[2].collateralUsd, null);
  // Never-read accounts stay out of the totals.
  assert.equal(m.collateral, 288625);
  assert.equal(m.minHf, 1.06);
  assert.equal(m.minTone, "warn");
  assert.equal(JSON.stringify(m.prices), JSON.stringify([["cbBTC", 60668]]));
  const html = t.aavePanelHtml(m, now);
  assert.match(html, /\$44,125/);
  assert.match(html, /-27\.3% from now/);
  assert.match(html, /Aave RPC unavailable · last known/);
  assert.match(html, /1\.375/);
  assert.equal(t.aaveHfTone(1.2), "caution");
  assert.equal(t.aaveHfTone(null), "neutral");
  const mm = t.aavePanelModel({ accounts: [{ ...aave.accounts[0], price_mismatch: true }] }, now);
  assert.match(t.aavePanelHtml(mm, now), /price mismatch/);
  assert.equal(t.aavePanelModel(null), null);
  assert.equal(t.aavePanelModel({ accounts: [] }), null);
});
