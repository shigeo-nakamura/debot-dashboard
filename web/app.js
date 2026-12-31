const cardsEl = document.getElementById("cards");
const fleetSummaryEl = document.getElementById("fleet-summary");
const lastUpdatedEl = document.getElementById("last-updated");
const pollIntervalEl = document.getElementById("poll-interval");
const rangeToggleEl = document.getElementById("range-toggle");
const aavePanelEl = document.getElementById("aave-panel");

const POLL_MS = 5000;
// main.go serviceStatusNotStarted: the target's status object does not
// exist yet (a service configured ahead of its install).
const SERVICE_NOT_STARTED = "not_started";
const cardMap = new Map();
const historyByKey = new Map();
// Which keys' cached history is the server's recorded series
// (`equity_history`) rather than points this page appended from live
// snapshots. Only a recorded series can anchor a month-to-date figure:
// see baselineEquityAt (bot-strategy#959, PR #36 review).
const recordedHistoryKeys = new Set();
// Benchmark equity, cached per target on the same timestamps as
// historyByKey so drawdown and Calmar compare the bot and its buy & hold
// benchmark over exactly the same window (bot-strategy#955).
const benchmarkByKey = new Map();
// Which benchmark book each cached series belongs to. A later rollout
// can change the anchor under an unchanged target key, and appending the
// new book's values to the old book's series would read as a drawdown
// that never happened (Codex, PR #41).
const benchmarkAnchorByKey = new Map();
const bucketMap = new Map(); // bucket key -> { container, grid }
let hasRendered = false;

// Return-source bucket → group header label. The bucket comes from the
// API (`target.bucket`), resolved server-side against docs/buckets.md,
// itself a mirror of bot-strategy docs/return-source-taxonomy.md §3.
// Cards are grouped by bucket rather than by AWS region because the
// bucket, not the region, decides which benchmark the numbers on the
// card mean anything against (bot-strategy#959). The region stays on
// each card's "AWS Region" row.
const BUCKET_LABELS = {
  alpha: "α — passed its readout",
  alpha_candidate: "α candidate",
  beta: "β — risk premium",
  subsidy: "Subsidy capture",
  experimental: "Experimental point earning",
  unclassified: "Unclassified",
};

// One line per bucket saying what its cards are judged against, so the
// benchmark is visible next to the numbers instead of living only in
// the taxonomy document.
const BUCKET_BENCHMARKS = {
  alpha:
    "Benchmark: zero after all costs. Promoted after its pre-registered readout passed, so the running result is shown (bot-strategy taxonomy §4.4).",
  alpha_candidate:
    "Benchmark: zero after all costs. Judged by its pre-registered gate on the readout date — not by running PnL.",
  beta: "Benchmark: buying the same exposure as spot and holding it.",
  subsidy:
    "Benchmark: cost per unit of subsidy earned. A negative PnL is the price paid, not a loss to fix.",
  experimental:
    "Benchmark: the experiment's pre-registered gate (e.g. points per $ held, bot-strategy#1228) — a test, not a capital allocation. Excluded from the subsidy aggregate.",
  unclassified:
    "Not in the return-source taxonomy — add a row to docs/buckets.md. Excluded from every aggregate.",
};

// Stable display order: passed α first (real capital on a proven
// signal), then α candidates (a pending decision), then β, then subsidy,
// then experiments on how a subsidy is earned (bot-strategy#1228), and
// anything unclassified last so a missing taxonomy row is visible at the
// bottom.
const BUCKET_ORDER = ["alpha", "alpha_candidate", "beta", "subsidy", "experimental", "unclassified"];

const RANGE_OPTIONS = [
  { id: "1d", label: "1D", ms: 24 * 60 * 60 * 1000 },
  { id: "1w", label: "1W", ms: 7 * 24 * 60 * 60 * 1000 },
  { id: "1m", label: "1M", ms: 30 * 24 * 60 * 60 * 1000 },
  { id: "all", label: "ALL", ms: null },
];
let currentRange = "1d";

const loadStatus = async (includeHistory = false) => {
  try {
    // History is always fetched for the maximum range available; the
    // range toggle (1D/1W/1M/ALL) only narrows what the chart renders,
    // not what the cache stores. This keeps `computeStats` (CAGR in
    // particular) able to see ≥ MIN_CAGR_DAYS of history regardless of
    // which range button is active. bot-strategy#333.
    const url = includeHistory ? "/api/status?range=all" : "/api/status";
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const data = await response.json();
    render(data);
  } catch (err) {
    renderError(err);
  }
};

const render = (data) => {
  if (!data || !Array.isArray(data.targets)) {
    renderError(new Error("No data"));
    return;
  }
  const pollSecs = data.poll_interval_secs || 20;
  const updatedAt = data.updated_at ? new Date(data.updated_at) : null;
  lastUpdatedEl.textContent = updatedAt
    ? `Last refresh ${updatedAt.toLocaleString()}`
    : "Last refresh unknown";
  if (pollIntervalEl) {
    pollIntervalEl.textContent = `Poll ${pollSecs}s`;
  }

  // Group targets by return-source bucket. Each bucket gets its own
  // .bucket-group container with a header + aggregate row + grid; cards
  // are routed into the right grid by `target.bucket`. A target the API
  // reports without a bucket (an older server, or a service missing from
  // docs/buckets.md) falls under "unclassified" and stays out of the
  // aggregates. (bot-strategy#959; supersedes the region grouping from
  // #231 Phase A2 — region is still shown on each card.)
  const seenKeys = new Set();
  const seenBuckets = new Set();
  const cardsByBucket = new Map();

  data.targets.forEach((target, index) => {
    const bucket = bucketOf(target);
    seenBuckets.add(bucket);
    if (!cardsByBucket.has(bucket)) cardsByBucket.set(bucket, []);
    cardsByBucket.get(bucket).push({ target, index });
  });

  // Render each bucket's cards into its grid; create the group on
  // first sight, reuse on subsequent ticks.
  for (const bucket of cardsByBucket.keys()) {
    const group = getOrCreateBucketGroup(bucket);
    const orderedCards = [];
    const arcusItems = [];
    const items = cardsByBucket.get(bucket);
    items.forEach(({ target, index }) => {
      const key = keyForTarget(target, index);
      // Arcus volume-bot targets are rows of one consolidated panel; their
      // full cards live inside it, shown when a row is expanded
      // (bot-strategy#1093).
      const arcus = isArcusVolTarget(target);
      const home = arcus ? getOrCreateArcusPanel(group).details : group.grid;
      let card = cardMap.get(key);
      if (!card) {
        card = createCard(key);
        cardMap.set(key, card);
      }
      if (card.parentElement !== home) {
        // New card, re-bucketed target (config change), or a target that
        // moved into or out of the Arcus panel.
        if (!arcus) card.hidden = false;
        home.appendChild(card);
      }
      updateCard(card, target, pollSecs, index, key);
      seenKeys.add(key);
      if (arcus) arcusItems.push({ target, key, card });
      else orderedCards.push(card);
    });
    if (arcusItems.length > 0) {
      const panel = getOrCreateArcusPanel(group);
      renderArcusPanel(panel, arcusItems, pollSecs);
      orderedCards.unshift(panel.el);
    } else if (group.arcusPanel) {
      group.arcusPanel.el.remove();
      group.arcusPanel = null;
    }
    reconcileOrderInGrid(group.grid, orderedCards);
    const countEl = group.container.querySelector('[data-field="bucket-count"]');
    if (countEl) {
      countEl.textContent = `${items.length} ${items.length === 1 ? "target" : "targets"}`;
    }
    updateBucketAggregate(group, bucket, items);
  }

  // Drop cards whose target disappeared between ticks.
  for (const [key, card] of cardMap.entries()) {
    if (!seenKeys.has(key)) {
      card.remove();
      cardMap.delete(key);
    }
  }

  // Drop bucket groups that no longer have any targets, then reorder
  // the remaining groups according to BUCKET_ORDER.
  for (const [bucket, group] of bucketMap.entries()) {
    if (!seenBuckets.has(bucket)) {
      group.container.remove();
      bucketMap.delete(bucket);
    }
  }
  reconcileBucketOrder();

  // Fleet summary: health counters plus Total equity, the one fleet-wide
  // capital figure (account value, deduped by account, real money only —
  // see fleetEquityModel). Performance aggregates stay in the per-bucket
  // headers (bot-strategy#959).
  updateFleetSummary(data.targets);
  renderAavePanel(aavePanelEl, data.aave);

  if (!hasRendered) {
    hasRendered = true;
    cardsEl.classList.add("live");
  }
};

// The API always sends a bucket (main.go resolves it to "unclassified"
// when the taxonomy doesn't know the service). Treat anything else —
// missing field from an older server, or a value this frontend doesn't
// know — as unclassified rather than inventing a group for it.
const bucketOf = (target) => {
  const bucket = target && typeof target.bucket === "string" ? target.bucket.trim() : "";
  return Object.prototype.hasOwnProperty.call(BUCKET_LABELS, bucket) ? bucket : "unclassified";
};

const getOrCreateBucketGroup = (bucket) => {
  if (bucketMap.has(bucket)) return bucketMap.get(bucket);
  const container = document.createElement("section");
  container.className = "bucket-group";
  container.dataset.bucket = bucket;
  container.innerHTML = `
    <header class="bucket-header">
      <h2 class="bucket-name">${escapeHtml(BUCKET_LABELS[bucket] || bucket)}</h2>
      <span class="bucket-benchmark">${escapeHtml(BUCKET_BENCHMARKS[bucket] || "")}</span>
      <span class="bucket-count" data-field="bucket-count">0 targets</span>
    </header>
    <div class="bucket-aggregate" data-field="bucket-aggregate" hidden></div>
    <div class="grid bucket-grid"></div>
  `;
  cardsEl.appendChild(container);
  const group = {
    container,
    grid: container.querySelector(".grid"),
    bucket,
  };
  bucketMap.set(bucket, group);
  return group;
};

const reconcileBucketOrder = () => {
  const sortedBuckets = Array.from(bucketMap.keys()).sort((a, b) => {
    const ai = BUCKET_ORDER.indexOf(a);
    const bi = BUCKET_ORDER.indexOf(b);
    if (ai === -1 && bi === -1) return a.localeCompare(b);
    if (ai === -1) return 1;
    if (bi === -1) return -1;
    return ai - bi;
  });
  let node = cardsEl.firstElementChild;
  sortedBuckets.forEach((bucket) => {
    const group = bucketMap.get(bucket);
    if (group.container !== node) {
      cardsEl.insertBefore(group.container, node);
    } else {
      node = node.nextElementSibling;
    }
  });
};

// Blinding follows the bucket alone: only an α candidate, whose gate is
// still open, hides its running result. A passed α (`alpha`) shows it,
// and paper vs live is a separate question answered by `status.dry_run`
// (bot-strategy#695, taxonomy §4.4).
const isBlindedBucket = (bucket) => bucket === "alpha_candidate";

// Per-bucket aggregates. Only figures that mean the same thing for every
// card in the bucket belong here; there is deliberately no cross-bucket
// total (bot-strategy#959).
//
const bucketAggregateStats = (bucket, items) => {
  if (bucket === "subsidy") return subsidyAggregateStats(items);
  if (bucket === "alpha_candidate") return alphaAggregateStats(items);
  if (bucket === "alpha") return passedAlphaAggregateStats(items);
  if (bucket !== "beta") return [];
  let equityTotal = 0;
  let equityCount = 0;
  let mtd = 0;
  // Counted, not flagged: a delta that covers only the targets which
  // happen to have a recorded baseline, presented beside an "Equity
  // held" that covers all of them, is a number whose label is wrong
  // (PR #36 review). MTD is shown only when every target contributing
  // equity also contributes a baseline.
  let baselineCount = 0;
  let excess = 0;
  let excessCount = 0;
  const monthStartMs = currentUtcMonthStartMs();
  items.forEach(({ target, index }) => {
    const data = target.status;
    if (!data) return;
    const equity = snapshotEquityValue(data);
    if (equity === null) return;
    equityTotal += equity;
    equityCount += 1;
    // Only targets with a configured, fully priced benchmark contribute;
    // a bot without one is left out of the sum rather than counted as
    // matching its benchmark exactly. A DRY_RUN holder is left out for
    // the same reason the card withholds its excess: its balances are an
    // untouched deposit, so the difference is the market moving, not the
    // bot (Codex, PR #42). Publishing it here would put back at bucket
    // level exactly what the card stopped showing.
    const benchmark = data.dry_run === true ? null : benchmarkEquityValue(data);
    if (benchmark !== null) {
      excess += equity - benchmark;
      excessCount += 1;
    }
    // Both sides of the delta must come from snapshotEquityValue: the
    // cached baseline is whatever it stored for this target.
    const key = keyForTarget(target, index);
    const baseline = baselineEquityAt(
      historyByKey.get(key),
      monthStartMs,
      recordedHistoryKeys.has(key),
    );
    if (baseline !== null) {
      mtd += equity - baseline;
      baselineCount += 1;
    }
  });
  const mtdAvail = equityCount > 0 && baselineCount === equityCount;
  return [
    {
      label: "Equity held",
      value: equityCount > 0 ? formatUsdc(equityTotal) : "-",
      title:
        "Mark-to-market value of the exposure these bots hold. A β bot's job is to hold it with discipline, so this is a balance, not a profit.",
    },
    {
      label: "MTD change",
      value: mtdAvail ? formatSignedUsdc(mtd) : "-",
      signed: mtdAvail ? mtd : null,
      title:
        "Change in the held value since the most recent UTC month rollover, across every bot in this bucket. Shown only when all of them have a recorded month-start baseline. Meaningful only against the buy & hold benchmark (bot-strategy#955).",
    },
    {
      label: "vs buy & hold",
      value: excessCount > 0 ? formatSignedUsdc(excess) : "-",
      signed: excessCount > 0 ? excess : null,
      title:
        excessCount > 0 && excessCount < equityCount
          ? `Excess over holding the same exposure as spot, across the ${excessCount} of ${equityCount} targets that are trading against a configured benchmark anchor. The rest are unanchored or in DRY_RUN.`
          : "Excess over holding the same exposure as spot, from each target's verified startup anchor (bot-strategy#955).",
    },
  ];
};

// Costs sum across the bucket, but units do not: points and qualifying
// activity notional are different things, so each unit gets its own
// total and its own cost per unit. Only the targets reporting that unit
// contribute to its cost, or the price per point would be inflated by
// another bot's spending.
const subsidyAggregateStats = (items) => {
  let cost = 0;
  let costCount = 0;
  const byUnit = new Map();
  items.forEach(({ target }) => {
    const data = target.status;
    const kpi = target.subsidy_kpi;
    // A target that cannot be read, and one whose KPI the venue
    // invalidated by changing the program, both still belong to the
    // bucket. Skipping them outright leaves a ratio over the remaining
    // targets presented as the bucket's own (Codex, PR #38/#40) — the
    // same rule the β bucket already applies to its month-to-date
    // figure. Register the unit as incomplete and move on.
    if (!data || (kpi && kpi.stale)) {
      if (kpi) {
        const key = (kpi.unit || "unit").trim().toLowerCase();
        const entry = byUnit.get(key) || { unit: kpi.unit || "unit", units: 0, cost: 0, counted: 0, complete: true };
        entry.complete = false;
        byUnit.set(key, entry);
      }
      return;
    }
    const reported = data.subsidy && Number.isFinite(data.subsidy.cost_total_usd)
      ? Number(data.subsidy.cost_total_usd)
      : null;
    const targetCost = reported === null ? subsidyCostFallback(data) : reported;
    if (targetCost !== null) {
      cost += targetCost;
      costCount += 1;
    }
    if (!kpi) return;
    const unit = kpi.unit || "unit";
    // A same-unit target that priced its cost but cannot yet count its
    // units would otherwise drop out of the unit row entirely, leaving a
    // ratio that looks complete but divides one target's cost by the
    // other's units (Codex, PR #38). It is counted, and it withholds the
    // ratio instead.
    const counted = data.subsidy && Number.isFinite(data.subsidy.units_total);
    // Key on the same normalization the server matches units by
    // (case-insensitive, trimmed), or two targets configured "points"
    // and "Points" would be accepted as the same unit there and split
    // into two uncombinable rows here (Codex, PR #38). The first
    // spelling seen is kept as the label.
    // A configured target with no ledger at all is the same partial
    // denominator as one with a ledger that cannot count units: its cost
    // is in "Cost paid" either way, so it has to mark the unit's ratio
    // incomplete rather than disappear from it (Codex, PR #38). This is
    // the state every subsidy target is in until #938 ships, and the
    // state one arm will be in while the other already has a ledger.
    const key = unit.trim().toLowerCase();
    const entry = byUnit.get(key) || { unit, units: 0, cost: 0, counted: 0, complete: true };
    if (counted) {
      entry.units += Number(data.subsidy.units_total);
      entry.counted += 1;
    } else {
      entry.complete = false;
    }
    if (targetCost === null) {
      entry.complete = false;
    } else {
      entry.cost += targetCost;
    }
    byUnit.set(key, entry);
  });
  const stats = [
    {
      label: "Cost paid",
      value: costCount > 0 ? formatUsdc(cost) : "-",
      title:
        "What this bucket has spent in fees, slippage and adverse selection to earn its subsidy. Negative PnL here is the price, not a loss to fix.",
    },
  ];
  for (const entry of byUnit.values()) {
    // No target on this unit is counting it yet, which is every subsidy
    // target's state until bot-strategy#938 ships. A row of zeros would
    // be noise; the unit reappears with the first ledger.
    if (entry.counted === 0) continue;
    stats.push({
      label: `Units (${entry.unit})`,
      value: entry.complete ? formatUnits(entry.units, entry.unit) : `${formatUnits(entry.units, entry.unit)} (partial)`,
    });
    stats.push({
      label: `Cost / ${entry.unit}`,
      value: entry.complete ? formatCostPerUnit(entry.cost, entry.units, entry.unit) : "-",
      title: entry.complete
        ? undefined
        : "Withheld: a target on this unit is reporting a cost without its units, so the denominator would not cover the numerator.",
    });
  }
  return stats;
};

// The α bucket aggregates nothing about performance — that is the whole
// point. What it can usefully say is how many studies are running and
// when the next decision is owed.
// A passed α is judged against zero after costs, like a candidate, but its
// result is no longer withheld (taxonomy §4.4). Only live targets count:
// a DRY_RUN result is paper, and summing it with real capital would make
// the header claim money that was never at risk. Paper vs live is read
// from the status (`dry_run`), never from the service name.
const passedAlphaAggregateStats = (items) => {
  let equity = 0;
  let pnl = 0;
  let equityCount = 0;
  let pnlCount = 0;
  let paper = 0;
  items.forEach(({ target }) => {
    const data = target.status;
    if (!data) return;
    if (data.dry_run !== false) {
      paper += 1;
      return;
    }
    const e = snapshotEquityValue(data);
    if (e !== null) {
      equity += e;
      equityCount += 1;
    }
    if (Number.isFinite(data.pnl_total)) {
      pnl += Number(data.pnl_total);
      pnlCount += 1;
    }
  });
  const stats = [
    {
      label: "Live equity",
      value: equityCount > 0 ? formatUsdc(equity) : "-",
      title: "Venue equity of the live α books in this bucket. Paper (DRY_RUN) books are left out.",
    },
    {
      label: "Live PnL",
      value: pnlCount > 0 ? formatSignedUsdc(pnl) : "-",
      signed: pnlCount > 0 ? pnl : null,
      title: "Sum of each live book's reported total PnL (its own source: venue equity against its starting reference). Benchmark: zero after all costs.",
    },
  ];
  if (paper > 0) {
    stats.push({ label: "Paper", value: String(paper), title: "Targets in this bucket that report dry_run (not counted above)." });
  }
  return stats;
};

const alphaAggregateStats = (items) => {
  let nearest = null;
  let due = 0;
  // A stale or failing target is still in the bucket, but calling it a
  // running study overstates the count exactly when an experiment has
  // stopped — the moment that matters (Codex, PR #39).
  let sampling = 0;
  // Only a target carrying a gate is a registered study. The bucket also
  // holds producers that follow one: the XSMOM book runtime has no `gate:`
  // on purpose, because the 2026-10-02 readout is computed from the shadow
  // ledger rather than from that runtime's decisions. Counting it made the
  // header report two running studies for the one registered study
  // (Codex, PR #44).
  const studies = items.filter(({ target }) => Boolean(target && target.gate));
  studies.forEach(({ target }) => {
    // isTargetUnhealthy covers the book runtime's halts only. A kill
    // switch, a DD or circuit halt, or an Engine B halt all block new
    // entries on a target that is otherwise reporting fine, and a study
    // that cannot enter is not accumulating samples (Codex, PR #39).
    const blocked = entryBlockingHalts(target, target.status).length > 0;
    // A drifted spec means resolveGate withholds every sample, so none
    // of what the bot is producing can count toward the registered study
    // (Codex, PR #39).
    const drifted = Boolean(target.gate && target.gate.spec_drift);
    // The card already says "sample overdue" for this target; a header
    // that still counts it as running contradicts the row underneath it,
    // and overdue is the same thing the other three conditions are --
    // the study has stopped accumulating (Codex, PR #44).
    const overdue = Boolean(target.gate && target.gate.sample_overdue);
    if (!isTargetUnhealthy(target) && !blocked && !drifted && !overdue) sampling += 1;
    const gate = target.gate;
    if (!gate || !gate.readout_on) return;
    if (gate.readout_due) due += 1;
    if (nearest === null || gate.readout_on < nearest.readout_on) nearest = gate;
  });
  const followers = items.length - studies.length;
  const followerNote = followers > 0
    ? ` ${followers} target(s) in this bucket follow a study rather than registering one, and are not counted.`
    : "";
  return [
    {
      label: "Studies running",
      value:
        studies.length === 0
          ? "-"
          : sampling === studies.length
            ? `${sampling}`
            : `${sampling} of ${studies.length}`,
      title:
        studies.length === 0
          ? `No pre-registered study in this bucket yet.${followerNote}`
          : sampling === studies.length
            ? `Studies whose target is currently reporting.${followerNote}`
            : `${studies.length - sampling} target(s) stale or failing: their studies are not accumulating samples.${followerNote}`,
    },
    {
      label: "Nearest readout",
      value: nearest
        ? nearest.readout_due
          ? `${nearest.readout_on} — due`
          : Number.isFinite(nearest.days_to_readout)
            ? `${nearest.readout_on} (${nearest.days_to_readout}d)`
            : nearest.readout_on
        : "-",
      title:
        due > 0
          ? `${due} readout${due === 1 ? "" : "s"} due. Run the pre-registered script and post the result on the issue.`
          : "The earliest pre-registered readout date across this bucket's studies.",
    },
  ];
};

const updateBucketAggregate = (group, bucket, items) => {
  const el = group.container.querySelector('[data-field="bucket-aggregate"]');
  if (!el) return;
  const stats = bucketAggregateStats(bucket, items);
  if (!stats.length) {
    el.hidden = true;
    el.replaceChildren();
    return;
  }
  el.hidden = false;
  el.replaceChildren();
  stats.forEach((stat) => {
    const wrap = document.createElement("div");
    wrap.className = "bucket-stat";
    if (stat.title) wrap.setAttribute("title", stat.title);
    const label = document.createElement("span");
    label.className = "bucket-stat-label";
    label.textContent = stat.label;
    const value = document.createElement("span");
    value.className = "bucket-stat-value";
    value.textContent = stat.value;
    applySignedClass(value, stat.signed === undefined ? null : stat.signed);
    wrap.appendChild(label);
    wrap.appendChild(value);
    el.appendChild(wrap);
  });
};

// Equity at-or-just-before the given timestamp from a sorted history.
// Returns the latest point with ts < anchorMs (preferred baseline), or
// the earliest point in the array when the bot's history starts after
// the anchor (e.g. bot was provisioned mid-month). Returns null when
// the cache is empty.
const baselineEquityAt = (history, anchorMs, fromRecordedHistory = false) => {
  if (!history || history.length === 0) return null;
  let i = 0;
  while (i < history.length && history[i].ts < anchorMs) i++;
  if (i === 0) {
    // Nothing at or before the anchor: the series begins inside the
    // month. That is a real baseline only when the series is the
    // server's recorded history (a bot provisioned mid-month has no
    // earlier point to offer). When it is points this page appended
    // from live snapshots — every beta target without a server
    // `equity_history`, bull-holder among them — `history[0]` is just
    // "whatever the equity was when this tab opened", which would
    // report an MTD of 0.0 on every reload and then change-since-load
    // (PR #36 review). No baseline is the honest answer; the caller
    // renders "-".
    return fromRecordedHistory ? history[0].equity : null;
  }
  return history[i - 1].equity;
};

// First millisecond of the current UTC month. Matches `pnl_today`'s
// UTC day rollover semantics (see status.rs `update_equity`).
const currentUtcMonthStartMs = () => {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
};

const updateFleetSummary = (targets) => {
  if (!fleetSummaryEl) return;
  if (!targets || targets.length === 0) {
    fleetSummaryEl.hidden = true;
    return;
  }
  // Health counters, plus one capital figure (Total equity, below). PnL
  // and return aggregates live in the per-bucket headers: summing a β
  // bot's gain, a subsidy bot's deliberate cost and an α candidate's paper
  // result produces a number no decision can be made from (bot-strategy#959).
  let halts = 0;
  let killSwitches = 0;
  let servicesDown = 0;
  let halts24h = 0;
  // Summed only over targets whose position snapshot is ready so a bot
  // still waiting on its initial WS position sync
  // (`positions_ready: false`) doesn't report as falsely flat.
  let positionsTotal = 0;
  // Kept apart from positionsTotal because that one is halved below.
  let bookPositionsTotal = 0;
  const cutoff24hSec = Math.floor(Date.now() / 1000) - 86400;
  targets.forEach((target) => {
    const data = target.status;
    if (isBullHolderStatus(data) && data.bull_holder.halted === true) halts += 1;
    if (isArcusVolHalted(data)) halts += 1;
    if (data && !isAccumulatorStatus(data) && !isBullHolderStatus(data) && !isArcusVolStatus(data)) {
      if (data.positions_ready !== false && typeof data.position_count === "number") {
        // A cross-sectional book holds one position per symbol; only
        // pairtrade's legs come in pairs (see the halving below). The
        // cross-venue hedge is one position whether it currently holds
        // both legs or, mid-build or after a guard, only one.
        if (isBookStatus(data)) {
          bookPositionsTotal += data.position_count;
        } else if (isHedgeHolderStatus(data)) {
          bookPositionsTotal += data.position_count > 0 ? 1 : 0;
        } else {
          positionsTotal += data.position_count;
        }
      }
      if (data.session_risk && data.session_risk.session_halted === true) halts += 1;
      if (data.daily_risk && data.daily_risk.risk_halted === true) halts += 1;
      if (data.circuit_breaker && data.circuit_breaker.active === true) halts += 1;
      if (isHanBridgeHalted(data)) halts += 1;
      if (isBookHalted(data)) halts += 1;
      if (isHedgeHolderHalted(data)) halts += 1;
      if (Array.isArray(data.risk_history)) {
        for (const ev of data.risk_history) {
          if (ev.event_type === "activated" && ev.ts >= cutoff24hSec) {
            halts24h += 1;
          }
        }
      }
    }
    if (target.kill_switch_active === true) killSwitches += 1;
    if (isTargetUnhealthy(target)) servicesDown += 1;
  });
  setField("fleet-total", `${targets.length}`);
  // Each pairtrade position is two legs (e.g. BTC+ETH); halve the raw leg
  // count so this reads as a pair count. A cross-sectional book's legs are
  // single-symbol and are counted whole.
  setField("fleet-positions-total", `${positionsTotal / 2 + bookPositionsTotal}`);
  setField("fleet-halts", `${halts}`, halts > 0 ? "alert" : null);
  setField("fleet-kill-switches", `${killSwitches}`, killSwitches > 0 ? "alert" : null);
  setField("fleet-services-down", `${servicesDown}`, servicesDown > 0 ? "alert" : null);
  setField("fleet-halts-24h", `${halts24h}`, halts24h > 0 ? "alert" : null);
  renderFleetEquity(fleetEquityModel(targets));
  fleetSummaryEl.hidden = false;
};

// ---- Total equity: capital deployed across the fleet (owner request 2026-11-07) ----
//
// The one fleet-wide money figure. #959 removed fleet-wide equity / PnL sums
// because they read as performance; this one is CAPITAL — what the bots'
// accounts are worth right now — and never PnL or a return. The rules that
// keep it honest:
//  - one account counted once: targets that set the same `equity_account`
//    label in config.yaml (served as target.equity_account) share one
//    account, and only the freshest of them counts. A target without the
//    label is its own account. The status payloads carry no account ids on
//    purpose, so the label is the only dedupe key.
//  - real money only: a dry-run / paper / shadow book is left out.
//  - an α candidate (blinded bucket) contributes only the venue equity it
//    already shows as a solvency exception (Han Bridge
//    han_bridge.venue_equity_usd, deploy/alpha-gate.md), never its PnL.
//  - Arcus volume bots: their runtime publishes no account value, so the
//    server reads the wallet's value from the venue's public account
//    endpoint (arcus_vol.account_address in config.yaml) and serves a
//    one-way account_key: targets on one wallet are counted once, and the
//    wallet's own reading time decides freshness (a stopped market on a
//    live wallet does not make the wallet stale). A wallet another target
//    already counts (a hedge holder's Arcus leg) sets equity_counted_by and
//    is listed as counted there. No address configured = not counted.
//  - a target whose status carries no account value is listed as not
//    counted, not silently treated as zero.
//  - stale or missing targets keep the last known value and mark the total
//    partial.
const EQUITY_NOT_REAL_SOURCE = /paper|shadow|sim/i;

const equityVenueLabel = (exchange, instance) => {
  const e = typeof exchange === "string" ? exchange.toLowerCase() : "";
  const i = typeof instance === "string" ? instance.toLowerCase() : "";
  if (e.includes("arcus")) return "Arcus";
  if (e.includes("variational")) return "Variational";
  if (e.includes("hyperliquid")) return "Hyperliquid";
  if (e.includes("lighter")) {
    if (i === "rh" || e.includes("robinhood")) return "Lighter (Robinhood Chain)";
    return "Lighter";
  }
  return exchange && String(exchange).trim() ? String(exchange).trim() : "other";
};

// Pure: the account value of one target as venue parts, or why it has none.
// Returns { parts: [{ venue, usd }], incomplete, reason }.
const targetEquityParts = (target, data, nowMs = Date.now()) => {
  const bucket = bucketOf(target);
  const dexVenue = equityVenueLabel(data.dex);
  if (isArcusVolStatus(data)) return arcusWalletEquityParts(data.arcus_vol, nowMs);
  if (isBlindedBucket(bucket)) {
    const v = isHanBridgeStatus(data) ? holderNumber(data.han_bridge.venue_equity_usd) : null;
    if (v === null) {
      // A producer that reports solvency but has no reading (a failed
      // account read) is missing capital, not an unsupported source.
      return isHanBridgeStatus(data) && data.han_bridge.venue_solvency_reported === true
        ? { parts: [], incomplete: true }
        : { parts: [], reason: "α candidate: no venue equity reported (PnL stays blinded)" };
    }
    // The card's own staleness rule for this reading (producer flag, or the
    // sample's age plus the time since the status was written), so the
    // summary never calls current what the card shows as stale.
    const view = hanBridgeViewModel(data.han_bridge, { statusTsSecs: holderNumber(data.ts), nowSecs: Math.floor(nowMs / 1000) });
    const readingStale = Boolean(view && view.venueEquity && view.venueEquity.tone === "warn");
    return { parts: [{ venue: dexVenue, usd: v }], readingStale };
  }
  if (isBullHolderStatus(data)) {
    const b = data.bull_holder;
    const hl = holderNumber(b.hyperliquid && b.hyperliquid.equity_usdc);
    const li = holderNumber(b.lighter && b.lighter.equity_usdc);
    if (hl !== null && li !== null) return { parts: [{ venue: "Hyperliquid", usd: hl }, { venue: "Lighter", usd: li }] };
    const total = holderNumber(b.total_equity_usdc);
    return total === null ? { parts: [], incomplete: true } : { parts: [{ venue: "Hyperliquid + Lighter", usd: total }] };
  }
  if (isAccumulatorStatus(data)) {
    const v = holderNumber(data.accumulator.total_equity_usdc);
    return v === null ? { parts: [], incomplete: true } : { parts: [{ venue: "Hyperliquid", usd: v }] };
  }
  if (isHedgeHolderStatus(data)) {
    const legs = data.hedge_holder.legs && typeof data.hedge_holder.legs === "object" ? Object.values(data.hedge_holder.legs) : [];
    const parts = [];
    let incomplete = legs.length === 0;
    legs.forEach((leg) => {
      const v = leg ? holderNumber(leg.equity_usd) : null;
      if (v === null) incomplete = true;
      else parts.push({ venue: equityVenueLabel(leg.exchange, leg.instance), usd: v });
    });
    // During a venue outage the producer keeps publishing its last good
    // snapshot (feed_problem set): keep the values, call them stale.
    return { parts, incomplete, readingStale: isHedgeHolderFeedBlind(data) };
  }
  if (isLLPMonitorStatus(data)) {
    // Package NAV, the #1255 readout's definition: LLP shares at the pool
    // price + owned LIT (staked incl. rewards + unstaked) at the LIT price +
    // perp collateral + unrealised perp PnL + spot USDC.
    const m = data.llp_monitor;
    const pos = m.position && typeof m.position === "object" ? m.position : {};
    const litPx = holderNumber(m.lit && m.lit.price);
    const llp = holderNumber(pos.llp_value_usd);
    const stakedNow = holderNumber(pos.staked_lit_now);
    const staked = stakedNow !== null ? stakedNow : holderNumber(pos.staked_lit);
    const unstaked = holderNumber(pos.unstaked_lit) || 0;
    const collateral = holderNumber(pos.collateral);
    const upnl = holderNumber(pos.perp_upnl);
    const spot = holderNumber(pos.spot_usdc) || 0;
    if ([litPx, llp, staked, collateral, upnl].some((x) => x === null)) return { parts: [], incomplete: true };
    return { parts: [{ venue: "Lighter", usd: llp + (staked + unstaked) * litPx + collateral + upnl + spot }] };
  }
  if (isBookStatus(data) && data.book.equity_ready === false) return { parts: [], incomplete: true };
  const v = snapshotEquityValue(data);
  return v === null ? { parts: [], incomplete: true } : { parts: [{ venue: dexVenue, usd: v }] };
};

// An Arcus wallet reading older than this is shown as stale (the server
// refreshes it every 60 s while the page polls).
const ARCUS_WALLET_STALE_MS = 5 * 60 * 1000;

const arcusWalletEquityParts = (a, nowMs) => {
  const by = typeof a.equity_counted_by === "string" ? a.equity_counted_by.trim() : "";
  if (by) return { parts: [], reason: `wallet counted in ${by}` };
  if (a.account_configured !== true) return { parts: [], reason: "no account address configured" };
  const key = typeof a.account_key === "string" && a.account_key ? `arcus:${a.account_key}` : null;
  const v = holderNumber(a.account_equity_usd);
  const atMs = holderNumber(a.account_equity_at_ms);
  if (v === null) return { parts: [], incomplete: true, accountKey: key };
  return {
    parts: [{ venue: "Arcus", usd: v }],
    accountKey: key,
    // Freshness is the wallet reading's, not the bot status file's.
    asOfMs: atMs !== null ? atMs : -Infinity,
    readingStale: atMs === null || nowMs - atMs > ARCUS_WALLET_STALE_MS || Boolean(a.account_equity_error),
  };
};

// Pure: the fleet's total account value. nowMs is injectable for tests.
const fleetEquityModel = (targets, nowMs = Date.now()) => {
  const accounts = new Map();
  const unreadWallets = new Set();
  const notCounted = [];
  let missing = 0;
  (targets || []).forEach((target, index) => {
    const name = target.name || target.service || `target ${index + 1}`;
    if (target.service_status === SERVICE_NOT_STARTED) {
      notCounted.push({ name, reason: "not started" });
      return;
    }
    const data = target.status;
    if (!data) {
      missing += 1;
      notCounted.push({ name, reason: "no status" });
      return;
    }
    if (data.dry_run === true || (typeof data.pnl_source === "string" && EQUITY_NOT_REAL_SOURCE.test(data.pnl_source))) {
      notCounted.push({ name, reason: "paper / dry run" });
      return;
    }
    const res = targetEquityParts(target, data, nowMs);
    if (res.reason) {
      notCounted.push({ name, reason: res.reason });
      return;
    }
    const label = typeof target.equity_account === "string" ? target.equity_account.trim() : "";
    const key = label ? `account:${label}` : res.accountKey ? `account:${res.accountKey}` : `target:${keyForTarget(target, index)}`;
    if (res.parts.length === 0) {
      // A shared wallet (Arcus) without a reading is one missing account,
      // and none at all if another target on it has a reading: decided
      // after every target is seen.
      if (res.accountKey) unreadWallets.add(key);
      else missing += 1;
      notCounted.push({ name, reason: "equity not reported" });
      return;
    }
    let updatedMs;
    let stale;
    if (res.asOfMs !== undefined) {
      // A venue reading of the wallet itself (Arcus): its own time decides.
      updatedMs = res.asOfMs;
      stale = res.readingStale === true;
    } else {
      const updated = data.updated_at ? new Date(data.updated_at) : null;
      updatedMs = updated && Number.isFinite(updated.getTime()) ? updated.getTime() : -Infinity;
      const limitSecs = Number.isFinite(target.stale_after_secs) && target.stale_after_secs > 0 ? target.stale_after_secs : 180;
      stale = target.service_status === "stale" ||
        !Number.isFinite(updatedMs) || (nowMs - updatedMs) / 1000 > limitSecs ||
        res.readingStale === true;
    }
    const entry = { name, bucket: bucketOf(target), parts: res.parts, stale, incomplete: res.incomplete === true, updatedMs };
    const prev = accounts.get(key);
    if (!prev) accounts.set(key, { ...entry, shared: [] });
    else if (entry.updatedMs > prev.updatedMs) accounts.set(key, { ...entry, shared: [...prev.shared, prev.name] });
    else prev.shared.push(name);
  });
  unreadWallets.forEach((key) => {
    if (!accounts.has(key)) missing += 1;
  });
  let total = 0;
  let stale = 0;
  const byVenue = new Map();
  const byBucket = new Map();
  accounts.forEach((a) => {
    if (a.stale) stale += 1;
    // Judged on the snapshot that won the dedupe: a redundant older,
    // incomplete snapshot of a shared account is not a missing account.
    if (a.incomplete) missing += 1;
    a.parts.forEach((p) => {
      total += p.usd;
      byVenue.set(p.venue, (byVenue.get(p.venue) || 0) + p.usd);
      byBucket.set(a.bucket, (byBucket.get(a.bucket) || 0) + p.usd);
    });
  });
  const counted = Array.from(accounts.values());
  return {
    total: counted.length ? total : null,
    counted,
    accounts: counted.length,
    stale,
    missing,
    notCounted,
    byVenue: Array.from(byVenue.entries()).sort((a, b) => b[1] - a[1]),
    byBucket: Array.from(byBucket.entries()).sort((a, b) => b[1] - a[1]),
  };
};

const fleetEquityTitle = (model) => {
  const usd0 = (n) => `$${Math.round(n).toLocaleString("en-US")}`;
  const lines = ["Account value of the bots' accounts (capital, not PnL); each account counted once."];
  if (model.byVenue.length) lines.push(`By venue: ${model.byVenue.map(([v, n]) => `${v} ${usd0(n)}`).join(" · ")}`);
  if (model.byBucket.length) lines.push(`By bucket: ${model.byBucket.map(([b, n]) => `${BUCKET_LABELS[b] || b} ${usd0(n)}`).join(" · ")}`);
  const shared = model.counted.filter((a) => a.shared.length);
  if (shared.length) lines.push(`Shared accounts counted once: ${shared.map((a) => [a.name, ...a.shared].join(" = ")).join("; ")}`);
  if (model.stale) lines.push(`${model.stale} stale (last known value included)`);
  if (model.notCounted.length) lines.push(`Not counted: ${model.notCounted.map((n) => `${n.name} (${n.reason})`).join("; ")}`);
  return lines.join("\n");
};

const renderFleetEquity = (model) => {
  const usd0 = (n) => (n === null ? "—" : `$${Math.round(n).toLocaleString("en-US")}`);
  setField("fleet-equity-total", usd0(model.total));
  const notes = [];
  if (model.stale) notes.push(`${model.stale} stale`);
  if (model.missing) notes.push(`${model.missing} missing`);
  setField("fleet-equity-note", notes.length ? `partial: ${notes.join(" · ")}` : `${model.accounts} accounts`);
  const el = fleetSummaryEl.querySelector('[data-field="fleet-equity-total"]');
  const stat = el && typeof el.closest === "function" ? el.closest(".fleet-stat") : null;
  if (stat) stat.title = fleetEquityTitle(model);
};

const setField = (field, text, severity) => {
  const el = fleetSummaryEl.querySelector(`[data-field="${field}"]`);
  if (!el) return;
  el.textContent = text;
  const stat = el.closest(".fleet-stat");
  if (stat) {
    stat.classList.toggle("alert", severity === "alert");
  }
};

const renderError = (err) => {
  lastUpdatedEl.textContent = "Waiting for data";
  if (pollIntervalEl) {
    pollIntervalEl.textContent = "";
  }
  if (hasRendered) {
    return;
  }
  cardsEl.innerHTML = `
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Dashboard</h2>
          <span class="status-pill unknown">offline</span>
        </div>
        <div class="error">${escapeHtml(err.message || "Fetch failed")}</div>
      </div>
    `;
};

const keyForTarget = (target, index) => {
  const key = [target.name || "", target.service || "", target.instance_id || ""].join("|");
  return key.replace(/\|+/g, "|").replace(/^\|+|\|+$/g, "") || `target-${index}`;
};

const createCard = (key) => {
  const card = document.createElement("article");
  card.className = "card";
  card.dataset.key = key;
  card.innerHTML = `
      <div class="card-header" data-field="header">
        <button class="card-collapse-toggle" type="button" data-field="collapse-toggle" aria-label="Toggle details" title="Click to collapse / expand">▾</button>
        <h2 class="card-title" data-field="name"></h2>
        <span class="status-pill bucket" data-field="bucket"></span>
        <span class="status-pill" data-field="status"></span>
        <span class="status-pill maintenance" data-field="maintenance" hidden></span>
        <span class="status-pill kpi-stale" data-field="kpi-stale" hidden></span>
        <span class="status-pill readout-due" data-field="readout-due" hidden></span>
        <span class="status-pill errors" data-field="errors" hidden></span>
        <span class="status-pill ws-reset" data-field="ws-reset" hidden></span>
        <span class="status-pill kill-switch" data-field="kill-switch" hidden></span>
        <span class="status-pill session-dd-halt" data-field="session-dd-halt" hidden></span>
        <span class="status-pill daily-dd-halt" data-field="daily-dd-halt" hidden></span>
        <span class="status-pill circuit-breaker" data-field="circuit-breaker" hidden></span>
        <span class="status-pill dry-run" data-field="dry-run" hidden></span>
        <span class="status-pill backtest-mode" data-field="backtest-mode" hidden></span>
      </div>
      <div class="card-body" data-field="body">
      <div class="risk-panel" data-field="risk-panel" hidden>
        <div class="risk-bar" data-field="daily-dd-bar" hidden>
          <div class="risk-bar-label">
            <span class="risk-bar-name">Daily DD</span>
            <span class="risk-bar-value" data-field="daily-dd-text"></span>
          </div>
          <div class="risk-bar-track">
            <div class="risk-bar-fill" data-field="daily-dd-fill"></div>
          </div>
        </div>
        <div class="risk-bar" data-field="session-dd-bar" hidden>
          <div class="risk-bar-label">
            <span class="risk-bar-name">Session DD</span>
            <span class="risk-bar-value" data-field="session-dd-text"></span>
          </div>
          <div class="risk-bar-track">
            <div class="risk-bar-fill" data-field="session-dd-fill"></div>
          </div>
        </div>
        <div class="risk-bar" data-field="circuit-bar" hidden>
          <div class="risk-bar-label">
            <span class="risk-bar-name">Consecutive losses</span>
            <span class="risk-bar-value" data-field="circuit-text"></span>
          </div>
          <div class="risk-bar-track">
            <div class="risk-bar-fill" data-field="circuit-fill"></div>
          </div>
        </div>
        <div class="risk-history" data-field="risk-history" hidden>
          <div class="risk-history-label">
            <span class="risk-history-name">Halt history</span>
            <span class="risk-history-axis">30 d ← now</span>
          </div>
          <div class="risk-history-strip" data-field="risk-history-strip"></div>
        </div>
      </div>
      <div class="row" data-field="dex-row" hidden><span>DEX</span><strong data-field="dex"></strong></div>
      <div class="row"><span>Instance</span><strong data-field="instance"></strong></div>
      <div class="row"><span>AWS Region</span><strong data-field="region"></strong></div>
      <div class="row"><span>Service</span><strong data-field="service"></strong></div>
      <div class="row"><span>Started</span><strong data-field="started"></strong></div>
      <div class="row"><span>Last update</span><strong data-field="age"></strong></div>
      <div class="row shutdown-row" data-field="shutdown-row" hidden><span>Shutdown</span><strong data-field="shutdown-eta"></strong></div>
      <section class="benchmark-panel" data-field="gate-panel" hidden aria-label="Pre-registered gate progress">
        <div class="benchmark-title" title="An α candidate is judged by a gate frozen before anyone looked at the data (taxonomy §4.3). Its running PnL, equity curve, win rate and CAGR are hidden here on purpose: reading them is peeking, and peeking is how a pre-registered study stops being one.">Pre-registered gate</div>
        <div class="row"><span>Valid samples</span><strong data-field="gate-samples"></strong></div>
        <div class="row"><span>Next readout</span><strong data-field="gate-readout"></strong></div>
        <div class="row"><span>Frozen spec</span><strong data-field="gate-spec"></strong></div>
        <div class="row"><span>Sampling health</span><strong data-field="gate-health"></strong></div>
        <div class="benchmark-note" data-field="gate-note" hidden></div>
      </section>
      <section class="benchmark-panel" data-field="subsidy-panel" hidden aria-label="Subsidy KPI">
        <div class="benchmark-title" title="A subsidy bot buys points or qualifying activity with fees, slippage and adverse selection. Its PnL is the price paid, so it is judged on the price per unit, not on the PnL (bot-strategy#938, taxonomy §4.2).">Cost per unit of subsidy</div>
        <div class="row"><span data-field="subsidy-cpu-7d-label">Cost / unit (7d)</span><strong data-field="subsidy-cpu-7d"></strong></div>
        <div class="row"><span data-field="subsidy-cpu-total-label">Cost / unit (since start)</span><strong data-field="subsidy-cpu-total"></strong></div>
        <div class="row"><span data-field="subsidy-units-label">Units earned</span><strong data-field="subsidy-units"></strong></div>
        <div class="row"><span>Cumulative cost</span><strong data-field="subsidy-cost"></strong></div>
        <div class="row"><span>Imputed value</span><strong data-field="subsidy-value"></strong></div>
        <div class="row"><span>Ledger written</span><strong data-field="subsidy-as-of"></strong></div>
        <div class="benchmark-note" data-field="subsidy-note" hidden></div>
      </section>
      <section class="bull-holder-view" data-field="bull-holder-view" hidden aria-label="Bull-holder status">
        <div class="equity-headline">
          <div class="equity-headline-label">
            <span>Total equity</span>
            <span class="status-pill" data-field="holder-mode-pill"></span>
          </div>
          <strong data-field="holder-equity"></strong>
          <div class="equity-headline-meta" data-field="holder-last-trade"></div>
        </div>
        <div class="benchmark-panel" data-field="holder-benchmark">
          <div class="benchmark-title" title="A β bot is judged against buying the same exposure as spot and holding it, not against zero (bot-strategy#954 §4.1).">Buy &amp; hold benchmark</div>
          <div class="row"><span>Excess vs b&amp;h</span><strong data-field="holder-bench-excess"></strong></div>
          <div class="row"><span>Max DD (bot / b&amp;h)</span><strong data-field="holder-bench-dd"></strong></div>
          <div class="row"><span>Calmar (bot / b&amp;h)</span><strong data-field="holder-bench-calmar"></strong></div>
          <div class="row"><span>Funding + fees paid</span><strong data-field="holder-bench-costs"></strong></div>
          <div class="benchmark-note" data-field="holder-bench-note" hidden></div>
        </div>
        <div class="chart">
          <div class="chart-title">Equity trend</div>
          <svg class="sparkline" data-field="holder-chart" viewBox="0 0 100 40" preserveAspectRatio="none"></svg>
          <div class="chart-empty" data-field="holder-chart-empty" hidden>No history yet</div>
        </div>
        <details class="panel-details" data-field="holder-details">
          <summary>Details</summary>
          <div data-field="holder-details-body"></div>
        </details>
      </section>
      <section class="han-bridge-view arcus-vol-view" data-field="arcus-vol-view" hidden aria-label="Arcus presence runtime">
        <div class="han-bridge-header" title="bot-strategy#1093: one post-only quote per side rests a few bp behind the touch of one Arcus Perps market and is re-pegged only when the touch leaves a band. The question is whether it was quoting, and what the fills cost — not whether it made money.">Arcus presence quoting</div>
        <div class="row"><span>State</span><strong class="tone-neutral" data-field="arcus-state"></strong></div>
        <div class="row"><span>Market</span><strong data-field="arcus-market"></strong></div>
        <div class="row" title="Resting quotes: price (distance from the touch in bp) × size. The book is the venue's best bid / ask the runtime last saw."><span>Bid / Ask</span><strong data-field="arcus-quotes"></strong></div>
        <div class="row"><span>Book</span><strong data-field="arcus-book"></strong></div>
        <div class="row"><span>Inventory</span><strong data-field="arcus-inventory"></strong></div>
        <div class="row" title="Net of fees. The stops are the runtime's own limits; 'left' is the room before each trips."><span>PnL today</span><strong data-field="arcus-pnl-today"></strong></div>
        <div class="row"><span>PnL cumulative</span><strong data-field="arcus-pnl-cum"></strong></div>
        <div class="row" title="Fills are lifetime; maker share is the share of lifetime volume done as maker (taker = the stop flattening)."><span>Volume today / fills</span><strong data-field="arcus-volume"></strong></div>
        <div class="row" title="Dashboard-side sampling at its poll interval: share of the last 24 h in which the runtime planned to quote with both sides resting, and the number of re-pegs seen. Resets when the dashboard restarts."><span>Presence 24h</span><strong data-field="arcus-presence"></strong></div>
        <div class="row" data-field="arcus-key-row" hidden><span>API key</span><strong data-field="arcus-key"></strong></div>
        <div class="row" data-field="arcus-halt-row" hidden><span>Halt</span><strong class="tone-warn" data-field="arcus-halt"></strong></div>
      </section>
      <section class="han-bridge-view llp-view" data-field="llp-view" hidden aria-label="Lighter LLP monitor">
        <div class="han-bridge-header" title="bot-strategy#1179: a read-only hourly check of the LLP deposit, the LIT staked to unlock it and the LIT perp short hedging that stake, against the rules R1–R6 frozen in the monitor's spec. It places no orders; the exit is manual.">LLP monitor</div>
        <div class="row"><span>Level</span><strong class="tone-neutral" data-field="llp-level"></strong></div>
        <div class="row" data-field="llp-fired-row" hidden><span>Firing</span><strong class="tone-warn" data-field="llp-fired"></strong></div>
        <div class="row" title="LLP shares at the venue NAV (the daily share price the app shows) against the USDC deposited."><span>LLP value (NAV)</span><strong data-field="llp-value"></strong></div>
        <div class="row" title="The monitor's estimate: the LLP at NAV minus the deposit."><span>LLP P&amp;L</span><strong data-field="llp-pnl"></strong></div>
        <div class="row" title="LIT perp short against the LIT staked to unlock the deposit; R6 warns past a 10 % drift."><span>Hedge</span><strong data-field="llp-hedge"></strong></div>
        <div class="row" title="Liquidation price of the short and how far LIT has to rise to reach it."><span>LIT / liq. price</span><strong data-field="llp-liq"></strong></div>
        <div class="row" title="Unrealised PnL of the perp short and the account's collateral (realised funding is already inside it)."><span>Perp uPnL / collateral</span><strong data-field="llp-margin"></strong></div>
        <div class="row" title="The monitor's estimate: the staked LIT marked against the hedge entry plus the perp's unrealised PnL — about zero while the hedge matches the stake."><span>Hedge P&amp;L</span><strong data-field="llp-hedge-pnl"></strong></div>
        <div class="row" data-field="llp-funding-received-row" hidden title="Funding the LIT short has received since entry (+ = received)."><span>Funding received</span><strong data-field="llp-funding-received"></strong></div>
        <div class="row" data-field="llp-staking-row" hidden><span>Staking rewards</span><strong data-field="llp-staking"></strong></div>
        <div class="row" data-field="llp-total-pnl-row"><span>Total P&amp;L since entry</span><strong data-field="llp-total-pnl"></strong></div>
        <div class="row" data-field="llp-return-row" hidden><span>Package return</span><strong data-field="llp-return"></strong></div>
        <div class="chart" data-field="llp-pnl-chart-wrap" hidden>
          <div class="chart-title" title="The monitor's hourly total P&amp;L since entry (thick), with the LLP and hedge + funding parts (thin). Entry fees and slippage excluded.">P&amp;L since entry</div>
          <svg class="sparkline llp-pnl-chart" data-field="llp-pnl-chart" viewBox="0 0 100 40" preserveAspectRatio="none"></svg>
        </div>
        <div class="row" title="Funding a LIT short received over the last 7 days, annualised (+ = the short is paid). R1 alerts below −20 %/yr."><span>LIT funding 7d</span><strong data-field="llp-funding"></strong></div>
        <div class="row" title="From the venue's daily share-price series: 30-day return annualised (R2 alerts below 6 %/yr), last day's return and the distance from the peak (R3)."><span>LLP 30d / 1d / DD</span><strong data-field="llp-returns"></strong></div>
        <div class="row" title="Pool TVL and its change over the monitor's own history (R4 alerts at −30 % over 7 days); APY is the venue's own figure."><span>TVL / venue APY</span><strong data-field="llp-tvl"></strong></div>
        <div class="row" title="Date of the newest daily share-price point the returns are computed from."><span>Daily point</span><strong data-field="llp-asof"></strong></div>
        <div class="row" data-field="llp-errors-row" hidden title="Feeds the monitor could not read on its last run, and how many runs in a row each has failed (R5 alerts at 3)."><span>Feed errors</span><strong class="tone-warn" data-field="llp-errors"></strong></div>
        <div class="row" data-field="llp-notify-row" hidden title="The SNS notification for the last change in the firing rules failed; the monitor retries on its next run."><span>Notify</span><strong class="tone-warn" data-field="llp-notify"></strong></div>
        <div class="llp-weekly" data-field="llp-weekly" hidden></div>
      </section>
      <div class="accumulator-view" data-field="accumulator-view" hidden>
        <div class="equity-headline">
          <div class="equity-headline-label"><span>Total equity</span></div>
          <strong data-field="accumulator-total"></strong>
        </div>
        <div class="kv accumulator-balances">
          <div>USDC amount <span data-field="accumulator-usdc"></span></div>
          <div>HYPE amount <span data-field="accumulator-hype"></span></div>
          <div data-field="accumulator-custodian-row" hidden>HYPE with custodian <span data-field="accumulator-custodian"></span></div>
          <div>HYPE mark <span data-field="accumulator-mark"></span></div>
        </div>
        <div class="benchmark-panel" data-field="accumulator-dca">
          <div class="benchmark-title" title="A β accumulator's only execution question is whether it bought more cheaply than spending the same budget every day and not thinking about it (bot-strategy#956).">DCA benchmark</div>
          <div class="row"><span>Cost basis</span><strong data-field="accumulator-basis"></strong></div>
          <div class="row"><span data-field="accumulator-dca-label">Naive DCA</span><strong data-field="accumulator-dca-price"></strong></div>
          <div class="row"><span title="Naive DCA: the same dollars every day from the window start, priced at daily closes. It also counts schedule effects — a ramp from a probe size to the full budget, days the bot did not buy — not just execution.">Edge vs naive DCA</span><strong data-field="accumulator-edge"></strong></div>
          <div class="row" data-field="accumulator-exec-row" hidden><span data-field="accumulator-exec-label" title="Execution edge: each fill against spending the same dollars at the open of the hour it landed in. Execution only (price within the hour + fees); the schedule is held fixed. A trailing window of at most 200 days: hourly prices older than that are no longer published.">Execution edge</span><strong data-field="accumulator-exec-edge"></strong></div>
          <div class="benchmark-note" data-field="accumulator-dca-note" hidden></div>
        </div>
        <div class="row-grid accumulator-details">
          <div class="row" data-field="accumulator-pnl-row" hidden><span>Price β (unrealized)</span><strong data-field="accumulator-pnl"></strong></div>
          <div class="row" data-field="accumulator-staking-row"><span>Staking rewards (carry)</span><strong data-field="accumulator-staking"></strong></div>
          <div class="row"><span>Last trade</span><strong data-field="accumulator-last-trade"></strong></div>
          <div class="row"><span>Cadence</span><strong data-field="accumulator-cadence"></strong></div>
          <div class="row row-full"><span>Balance observed</span><strong data-field="accumulator-observed"></strong></div>
        </div>
      </div>
      <div data-field="trading-view">
      <div class="equity-headline" data-field="trading-headline">
        <div class="equity-headline-label"><span>Total equity</span></div>
        <strong data-field="pnl-total"></strong>
      </div>
      <div class="kv" data-field="trading-kv">
        <div><span data-field="pnl-today-label">PnL today</span> <span data-field="pnl-today"></span></div>
        <div title="Sum of funding_carry_usd across cycles closed today (UTC). Same window as PnL today, so PnL today = price PnL + funding today. From pairtrade since bot-strategy#371; pre-371 binaries render as '-' until restart.">Funding today <span data-field="funding-today"></span></div>
      </div>
      <div class="kv-stats-header" data-field="trading-stats-header" title="Lifetime counters since the bot's risk_state was last reset. The 1D/1W/1M/ALL toggle only filters the equity chart, not these stats.">Stats <small>(lifetime)</small></div>
      <div class="kv kv-stats" data-field="trading-stats">
        <div>Max DD <span data-field="max-dd"></span></div>
        <div>Win Rate <span data-field="win-rate"></span></div>
        <div>Trades <span data-field="num-trades"></span></div>
        <div>CAGR <span data-field="cagr"></span></div>
      </div>
      <div class="chart" data-field="trading-chart">
        <div class="chart-title">Equity trend</div>
        <svg class="sparkline" data-field="equity-chart" viewBox="0 0 100 40" preserveAspectRatio="none"></svg>
        <div class="chart-empty" data-field="equity-empty" hidden>No history yet</div>
      </div>
      <div class="positions" data-field="positions-list"></div>
      <div class="han-bridge-view" data-field="han-bridge-view" hidden>
        <div class="han-bridge-header">Night Bridge</div>
        <div class="row"><span>Pair</span><strong data-field="han-bridge-pair"></strong></div>
        <div class="row"><span>Today</span><strong class="tone-neutral" data-field="han-bridge-today"></strong></div>
        <div class="row" data-field="han-bridge-schedule-row" hidden><span data-field="han-bridge-schedule-label">Exit</span><strong data-field="han-bridge-schedule"></strong></div>
        <div class="row" data-field="han-bridge-equity-row" hidden><span>Venue equity</span><strong data-field="han-bridge-equity"></strong></div>
        <div class="row" data-field="han-bridge-available-row" hidden><span>Available</span><strong data-field="han-bridge-available"></strong></div>
        <div class="row" data-field="han-bridge-unrealized-row" hidden><span>Unrealized (mid est.)</span><strong data-field="han-bridge-unrealized"></strong></div>
        <div class="row" data-field="han-bridge-reasons-row" hidden><span>Reason</span><strong data-field="han-bridge-reasons"></strong></div>
        <div class="row" data-field="han-bridge-halt-row" hidden><span>Session halt</span><strong data-field="han-bridge-halt"></strong></div>
      </div>
      <div class="han-bridge-view" data-field="book-view" hidden>
        <div class="han-bridge-header" data-field="book-header">Book runtime</div>
        <div class="row"><span>Decision</span><strong class="tone-neutral" data-field="book-decision"></strong></div>
        <div class="row"><span>Signal</span><strong data-field="book-signal"></strong></div>
        <div class="row"><span>Exposure</span><strong data-field="book-exposure" title="gross = long + short notional; net exposure = long − short notional (the book's directional tilt, not PnL)"></strong></div>
        <div class="row" data-field="book-pnl-row" hidden><span>PnL</span><strong data-field="book-pnl" title="Total = equity against the starting reference; realized from closed trades, unrealized on the open book (funding estimate included in the total)"></strong></div>
        <div class="row" data-field="book-equity-row" hidden><span>Equity</span><strong data-field="book-equity" title="Max DD = largest peak-to-trough fall of book equity since the runtime's state began"></strong></div>
        <div class="row"><span>Next decision</span><strong data-field="book-next"></strong></div>
        <div class="row" data-field="book-note-row" hidden><span>Note</span><strong class="tone-warn" data-field="book-note"></strong></div>
      </div>
      <div class="han-bridge-view" data-field="hedge-view" hidden>
        <div class="han-bridge-header" data-field="hedge-header">Points hedge</div>
        <div class="row"><span>Mode</span><strong class="tone-neutral" data-field="hedge-mode"></strong></div>
        <div class="row"><span>Book</span><strong data-field="hedge-book"></strong></div>
        <div class="row" data-field="hedge-books-row" hidden title="Every symbol the holder manages; the rows above describe its primary symbol."><span>Books</span><strong data-field="hedge-books"></strong></div>
        <div class="row"><span>Legs equal</span><strong data-field="hedge-net"></strong></div>
        <div class="row" title="Percentage points of notional between each venue's equity and its maintenance requirement. Margin is not shared across venues: the lower side is the one that liquidates first."><span data-field="hedge-headroom-label">Liq. headroom (long / short)</span><strong data-field="hedge-headroom"></strong></div>
        <div class="row" title="Long-venue mark vs short-venue mark, in bps of the short mark."><span data-field="hedge-basis-label">Basis (long − short)</span><strong data-field="hedge-basis"></strong></div>
        <div class="row" title="Both venues' equity now minus at ARM: the price paid for the points earned since ARM."><span>Since ARM</span><strong data-field="hedge-pnl"></strong></div>
        <div class="row"><span>Points since ARM</span><strong data-field="hedge-points"></strong></div>
        <div class="row" data-field="hedge-uncertain-row" hidden title="An order the venue has neither confirmed nor denied yet (bot-strategy#1116). The holder sends nothing more on that symbol until it settles, and halts if it does not within its grace period."><span>Unsettled orders</span><strong class="tone-warn" data-field="hedge-uncertain"></strong></div>
        <div class="row" data-field="hedge-halt-row" hidden><span>Halt</span><strong class="tone-warn" data-field="hedge-halt"></strong></div>
        <div class="row" data-field="hedge-feed-row" hidden title="A venue is unreachable or the two marks diverge: the bot sends nothing and the figures above are from its last good read."><span>Feed</span><strong class="tone-warn" data-field="hedge-feed"></strong></div>
      </div>
      </div>
      <div class="notice" data-field="notice" hidden></div>
      <div class="error" data-field="error" hidden></div>
      </div>
    `;
  // Collapse-toggle wiring (#231 Phase A3). Click anywhere on the
  // header (or the explicit ▾ button) to flip the .collapsed class.
  // updateCard auto-expands cards in halt state on every tick so a
  // newly-tripping bot pops open without the operator clicking.
  const toggle = card.querySelector('[data-field="collapse-toggle"]');
  if (toggle) {
    toggle.addEventListener("click", (ev) => {
      ev.stopPropagation();
      card.classList.toggle("collapsed");
    });
  }
  return card;
};

const updateCard = (card, target, pollSecs, index, key) => {
  const status = target.service_status || "unknown";
  const data = target.status || {};
  const accumulator = isAccumulatorStatus(data) ? data.accumulator : null;
  const bullHolder = isBullHolderStatus(data) ? data.bull_holder : null;
  const holderDegraded = bullHolder !== null && isBullHolderDegraded(bullHolder);
  const accumulatorDegraded = accumulator !== null && accumulator.healthy !== true;
  // A halted book (session/daily halt, or a venue-equity outage that
  // blocks every opening intent) is degraded like any other stopped bot:
  // without this the card stays green and "active" while the fleet
  // summary already counts it under halts.
  const bookDegraded = isBookHalted(data);
  // A halted hedge holder is still flat-risk but has stopped keeping the
  // legs equal; that is a degraded bot, not a healthy one. So is one that
  // cannot read a venue: it keeps publishing (no stale pill) but every
  // figure on the card is frozen and no guard is being evaluated.
  const hedgeDegraded = isHedgeHolderHalted(data) || isHedgeHolderFeedBlind(data);
  const arcusVol = isArcusVolStatus(data) ? data.arcus_vol : null;
  // A halted presence runtime is a bot that stopped doing its one job; so
  // is one whose status file froze (the process died or hung).
  const arcusDegraded = arcusVol !== null && isArcusVolDegraded(arcusVol);
  const llpMonitor = isLLPMonitorStatus(data) ? data.llp_monitor : null;
  // An ALERT is the monitor's exit condition firing; a failing feed means
  // a rule may be silently not evaluating. Either needs the operator.
  const llpDegraded = llpMonitor !== null && isLLPMonitorDegraded(llpMonitor);
  // An α candidate's card must not carry a running result anywhere
  // (taxonomy §4.3), including the halt pills' tooltips and the risk
  // panel's drawdown bars, which state it in bps and dollars (Codex,
  // PR #39). Halt *state* stays: it is safety, not performance.
  const blindResult = isBlindedBucket(bucketOf(target));
  const displayStatus = status === "active" && accumulator
    ? accumulatorDegraded ? "degraded" : "healthy"
    : status === "active" && (holderDegraded || bookDegraded || hedgeDegraded || arcusDegraded || llpDegraded) ? "degraded" : status;
  // A configured service whose status object does not exist yet (main.go
  // serviceStatusNotStarted, e.g. bot-strategy#1123 before its install):
  // neutral, not stale and not an error.
  const notStarted = status === SERVICE_NOT_STARTED;
  const statusClass = displayStatus === "healthy" || displayStatus === "active"
    ? "active"
    : displayStatus === "inactive" ? "inactive" : displayStatus === "degraded" ? "degraded"
    : notStarted ? "not-started" : "unknown";
  const updatedAt = data.updated_at ? new Date(data.updated_at) : null;
  const stale = !notStarted && (status === "stale" || isStale(updatedAt, target.stale_after_secs));
  const pnlTodayValue = parseNumber(data.pnl_today);
  // "Equity total" is capital, so it goes through the same book-aware
  // helper the fleet total and the sparkline use: a book's capital lives
  // in book.equity_usd, while its pnl_total is PnL against the reference.
  const pnlTotalValue = snapshotEquityValue(data);
  const pnlToday = formatPnl(pnlTodayValue);
  const pnlTotal = formatUsdc(pnlTotalValue);
  // funding_carry_today is omitted by pre-#371 binaries — distinguish
  // "field missing" (parseNumber returns null → render "-") from "real
  // zero today" (parseNumber returns 0 → render "$0.00") so the card
  // doesn't claim a measurement that hasn't been deployed yet.
  const fundingTodayValue = parseNumber(data.funding_carry_today);
  const fundingToday = fundingTodayValue === null ? "-" : formatPnl(fundingTodayValue);
  const positions = Array.isArray(data.positions) ? data.positions : [];
  const ageText = updatedAt ? `${formatAge(Date.now() - updatedAt.getTime())} ago` : "unknown";
  // Hoisted above the accumulator/bull-holder branches (which
  // `return` early) so their equity-trend sparklines get the same
  // history cache the generic trading view already builds from
  // repeated snapshots. See snapshotToPoint's bull_holder
  // fallback below.
  const history = updateHistoryCache(key, data);

  card.classList.toggle("stale", stale);
  card.classList.toggle(
    "degraded",
    accumulatorDegraded || holderDegraded || bookDegraded || hedgeDegraded || llpDegraded,
  );
  card.classList.toggle("bull-holder", bullHolder !== null);
  card.classList.toggle("accumulator", accumulator !== null);
  // Marks the points-hedge card (bot-strategy#1046). It used to force a
  // full row; the grid is now a fixed two columns, so it sits in a
  // half-width track like every other card.
  card.classList.toggle("hedge-holder", isHedgeHolderStatus(data));
  card.style.animationDelay = `${index * 0.04}s`;

  const nameEl = card.querySelector('[data-field="name"]');
  const statusEl = card.querySelector('[data-field="status"]');
  const dexRowEl = card.querySelector('[data-field="dex-row"]');
  const dexEl = card.querySelector('[data-field="dex"]');
  const instanceEl = card.querySelector('[data-field="instance"]');
  const regionEl = card.querySelector('[data-field="region"]');
  const serviceEl = card.querySelector('[data-field="service"]');
  const ageEl = card.querySelector('[data-field="age"]');
  const pnlTodayEl = card.querySelector('[data-field="pnl-today"]');
  const pnlTotalEl = card.querySelector('[data-field="pnl-total"]');
  const fundingTodayEl = card.querySelector('[data-field="funding-today"]');
  const positionsListEl = card.querySelector('[data-field="positions-list"]');
  const errorEl = card.querySelector('[data-field="error"]');
  const chartEl = card.querySelector('[data-field="equity-chart"]');
  const chartEmptyEl = card.querySelector('[data-field="equity-empty"]');

  nameEl.textContent = target.name || target.service || "debot";
  statusEl.textContent = notStarted ? "not started" : displayStatus;
  statusEl.className = `status-pill ${statusClass}`;
  statusEl.title = notStarted
    ? "The service has not written its status object yet: configured on the dashboard ahead of its install."
    : "";
  const noticeEl = card.querySelector('[data-field="notice"]');
  if (noticeEl) {
    noticeEl.hidden = !notStarted;
    noticeEl.textContent = notStarted
      ? `Not started: no status from ${target.service || "this service"} yet. The card fills in once the service is installed and publishes its first status.`
      : "";
  }

  // Bucket badge: the card sits inside its bucket group already, but the
  // badge keeps the classification attached to the card when it is read
  // on its own (collapsed list, screenshot, narrow screen).
  const bucketEl = card.querySelector('[data-field="bucket"]');
  if (bucketEl) {
    const bucket = bucketOf(target);
    bucketEl.textContent = BUCKET_LABELS[bucket];
    bucketEl.title = BUCKET_BENCHMARKS[bucket];
    bucketEl.className = `status-pill bucket bucket-${bucket}`;
  }

  // Maintenance badge
  const maintEl = card.querySelector('[data-field="maintenance"]');
  if (maintEl) {
    if (data.maintenance) {
      maintEl.hidden = false;
      maintEl.textContent = "maintenance";
    } else {
      maintEl.hidden = true;
      maintEl.textContent = "";
    }
  }

  // Error summary pill: always shown when the bot self-reports an
  // error_summary block so operators can tell "0 errors" from "no data".
  // See bot-strategy#45.
  const errorsEl = card.querySelector('[data-field="errors"]');
  if (errorsEl) {
    const es = data.error_summary;
    if (es) {
      // Prefer the 30m window (bot-strategy#168); fall back to the legacy
      // 5m field for bots that haven't been restarted onto the new code.
      const eWin = es.error_count_30m ?? es.error_count_5m ?? 0;
      const wWin = es.warn_count_30m ?? es.warn_count_5m ?? 0;
      const windowLabel = es.error_count_30m != null || es.warn_count_30m != null ? "30m" : "5m";
      errorsEl.textContent = `${windowLabel}: ${eWin}E/${wWin}W`;
      errorsEl.classList.toggle("has-error", eWin > 0);
      errorsEl.classList.toggle("has-warn", eWin === 0 && wWin > 0);
      errorsEl.title = es.last_error_message
        ? `last error: ${es.last_error_message}\n\ntotals since start: ${es.error_count_total || 0}E / ${es.warn_count_total || 0}W`
        : `totals since start: ${es.error_count_total || 0}E / ${es.warn_count_total || 0}W`;
      errorsEl.hidden = false;
    } else {
      errorsEl.hidden = true;
      errorsEl.textContent = "";
      errorsEl.removeAttribute("title");
      errorsEl.classList.remove("has-error", "has-warn");
    }
  }

  // WS reset pill: count of `Connection reset without closing handshake`
  // events in the service's journalctl log over the last 24h. Threshold
  // 25/day per bot-strategy#47 (raised from 10, see #547) — above that,
  // the pill turns red and the error-watch workflow auto-creates an issue.
  const wsResetEl = card.querySelector('[data-field="ws-reset"]');
  if (wsResetEl) {
    const count = target.ws_reset_24h;
    if (count !== undefined && count !== null) {
      wsResetEl.textContent = `WS: ${count}/24h`;
      wsResetEl.classList.toggle("has-error", count > 25);
      wsResetEl.classList.toggle("has-warn", count > 0 && count <= 25);
      wsResetEl.title = `Connection reset events in last 24h (alert threshold: >25)`;
      wsResetEl.hidden = false;
    } else {
      wsResetEl.hidden = true;
      wsResetEl.textContent = "";
      wsResetEl.removeAttribute("title");
      wsResetEl.classList.remove("has-error", "has-warn");
    }
  }

  // KILL_SWITCH pill: true when /opt/debot/KILL_SWITCH exists on the target
  // instance. Sourced via SSM, independent of bot-side code. See
  // bot-strategy#185. Only visible while the flag is active so the UI stays
  // quiet during normal operation.
  const killSwitchEl = card.querySelector('[data-field="kill-switch"]');
  if (killSwitchEl) {
    if (target.kill_switch_active === true) {
      killSwitchEl.textContent = "KILL SWITCH";
      killSwitchEl.title = "/opt/debot/KILL_SWITCH is present — new entries blocked. Remove with `sudo rm /opt/debot/KILL_SWITCH`.";
      killSwitchEl.hidden = false;
    } else {
      killSwitchEl.hidden = true;
      killSwitchEl.textContent = "";
      killSwitchEl.removeAttribute("title");
    }
  }

  // Risk gate pills (bot-strategy#185 + #231 dashboard redesign):
  // surface daily DD, session DD, and circuit-breaker state in the
  // header so the operator sees halt conditions at a glance, mirroring
  // the KILL_SWITCH pill pattern. Each pill is hidden in steady state.
  // session-dd-halt is the most severe (sticky, requires manual ack) so
  // it goes first in the markup; daily-dd-halt is auto-clearing at UTC
  // midnight; circuit-breaker auto-clears on cooldown.
  const sessionDdEl = card.querySelector('[data-field="session-dd-halt"]');
  if (sessionDdEl) {
    const sr = data.session_risk;
    if (sr && sr.session_halted === true) {
      sessionDdEl.textContent = "SESSION DD";
      const reason = sr.halt_reason ? ` (${sr.halt_reason})` : "";
      // A halt reason can embed the loss that caused it, so the blinded
      // branch names the state only — quoting the reason while claiming
      // the magnitude is withheld is the leak this branch exists to
      // close (Codex, PR #40).
      sessionDdEl.title = blindResult
        ? `Session DD halt active. The reason and magnitude are withheld on an α candidate's card. ` +
          `Sticky — clear with: sudo touch /opt/debot/RISK_ACK (writing a JSON ack reason inside is recommended for the audit log).`
        : `Session DD halt active${reason}: dd_bps=${sr.dd_bps.toFixed(1)} ≥ effective threshold ${sr.effective_max_session_loss_bps.toFixed(0)} bps. ` +
          `Sticky — clear with: sudo touch /opt/debot/RISK_ACK (writing a JSON ack reason inside is recommended for the audit log).`;
      sessionDdEl.hidden = false;
    } else {
      sessionDdEl.hidden = true;
      sessionDdEl.textContent = "";
      sessionDdEl.removeAttribute("title");
    }
  }

  const dailyDdEl = card.querySelector('[data-field="daily-dd-halt"]');
  if (dailyDdEl) {
    const dr = data.daily_risk;
    if (dr && dr.risk_halted === true) {
      dailyDdEl.textContent = "DAILY DD";
      dailyDdEl.title = blindResult
        ? "Daily DD halt active. The magnitude is withheld on an α candidate's card. " +
          "Auto-clears at next UTC midnight; existing positions exit normally."
        : `Daily DD halt active: realized loss ${(-dr.daily_pnl).toFixed(2)} (${(-dr.daily_pnl_bps).toFixed(0)} bps) ≥ effective threshold ${dr.effective_max_daily_loss_bps.toFixed(0)} bps. ` +
          `Auto-clears at next UTC midnight; existing positions exit normally.`;
      dailyDdEl.hidden = false;
    } else {
      dailyDdEl.hidden = true;
      dailyDdEl.textContent = "";
      dailyDdEl.removeAttribute("title");
    }
  }

  const circuitBreakerEl = card.querySelector('[data-field="circuit-breaker"]');
  if (circuitBreakerEl) {
    const cb = data.circuit_breaker;
    if (cb && cb.active === true && cb.cooldown_remaining_secs) {
      const remaining = formatAge(cb.cooldown_remaining_secs * 1000);
      circuitBreakerEl.textContent = `CIRCUIT (${remaining})`;
      circuitBreakerEl.title = blindResult
        ? `Circuit breaker active. The loss count is withheld on an α candidate's card. ` +
          `Auto-clears in ${remaining}; a winning trade also resets, but new entries are blocked while active.`
        : `Circuit breaker active after ${cb.consecutive_losses} consecutive losses ` +
        `(tier1=${cb.tier1_threshold} / tier2=${cb.tier2_threshold}). ` +
        `Auto-clears in ${remaining}; a winning trade also resets, but new entries are blocked while active.`;
      circuitBreakerEl.hidden = false;
    } else {
      circuitBreakerEl.hidden = true;
      circuitBreakerEl.textContent = "";
      circuitBreakerEl.removeAttribute("title");
    }
  }

  // Risk progress panel (#231 Phase A5). One bar per active risk gate
  // showing observed bps vs effective threshold (or losses vs tier
  // threshold for circuit breaker). Bars colour-grade by % of
  // threshold so a glance at the panel ranks the bot's distance to
  // halt without the operator doing arithmetic. Hidden when all three
  // gates are disabled or unset.
  renderRiskPanel(card, data, { blindResult });

  // Auto-expand on halt (#231 Phase A3). A card with any active halt
  // ignores the operator's previous collapse choice and opens — the
  // operator should always see the halt context. Steady-state cards
  // honour the click-collapse toggle; we don't auto-collapse, only
  // auto-expand-on-trouble.
  const inTrouble =
    target.kill_switch_active === true ||
    (data.session_risk && data.session_risk.session_halted === true) ||
    (data.daily_risk && data.daily_risk.risk_halted === true) ||
    (data.circuit_breaker && data.circuit_breaker.active === true) ||
    isHanBridgeHalted(data) ||
    isBookHalted(data) ||
    isHedgeHolderHalted(data) ||
    isHedgeHolderFeedBlind(data) ||
    (arcusVol && (arcusDegraded || status !== "active" || isArcusVolKeyRed(arcusVol))) ||
    (llpMonitor && (llpDegraded || llpMonitor.level === "WARN")) ||
    (bullHolder && (holderDegraded || status !== "active")) ||
    // A red API wallet (under 7 d, expired, unknown while live) is operator
    // trouble a collapsed card would hide (Codex, PR #61).
    (bullHolder && isHolderAgentRed(bullHolder, data.dry_run));
  if (inTrouble) {
    card.classList.remove("collapsed");
  }

  // DRY_RUN / BACKTEST mode pills: surface non-live execution modes so an
  // operator glancing at the dashboard cannot mistake a paper-trading or
  // replay bot for a live one. See bot-strategy#215.
  const dryRunEl = card.querySelector('[data-field="dry-run"]');
  if (dryRunEl) {
    if (data.dry_run === true) {
      dryRunEl.textContent = "DRY RUN";
      dryRunEl.title = "Bot is running with DRY_RUN=1 — no real orders are submitted.";
      dryRunEl.hidden = false;
    } else {
      dryRunEl.hidden = true;
      dryRunEl.textContent = "";
      dryRunEl.removeAttribute("title");
    }
  }

  const backtestModeEl = card.querySelector('[data-field="backtest-mode"]');
  if (backtestModeEl) {
    if (data.backtest_mode === true) {
      backtestModeEl.textContent = "BACKTEST";
      backtestModeEl.title = "Bot is running in backtest/replay mode — not connected to live markets.";
      backtestModeEl.hidden = false;
    } else {
      backtestModeEl.hidden = true;
      backtestModeEl.textContent = "";
      backtestModeEl.removeAttribute("title");
    }
  }

  // Graceful-shutdown ETA row: shows the earliest force_close ETA and
  // the grace deadline while the bot is winding down. See pairtrade#6.
  const shutdownRowEl = card.querySelector('[data-field="shutdown-row"]');
  const shutdownEtaEl = card.querySelector('[data-field="shutdown-eta"]');
  if (shutdownRowEl && shutdownEtaEl) {
    if (data.shutdown && data.shutdown.pending) {
      const nowSec = Math.floor(Date.now() / 1000);
      const parts = [];
      if (data.shutdown.force_close_eta_ts) {
        const etaIn = Math.max(0, data.shutdown.force_close_eta_ts - nowSec);
        parts.push(`force_close in ${formatAge(etaIn * 1000)}`);
      }
      if (data.shutdown.grace_deadline_ts) {
        const graceIn = Math.max(0, data.shutdown.grace_deadline_ts - nowSec);
        parts.push(`grace ${formatAge(graceIn * 1000)}`);
      }
      shutdownEtaEl.textContent = parts.length ? parts.join(" · ") : "pending";
      shutdownRowEl.hidden = false;
    } else {
      shutdownRowEl.hidden = true;
      shutdownEtaEl.textContent = "";
    }
  }

  if (dexRowEl && dexEl) {
    if (data.dex) {
      dexRowEl.hidden = false;
      dexEl.textContent = formatDexLabel(data.dex);
    } else {
      dexRowEl.hidden = true;
      dexEl.textContent = "";
    }
  }
  instanceEl.textContent = target.instance_id || "-";
  regionEl.textContent = target.region || "-";
  serviceEl.textContent = target.service || "-";
  const startedEl = card.querySelector('[data-field="started"]');
  if (startedEl) {
    startedEl.textContent = formatStarted(target.service_started_at);
  }
  ageEl.textContent = ageText;
  // Rendered before the per-shape branches below, which return early:
  // the KPI panel is the headline for a subsidy bot whatever shape its
  // status payload has.
  renderSubsidyPanel(card, target, data);
  renderGatePanel(card, target, data);
  const accumulatorViewEl = card.querySelector('[data-field="accumulator-view"]');
  const tradingViewEl = card.querySelector('[data-field="trading-view"]');
  const holderViewEl = card.querySelector('[data-field="bull-holder-view"]');
  const arcusViewEl = card.querySelector('[data-field="arcus-vol-view"]');
  const llpViewEl = card.querySelector('[data-field="llp-view"]');
  if (holderViewEl) holderViewEl.hidden = bullHolder === null;
  if (accumulatorViewEl) accumulatorViewEl.hidden = accumulator === null;
  if (arcusViewEl) arcusViewEl.hidden = arcusVol === null;
  if (llpViewEl) llpViewEl.hidden = llpMonitor === null;
  if (tradingViewEl) {
    // keyed on the service too, so a monitor with no status yet (not started, fetch error) never shows the trading view
    tradingViewEl.hidden = accumulator !== null || bullHolder !== null || arcusVol !== null || llpMonitor !== null
      || target.service === "llp-monitor";
  }
  // The monitor is not a bot: it has no equity, PnL or positions at the
  // top level, so the trading view would only show zeros (bot-strategy#1179).
  if (llpMonitor) {
    renderLLPMonitorStatus(card, llpMonitor);
    errorEl.hidden = !target.error;
    errorEl.textContent = target.error || "";
    return;
  }
  if (arcusVol) {
    renderArcusVolStatus(card, arcusVol, status);
    errorEl.hidden = !target.error;
    errorEl.textContent = target.error || "";
    if (target.kill_switch_active === true) {
      killSwitchEl.title = "Arcus-vol KILL_SWITCH: quotes pulled, inventory flattened, no new quotes until the file is removed.";
    }
    return;
  }
  if (bullHolder) {
    renderHolderSummary(card, bullHolder, filterHistoryByRange(history), status, data.dry_run);
    renderHolderBenchmark(card, bullHolder, pnlTotalValue, history, updateBenchmarkCache(key, data), {
      dryRun: data.dry_run === true,
    });
    renderBullHolderStatus(card.querySelector('[data-field="holder-details-body"]'), bullHolder, data.dry_run);
    errorEl.hidden = !target.error;
    errorEl.textContent = target.error || "";
    if (target.kill_switch_active === true) {
      killSwitchEl.title = "Bull-holder KILL_SWITCH: new entries and stop replacement blocked; protective exits remain enabled unless halted.";
    }
    return;
  }
  if (accumulator) {
    renderAccumulatorStatus(card, accumulator, data.operations || null, data);
    if (target.error || accumulatorDegraded) {
      errorEl.hidden = false;
      errorEl.textContent = target.error || accumulator.health_reason || "Accumulator health check failed";
    } else {
      errorEl.hidden = true;
      errorEl.textContent = "";
    }
    return;
  }
  blindAlphaCandidate(card, blindResult);

  // On a subsidy bot the daily PnL is the day's price paid, not a
  // result to improve; the KPI panel above is what the bot is judged on
  // (bot-strategy#957).
  const pnlTodayLabelEl = card.querySelector('[data-field="pnl-today-label"]');
  if (pnlTodayLabelEl) {
    pnlTodayLabelEl.textContent = bucketOf(target) === "subsidy" ? "Cost today (PnL)" : "PnL today";
  }
  pnlTodayEl.textContent = pnlToday;
  pnlTotalEl.textContent = pnlTotal;
  applySignedClass(pnlTodayEl, pnlTodayValue);
  if (fundingTodayEl) {
    fundingTodayEl.textContent = fundingToday;
    applySignedClass(fundingTodayEl, fundingTodayValue);
  }

  // Chart honours the range toggle; stats (CAGR / fallback Win Rate
  // etc.) intentionally use the full history so they don't disappear
  // when the user is viewing 1D. bot-strategy#333.
  const chartHistory = filterHistoryByRange(history);
  renderEquityChart(chartEl, chartEmptyEl, chartHistory);

  // Stats: prefer BOT-reported trade_stats, fallback to equity-derived
  const maxDdEl = card.querySelector('[data-field="max-dd"]');
  const winRateEl = card.querySelector('[data-field="win-rate"]');
  const numTradesEl = card.querySelector('[data-field="num-trades"]');
  const cagrEl = card.querySelector('[data-field="cagr"]');
  const botStats = data.trade_stats;
  const equityStats = computeStats(history);

  if (botStats) {
    if (maxDdEl) {
      maxDdEl.textContent = formatPnl(-botStats.max_dd);
      applySignedClass(maxDdEl, -botStats.max_dd);
    }
    if (winRateEl) {
      // The book runtime reports win_rate as a 0-1 fraction; pairtrade
      // and Engine B report a percent. Rendering the fraction as-is read
      // 6 wins of 11 as "1%".
      const winRatePct = isBookStatus(data) ? botStats.win_rate * 100 : botStats.win_rate;
      winRateEl.textContent = `${winRatePct.toFixed(0)}%`;
    }
    if (numTradesEl) {
      numTradesEl.textContent = botStats.trades;
    }
    if (cagrEl) {
      // Align CAGR with the bot-reported lifetime window. trade_stats
      // (max_dd / win_rate / trades) reset to 0 on bot restart, but the
      // dashboard's equity history cache survives, so a full-history
      // CAGR keeps reflecting pre-restart performance and reads as
      // "Trades 0 / CAGR +53%". Filter to points after service start so
      // all four stats reset together. bot-strategy#351.
      const sessionStartMs = target.service_started_at
        ? Date.parse(target.service_started_at)
        : NaN;
      const sessionHistory = Number.isFinite(sessionStartMs)
        ? history.filter((p) => p.ts >= sessionStartMs)
        : history;
      const cagr = computeStats(sessionHistory).cagr;
      cagrEl.textContent = cagr !== null ? `${cagr > 0 ? "+" : ""}${cagr.toFixed(0)}%` : "-";
      applySignedClass(cagrEl, cagr);
    }
  } else {
    if (maxDdEl) {
      maxDdEl.textContent = equityStats.maxDd !== null ? formatPnl(-equityStats.maxDd) : "-";
      applySignedClass(maxDdEl, equityStats.maxDd !== null ? -equityStats.maxDd : null);
    }
    if (winRateEl) {
      winRateEl.textContent = equityStats.winRate !== null ? `${equityStats.winRate.toFixed(0)}%` : "-";
    }
    if (numTradesEl) {
      numTradesEl.textContent = equityStats.numTrades !== null ? equityStats.numTrades : "-";
    }
    if (cagrEl) {
      cagrEl.textContent = equityStats.cagr !== null ? `${equityStats.cagr > 0 ? "+" : ""}${equityStats.cagr.toFixed(0)}%` : "-";
      applySignedClass(cagrEl, equityStats.cagr);
    }
  }

  const positionsHtml = positions.length
    ? positions
        .map(
          (pos) => `
          <div class="position">
            <span class="position-tag">${escapeHtml(pos.symbol || "?")}</span>
            <span class="position-side">${escapeHtml(pos.side || "")}</span>
            <span class="position-size">${escapeHtml(formatPositionSize(pos.size))}</span>
          </div>
        `
        )
        .join("")
    : `<div class="empty">No open positions</div>`;
  positionsListEl.innerHTML = positionsHtml;

  const bookViewEl = card.querySelector('[data-field="book-view"]');
  const book = isBookStatus(data) ? data.book : null;
  if (bookViewEl) {
    bookViewEl.hidden = book === null;
    if (book) {
      renderBookStatus(card, book, {
        blindResult,
        pnlTotal: holderNumber(data.pnl_total),
        maxDd: holderNumber(data.trade_stats?.max_dd),
      });
    }
  }

  const hanBridgeViewEl = card.querySelector('[data-field="han-bridge-view"]');
  const hanBridge = isHanBridgeStatus(data) ? data.han_bridge : null;
  if (hanBridgeViewEl) {
    hanBridgeViewEl.hidden = hanBridge === null;
    if (hanBridge) {
      const nowSecs = Math.floor(Date.now() / 1000);
      const exitDeadlineUs = holderNumber(hanBridge.exit_deadline_us);
      renderHanBridgeStatus(card, hanBridge, {
        hasPosition: Boolean(data.has_position),
        // So the equity reading's age counts the time this document has
        // been sitting still, not only the age it claimed when written.
        statusTsSecs: holderNumber(data.ts),
        nowSecs,
        schedule: hanBridgeScheduleViewModel({
          window: data.window,
          managedPositionOpen: hanBridge.managed_position_open === true,
          dayEntered: Boolean(hanBridge.day_entered),
          dayExited: Boolean(hanBridge.day_exited),
          exitDeadlineSecs:
            exitDeadlineUs === null ? null : Math.floor(exitDeadlineUs / 1e6),
          statusTsSecs: holderNumber(data.ts),
          nowSecs,
        }),
        killSwitchActive: target.kill_switch_active === true,
        // Engine B is an α candidate, and this view copies the
        // producer's halt reason verbatim (Codex, PR #40).
        blindResult,
      });
    }
  }

  const hedgeViewEl = card.querySelector('[data-field="hedge-view"]');
  const hedge = isHedgeHolderStatus(data) ? data.hedge_holder : null;
  if (hedgeViewEl) {
    hedgeViewEl.hidden = hedge === null;
    if (hedge) {
      renderHedgeHolderStatus(card, hedge, data);
      // Lifetime trade stats are a pairtrade concept; a hedge holder
      // reports none and the empty block would read as "no trades".
      for (const field of ["trading-stats-header", "trading-stats"]) {
        const el = card.querySelector(`[data-field="${field}"]`);
        if (el) el.hidden = true;
      }
    }
  }

  if (target.error) {
    errorEl.hidden = false;
    errorEl.textContent = target.error;
  } else {
    errorEl.hidden = true;
    errorEl.textContent = "";
  }
};

const isAccumulatorStatus = (data) => Boolean(data && data.accumulator);

const holderNumber = (value) => {
  if (value == null || (typeof value !== "number" && typeof value !== "string") || (typeof value === "string" && value.trim() === "")) return null;
  return parseNumber(value);
};
// Money rows share MONEY_DIGITS with formatUsdc/usdCurrency so every
// panel reads at the same precision ("1,301.0 USDC", never
// "1,301.004651 USDC" next to a "2483.8 USDC" neighbour).
const holderMoney = (value) => {
  const n = holderNumber(value);
  return n === null ? "—" : `${groupedFixed(n, MONEY_DIGITS)} USDC`;
};
// Plain USD figure without a unit suffix (rows whose label already says USD).
const holderUsd = (value) => {
  const n = holderNumber(value);
  return n === null ? "—" : groupedFixed(n, MONEY_DIGITS);
};
// Token quantities (BTC/ETH sizes): up to AMOUNT_DIGITS, trailing zeros dropped.
const holderAmount = (value) => {
  const n = holderNumber(value);
  return n === null ? "—" : n.toLocaleString("en-US", { maximumFractionDigits: AMOUNT_DIGITS });
};
// Signed money, for a difference where the direction is the point.
const holderSigned = (value) => {
  const n = holderNumber(value);
  return n === null ? "—" : `${n >= 0 ? "+" : "-"}${groupedFixed(Math.abs(n), MONEY_DIGITS)} USDC`;
};
// Epoch seconds the producer publishes. Bounded so a malformed value (a
// nanosecond timestamp, MaxInt64) becomes "—" instead of a RangeError from
// toISOString() that would stop the shared render loop (Codex, PR #61).
const EPOCH_SECS_MAX = 1e11; // year 5138
const holderEpochSecs = (value) => {
  const n = holderNumber(value);
  return n === null || n <= 0 || n > EPOCH_SECS_MAX ? null : n;
};
const holderTime = (value) => {
  const secs = holderEpochSecs(value);
  return secs === null ? "—" : formatDateWithAge(new Date(secs * 1000).toISOString());
};
const bullHolderViewModel = (b, nowMs = Date.now()) => ({
  mode: ({ Off: "Off · awaiting ARM", On: "On · holding / scheduled entries", Exited: "Exited · manual ARM required" })[b.mode] || "State unavailable",
  total: holderMoney(b.total_equity_usdc),
  pending: b.pending == null ? "Unavailable" : Object.entries(b.pending)
    .filter(([name, active]) => active && name !== "KILL_SWITCH")
    .map(([name]) => name === "ADD" && b.pending_add != null ? `ADD × ${b.pending_add}` : name).join(" · ") || "None pending",
  legs: Object.entries(b.legs || {}).sort(([a], [z]) => a.localeCompare(z)).map(([symbol, leg]) => {
    const close = holderNumber(leg.last_close), peak = holderNumber(leg.peak_close);
    const drop = close !== null && close > 0 && peak !== null && peak > 0 ? Math.max(0, 100 * (1 - close / peak)) : null;
    const exit = holderNumber(leg.exit_level);
    return {
      symbol,
      ...leg,
      drop,
      triggerPct: exit !== null && exit > 0 && peak > 0 ? 100 * (1 - exit / peak) : null,
      spot: legMoney(leg.spot_size, leg.spot_cost_usd, venueMark(b.hyperliquid, symbol), leg.cost_basis_unknown),
      perp: legMoney(leg.perp_size, leg.perp_cost_usd, venueMark(b.lighter, symbol), leg.perp_cost_basis_unknown),
    };
  }),
  deployed: holderDeployed(b),
  agent: holderAgent(b, nowMs),
});

// The Hyperliquid API wallet the spot leg signs with. The bot cannot
// renew it (re-approval is a master-wallet signature), so an expiry
// would silently break the spot leg's exits while the perp stop kept
// working: the date must be visible, and its absence while live must
// read as a problem, not as "nothing to show" (bot-strategy#1054).
// Amber under 30 d, red under 7 d, expired, or unknown while live.
const isHolderAgentRed = (b, dryRun) =>
  holderAgent(dryRun === undefined ? b : { ...b, dry_run: dryRun }).tone === "holder-red";
const AGENT_AMBER_DAYS = 30;
const AGENT_RED_DAYS = 7;
const holderAgent = (b, nowMs = Date.now()) => {
  const validUntil = holderEpochSecs(b.hl_agent_valid_until);
  const live = b.dry_run === false;
  if (validUntil === null) {
    if (!live) return { known: false, tone: "", text: b.dry_run === true ? "Not checked (DRY_RUN)" : "Not reported" };
    return { known: false, tone: "holder-red", text: "Unknown · agent not found on the master" };
  }
  const days = (validUntil * 1000 - nowMs) / 86_400_000;
  const date = new Date(validUntil * 1000).toISOString().slice(0, 10);
  const name = b.hl_agent_name ? String(b.hl_agent_name) : "agent";
  if (days < 0) return { known: true, days, name, tone: "holder-red", text: `EXPIRED ${date} · ${name}` };
  const tone = days < AGENT_RED_DAYS ? "holder-red" : days < AGENT_AMBER_DAYS ? "holder-amber" : "";
  return { known: true, days, name, tone, text: `expires ${date} (${Math.floor(days)} d) · ${name}` };
};

// The venue's own mark for a symbol, from the account block the dashboard
// already fetches. HL spot holds the wrapped token (UBTC for BTC), so the
// match is by suffix as well as by name.
const venueMark = (account, symbol) => {
  const wanted = String(symbol).toUpperCase();
  const asset = (account?.holdings || []).find((a) => {
    const s = String(a.symbol || "").toUpperCase();
    return s === wanted || s === `U${wanted}` || s.startsWith(`${wanted}/`) || s.startsWith(`U${wanted}/`);
  });
  return holderNumber(asset?.price_usdc);
};

// Per-leg money: what it cost, what it is worth now, and the difference.
// `costUnknown` is the bot's own flag for a leg whose basis no longer
// describes what is held (a partial exit against a venue holding that
// differed) — PnL is withheld rather than invented.
const legMoney = (size, costUsd, mark, costUnknown) => {
  const qty = holderNumber(size), cost = holderNumber(costUsd);
  if (qty === null || qty <= 0) return null;
  const value = mark === null ? null : qty * mark;
  const known = !costUnknown && cost !== null && cost > 0;
  const pnl = value === null || !known ? null : value - cost;
  return {
    qty,
    cost: known ? cost : null,
    avg: known ? cost / qty : null,
    mark,
    value,
    pnl,
    pnlPct: pnl === null ? null : (100 * pnl) / cost,
  };
};

// Deployed vs planned, and where the ladder is. `tranche_*_usd` are the
// per-symbol tranche sizes fixed at ARM, so the plan is those times the
// tranche count times the number of legs — which is what the operator is
// actually committing, not the configured capital.
const holderDeployed = (b) => {
  const legs = Object.values(b.legs || {});
  if (!legs.length) return null;
  const sum = (f) => legs.reduce((t, l) => t + (holderNumber(l[f]) || 0), 0);
  const cost = sum("spot_cost_usd") + sum("perp_cost_usd");
  const perTranche = (holderNumber(b.tranche_spot_usd) || 0) + (holderNumber(b.tranche_perp_usd) || 0);
  const done = holderNumber(b.tranches_done) || 0;
  const remaining = holderNumber(b.tranches_remaining) || 0;
  // The plan covers every CONFIGURED symbol. `legs` only lists the ones
  // that have filled, so sizing the denominator from it understates the
  // commitment and inflates the percentage while a symbol is still
  // waiting for its first tranche — which is exactly when the row is
  // read most closely.
  const symbols = Array.isArray(b.configured_symbols) && b.configured_symbols.length
    ? b.configured_symbols.length
    : legs.length;
  const planned = perTranche > 0 ? perTranche * (done + remaining) * symbols : null;
  return {
    cost,
    planned,
    pct: planned ? (100 * cost) / planned : null,
    done,
    remaining,
  };
};

// Short "Xh ago" form for the summary meta line, as opposed to
// holderTime's full "date · age ago" (too long for a one-line
// headline). `value` is epoch seconds, matching armed_at/exited_at.
const holderAgo = (value) => {
  const n = holderNumber(value);
  return n === null ? null : `${formatAge(Date.now() - n * 1000)} ago`;
};

// "How and when did this bot last actually trade" — the one question
// buried deepest in the old all-text dump. bull_holder has no per-fill
// timestamp, only a daily tranche counter/date and ARM/exit epochs, so
// this is the most specific answer the payload supports.
const holderLastTradeText = (b) => {
  if (b.exited_at) return `Exited ${holderAgo(b.exited_at) || "recently"}`;
  if (b.last_tranche_date) {
    const done = Number.isFinite(b.tranches_done) ? b.tranches_done : "?";
    const remaining = Number.isFinite(b.tranches_remaining) ? b.tranches_remaining : "?";
    return `Last tranche ${b.last_tranche_date} UTC · ${done} done, ${remaining} left`;
  }
  if (b.armed_at) return `Armed ${holderAgo(b.armed_at) || "recently"} · no tranche yet`;
  return "No tranches yet";
};

// Always-visible headline for the bull-holder panel: equity, mode, and
// last-trade timing up top, plus the equity-trend sparkline (reusing
// the same history cache / chart renderer the generic trading view
// uses). The exhaustive per-leg/per-account dump stays in
// renderBullHolderStatus, now tucked behind the <details> this feeds.
// `card` is always a real DOM node here (called only from updateCard),
// unlike renderBullHolderStatus which is also driven directly by tests
// with a minimal mock container — keep DOM APIs beyond
// textContent/className/appendChild out of that function.
const renderHolderSummary = (card, b, chartHistory, serviceStatus, dryRun) => {
  // An API wallet about to expire (or unknown while live) is operator
  // trouble on the same footing as a halt: open the details so the row
  // is seen (bot-strategy#1054).
  const agentRed = isHolderAgentRed(b, dryRun);
  const equityEl = card.querySelector('[data-field="holder-equity"]');
  const modeEl = card.querySelector('[data-field="holder-mode-pill"]');
  const lastTradeEl = card.querySelector('[data-field="holder-last-trade"]');
  const chartEl = card.querySelector('[data-field="holder-chart"]');
  const chartEmptyEl = card.querySelector('[data-field="holder-chart-empty"]');
  const detailsEl = card.querySelector('[data-field="holder-details"]');
  if (equityEl) equityEl.textContent = holderMoney(b.total_equity_usdc);
  if (modeEl) {
    const label = { Off: "Off", On: "On", Exited: "Exited" }[b.mode] || "Unknown";
    const tone = b.mode === "On" ? "active" : b.mode === "Exited" ? "degraded" : "unknown";
    modeEl.textContent = label;
    modeEl.className = `status-pill ${tone}`;
  }
  if (lastTradeEl) lastTradeEl.textContent = holderLastTradeText(b);
  renderEquityChart(chartEl, chartEmptyEl, chartHistory);
  // isBullHolderDegraded alone misses a stale/hung producer (fetchBullHolder
  // only sets ServiceStatus="stale" from the local status-file age; it
  // doesn't touch halted/operator_error/*.error) — same class of gap Codex
  // flagged on PR #32, fixed here too for consistency so a stale
  // bull-holder doesn't hide its own diagnostic rows behind a collapsed
  // <details>. An engaged (or pending) KILL_SWITCH is also "trouble" the
  // outer card already auto-expands for (updateCard's inTrouble checks
  // target.kill_switch_active) — b.kill_switch mirrors that same flag, so
  // check it here too rather than leaving the inner KILL_SWITCH/operator-
  // request rows collapsed while the card itself pops open (Codex review,
  // PR #32).
  const killSwitchEngaged = Boolean(b.kill_switch) || Boolean(b.pending?.KILL_SWITCH);
  if (detailsEl && (isBullHolderDegraded(b) || serviceStatus !== "active" || killSwitchEngaged || agentRed)) detailsEl.open = true;
};

// Max drawdown as a fraction of the running peak, which is what Calmar
// divides into the annualized return. computeStats reports drawdown in
// currency; the same currency drawdown means something very different on
// a $1,000 book and a $100,000 one.
const maxDrawdownPct = (history) => {
  if (!history || history.length < 2) return null;
  let peak = -Infinity;
  let worst = 0;
  for (const point of history) {
    if (point.equity > peak) peak = point.equity;
    if (peak > 0) {
      const dd = (peak - point.equity) / peak;
      if (dd > worst) worst = dd;
    }
  }
  return worst * 100;
};

// Calmar = annualized return / max drawdown, both in percent. Null
// whenever computeStats withholds CAGR (< 7 days of history, so the
// annualization exponent would explode) or the series never drew down,
// which makes the ratio undefined rather than infinitely good.
const calmarRatio = (history) => {
  const cagr = computeStats(history).cagr;
  const dd = maxDrawdownPct(history);
  if (cagr === null || dd === null || dd <= 0) return null;
  return cagr / dd;
};

const formatRatio = (value) => (value === null ? "-" : value.toFixed(2));

// Four rows, per the β evaluation rule (bot-strategy#954 §4.1): excess
// over buy & hold, the two drawdown-shaped comparisons, and what the
// hedge cost in funding and fees. Anything the dashboard cannot source
// renders "-" — a β bot that looks like it beats buy & hold because a
// leg was silently dropped is the failure this card exists to prevent.
const renderHolderBenchmark = (card, b, botEquity, history, benchmarkHistory, { dryRun = false } = {}) => {
  const panel = card.querySelector('[data-field="holder-benchmark"]');
  if (!panel) return;
  const excessEl = card.querySelector('[data-field="holder-bench-excess"]');
  const ddEl = card.querySelector('[data-field="holder-bench-dd"]');
  const calmarEl = card.querySelector('[data-field="holder-bench-calmar"]');
  const costsEl = card.querySelector('[data-field="holder-bench-costs"]');
  const noteEl = card.querySelector('[data-field="holder-bench-note"]');

  const benchmark = b && b.benchmark ? b.benchmark : null;
  const benchmarkEquity = benchmark && Number.isFinite(benchmark.equity_usd) ? Number(benchmark.equity_usd) : null;
  const equity = Number.isFinite(botEquity) ? Number(botEquity) : null;

  // In DRY_RUN the accounts this card reads are untouched deposits: the
  // bot places no orders, so its side of the comparison is a constant
  // while the benchmark moves with price. The excess would then read as
  // the bot winning whenever the market falls, which says nothing about
  // the bot (bot-strategy#963). Nothing is compared until it trades.
  let excessText = "-";
  let excessValue = null;
  if (!dryRun && benchmarkEquity !== null && equity !== null && benchmarkEquity !== 0) {
    excessValue = equity - benchmarkEquity;
    excessText = `${formatSignedUsdc(excessValue)} (${((excessValue / benchmarkEquity) * 100).toFixed(1)}%)`;
  }
  if (excessEl) {
    excessEl.textContent = excessText;
    applySignedClass(excessEl, excessValue);
  }

  // When the current snapshot has no benchmark — a producer config_fp
  // change makes the investment snapshot unverifiable, or a leg goes
  // unpriced — the bot's series keeps growing while the cached benchmark
  // series stops. Comparing them then puts two windows with different
  // ends side by side and shows stale benchmark statistics next to a
  // "benchmark unavailable" note. Suppress the comparison instead of
  // discarding the cached series, so a transient outage costs one tick
  // rather than the whole history (Codex, PR #37).
  // Both windows come from the observations the two series share, so a
  // one-sided outage (Lighter down while Hyperliquid marks still price
  // the benchmark, or the reverse) drops those ticks from both rather
  // than shifting one window against the other.
  const [botSeries, benchmarkSeries] = benchmarkEquity === null || dryRun
    ? [history, []]
    : pairedSeries(history, benchmarkHistory);
  const botDd = maxDrawdownPct(botSeries);
  const benchDd = maxDrawdownPct(benchmarkSeries);
  if (ddEl) {
    ddEl.textContent =
      botDd === null && benchDd === null
        ? "-"
        : `${botDd === null ? "-" : botDd.toFixed(1) + "%"} / ${benchDd === null ? "-" : benchDd.toFixed(1) + "%"}`;
    ddEl.title =
      "Peak-to-trough drawdown of each series over the window this page has cached. " +
      "The bot's claim is a shallower drawdown for the same exposure, so this is the row that claim lives or dies on.";
  }
  if (calmarEl) {
    const botCalmar = calmarRatio(botSeries);
    const benchCalmar = calmarRatio(benchmarkSeries);
    calmarEl.textContent =
      botCalmar === null && benchCalmar === null
        ? "-"
        : `${formatRatio(botCalmar)} / ${formatRatio(benchCalmar)}`;
    calmarEl.title =
      "Annualized return divided by max drawdown, for the bot and for buy & hold. " +
      "Needs at least 7 days of cached history; until then it reads \"-\".";
  }

  // Funding and fees are producer figures. Partial data is still worth
  // showing (funding alone is the dominant term for a hedged holder), so
  // render whichever side exists and name the missing one.
  const funding = holderNumber(b ? b.cum_funding_usdc : null);
  const fees = holderNumber(b ? b.cum_fees_usdc : null);
  if (costsEl) {
    if (funding === null && fees === null) {
      costsEl.textContent = "-";
      applySignedClass(costsEl, null);
      costsEl.title = "The producer does not report cumulative funding or fees yet.";
    } else {
      const total = (funding || 0) + (fees || 0);
      costsEl.textContent = formatSignedUsdc(total);
      applySignedClass(costsEl, total);
      costsEl.title =
        funding === null
          ? "Fees only — the producer does not report cumulative funding yet."
          : fees === null
            ? "Funding only — the producer does not report cumulative fees yet."
            : "Cumulative funding paid/received plus fees, as reported by the bot.";
    }
  }

  if (noteEl) {
    const note = dryRun
      ? "DRY_RUN: the bot places no orders, so the balances above are the untouched deposit and there is nothing to compare against buy & hold yet."
      : benchmarkEquity !== null
      ? benchmarkHistory && benchmarkHistory.length >= 2
        ? ""
        : "Drawdown and Calmar start filling in once this page has watched both series for a while."
      : (b && b.benchmark_error) || "Buy & hold benchmark unavailable";
    noteEl.textContent = note;
    noteEl.hidden = note === "";
  }
};

// Cumulative cost when the bot does not (yet) report one. The fallback
// is the bot's own net result read as a price: a pairtrade-shaped bot's
// lifetime trade_stats.pnl is net of the fees and slippage that make up
// the cost.
const subsidyCostFallback = (data) => {
  if (!data) return null;
  if (data.trade_stats && Number.isFinite(data.trade_stats.pnl)) {
    return -Number(data.trade_stats.pnl);
  }
  // The Arcus presence runtime (bot-strategy#1093) reports its lifetime
  // net result on its own block; like trade_stats.pnl the cost is that
  // result negated (positive when money was given up, see SubsidyUnits).
  if (data.arcus_vol && data.arcus_vol.measurements_available !== false && data.arcus_vol.pnl) {
    const net = optNumber(data.arcus_vol.pnl.cum_net);
    if (net !== null) return -net;
  }
  return null;
};

// Cost per unit is a price, often a small one (fractions of a cent per
// point), so it gets its own precision rather than the card's money
// rounding, which would show every value as 0.0.
// The ledger is a daily artifact, so two days without one is the first
// unambiguous sign that it stopped rather than that today's has not
// landed yet.
const SUBSIDY_LEDGER_STALE_MS = 48 * 60 * 60 * 1000;

// Epoch seconds a running bot could have written: no earlier than this
// project's first bot, no later than a day ahead of the reader's clock.
const SUBSIDY_LEDGER_TS_MIN = Date.UTC(2024, 0, 1) / 1000;

const subsidyLedgerTimestamp = (units) => {
  if (!units || !Number.isFinite(units.as_of_ts)) return null;
  const ts = Number(units.as_of_ts);
  const max = Date.now() / 1000 + 86400;
  return ts >= SUBSIDY_LEDGER_TS_MIN && ts <= max ? ts : null;
};

const costPerUnit = (cost, units) => {
  if (!Number.isFinite(cost) || !Number.isFinite(units) || units === 0) return null;
  return cost / units;
};

const formatCostPerUnit = (cost, units, unit) => {
  const value = costPerUnit(cost, units);
  if (value === null) return "-";
  return `${groupedFixed(value, 4)} USDC / ${unit}`;
};

const formatUnits = (value, unit) =>
  Number.isFinite(value) ? `${groupedFixed(value, 2)} ${unit}` : "-";

// The subsidy KPI panel (bot-strategy#957). The denominator comes from
// the bot's daily ledger (bot-strategy#938) and is absent until that
// lands; the numerator can already be sourced today. Nothing here is
// filled in from the other half: a cost with no units earned renders as
// a cost, never as a cost per unit.
const renderSubsidyPanel = (card, target, data) => {
  const panel = card.querySelector('[data-field="subsidy-panel"]');
  const staleEl = card.querySelector('[data-field="kpi-stale"]');
  const kpi = target ? target.subsidy_kpi : null;
  if (!panel) return;
  if (!kpi) {
    panel.hidden = true;
    if (staleEl) {
      staleEl.hidden = true;
      staleEl.textContent = "";
      staleEl.removeAttribute("title");
    }
    return;
  }
  panel.hidden = false;

  const unit = kpi.unit || "unit";
  const units = data && data.subsidy ? data.subsidy : null;
  const unitsTotal = units && Number.isFinite(units.units_total) ? Number(units.units_total) : null;
  const units7d = units && Number.isFinite(units.units_7d) ? Number(units.units_7d) : null;
  const reportedCost = units && Number.isFinite(units.cost_total_usd) ? Number(units.cost_total_usd) : null;
  const cost7d = units && Number.isFinite(units.cost_7d_usd) ? Number(units.cost_7d_usd) : null;
  const costTotal = reportedCost === null ? subsidyCostFallback(data) : reportedCost;

  const setRow = (field, text, signed) => {
    const el = card.querySelector(`[data-field="${field}"]`);
    if (!el) return;
    el.textContent = text;
    if (signed !== undefined) applySignedClass(el, signed);
  };

  // The ratio needs both sides from the same window. The fallback cost is
  // the bot's result as of now, while units come from the ledger's own
  // as_of_ts, so dividing one by the other spreads fees accrued after the
  // daily write over yesterday's units (Codex, PR #39). Only the ledger's
  // own cost can be a numerator; the fallback still stands on its own as
  // the cumulative cost below.
  setRow("subsidy-cpu-7d", formatCostPerUnit(cost7d, units7d, unit));
  setRow("subsidy-cpu-total", formatCostPerUnit(reportedCost, unitsTotal, unit));
  setRow("subsidy-units", formatUnits(unitsTotal, unit));
  // Cost is money given up, so it is not tinted green when it grows.
  setRow("subsidy-cost", costTotal === null ? "-" : formatUsdc(costTotal));
  const labelEl = card.querySelector('[data-field="subsidy-units-label"]');
  if (labelEl) labelEl.textContent = `Units earned (${unit})`;

  const valueEl = card.querySelector('[data-field="subsidy-value"]');
  if (valueEl) {
    const rate = Number.isFinite(kpi.imputed_unit_value_usd) ? Number(kpi.imputed_unit_value_usd) : null;
    if (rate === null) {
      valueEl.textContent = "-";
      valueEl.title = "No payout assumption is configured. An unpriced subsidy is a legitimate state; the KPI still prices the cost.";
    } else if (unitsTotal === null) {
      valueEl.textContent = "-";
      valueEl.title = `Assumed ${groupedFixed(rate, 4)} USDC per ${unit} as of ${kpi.value_source_date}, but no units are reported yet.`;
    } else {
      valueEl.textContent = `${formatUsdc(unitsTotal * rate)} (as of ${kpi.value_source_date})`;
      valueEl.title = `Units earned × the operator's assumed ${groupedFixed(rate, 4)} USDC per ${unit}, sourced ${kpi.value_source_date}. An assumption, not a payout.`;
    }
  }

  // The ledger is written daily, independently of the status object the
  // card's "Last update" age describes. Without its own timestamp a
  // stalled ledger reads as current under a freshly-refreshed status
  // (Codex, PR #38).
  // A producer can emit an out-of-range epoch that is still a valid
  // int64 on the wire; new Date(...).toISOString() throws a RangeError on
  // it and takes the whole render down with it (Codex, PR #38). Only
  // timestamps a bot could plausibly have written are formatted.
  const asOf = subsidyLedgerTimestamp(units);
  const asOfAgeMs = asOf === null ? null : Date.now() - asOf * 1000;
  const ledgerStale = asOfAgeMs !== null && asOfAgeMs > SUBSIDY_LEDGER_STALE_MS;
  setRow("subsidy-as-of", asOf === null ? "-" : formatDateWithAge(new Date(asOf * 1000).toISOString()));

  const noteEl = card.querySelector('[data-field="subsidy-note"]');
  if (noteEl) {
    const note =
      unitsTotal === null
        ? reportedCost === null
          ? "Units are not reported yet — the daily subsidy ledger lands with bot-strategy#938. Cost is shown from the bot's own net result."
          // The contract permits a ledger that prices the cost before it
          // can count the units; saying the cost came from the fallback
          // would misattribute it (Codex, PR #38).
          : "The ledger reports cost but not units yet, so there is nothing to divide it by."
        : reportedCost === null
          ? "The ledger counts units but does not price them yet, so the cost below is the bot's own result as of now and cannot be divided by a denominator from the ledger's older window."
        : ledgerStale
          ? `The subsidy ledger has not been written for ${formatAge(asOfAgeMs)}; the units and costs above describe that older window, not the status timestamp on this card.`
          : asOf === null
            ? "The bot's subsidy ledger does not report when it was written, so its age cannot be checked against the card's own freshness."
            : units7d === null
              ? "The rolling 7-day window comes from the bot's daily ledger and is not being reported yet."
              : "";
    noteEl.textContent = note;
    noteEl.hidden = note === "";
  }

  if (staleEl) {
    if (kpi.stale) {
      staleEl.textContent = `KPI STALE since ${kpi.stale_since}`;
      staleEl.title =
        "The venue changed the subsidy program (points weights, activity rules) more recently than the KPI was re-evaluated. " +
        "Numbers below describe the old program until an operator reviews it and updates kpi_reviewed_on.";
      staleEl.hidden = false;
    } else {
      staleEl.hidden = true;
      staleEl.textContent = "";
      staleEl.removeAttribute("title");
    }
  }
};

// Whether the machinery is producing samples, from what the bot reports
// and, for a book runtime, from the decision it actually took. This is
// the only "how is it doing" the card answers for an α candidate: it is
// about the study still being valid, not about the result.
// Non-numeric labels for every state that blocks new entries. A halt
// reason from a producer can embed the number that caused it ("session
// loss $160.00 > limit $150.00"), which is exactly the running result an
// α candidate's card must not carry, so a blinded card names the state
// and never quotes the reason (Codex, PR #39).
const entryBlockingHalts = (target, data) => {
  const labels = [];
  if (!data) return labels;
  if (target && target.kill_switch_active === true) labels.push("kill switch engaged");
  if (data.session_risk && data.session_risk.session_halted === true) labels.push("session DD halt");
  if (data.daily_risk && data.daily_risk.risk_halted === true) labels.push("daily DD halt");
  if (data.circuit_breaker && data.circuit_breaker.active === true) labels.push("circuit breaker");
  if (isHanBridgeHalted(data)) labels.push("session halt");
  if (isHedgeHolderHalted(data)) labels.push("hedge halt");
  if (isHedgeHolderFeedBlind(data)) labels.push("feed problem");
  if (isArcusVolHalted(data)) labels.push(arcusVolHaltLabel(data.arcus_vol));
  const book = data.book || null;
  if (book) {
    if (book.session_halted) labels.push("session halt");
    if (book.daily_halted) labels.push("daily loss halt");
    if (book.equity_ready === false) labels.push("venue equity unavailable");
  }
  return labels;
};

// Sample cadence for the tooltip: whole days read better than 86400 s
// for a daily mark, and every α candidate's cadence so far is a whole
// number of hours or days.
// A producer can emit an out-of-range epoch that is still a valid int64 on
// the wire -- a nanosecond timestamp, or math.MaxInt64 -- and the Go status
// decoder accepts it. `new Date(...).toISOString()` throws a RangeError on
// one, and this runs inside the shared render loop, so a single malformed
// gate would stop every later card and the bucket aggregates from
// refreshing (Codex, PR #44). Same treatment the subsidy ledger's own
// timestamp already gets, with bounds that suit a forward-looking deadline
// rather than a past write.
const GATE_DEADLINE_TS_MIN = Date.UTC(2020, 0, 1) / 1000;
const GATE_DEADLINE_TS_MAX = Date.UTC(2100, 0, 1) / 1000;
const gateDeadlineText = (value) => {
  if (!Number.isFinite(value)) return null;
  const ts = Number(value);
  if (ts < GATE_DEADLINE_TS_MIN || ts > GATE_DEADLINE_TS_MAX) return null;
  return new Date(ts * 1000).toISOString().replace("T", " ").slice(0, 16);
};

const formatCadence = (secs) => {
  if (!Number.isFinite(secs) || secs <= 0) return "";
  if (secs % 86400 === 0) return secs === 86400 ? "day" : `${secs / 86400} days`;
  if (secs % 3600 === 0) return secs === 3600 ? "hour" : `${secs / 3600} hours`;
  return `${secs}s`;
};

const gateHealthText = (gate, data, serviceStatus, target) => {
  // A stale or failing target is not sampling, whatever its last status
  // object said before it stopped arriving; deriving "normal" from that
  // frozen payload is exactly the case an operator needs told (Codex,
  // PR #39).
  if (serviceStatus && serviceStatus !== "active") {
    return `Not sampling (${serviceStatus})`;
  }
  const parts = [];
  // The producer's own deadline for the next sample (bot-strategy#964).
  // A fresh status object only proves the producer is alive: the XSMOM
  // watcher kept publishing through the six-day gap that cost the track
  // six marks. `decision_on_time: false` is the same condition seen from
  // the producer's side, so it is not repeated as a second label.
  const overdue = Boolean(target && target.gate && target.gate.sample_overdue);
  if (overdue) parts.push("sample overdue");
  else if (gate && gate.decision_on_time === false) parts.push("decision late");
  if (gate && gate.signal_hash_matched === false) parts.push("signal hash mismatch");
  // Every entry-blocking state, by label: a kill switch or a generic
  // daily/session/circuit halt stops the study sampling just as surely
  // as a book or Engine B halt does, and none of the labels carries a
  // number (Codex, PR #39).
  parts.push(...entryBlockingHalts(target, data));
  const hanBridge = data && data.han_bridge ? data.han_bridge : null;
  const book = data && data.book ? data.book : null;
  if (book) {
    const outcome = book.last_decision ? book.last_decision.outcome : null;
    if (outcome && outcome !== "applied" && outcome !== "partial") parts.push(`last decision ${outcome}`);
  }
  if (parts.length > 0) return [...new Set(parts)].join("; ");
  const known =
    (gate && (gate.decision_on_time === true || gate.signal_hash_matched === true)) ||
    Boolean(book && book.last_decision) ||
    Boolean(hanBridge);
  return known ? "Sampling normally" : "-";
};

// Gate progress for an α candidate (bot-strategy#958). Everything here
// is about whether the pre-registration still holds; the result waits
// for the readout date and is posted on the issue, not here.
const renderGatePanel = (card, target, data) => {
  const panel = card.querySelector('[data-field="gate-panel"]');
  const dueEl = card.querySelector('[data-field="readout-due"]');
  const gate = target ? target.gate : null;
  if (!panel) return;
  if (!gate) {
    panel.hidden = true;
    if (dueEl) {
      dueEl.hidden = true;
      dueEl.textContent = "";
      dueEl.removeAttribute("title");
    }
    return;
  }
  panel.hidden = false;
  const set = (field, text, title) => {
    const el = card.querySelector(`[data-field="${field}"]`);
    if (!el) return;
    el.textContent = text;
    // Cards are reused across polling ticks, so a title that is no longer
    // supplied has to be removed rather than left standing: after a spec
    // drift resolveGate deliberately withholds the deadline, and the row
    // kept showing the previous one (Codex, PR #44).
    if (title) el.title = title;
    else el.removeAttribute("title");
  };

  const required = Number.isFinite(gate.required_samples) ? Number(gate.required_samples) : null;
  const valid = Number.isFinite(gate.valid_samples) ? Number(gate.valid_samples) : null;
  set(
    "gate-samples",
    valid === null
      ? required === null ? "-" : `- / ${groupedFixed(required, 0)}`
      : `${groupedFixed(valid, 0)} / ${groupedFixed(required, 0)}`,
    gate.sample_source ? `Counted from ${gate.sample_source}.` : undefined,
  );
  set(
    "gate-readout",
    gate.readout_due
      ? `${gate.readout_on} — readout due`
      : Number.isFinite(gate.days_to_readout)
        ? `${gate.readout_on} (${gate.days_to_readout}d)`
        : gate.readout_on || "-",
    "On this date the operator runs the pre-registered script. The result is posted on the issue, not on the dashboard.",
  );
  set(
    "gate-spec",
    gate.spec_hash ? gate.spec_hash.slice(0, 12) : "-",
    "Hash of the frozen pre-registration this sample count is being counted against.",
  );
  set(
    "gate-health",
    gateHealthText(data && data.gate ? data.gate : null, data, target ? target.service_status : undefined, target),
    (() => {
      const due = gateDeadlineText(gate.next_sample_due_at);
      return due
        ? `Next sample due ${due} UTC${
            gate.sample_cadence_secs ? ` (every ${formatCadence(gate.sample_cadence_secs)})` : ""
          }.`
        : undefined;
    })(),
  );

  const noteEl = card.querySelector('[data-field="gate-note"]');
  if (noteEl) {
    const note = gate.spec_drift
      ? "The bot reports a different gate spec than the frozen one; the sample count is withheld until they agree."
      : valid === null
        ? gate.sample_source
          ? `The bot is not reporting a sample count yet — ${gate.sample_source} feeds it.`
          : "The bot is not reporting a sample count yet."
        : "";
    noteEl.textContent = note;
    noteEl.hidden = note === "";
  }

  if (dueEl) {
    if (gate.readout_due) {
      dueEl.textContent = "READOUT DUE";
      dueEl.title = `The pre-registered readout date (${gate.readout_on}) has arrived. Run the frozen script and post the result on the issue.`;
      dueEl.hidden = false;
    } else {
      dueEl.hidden = true;
      dueEl.textContent = "";
      dueEl.removeAttribute("title");
    }
  }
};

// Hide the result-bearing parts of the generic trading view for an α
// candidate. The numbers stay in status.json and in /api/status for the
// readout script; the card simply does not render them, so an operator
// cannot form an opinion from a running PnL before the gate fires.
const blindAlphaCandidate = (card, blind) => {
  for (const field of ["trading-headline", "trading-kv", "trading-stats-header", "trading-stats", "trading-chart"]) {
    const el = card.querySelector(`[data-field="${field}"]`);
    if (el) el.hidden = blind;
  }
};

const renderBullHolderStatus = (container, b, dryRun) => {
  if (!container) return;
  container.replaceChildren();
  const view = bullHolderViewModel(dryRun === undefined ? b : { ...b, dry_run: dryRun });
  const add = (tag, text, parent = container, className = "") => {
    const el = document.createElement(tag);
    el.textContent = text; el.className = className; parent.appendChild(el); return el;
  };
  const row = (label, value, parent = container, valueClass = "") => {
    const el = add("div", "", parent, "row"); add("span", label, el); add("strong", value, el, valueClass); return el;
  };
  add("h3", "Bull-holder");
  row("Mode", view.mode);
  row("HL API wallet", view.agent.text, container, view.agent.tone);
  if (view.agent.known) add("p", `Checked ${holderTime(b.hl_agent_as_of)}. The bot cannot renew this wallet: renewal is a new agent approved by the master wallet, then a key swap and restart.`, container, "holder-note");
  else if (view.agent.tone) add("p", "No API-wallet expiry is known while live. The spot leg's exits stop working the moment the wallet expires; check the master's extraAgents and BULL_HOLDER_HL_AGENT_ADDRESS.", container, "holder-warning");
  add("h3", "Configured investment · read-only");
  const investment = b.investment;
  row("Configured capital (USD)", holderUsd(investment?.equity_usd));
  row("Hyperliquid spot allocation (USD)", investment ? holderUsd(investment.equity_usd * investment.spot_fraction) : "—");
  row("Lighter perp notional target (USD)", investment ? holderUsd(investment.equity_usd * investment.perp_fraction) : "—");
  add("p", investment ? `Verified startup settings · fingerprint ${investment.config_fp}. These are configured targets, not account balances or remaining purchase amounts. Perp notional is not required margin; ADD can increase the cycle beyond the initial allocation. Editing the dashboard does not change bot settings.` : b.investment_error || "Verified startup investment settings unavailable.", container, "holder-note");
  row("ARM accepted", holderTime(b.armed_at));
  row("Last exit", holderTime(b.exited_at));
  if (b.exit_reason) row("Exit reason", b.exit_reason);
  if (view.deployed) {
    const d = view.deployed;
    row(
      "Deployed / planned",
      d.planned === null
        ? `${holderMoney(d.cost)} · plan unavailable`
        : `${holderMoney(d.cost)} of ${holderMoney(d.planned)} (${d.pct.toFixed(0)}%)`,
    );
  }
  row("Entries", b.mode ? `${b.tranches_done} done · ${b.tranches_remaining} scheduled` : "—");
  row("Last tranche (UTC)", b.last_tranche_date || "—");
  row("Tranche / symbol", b.armed_at ? `spot ${holderMoney(b.tranche_spot_usd)} · perp ${holderMoney(b.tranche_perp_usd)}` : "Set at ARM");
  row("Operator requests", view.pending);
  add("p", "Pending files are sampled requests, not execution confirmations. Consumed ADD requests are reflected in scheduled entries.", container, "holder-note");
  const killKnown = b.pending != null || ["Off", "On", "Exited"].includes(b.mode);
  row("KILL_SWITCH", !killKnown ? "Unknown · monitoring unavailable" : b.pending?.KILL_SWITCH || b.kill_switch ? "Engaged · entries paused" : "Not engaged");
  row("Risk", b.halted ? `HALTED · ${b.halt_reason || "RISK_ACK required"}` : b.mode ? "No bot halt reported" : "Unknown");
  if (b.halted) add("p", "While halted, automatic exits and DISARM can also be blocked.", container, "holder-warning");
  if (b.operator_error) add("p", b.operator_error, container, "holder-warning");
  add("h3", dryRun ? "Strategy holdings · simulated" : "Strategy holdings · bot state");
  add("p", "Daily-close drop from the highest close since ARM. Either BTC or ETH crossing its exit level closes the whole book. This is not an equity-loss cap.", container, "holder-note");
  if (!view.legs.length) add("p", b.mode === "Off" ? "ARM has not been accepted; no peak or strategy holdings yet." : "No strategy legs reported.", container, "holder-note");
  view.legs.forEach((leg) => {
    const panel = add("div", "", container, "holder-leg");
    add("h4", leg.symbol, panel);
    row("Spot / perp quantity", `${holderAmount(leg.spot_size)} / ${holderAmount(leg.perp_size)}`, panel);
    // What is actually held, in money: cost, current value, and the gap.
    // Quantities alone ("0.00229 BTC") do not answer "what did this cost
    // and what is it worth now" (bot-strategy#1054).
    [["Spot", leg.spot], ["Perp", leg.perp]].forEach(([name, m]) => {
      if (!m) return;
      row(
        `${name} · value @ mark`,
        m.value === null ? "Mark unavailable" : `${holderMoney(m.value)} @ ${holderMoney(m.mark)}`,
        panel,
      );
      row(
        `${name} · cost`,
        m.cost === null ? "Basis unknown" : `${holderMoney(m.cost)} @ ${holderMoney(m.avg)} avg`,
        panel,
      );
      row(
        `${name} · unrealized`,
        m.pnl === null ? "—" : `${holderSigned(m.pnl)} (${m.pnlPct >= 0 ? "+" : ""}${m.pnlPct.toFixed(2)}%)`,
        panel,
      );
    });
    if (leg.spot?.value !== null && leg.perp?.value !== null && leg.spot && leg.perp) {
      // Spot + perp is the symbol's real exposure; the perp leg is the
      // levered part of the same directional bet, not a hedge.
      row("Exposure · spot + perp", holderMoney(leg.spot.value + leg.perp.value), panel);
    }
    row("Peak close", holderMoney(leg.peak_close > 0 ? leg.peak_close : null), panel);
    row("Last daily close", `${holderMoney(leg.last_close)} · ${leg.last_close_date || "—"} UTC`, panel);
    row("Drop from peak", leg.drop === null ? "—" : `${leg.drop.toFixed(2)}% · exit > ${leg.triggerPct?.toFixed(2) ?? "—"}%`, panel);
    if (leg.drop !== null && leg.triggerPct > 0) {
      const meter = document.createElement("progress");
      meter.max = leg.triggerPct; meter.value = leg.drop;
      meter.setAttribute("aria-label", `${leg.symbol} daily-close drawdown toward exit`);
      panel.appendChild(meter);
    }
    row("Daily exit price", holderMoney(leg.exit_level > 0 ? leg.exit_level : null), panel);
    row(dryRun ? "Simulated perp stop" : "Perp stop (bot-reported)", `${holderMoney(leg.stop_level)} · qty ${holderAmount(leg.stop_size)}`, panel);
  });
  add("h3", "Actual account assets");
  row("Combined monitored equity", view.total);
  row("Combined unrealized PnL · estimate", holderMoney(b.unrealized_pnl_usdc));
  add("p", "Actual account PnL only, never DRY_RUN simulation. Spot estimate = current value minus venue-reported entry notional; transfers and fees may not be fully reflected. Missing/zero basis for held tokens makes PnL unavailable. PnL is already included in equity; do not add it again.", container, "holder-note");
  add("p", "Hyperliquid spot value + Lighter account equity. Perp notional is exposure, not an asset to add again. Actual balances remain separate from simulated strategy holdings.", container, "holder-note");
  [["Hyperliquid · spot", b.hyperliquid || {}, false], ["Lighter · perpetuals", b.lighter || {}, true]].forEach(([name, account, perp]) => {
    const panel = add("div", "", container, "holder-account");
    add("h4", name, panel);
    if (account.error) add("p", account.error, panel, "holder-warning");
    row(perp ? "Account equity (incl. unrealized PnL)" : "Spot account value", holderMoney(account.equity_usdc), panel);
    row(perp ? "USDC collateral" : "USDC balance", holderMoney(account.usdc), panel);
    row("Available USDC", holderMoney(account.available_usdc), panel);
    row(perp ? "Unrealized PnL" : "Unrealized PnL · estimate", holderMoney(account.unrealized_pnl_usdc), panel);
    row("Balance observed", holderTime(account.observed_at), panel);
    if (!(account.holdings || []).length) add("p", account.observed_at ? (perp ? "No open perp positions." : "No non-USDC spot holdings.") : "Holdings unavailable.", panel, "holder-note");
    (account.holdings || []).forEach((h) => {
      row(h.symbol, `${holderAmount(h.size)} · ${perp ? "notional" : "value"} ${holderMoney(h.value_usdc)}`, panel);
      row("Mark", holderMoney(h.price_usdc), panel);
      row(perp ? "Unrealized PnL" : "Unrealized PnL · estimate", holderMoney(h.unrealized_pnl_usdc), panel);
      if (!perp) row("Venue entry notional", holderMoney(h.cost_basis_usdc), panel);
      if (perp) {
        row("Liquidation price", holderMoney(h.liquidation_price), panel);
      }
    });
  });
};
const usdCurrency = (v) => {
  const n = holderNumber(v);
  return n === null ? "—" : n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: MONEY_DIGITS, maximumFractionDigits: MONEY_DIGITS });
};

const isBullHolderStatus = (data) => Boolean(data && data.bull_holder);
const isBullHolderDegraded = (b) => Boolean(b.halted || b.operator_error || b.hyperliquid?.error || b.lighter?.error);

const isHanBridgeStatus = (data) => Boolean(data && data.han_bridge);

// Han Bridge's risk halt is a single string reason on its own nested
// block (session_halt_reason), not the session_risk/daily_risk/
// circuit_breaker shape pairtrade emits -- callers that fold halts into
// a fleet-wide count or an auto-expand condition need this alongside
// those three checks, or a halted Han Bridge target silently drops out
// of both (code-review finding on PR #23).
const isHanBridgeHalted = (data) =>
  Boolean(data && data.han_bridge && data.han_bridge.session_halt_reason);

// Unlike accumulator (which replaces the trading view entirely), Han
// Bridge is a real directional single-symbol strategy with its own
// positions/PnL -- this renders as an *additional* section below the
// normal trading view, not instead of it.
// `day_entered` means "today's entry decision is finalized", NOT "a
// position was opened" -- it is also set true on a below-threshold
// no-signal day (engine_b_live.rs's maybe_enter) and stays false while
// entries are merely blocked by the kill switch or a risk halt (neither
// of which finalizes the day -- the block could lift before the entry
// deadline). `hasPosition`/`killSwitchActive` come from the same
// status.json document's top-level fields, not from han_bridge itself,
// so callers must pass them alongside (code-review findings on PR #23:
// the first cut conflated day_entered with "holding", which mislabeled
// a no-signal day as "Entered, holding"). The halt check itself reads
// hanBridge.session_halt_reason directly rather than taking a
// `sessionHalted` param sourced from `data.session_halted` -- StatusData
// (main.go) has no such top-level field (session halts are nested under
// pairtrade-specific `session_risk.session_halted`, which engine_b_live
// never populates), so that param was always false in practice
// (code-review finding on PR #23, second round).
// Past this age an equity reading is annotated as old rather than shown
// bare. engine_b_live refreshes every 60 s and dex-connector's Lighter
// `get_balance` caches for 300 s, so anything past 300 s means refreshes
// are failing, not merely that the cache had not turned over. The bot
// deliberately keeps the last value and lets its age grow on failure
// (bot-strategy#919), which is only honest if the age is surfaced.
const HAN_BRIDGE_EQUITY_STALE_SECS = 300;


// Cents, deliberately, where the rest of the dashboard uses MONEY_DIGITS
// (1). Those panels report thousands, where a tenth is noise; Engine B
// trades a $100 lot whose whole result lives in cents -- at one digit a
// -$0.28 day renders as -$0.3 and a +$0.69 day as +$0.7, which is the
// difference between reading the number and guessing it. Solvency is
// quoted at the same precision so the two rows do not disagree about
// what a dollar looks like (bot-strategy#919).
const hanBridgeUsd = (value) =>
  value.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

// UTC, always, and labelled as such. Engine B's whole schedule is
// defined in UTC (the frozen calendar, the runbook, the journal), and a
// card that quietly rendered it in the viewer's zone would be read
// against a runbook that means something else.
const utcHm = (secs) => {
  const d = new Date(secs * 1000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
};

// What this session is still waiting for: the entry decision, the
// scheduled exit, or -- the case that has no other signal on this card
// -- an exit that was due and has not happened.
//
// A fixed schedule from the committed trading calendar, identical every
// session day, so this carries no performance information and is shown
// even on a blinded alpha_candidate card (deploy/alpha-gate.md).
//
// `null` whenever nothing is pending: a non-session day (no window),
// a day already exited, or a day whose entry decision was made and
// produced no position. Half a countdown to an event that will not
// happen is worse than no row.
const hanBridgeScheduleViewModel = ({
  window = null,
  managedPositionOpen = false,
  dayEntered = false,
  dayExited = false,
  exitDeadlineSecs = null,
  statusTsSecs = null,
  nowSecs,
}) => {
  if (!Array.isArray(window) || window.length < 3) return null;
  const [, t1Us, t2Us] = window;
  const t1 = Math.floor(t1Us / 1e6);
  const t2 = Math.floor(t2Us / 1e6);
  if (dayExited) return null;
  // `managed_position_open`, never the document's `has_position`: that
  // one counts exposures adopted from the exchange or left by a former
  // primary symbol, so on a no-signal day it would have this row
  // announcing an exit for a position Engine B never opened
  // (PR #47 Codex review).
  if (managedPositionOpen) {
    if (nowSecs < t2) {
      return {
        label: "Exit",
        text: `${utcHm(t2)} · in ${formatAge((t2 - nowSecs) * 1000)}`,
        tone: "neutral",
      };
    }
    // Past the scheduled exit and still holding. Past the emergency
    // threshold the engine stops waiting for the boundary and forces a
    // close -- it tries *harder*, so this is an escalation, not an
    // abandonment (pairtrade#319 Codex review).
    //
    // And it is claimed only when the producer itself was still running
    // at that point. A payload that froze before the threshold would
    // otherwise cross it on the viewer's clock alone, and the card would
    // report an escalation the engine may never have reached
    // (PR #47 Codex review). Then the honest reading is the plain
    // overdue one.
    const escalating =
      exitDeadlineSecs !== null &&
      statusTsSecs !== null &&
      statusTsSecs >= exitDeadlineSecs;
    return {
      label: "Exit",
      text: escalating
        ? `force-closing since ${utcHm(exitDeadlineSecs)} · ${formatAge((nowSecs - t2) * 1000)} late`
        : `due ${utcHm(t2)} · ${formatAge((nowSecs - t2) * 1000)} late`,
      tone: "warn",
    };
  }
  if (!dayEntered && nowSecs < t1) {
    return {
      label: "Entry",
      text: `${utcHm(t1)} · in ${formatAge((t1 - nowSecs) * 1000)}`,
      tone: "neutral",
    };
  }
  return null;
};

const hanBridgeViewModel = (hanBridge, { hasPosition = false, killSwitchActive = false, blindResult = false, statusTsSecs = null, nowSecs = Math.floor(Date.now() / 1000) } = {}) => {
  // "Engine B is holding", as opposed to "the account holds something".
  const managedPositionOpen = hanBridge.managed_position_open === true;
  const reasons = Array.isArray(hanBridge.ineligible_reasons)
    ? hanBridge.ineligible_reasons
    : [];
  let today;
  if (reasons.length > 0) {
    today = { label: "Skipped (ineligible)", tone: "warn" };
  } else if (hanBridge.day_exited) {
    today = { label: "Entered & exited", tone: "ok" };
  } else if (hasPosition) {
    today = { label: "Entered, holding", tone: "ok" };
  } else if (hanBridge.day_entered) {
    today = { label: "No signal today", tone: "neutral" };
  } else if (killSwitchActive || Boolean(hanBridge.session_halt_reason)) {
    today = { label: "Blocked (halted)", tone: "warn" };
  } else {
    today = { label: "Not decided yet", tone: "neutral" };
  }
  // Solvency, not performance: rendered even when `blindResult` hides
  // the generic equity headline and PnL rows. "Can this still place its
  // next order" is the same class of question as the halt pills that
  // blinding already exempts, and an α candidate that quietly ran out of
  // margin is a study that stopped sampling, not a result being peeked
  // at (deploy/alpha-gate.md, bot-strategy#919).
  //
  // Three distinct states, and collapsing any two of them loses
  // something an operator needs:
  //   field absent  -> a producer predating #919. It has no concept of
  //                    venue equity, so the row does not belong on its
  //                    card at all: hide it.
  //   field null    -> a current producer that has not read the account
  //                    yet, or whose reads are failing. Solvency is
  //                    UNKNOWN, which is a finding: show the row as "-"
  //                    and tone it as a warning (PR #46 Codex review).
  //   a number      -> render it. "$0.00" therefore always means a real,
  //                    empty account.
  // `holderNumber`, not `parseNumber`: `Number(null)` is 0, so an
  // explicitly-null field would otherwise render as "$0.00" -- an
  // account-drained alarm manufactured out of "not known".
  // Not key presence: this document is decoded and re-encoded by the
  // Go API, where a nil pointer and an absent key are the same thing.
  // The producer states it outright instead (PR #46 Codex review).
  const reportsSolvency = hanBridge.venue_solvency_reported === true;
  const equityUsd = holderNumber(hanBridge.venue_equity_usd);
  const availableUsd = holderNumber(hanBridge.venue_available_usd);
  const publishedAgeSecs = holderNumber(hanBridge.venue_equity_age_secs);
  // `venue_equity_age_secs` is the age *as of when the status document
  // was written*. A payload that stops arriving freezes it, so a reading
  // emitted at 290 s would read as current forever; and even a healthy
  // card is polled somewhere between the producer's refreshes. Add the
  // time since the status timestamp before judging or displaying it
  // (PR #46 Codex review).
  const statusElapsedSecs =
    statusTsSecs === null ? 0 : Math.max(0, nowSecs - statusTsSecs);
  const readingAgeSecs =
    publishedAgeSecs === null
      ? null
      : Math.max(0, publishedAgeSecs) + statusElapsedSecs;
  // The producer's own flag is exact -- it says the last read failed --
  // where the age is an approximation of the venue sample's age. Either
  // one is enough to stop calling the figure current.
  const stale =
    hanBridge.venue_equity_stale === true ||
    (readingAgeSecs !== null && readingAgeSecs > HAN_BRIDGE_EQUITY_STALE_SECS);
  const venueEquity = !reportsSolvency
    ? null
    : equityUsd === null
      ? { label: "-", tone: "warn" }
      : {
          // The age is appended only once it means something. A fresh
          // reading needs no annotation; a stale one must not pass as
          // current.
          label:
            stale && readingAgeSecs !== null
              ? `${hanBridgeUsd(equityUsd)} · ${formatAge(readingAgeSecs * 1000)} old`
              : hanBridgeUsd(equityUsd),
          tone: stale ? "warn" : "neutral",
        };
  // Shown only while *this engine's own* position is held, for the same
  // reason the schedule row is: the producer computes this mark from
  // the managed position alone and has no cost basis for an exposure it
  // did not open, so on a day when only an unmanaged exposure exists
  // `has_position` is true and this row would read "-" as though Engine
  // B were holding something it cannot mark. Null while genuinely
  // holding is itself the finding, so the row stays and reads "-" then.
  const unrealizedUsd = holderNumber(hanBridge.unrealized_pnl_usd_mid_estimate);
  const unrealized = !managedPositionOpen
    ? null
    : {
        label: unrealizedUsd === null ? "-" : hanBridgeUsd(unrealizedUsd),
        tone:
          unrealizedUsd === null
            ? "neutral"
            : unrealizedUsd >= 0
              ? "ok"
              : "warn",
      };
  return {
    pair: `${hanBridge.kr_primary_symbol || "?"} → ${hanBridge.us_primary_symbol || "?"}`,
    today,
    reasons,
    venueEquity,
    venueAvailable: !reportsSolvency
      ? null
      : availableUsd === null
        ? "-"
        : hanBridgeUsd(availableUsd),
    unrealized,
    // Engine B is an α candidate, and a producer's halt reason can embed
    // the loss that caused it. A blinded card names the state; every
    // other card keeps the reason (Codex, PR #40).
    sessionHaltReason: hanBridge.session_halt_reason
      ? blindResult
        ? "session halt"
        : hanBridge.session_halt_reason
      : null,
  };
};

const renderHanBridgeStatus = (card, hanBridge, extra) => {
  const view = hanBridgeViewModel(hanBridge, extra);
  const pairEl = card.querySelector('[data-field="han-bridge-pair"]');
  if (pairEl) pairEl.textContent = view.pair;
  const todayEl = card.querySelector('[data-field="han-bridge-today"]');
  if (todayEl) {
    todayEl.textContent = view.today.label;
    todayEl.classList.remove("tone-ok", "tone-warn", "tone-neutral");
    todayEl.classList.add(`tone-${view.today.tone}`);
  }
  const scheduleRowEl = card.querySelector('[data-field="han-bridge-schedule-row"]');
  const scheduleLabelEl = card.querySelector('[data-field="han-bridge-schedule-label"]');
  const scheduleEl = card.querySelector('[data-field="han-bridge-schedule"]');
  if (scheduleRowEl && scheduleEl) {
    const schedule = (extra && extra.schedule) || null;
    scheduleRowEl.hidden = schedule === null;
    scheduleEl.textContent = schedule === null ? "" : schedule.text;
    if (scheduleLabelEl && schedule !== null) scheduleLabelEl.textContent = schedule.label;
    if (schedule !== null) {
      scheduleEl.classList.remove("tone-ok", "tone-warn", "tone-neutral");
      scheduleEl.classList.add(`tone-${schedule.tone}`);
    }
  }

  const setOptionalRow = (rowField, valueField, value, tone) => {
    const rowEl = card.querySelector(`[data-field="${rowField}"]`);
    const valueEl = card.querySelector(`[data-field="${valueField}"]`);
    if (!rowEl || !valueEl) return;
    if (value === null) {
      rowEl.hidden = true;
      valueEl.textContent = "";
      return;
    }
    rowEl.hidden = false;
    valueEl.textContent = value;
    if (tone) {
      valueEl.classList.remove("tone-ok", "tone-warn", "tone-neutral");
      valueEl.classList.add(`tone-${tone}`);
    }
  };
  setOptionalRow(
    "han-bridge-equity-row",
    "han-bridge-equity",
    view.venueEquity === null ? null : view.venueEquity.label,
    view.venueEquity === null ? null : view.venueEquity.tone,
  );
  setOptionalRow(
    "han-bridge-available-row",
    "han-bridge-available",
    view.venueAvailable,
  );
  setOptionalRow(
    "han-bridge-unrealized-row",
    "han-bridge-unrealized",
    view.unrealized === null ? null : view.unrealized.label,
    view.unrealized === null ? null : view.unrealized.tone,
  );
  const reasonsRowEl = card.querySelector('[data-field="han-bridge-reasons-row"]');
  const reasonsEl = card.querySelector('[data-field="han-bridge-reasons"]');
  if (reasonsRowEl && reasonsEl) {
    if (view.reasons.length > 0) {
      reasonsRowEl.hidden = false;
      reasonsEl.textContent = view.reasons.join("; ");
    } else {
      reasonsRowEl.hidden = true;
      reasonsEl.textContent = "";
    }
  }
  const haltRowEl = card.querySelector('[data-field="han-bridge-halt-row"]');
  const haltEl = card.querySelector('[data-field="han-bridge-halt"]');
  if (haltRowEl && haltEl) {
    if (view.sessionHaltReason) {
      haltRowEl.hidden = false;
      haltEl.textContent = view.sessionHaltReason;
    } else {
      haltRowEl.hidden = true;
      haltEl.textContent = "";
    }
  }
};

const isHedgeHolderStatus = (data) => Boolean(data && data.hedge_holder);
const isHedgeHolderHalted = (data) =>
  Boolean(data && data.hedge_holder && data.hedge_holder.halted === true);
// A venue unreachable or the marks diverging: the producer keeps
// publishing from its last good snapshot (so the stale pill never fires)
// while sending nothing and evaluating no guard. Degraded, auto-expanded
// and labelled like a halt, but not a halt: the book is still held.
const isHedgeHolderFeedBlind = (data) =>
  Boolean(
    data &&
      data.hedge_holder &&
      typeof data.hedge_holder.feed_problem === "string" &&
      data.hedge_holder.feed_problem,
  );

// Cross-venue points hedge (bot-strategy#1046). The producer's top level
// already feeds the equity headline, the positions list and the subsidy
// (points / cost since ARM) panel; this block answers the hedge-specific
// questions: are the legs equal, how far is each venue from liquidating
// its side, and what has the book cost since ARM.
// Leg names come from the producer (`instance`, the env suffix; `exchange`,
// the venue kind) so the second holder — Arcus long / Lighter Core short
// (bot-strategy#1123) — is not drawn as Robinhood.
const HEDGE_INSTANCE_LABELS = { rh: "RH", core: "Core", arcus: "Arcus" };
const hedgeLegLabel = (leg) => {
  const instance = leg && typeof leg.instance === "string" ? leg.instance.trim() : "";
  const exchange = leg && typeof leg.exchange === "string" ? leg.exchange.trim() : "";
  const known = HEDGE_INSTANCE_LABELS[instance.toLowerCase()];
  if (known) return known;
  const raw = instance || exchange;
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : null;
};

// `top` is the status object around the block: the primary symbol and
// the subsidy (points) ledger live at its top level.
const hedgeHolderViewModel = (hedge, now = Date.now(), top = {}) => {
  const legs = hedge.legs || {};
  const long = legs.long || {};
  const short = legs.short || {};
  const longQty = holderNumber(long.qty) ?? 0;
  const shortQty = holderNumber(short.qty) ?? 0;
  const targetQty = holderNumber(hedge.target_qty) ?? 0;
  const targetUsd = holderNumber(hedge.target_notional_usd);
  const netUsd = holderNumber(hedge.net_usd) ?? 0;
  const netTol = holderNumber(hedge.net_tolerance_usd);
  const halted = hedge.halted === true;
  let mode;
  if (halted) {
    mode = { label: `Halted (${hedge.mode || "?"})`, tone: "warn" };
  } else if (hedge.mode === "On") {
    const built = targetQty > 0 && Math.min(longQty, shortQty) >= targetQty * 0.999;
    mode = built ? { label: "Holding", tone: "ok" } : { label: "Building", tone: "neutral" };
  } else if (hedge.mode === "Exited") {
    mode = { label: `Unwinding (${hedge.exit_reason || "exit"})`, tone: "neutral" };
  } else {
    mode = { label: hedge.kill_switch ? "Off (kill switch)" : "Off", tone: "neutral" };
  }
  const qtyText = (q) => (Number.isFinite(q) ? q.toFixed(5).replace(/0+$/, "").replace(/\.$/, "") : "-");
  const books = hedge.books && typeof hedge.books === "object" ? hedge.books : {};
  const bookSymbols = Object.keys(books).sort();
  // The top-level legs describe the primary book. The API does not pass
  // the producer's top-level `symbol` through, so name it from the books:
  // the only one, or the one whose target and long mark the legs carry.
  const primaryBook = bookSymbols.find((sym) => {
    const b = books[sym] || {};
    return holderNumber(b.target_qty) === targetQty && holderNumber(b.mark_long) === holderNumber(long.mark);
  });
  const symbol =
    bookSymbols.length === 1
      ? bookSymbols[0]
      : primaryBook || (top && typeof top.symbol === "string" && top.symbol.trim() ? top.symbol.trim() : "");
  const unit = symbol ? ` ${symbol}` : "";
  const book =
    targetQty > 0
      ? `${qtyText(longQty)} / ${qtyText(shortQty)}${unit} (target ${qtyText(targetQty)}${targetUsd === null ? "" : ` ≈ ${formatUsdc(targetUsd)}`})`
      : longQty > 0 || shortQty > 0
        ? `${qtyText(longQty)} / ${qtyText(shortQty)}${unit} (no target)`
        : "flat";
  // The multi-symbol holder (pairtrade#352): the rows here describe the
  // primary symbol, so name every book it manages when there is more
  // than one.
  let booksText = null;
  if (bookSymbols.length > 1) {
    const on = bookSymbols.filter((sym) => books[sym] && books[sym].mode === "On").length;
    booksText = `${bookSymbols.length} (${on} On): ${bookSymbols.join(", ")}`;
  }
  const uncertainSymbols =
    hedge.uncertain_orders && typeof hedge.uncertain_orders === "object"
      ? Object.keys(hedge.uncertain_orders).sort()
      : [];
  const uncertain = uncertainSymbols.length > 0 ? `${uncertainSymbols.join(", ")} awaiting the venue` : null;
  const longName = hedgeLegLabel(long);
  const shortName = hedgeLegLabel(short);
  // Points come only from the producer's subsidy ledger, which it fills
  // from the long account's points history — and only for a Lighter
  // long. An Arcus long has no collector yet (bot-strategy#1123), so the
  // card says n/a rather than borrowing another account's series.
  const unitsTotal =
    top && top.subsidy && Number.isFinite(top.subsidy.units_total) ? Number(top.subsidy.units_total) : null;
  const longExchange = typeof long.exchange === "string" ? long.exchange.toLowerCase() : "";
  const points =
    unitsTotal !== null
      ? { label: formatUnits(unitsTotal, top.subsidy.unit || "points"), title: "From the bot's subsidy ledger: the long account's points since ARM." }
      : longExchange === "arcus" || String(long.instance || "").toLowerCase() === "arcus"
        ? { label: "n/a", title: "Arcus points are not collected yet (bot-strategy#1123); the G0 readout reads them from Arcus directly." }
        : { label: "n/a", title: "The bot reports no points ledger (none until the first ARM with a points baseline)." };
  const netOver = netTol !== null && Math.abs(netUsd) > netTol;
  const net = {
    label: Math.abs(netUsd) < 0.5 ? "yes" : `off by ${formatSignedUsdc(netUsd)}${netTol === null ? "" : ` (tol ${formatUsdc(netTol)})`}`,
    tone: netOver ? "warn" : "ok",
  };
  const headroomText = (leg) => {
    const h = holderNumber(leg.liq_headroom_pct);
    return h === null ? "-" : `${h.toFixed(1)}%`;
  };
  const worstHeadroom = Math.min(
    ...[long, short].map((leg) => holderNumber(leg.liq_headroom_pct)).filter((h) => h !== null),
  );
  const headroom = {
    label: `${headroomText(long)} / ${headroomText(short)}`,
    tone: Number.isFinite(worstHeadroom) && worstHeadroom < 16 ? "warn" : "neutral",
  };
  const basisBps = holderNumber(hedge.basis_bps);
  const basis = basisBps === null ? "-" : `${basisBps >= 0 ? "+" : ""}${basisBps.toFixed(2)} bps`;
  const pnlSinceArm = holderNumber(hedge.pnl_since_arm_usd);
  const pnl = pnlSinceArm === null ? "-" : formatSignedUsdc(pnlSinceArm);
  // A venue outage or diverging marks: the producer keeps publishing (so
  // the card never goes stale) but every figure above is from its last
  // good snapshot. Say so, and how old that snapshot is, in one row.
  let feed = null;
  if (typeof hedge.feed_problem === "string" && hedge.feed_problem) {
    const snapshotAt = holderNumber(hedge.snapshot_at);
    const age =
      snapshotAt === null
        ? "no venue read yet"
        : `figures as of ${new Date(snapshotAt * 1000).toISOString().slice(11, 16)}Z (${formatAge(now - snapshotAt * 1000)} old)`;
    feed = `${hedge.feed_problem} · ${age}`;
  }
  return {
    header: longName && shortName ? `Points hedge (${longName} long / ${shortName} short)` : "Points hedge",
    headroomLabel: `Liq. headroom (${longName || "long"} / ${shortName || "short"})`,
    basisLabel: `Basis (${longName || "long"} − ${shortName || "short"})`,
    mode,
    book,
    books: booksText,
    net,
    headroom,
    basis,
    pnl,
    points,
    uncertain,
    halt: halted ? String(hedge.halt_reason || "halted") : null,
    feed,
  };
};

const renderHedgeHolderStatus = (card, hedge, top = {}) => {
  const view = hedgeHolderViewModel(hedge, Date.now(), top);
  const setTone = (el, tone) => {
    el.classList.remove("tone-ok", "tone-warn", "tone-neutral");
    el.classList.add(`tone-${tone}`);
  };
  const setText = (field, text) => {
    const el = card.querySelector(`[data-field="${field}"]`);
    if (el) el.textContent = text;
    return el;
  };
  setText("hedge-header", view.header);
  setText("hedge-headroom-label", view.headroomLabel);
  setText("hedge-basis-label", view.basisLabel);
  const pointsEl = setText("hedge-points", view.points.label);
  if (pointsEl) pointsEl.title = view.points.title;
  const toggleRow = (rowField, field, text) => {
    const rowEl = card.querySelector(`[data-field="${rowField}"]`);
    if (rowEl) rowEl.hidden = text === null;
    setText(field, text === null ? "" : text);
  };
  toggleRow("hedge-books-row", "hedge-books", view.books);
  toggleRow("hedge-uncertain-row", "hedge-uncertain", view.uncertain);
  const modeEl = card.querySelector('[data-field="hedge-mode"]');
  if (modeEl) {
    modeEl.textContent = view.mode.label;
    setTone(modeEl, view.mode.tone);
  }
  const bookEl = card.querySelector('[data-field="hedge-book"]');
  if (bookEl) bookEl.textContent = view.book;
  const netEl = card.querySelector('[data-field="hedge-net"]');
  if (netEl) {
    netEl.textContent = view.net.label;
    setTone(netEl, view.net.tone);
  }
  const headroomEl = card.querySelector('[data-field="hedge-headroom"]');
  if (headroomEl) {
    headroomEl.textContent = view.headroom.label;
    setTone(headroomEl, view.headroom.tone);
  }
  const basisEl = card.querySelector('[data-field="hedge-basis"]');
  if (basisEl) basisEl.textContent = view.basis;
  const pnlEl = card.querySelector('[data-field="hedge-pnl"]');
  if (pnlEl) pnlEl.textContent = view.pnl;
  const haltRowEl = card.querySelector('[data-field="hedge-halt-row"]');
  const haltEl = card.querySelector('[data-field="hedge-halt"]');
  if (haltRowEl && haltEl) {
    haltRowEl.hidden = view.halt === null;
    haltEl.textContent = view.halt === null ? "" : view.halt;
  }
  const feedRowEl = card.querySelector('[data-field="hedge-feed-row"]');
  const feedEl = card.querySelector('[data-field="hedge-feed"]');
  if (feedRowEl && feedEl) {
    feedRowEl.hidden = view.feed === null;
    feedEl.textContent = view.feed === null ? "" : view.feed;
  }
};

const isBookStatus = (data) => Boolean(data && data.book);

// The book runtime carries two independent halts on its own nested block
// (session and daily), neither of which is the pairtrade session_risk
// shape, plus an equity-read outage that blocks every opening intent.
// Fleet halt counting and card auto-expand need all three or a stopped
// book silently drops out of both.
const isBookHalted = (data) =>
  Boolean(
    data &&
      data.book &&
      (data.book.session_halted || data.book.daily_halted || data.book.equity_ready === false),
  );

// `signal_status` is the runtime's own account of the current window, and
// its prefix is the only reliable classifier: "applied:<sha>" and
// "partial:<sha>" carry a hash, the rest carry a reason. `last_decision`
// is the *previous* completed decision and can disagree with the window
// in progress, so the two are shown separately rather than merged.
const bookViewModel = (book, { blindResult = false, pnlTotal = null, maxDd = null } = {}) => {
  const signal = String(book.signal_status || "");
  const [kind, detail = ""] = signal.split(":");
  let tone = "neutral";
  if (kind === "applied") tone = "ok";
  else if (kind === "partial" || kind === "rejected" || kind === "waiting_flatten") tone = "warn";
  const last = book.last_decision || null;
  // The completed decision carries its own hash, which legitimately
  // differs from the window in progress shown in the Signal row (or is
  // absent there entirely, e.g. waiting_for_file). Show it here so the
  // panel can always answer "which signal produced this book".
  const lastSha = last && typeof last.signal_sha256 === "string" ? last.signal_sha256.slice(0, 12) : null;
  // A rejected or skipped decision carries its reason on the record. Once
  // the Signal row has moved on to the next window that reason is only
  // available here, so it belongs in this string rather than being
  // implied by an outcome word.
  const lastReason = last && typeof last.reject_reason === "string" && last.reject_reason
    ? last.reject_reason
    : null;
  const decision = last
    ? `${last.key} ${last.outcome}${lastSha ? ` · ${lastSha}` : ""}${lastReason ? ` · ${lastReason}` : ""}${last.attempts > 1 ? ` (${last.attempts} attempts)` : ""}`
    : "None yet";
  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const money = (v) => (typeof v === "number" && Number.isFinite(v) ? usdCurrency(v) : "-");
  // `+ 0` folds -0 (a negated zero max_dd) into 0, which
  // Intl.NumberFormat would otherwise render as "-$0.0".
  const signedMoney = (v) => (typeof v === "number" && Number.isFinite(v) ? `${v > 0 ? "+" : ""}${usdCurrency(v + 0)}` : "-");
  const notes = [];
  // A producer's halt reason can embed the number that caused it, so a
  // blinded card names the state instead (Codex, PR #39).
  if (book.session_halted) notes.push(blindResult ? "session halt" : book.session_halt_reason || "session halt");
  if (book.daily_halted) notes.push("daily loss halt");
  if (book.equity_ready === false) notes.push("venue equity unavailable, opens blocked");
  if (book.pending_residual) notes.push("residual pending");
  if (last && last.flatten_at && !last.flatten_done) notes.push(`flatten of ${last.key} pending`);
  return {
    header: `Book runtime${book.instance_id ? ` · ${book.instance_id}` : ""}`,
    decision,
    signal: detail ? `${kind} ${detail}` : kind || "-",
    signalTone: tone,
    // Gross and net exposure say whether the book is balanced, which is
    // operational. "net" alone read as a net result, so it is spelled
    // out: it is long minus short notional, not PnL.
    exposure: `gross ${money(book.gross_usd)} · net exposure ${signedMoney(book.net_usd)}`,
    // Equity, PnL and drawdown against a known starting reference are
    // the running result, so an α candidate gets none of them —
    // otherwise the one number the blinding exists to hide walks back in
    // through these rows (Codex, PR #39).
    // Sub-values a producer has not reported yet (a live book before its
    // first fill) are left out rather than rendered as "-", so a fresh
    // book reads "$0.00" instead of looking broken.
    pnl: blindResult
      ? null
      : [
          signedMoney(pnlTotal),
          isNum(book.cum_realized_usd) ? `realized ${signedMoney(book.cum_realized_usd)}` : null,
          isNum(book.unrealized_usd) ? `unrealized ${signedMoney(book.unrealized_usd)}` : null,
        ].filter(Boolean).join(" · "),
    equity: blindResult
      ? null
      : `${money(book.equity_usd)} · max DD ${typeof maxDd === "number" && Number.isFinite(maxDd) ? signedMoney(-maxDd) : "-"}`,
    next: book.next_decision_at
      ? `${book.next_decision_key || "?"} @ ${book.next_decision_at}`
      : "Not scheduled",
    note: notes.length > 0 ? notes.join("; ") : null,
  };
};

const renderBookStatus = (card, book, options) => {
  const view = bookViewModel(book, options);
  const set = (field, text) => {
    const el = card.querySelector(`[data-field="${field}"]`);
    if (el) el.textContent = text;
  };
  set("book-header", view.header);
  set("book-decision", view.decision);
  set("book-exposure", view.exposure);
  for (const field of ["pnl", "equity"]) {
    const rowEl = card.querySelector(`[data-field="book-${field}-row"]`);
    if (rowEl) rowEl.hidden = view[field] === null;
    set(`book-${field}`, view[field] || "");
  }
  set("book-next", view.next);
  const signalEl = card.querySelector('[data-field="book-signal"]');
  if (signalEl) {
    signalEl.textContent = view.signal;
    signalEl.classList.remove("tone-ok", "tone-warn", "tone-neutral");
    signalEl.classList.add(`tone-${view.signalTone}`);
  }
  const noteRowEl = card.querySelector('[data-field="book-note-row"]');
  const noteEl = card.querySelector('[data-field="book-note"]');
  if (noteRowEl && noteEl) {
    noteRowEl.hidden = view.note === null;
    noteEl.textContent = view.note || "";
  }
};

const isTargetUnhealthy = (target) => {
  // A service that has not been installed yet is not a service that went
  // down (bot-strategy#1123): it is configured ahead of its install.
  const serviceUnhealthy = Boolean(
    target.service_status &&
      target.service_status !== "active" &&
      target.service_status !== SERVICE_NOT_STARTED,
  );
  const accumulator = isAccumulatorStatus(target.status)
    ? target.status.accumulator
    : null;
  return serviceUnhealthy || Boolean(target.error) || (accumulator !== null && accumulator.healthy !== true)
    || (isBullHolderStatus(target.status) && isBullHolderDegraded(target.status.bull_holder))
    || isBookHalted(target.status)
    || isHedgeHolderHalted(target.status)
    || isHedgeHolderFeedBlind(target.status)
    || (isArcusVolStatus(target.status) && isArcusVolDegraded(target.status.arcus_vol))
    // A monitor whose feeds fail is down as a monitor: its rules are not
    // being evaluated. An ALERT is a market reading, shown on the card.
    || (isLLPMonitorStatus(target.status) && llpMonitorFeedErrors(target.status.llp_monitor).length > 0);
};

// ---- Lighter LLP monitor (bot-strategy#1179) ------------------------------
// The read-only hourly monitor of an LLP deposit hedged by a LIT perp short.
// Its document rides on status.llp_monitor (main.go decodeLLPMonitorPayload);
// the card shows the rule level, the position and the pool figures the rules
// are evaluated on. Nothing here is a trading result to optimise: the deposit
// is held for carry and the monitor only says when to exit.
const isLLPMonitorStatus = (data) => Boolean(data && data.llp_monitor);
const llpMonitorFeedErrors = (m) =>
  m && Array.isArray(m.errors) ? m.errors.filter((e) => typeof e === "string" && e) : [];
// a FAILED SNS publish means the owner was not told about a firing-set change (the monitor retries hourly)
const isLLPMonitorDegraded = (m) => Boolean(m && (m.level === "ALERT" || llpMonitorFeedErrors(m).length > 0
  || (typeof m.notify === "string" && m.notify.startsWith("FAILED"))));
// Fractions (returns, funding) as signed percents; the venue APY is already
// a percent.
const llpPct = (value, digits = 1) => {
  const n = holderNumber(value);
  return n === null ? "—" : `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n * 100).toFixed(digits)}%`;
};
const llpUsdShort = (value) => {
  const n = holderNumber(value);
  if (n === null) return "—";
  if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  return `$${Math.round(n).toLocaleString("en-US")}`;
};
const llpPrice = (value) => {
  const n = holderNumber(value);
  return n === null ? "—" : n.toFixed(4);
};
// The monitor's hourly P&L since entry (bot-strategy PR #1182):
// {fields: [t, total, llp, hedge, funding, staking], rows: [[unix_s, ...]]}.
// Columns are looked up by name, so a reordered or extended `fields` still
// reads right; a row whose time or total is not a number is dropped.
const llpPnlSeries = (history) => {
  if (!history || typeof history !== "object" || !Array.isArray(history.fields) || !Array.isArray(history.rows)) {
    return [];
  }
  const col = (name) => history.fields.indexOf(name);
  const [iT, iTotal, iLLP, iHedge, iFunding] = ["t", "total", "llp", "hedge", "funding"].map(col);
  if (iT < 0 || iTotal < 0) return [];
  const at = (row, i) => (i < 0 ? null : holderNumber(row[i]));
  return history.rows
    .filter((row) => Array.isArray(row))
    .map((row) => {
      const hedge = at(row, iHedge);
      const funding = at(row, iFunding);
      return {
        ts: at(row, iT),
        total: at(row, iTotal),
        llp: at(row, iLLP),
        // The hedge is meant to earn its funding; drawn together they
        // show what the short leg nets.
        hedgeFunding: hedge === null ? null : hedge + (funding === null ? 0 : funding),
      };
    })
    .filter((p) => p.ts !== null && p.total !== null)
    .sort((a, b) => a.ts - b.ts);
};
// Same geometry as renderEquityChart, one shared y-scale for every line:
// the total thick, the LLP and hedge + funding parts thin. Empty below
// two points, where there is no line to draw.
const llpPnlChartSvg = (series) => {
  if (!Array.isArray(series) || series.length < 2) return "";
  const keys = ["llp", "hedgeFunding", "total"];
  const values = [];
  series.forEach((p) => keys.forEach((k) => { if (p[k] !== null) values.push(p[k]); }));
  const min = Math.min(...values, 0);
  const max = Math.max(...values, 0);
  const height = 40;
  const width = 100;
  const range = max - min;
  const pad = range === 0 ? Math.max(Math.abs(max) * 0.02, 0.0001) : Math.max(range * 0.08, 0.0001);
  const minPad = min - pad;
  const paddedRange = max + pad - minPad || 1;
  const start = series[0].ts;
  const span = Math.max(1, series[series.length - 1].ts - start);
  const xPad = 2.5;
  const x = (ts) => (xPad + ((ts - start) / span) * (width - xPad * 2)).toFixed(2);
  const y = (v) => (height - ((v - minPad) / paddedRange) * height).toFixed(2);
  const line = (key, cls) => {
    const pts = series.filter((p) => p[key] !== null).map((p) => `${x(p.ts)},${y(p[key])}`);
    return pts.length < 2 ? "" : `<polyline class="${cls}" points="${pts.join(" ")}"></polyline>`;
  };
  const zero = `<line class="llp-pnl-zero" x1="0" x2="${width}" y1="${y(0)}" y2="${y(0)}"></line>`;
  return zero + line("llp", "llp-pnl-part llp-pnl-llp") + line("hedgeFunding", "llp-pnl-part llp-pnl-hedge") + line("total", "llp-pnl-total");
};
// Carry accrues in cents per day, which the card's one-decimal money
// rounding would show as a flat "+0.0" for the first weeks; these rows get
// two decimals, and a value that rounds to zero carries no sign.
const llpCents = (value) => {
  const n = holderNumber(value);
  if (n === null) return "—";
  const r = Math.round(n * 100) / 100;
  return r === 0 ? "0.00 USDC" : `${r > 0 ? "+" : "-"}${groupedFixed(Math.abs(r), 2)} USDC`;
};
// the sign the cent display shows: a value that rounds to 0.00 is painted neutral, not red/green
const llpCentsSigned = (value) => {
  const n = holderNumber(value);
  return n === null ? null : Math.round(n * 100) / 100;
};
const llpLevelTone = (level) => (level === "OK" ? "ok" : level === "ALERT" ? "warn" : "caution");
const llpMonitorViewModel = (m) => {
  const level = typeof m.level === "string" && m.level ? m.level.toUpperCase() : "?";
  const fired = Array.isArray(m.fired) ? m.fired.filter((f) => f && typeof f === "object") : [];
  const firedText = fired.length
    ? fired.map((f) => `${f.level || "?"} ${f.rule || "?"}: ${f.msg || ""}`.trim()).join(" · ")
    : null;
  const pool = m.llp && typeof m.llp === "object" ? m.llp : null;
  const pos = m.position && typeof m.position === "object" ? m.position : null;
  const lit = m.lit && typeof m.lit === "object" ? m.lit : {};
  const litPx = holderNumber(lit.price);

  // The deposit is the spec's figure; the monitor reports the NAV value and
  // the P&L against it, so the deposit is their difference until it is
  // published on its own.
  const value = pos ? holderNumber(pos.llp_value_usd) : null;
  const llpPnl = pos ? holderNumber(pos.llp_pnl_usd) : null;
  const deposit = pos && holderNumber(pos.llp_usdc_deposited) !== null
    ? holderNumber(pos.llp_usdc_deposited)
    : value !== null && llpPnl !== null ? value - llpPnl : null;
  const valueText = !pos
    ? "no position reported"
    : value === null
      ? "—"
      : `${holderMoney(value)}${deposit === null ? "" : ` of ${holderMoney(deposit)} deposited`}`;

  const short = pos ? holderNumber(pos.short_lit) : null;
  const staked = pos ? holderNumber(pos.staked_lit) : null;
  let hedge = "—";
  if (short !== null) {
    hedge = `${holderAmount(short)} LIT short`;
    if (staked !== null && staked > 0) {
      const drift = (short - staked) / staked;
      hedge += ` vs ${holderAmount(staked)} staked (${llpPct(drift, 0)})`;
    }
  }
  const liq = pos ? holderNumber(pos.liq_price) : null;
  let liqText = `${llpPrice(litPx)} / ${llpPrice(liq)}`;
  let liqTone = "neutral";
  if (liq !== null && litPx !== null && litPx > 0) {
    const distance = liq / litPx - 1;
    liqText += ` (${llpPct(distance, 0)} away)`;
    // R6 warns under +35 %; below +15 % a normal LIT day can reach it.
    liqTone = distance < 0.15 ? "warn" : distance < 0.35 ? "caution" : "ok";
  }
  const margin = pos
    ? `${holderSigned(pos.perp_upnl)} / ${holderMoney(pos.collateral)}`
    : "—";
  const hedgePnl = pos ? holderNumber(pos.hedge_pnl_usd) : null;
  // The monitor's own total (bot-strategy PR #1182) also counts funding
  // and staking rewards; an older monitor only has the LLP and hedge
  // estimates, so their sum stands in and the tooltip says what it lacks.
  const reportedTotal = pos ? holderNumber(pos.total_pnl_usd) : null;
  const totalPnl = reportedTotal !== null
    ? reportedTotal
    : llpPnl !== null && hedgePnl !== null ? llpPnl + hedgePnl : null;
  const totalTitle = reportedTotal !== null
    ? "LLP + hedge + funding received + staking rewards, as the monitor computes it. Entry fees and slippage are excluded."
    : "LLP P&L + hedge P&L only: this monitor does not report funding or staking rewards. Entry fees and slippage are excluded.";
  const fundingReceived = pos ? holderNumber(pos.funding_received) : null;
  const stakingUsd = pos ? holderNumber(pos.staking_reward_usd) : null;
  const stakingLit = pos ? holderNumber(pos.staking_reward_lit) : null;
  const stakedNow = pos ? holderNumber(pos.staked_lit_now) : null;
  const stakingTitle = stakingUsd === null
    ? null
    : `${stakingLit === null ? "?" : stakingLit.toLocaleString("en-US", { maximumFractionDigits: 6 })} LIT accrued` +
      `${stakedNow === null ? "" : ` (${holderAmount(stakedNow)} LIT staked now)`}, valued at the LIT price.`;

  // The package's own return (bot-strategy#1179, owner request 2026-10-22):
  // the monitor's total P&L over the time-weighted capital it ties up since
  // position.opened_at, annualised. An older monitor has none: the row hides
  // rather than derive a rate from the total here.
  const returnAnn = pos ? holderNumber(pos.return_ann) : null;
  const returnSince = pos ? holderNumber(pos.return_since_entry) : null;
  const days = pos ? holderNumber(pos.days_since_entry) : null;
  const capitalTwa = pos ? holderNumber(pos.capital_twa_usd) : null;
  const packageReturn = returnAnn === null
    ? null
    : {
        value: returnAnn,
        label: `${llpPct(returnAnn)}/yr` + (returnSince === null || days === null
          ? ""
          : ` (${llpPct(returnSince, 2)} over ${days < 10 ? days.toFixed(1) : String(Math.round(days))} d${capitalTwa === null ? "" : ` on ${llpUsdShort(capitalTwa)}`})`),
        title: "Total P&L since entry over the capital the package ties up (LLP deposit + LIT at cost + perp collateral + spot USDC, time-weighted over deposits), annualised. Over a few weeks this swings with every daily NAV point. Entry fees and slippage excluded.",
      };

  const funding = holderNumber(lit.funding_short_7d_ann);
  const hours = holderNumber(lit.funding_hours);
  const fundingText = funding === null
    ? "—"
    : `${llpPct(funding)}/yr${funding >= 0 ? " to the short" : " paid by the short"}${hours === null ? "" : ` (${hours} h)`}`;

  const returns = pool
    ? `${llpPct(pool.r30_ann)}/yr · ${llpPct(pool.r1d, 2)} · ${llpPct(pool.drawdown, 2)}`
    : "—";
  const tvlChange = m.tvl_change && typeof m.tvl_change === "object" ? m.tvl_change : null;
  const change = tvlChange ? holderNumber(tvlChange.value) : null;
  const apy = pool ? holderNumber(pool.apy_venue) : null;
  const tvl = pool
    ? `${llpUsdShort(pool.tvl)}${change === null ? "" : ` (${llpPct(change)} ${tvlChange.full_7d ? "7d" : "< 7d history"})`}` +
      ` · ${apy === null ? "—" : `${apy.toFixed(1)}%`}`
    : "—";
  const asof = pool && typeof pool.asof === "string" && pool.asof ? pool.asof.slice(0, 10) : "—";

  const errors = llpMonitorFeedErrors(m);
  const failing = m.fail_runs && typeof m.fail_runs === "object"
    ? Object.entries(m.fail_runs).filter(([, n]) => holderNumber(n) !== null && Number(n) > 0).map(([k, n]) => `${k} ×${n}`)
    : [];
  const errorsText = errors.length || failing.length
    ? [...errors, ...(failing.length ? [`failing runs: ${failing.join(", ")}`] : [])].join(" · ")
    : null;
  const notify = typeof m.notify === "string" && m.notify.startsWith("FAILED") ? m.notify : null;

  const weekly = Array.isArray(m.weekly)
    ? m.weekly.filter((w) => w && typeof w === "object").map((w) => {
        const wp = w.position && typeof w.position === "object" ? w.position : null;
        const wl = wp ? holderNumber(wp.llp_pnl_usd) : null;
        const wh = wp ? holderNumber(wp.hedge_pnl_usd) : null;
        return {
          week: typeof w.week === "string" ? w.week : "?",
          tavShare: holderNumber(w.share_price),
          tvl: llpUsdShort(w.tvl),
          lit: llpPrice(w.lit),
          funding: llpPct(w.funding_short_7d_ann),
          llpPnl: wl,
          hedgePnl: wh,
        };
      })
    : [];

  return {
    level: { label: level, tone: llpLevelTone(level) },
    fired: firedText,
    value: valueText,
    llpPnl,
    hedge,
    liq: { label: liqText, tone: liqTone },
    margin,
    hedgePnl,
    totalPnl,
    totalTitle,
    packageReturn,
    fundingReceived,
    staking: stakingUsd === null ? null : { value: stakingUsd, title: stakingTitle },
    pnlSeries: llpPnlSeries(m.pnl_history),
    funding: { label: fundingText, value: funding },
    returns,
    tvl,
    asof,
    errors: errorsText,
    notify,
    weekly,
  };
};
const llpWeeklyHtml = (rows) => {
  if (!rows.length) return "";
  const signed = (n) =>
    n === null ? "—" : `<span class="${n > 0 ? "positive" : n < 0 ? "negative" : ""}">${escapeHtml(holderSigned(n))}</span>`;
  const body = rows
    .map((r) => `<tr><td>${escapeHtml(r.week)}</td><td>${r.tavShare === null ? "—" : escapeHtml(r.tavShare.toFixed(6))}</td>` +
      `<td>${escapeHtml(r.tvl)}</td><td>${escapeHtml(r.lit)}</td><td>${escapeHtml(r.funding)}</td>` +
      `<td>${signed(r.llpPnl)}</td><td>${signed(r.hedgePnl)}</td></tr>`)
    .join("");
  return `<div class="llp-weekly-title">Weekly (first reading of each ISO week)</div>
    <div class="llp-weekly-scroll"><table class="llp-weekly-table">
      <thead><tr><th>Week</th><th title="TAV / shares: about 3 % below the venue NAV, comparable only with itself.">TAV/share</th><th>TVL</th><th>LIT</th><th title="LIT funding to the short, 7 days, annualised">Funding 7d</th><th>LLP P&amp;L</th><th>Hedge P&amp;L</th></tr></thead>
      <tbody>${body}</tbody>
    </table></div>`;
};
const renderLLPMonitorStatus = (card, m) => {
  const view = llpMonitorViewModel(m);
  const setTone = (el, tone) => {
    el.classList.remove("tone-ok", "tone-warn", "tone-caution", "tone-neutral");
    el.classList.add(`tone-${tone}`);
  };
  const set = (name, text) => {
    const el = card.querySelector(`[data-field="${name}"]`);
    if (el) el.textContent = text;
    return el;
  };
  const setOptional = (name, text) => {
    const rowEl = card.querySelector(`[data-field="${name}-row"]`);
    if (rowEl) rowEl.hidden = text === null;
    set(name, text === null ? "" : text);
  };
  const levelEl = set("llp-level", view.level.label);
  if (levelEl) setTone(levelEl, view.level.tone);
  setOptional("llp-fired", view.fired);
  const firedEl = card.querySelector('[data-field="llp-fired"]');
  if (firedEl && view.fired !== null) setTone(firedEl, view.level.tone);
  set("llp-value", view.value);
  const pnlEl = set("llp-pnl", view.llpPnl === null ? "—" : holderSigned(view.llpPnl));
  if (pnlEl) applySignedClass(pnlEl, view.llpPnl);
  set("llp-hedge", view.hedge);
  const liqEl = set("llp-liq", view.liq.label);
  if (liqEl) setTone(liqEl, view.liq.tone);
  set("llp-margin", view.margin);
  const hedgePnlEl = set("llp-hedge-pnl", view.hedgePnl === null ? "—" : holderSigned(view.hedgePnl));
  if (hedgePnlEl) applySignedClass(hedgePnlEl, view.hedgePnl);
  const totalEl = set("llp-total-pnl", view.totalPnl === null ? "—" : holderSigned(view.totalPnl));
  if (totalEl) applySignedClass(totalEl, view.totalPnl);
  const totalRowEl = card.querySelector('[data-field="llp-total-pnl-row"]');
  if (totalRowEl) totalRowEl.title = view.totalTitle;
  setOptional("llp-return", view.packageReturn === null ? null : view.packageReturn.label);
  const returnEl = card.querySelector('[data-field="llp-return"]');
  if (returnEl) applySignedClass(returnEl, view.packageReturn === null ? null : view.packageReturn.value);
  const returnRowEl = card.querySelector('[data-field="llp-return-row"]');
  if (returnRowEl) returnRowEl.title = view.packageReturn === null ? "" : view.packageReturn.title;
  setOptional("llp-funding-received", view.fundingReceived === null ? null : llpCents(view.fundingReceived));
  const fundingReceivedEl = card.querySelector('[data-field="llp-funding-received"]');
  if (fundingReceivedEl) applySignedClass(fundingReceivedEl, llpCentsSigned(view.fundingReceived));
  setOptional("llp-staking", view.staking === null ? null : llpCents(view.staking.value));
  const stakingEl = card.querySelector('[data-field="llp-staking"]');
  if (stakingEl) applySignedClass(stakingEl, view.staking === null ? null : llpCentsSigned(view.staking.value));
  const stakingRowEl = card.querySelector('[data-field="llp-staking-row"]');
  if (stakingRowEl) stakingRowEl.title = view.staking === null ? "" : view.staking.title;
  const chartWrapEl = card.querySelector('[data-field="llp-pnl-chart-wrap"]');
  const chartEl = card.querySelector('[data-field="llp-pnl-chart"]');
  const chartSvg = llpPnlChartSvg(view.pnlSeries);
  if (chartWrapEl) chartWrapEl.hidden = chartSvg === "";
  if (chartEl) chartEl.innerHTML = chartSvg;
  const fundingEl = set("llp-funding", view.funding.label);
  if (fundingEl) applySignedClass(fundingEl, view.funding.value);
  set("llp-returns", view.returns);
  set("llp-tvl", view.tvl);
  set("llp-asof", view.asof);
  setOptional("llp-errors", view.errors);
  setOptional("llp-notify", view.notify);
  const weeklyEl = card.querySelector('[data-field="llp-weekly"]');
  if (weeklyEl) {
    weeklyEl.hidden = view.weekly.length === 0;
    weeklyEl.innerHTML = llpWeeklyHtml(view.weekly);
  }
};

// ---- Arcus presence runtime (bot-strategy#1093) ----------------------------
const isArcusVolStatus = (data) => Boolean(data && data.arcus_vol);
const isArcusVolHalted = (data) =>
  Boolean(data && data.arcus_vol && typeof data.arcus_vol.halt === "string" && data.arcus_vol.halt);
// Halted, stale or unreadable: the runtime is not quoting and will not
// resume on its own (a daily stop clears at 00:00 UTC, the others never).
const isArcusVolDegraded = (a) =>
  Boolean(a && (a.state === "halted" || a.state === "stale" || a.state === "unavailable"));
// Under 7 days or expired is operator trouble: the runtime cannot renew
// the key and every order would start failing while the process ran on.
const isArcusVolKeyRed = (a) =>
  Boolean(a && a.api_key && (a.api_key.expired === true || (optNumber(a.api_key.days_left) !== null && Number(a.api_key.days_left) <= 7)));
const arcusVolHaltLabel = (a) => {
  const halt = a && typeof a.halt === "string" ? a.halt : "";
  if (halt === "daily_stop") return "daily stop";
  if (halt === "kill_switch") return "kill switch";
  if (halt.startsWith("sticky")) return `sticky halt (${halt.replace(/^sticky:\s*/, "")})`;
  return halt ? `halt (${halt})` : "halt";
};
// parseNumber reads null/"" as 0; an optional figure that is absent must
// stay absent, not become a zero that reads as a measurement.
const optNumber = (value) =>
  value === null || value === undefined || value === "" ? null : parseNumber(value);
const arcusMoney = (value) => {
  const n = optNumber(value);
  if (n === null) return "—";
  return `${n < 0 ? "−" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const arcusUsd0 = (value) => {
  const n = optNumber(value);
  return n === null ? "—" : `$${Math.round(n).toLocaleString("en-US")}`;
};
const arcusBps = (value) => {
  const n = optNumber(value);
  return n === null ? "?" : `${n.toFixed(1)} bp`;
};
const arcusQuoteText = (q) => {
  if (!q || optNumber(q.px) === null) return "—";
  const px = optNumber(q.px);
  const dist = q.dist_touch_bps == null ? "" : ` (${arcusBps(q.dist_touch_bps)})`;
  return `${px.toLocaleString("en-US", { maximumFractionDigits: 2 })}${dist} × ${arcusUsd0(q.notional_usd)}`;
};
const arcusVolViewModel = (a, status = "active") => {
  const plan = typeof a.plan === "string" ? a.plan : "";
  const reason = typeof a.plan_reason === "string" && a.plan_reason ? a.plan_reason : "";
  let state;
  if (a.state === "unavailable") state = { label: "UNAVAILABLE", tone: "warn" };
  else if (a.state === "stale" || status === "stale") state = { label: "STALE", tone: "warn" };
  else if (a.state === "halted") state = { label: `HALTED (${arcusVolHaltLabel(a)})`, tone: "warn" };
  else if (a.state === "quoting") {
    const both = Boolean(a.quotes && a.quotes.bid && a.quotes.ask);
    state = both ? { label: "QUOTING", tone: "ok" } : { label: "QUOTING (placing)", tone: "neutral" };
  } else if (plan.startsWith("flatten")) state = { label: `FLATTENING (${reason || "?"})`, tone: "warn" };
  else state = { label: `PULLED (${reason || plan || "?"})`, tone: "neutral" };
  const offset = a.quote_offset_bps != null ? ` · rests ${arcusBps(a.quote_offset_bps)} behind ±${arcusBps(a.repeg_band_bps)}` : "";
  const market = `${a.market || "?"} · ${a.mode === "dry_run" ? "paper" : "live"}${offset}`;
  const quotes = `${arcusQuoteText(a.quotes && a.quotes.bid)} / ${arcusQuoteText(a.quotes && a.quotes.ask)}`;
  const book = a.book && Number.isFinite(parseNumber(a.book.bid)) && Number.isFinite(parseNumber(a.book.ask))
    ? `${parseNumber(a.book.bid).toLocaleString("en-US", { maximumFractionDigits: 2 })} / ${parseNumber(a.book.ask).toLocaleString("en-US", { maximumFractionDigits: 2 })}`
    : "—";
  const invQty = optNumber(a.inventory && a.inventory.qty);
  const inventory = invQty === null ? "—" : invQty === 0 ? "flat" : `${invQty.toLocaleString("en-US", { maximumFractionDigits: 5 })} (${arcusMoney(a.inventory.usd)})`;
  const pnl = a.pnl || {};
  const stopText = (left, limit) =>
    optNumber(left) === null || optNumber(limit) === null ? "" : ` · ${arcusMoney(left)} left of ${arcusMoney(limit)} stop`;
  const pnlToday = { label: `${arcusMoney(pnl.daily_net)}${stopText(pnl.remaining_daily_usd, pnl.daily_stop_usd)}`, value: optNumber(pnl.daily_net) };
  const pnlCum = { label: `${arcusMoney(pnl.cum_net)}${stopText(pnl.remaining_cum_usd, pnl.cum_stop_usd)}`, value: optNumber(pnl.cum_net) };
  const vol = a.volume || {};
  const share = optNumber(vol.maker_share);
  const fills = optNumber(vol.fills);
  const volume = a.volume
    ? `${arcusUsd0(vol.day)} today · ${fills === null ? "—" : fills} fills lifetime${share === null ? "" : ` · ${Math.round(share * 100)}% maker`}`
    : "—";
  const p = a.presence || null;
  let presence = "—";
  if (p && optNumber(p.samples) !== null && Number(p.samples) > 0) {
    const frac = optNumber(p.quoting_fraction);
    const covered = Number(p.covered_secs) || 0;
    const span = covered < 3600 ? `${Math.max(1, Math.round(covered / 60))}m` : `${(covered / 3600).toFixed(1)}h`;
    presence = `${frac === null ? "—" : `${Math.round(frac * 100)}%`} quoting over ${span} · ${Number(p.requotes) || 0} re-pegs`;
  }
  let key = null;
  if (a.api_key && optNumber(a.api_key.days_left) !== null) {
    const days = optNumber(a.api_key.days_left);
    const until = typeof a.api_key.valid_until === "string" ? a.api_key.valid_until.slice(0, 10) : "?";
    // tone-warn is the card's red: ≤ 7 d or expired, where orders are
    // about to start failing. The 8–30 d window is amber (tone-caution):
    // time to rotate, nothing broken yet.
    key = {
      label: a.api_key.expired ? `EXPIRED ${until}` : `${Math.floor(days)} d left (${until})`,
      tone: isArcusVolKeyRed(a) ? "warn" : a.api_key.warn ? "caution" : "ok",
      show: true,
    };
  }
  return { state, market, quotes, book, inventory, pnlToday, pnlCum, volume, presence, key, halt: isArcusVolHalted({ arcus_vol: a }) ? String(a.halt) : null };
};
const renderArcusVolStatus = (card, a, status) => {
  const view = arcusVolViewModel(a, status);
  const setTone = (el, tone) => {
    el.classList.remove("tone-ok", "tone-warn", "tone-caution", "tone-neutral");
    el.classList.add(`tone-${tone}`);
  };
  const set = (name, text) => {
    const el = card.querySelector(`[data-field="${name}"]`);
    if (el) el.textContent = text;
    return el;
  };
  const stateEl = set("arcus-state", view.state.label);
  if (stateEl) setTone(stateEl, view.state.tone);
  set("arcus-market", view.market);
  set("arcus-quotes", view.quotes);
  set("arcus-book", view.book);
  set("arcus-inventory", view.inventory);
  const todayEl = set("arcus-pnl-today", view.pnlToday.label);
  if (todayEl) applySignedClass(todayEl, view.pnlToday.value);
  const cumEl = set("arcus-pnl-cum", view.pnlCum.label);
  if (cumEl) applySignedClass(cumEl, view.pnlCum.value);
  set("arcus-volume", view.volume);
  set("arcus-presence", view.presence);
  const keyRowEl = card.querySelector('[data-field="arcus-key-row"]');
  const keyEl = card.querySelector('[data-field="arcus-key"]');
  if (keyRowEl && keyEl) {
    keyRowEl.hidden = view.key === null;
    keyEl.textContent = view.key === null ? "" : view.key.label;
    if (view.key !== null) setTone(keyEl, view.key.tone);
  }
  const haltRowEl = card.querySelector('[data-field="arcus-halt-row"]');
  const haltEl = card.querySelector('[data-field="arcus-halt"]');
  if (haltRowEl && haltEl) {
    haltRowEl.hidden = view.halt === null;
    haltEl.textContent = view.halt === null ? "" : view.halt;
  }
};

// ---- Consolidated Arcus panel (bot-strategy#1093) -------------------------
// One panel for every Arcus volume-bot target of a bucket: totals, per-wallet
// subtotals and a row per market. Each row expands to that market's full
// card, which keeps rendering exactly as before (and keeps feeding the fleet
// summary and the bucket aggregate per instance).
const isArcusVolTarget = (target) => Boolean(target && isArcusVolStatus(target.status));

// Epoch ms of the status file, from the generic header the backend fills
// from the runtime's ts_ms; null when unknown.
const arcusStatusMs = (status) => {
  if (status && Number.isFinite(status.ts) && status.ts > 0) return status.ts * 1000;
  const parsed = status && status.updated_at ? Date.parse(status.updated_at) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const arcusUtcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// The backend reads each status every poll and calls it stale at read time;
// this check runs later, on the browser clock, against a snapshot that can
// already be up to one backend poll plus one browser poll old. Without that
// allowance a 20 s stale_after against a 20 s poll flips every healthy row
// to STALE once per cycle (2026-10-11).
const arcusFreshLimitSecs = (target, pollSecs) => {
  const limit = Number.isFinite(target.stale_after_secs) && target.stale_after_secs > 0 ? target.stale_after_secs : 180;
  const poll = Number.isFinite(pollSecs) && pollSecs > 0 ? pollSecs : 20;
  return limit + poll + POLL_MS / 1000;
};

const arcusPanelRow = (target, key, nowMs = Date.now(), pollSecs = 20) => {
  const a = target.status.arcus_vol;
  const status = target.service_status || "unknown";
  const view = arcusVolViewModel(a, status);
  const measured = a.measurements_available !== false;
  const pnl = (measured && a.pnl) || {};
  const vol = (measured && a.volume) || {};
  const q = (measured && a.quotes) || {};
  const statusMs = arcusStatusMs(target.status);
  const ageSecs = statusMs === null ? null : (nowMs - statusMs) / 1000;
  const limit = arcusFreshLimitSecs(target, pollSecs);
  // Today's figures count only from a fresh status written on today's UTC
  // date: a paused or dead runtime leaves its last day's numbers frozen in
  // the file (bot-strategy#1093, weekend-paused HOOD/SLV on 2026-10-11).
  const today = statusMs !== null && arcusUtcDay(statusMs) === arcusUtcDay(nowMs);
  const fresh = ageSecs !== null && ageSecs >= -60 && ageSecs <= limit;
  const stale = a.state === "stale" || a.state === "unavailable" || status === "stale" || !fresh || !today;
  const todayOf = (v) => (stale ? null : optNumber(v));
  const halted = !stale && a.state === "halted";
  const quoting = !stale && !halted && a.state === "quoting";
  const samples = a.presence ? optNumber(a.presence.samples) : null;
  return {
    key,
    market: a.market || target.name || "?",
    wallet: typeof a.wallet_label === "string" && a.wallet_label ? a.wallet_label : "—",
    // A frontend-detected stale/not-today status must not keep showing the
    // runtime's last state (e.g. a tone-ok QUOTING) next to blanked figures.
    // Staleness takes precedence over every runtime state, as in the backend.
    // A failed read keeps its own UNAVAILABLE label.
    state: stale && a.state !== "unavailable" ? { label: "STALE", tone: "warn" } : view.state,
    stale,
    halted,
    quoting,
    session: a.session === "in" ? "session" : a.session === "off" ? "off-hours" : "—",
    offsetBps: measured ? optNumber(a.quote_offset_bps) : null,
    bidBps: q.bid ? optNumber(q.bid.dist_touch_bps) : null,
    askBps: q.ask ? optNumber(q.ask.dist_touch_bps) : null,
    inventoryUsd: measured && a.inventory ? optNumber(a.inventory.usd) : null,
    dayVol: todayOf(vol.day),
    fills: optNumber(vol.fills),
    makerShare: optNumber(vol.maker_share),
    dayNet: todayOf(pnl.daily_net),
    cumNet: optNumber(pnl.cum_net),
    cumStop: optNumber(pnl.cum_stop_usd),
    remainingCum: optNumber(pnl.remaining_cum_usd),
    remainingDaily: todayOf(pnl.remaining_daily_usd),
    stopsToday: todayOf(a.position_stops_today),
    stopBps: optNumber(a.position_stop_bps),
    presence: samples !== null && samples > 0 ? optNumber(a.presence.quoting_fraction) : null,
  };
};

// A sum stays null until some row supplies a value: "—", never a fake $0.
const arcusAddKnown = (sum, value) => (value === null ? sum : (sum === null ? 0 : sum) + value);
const arcusAddTotals = (acc, row) => {
  acc.count += 1;
  acc.dayVol = arcusAddKnown(acc.dayVol, row.dayVol);
  acc.dayNet = arcusAddKnown(acc.dayNet, row.dayNet);
  acc.cumNet = arcusAddKnown(acc.cumNet, row.cumNet);
  if (row.stale && row.cumNet !== null) acc.cumLastKnown += 1;
  return acc;
};
const arcusEmptyTotals = () => ({ count: 0, dayVol: null, dayNet: null, cumNet: null, cumLastKnown: 0 });

// Pure: the panel's numbers from `[{ target, key }]`. Unmeasured figures
// are skipped, never counted as zero; stale or not-today rows add nothing
// to today's figures, and their cumulative is the last known value.
const arcusPanelModel = (items, nowMs = Date.now(), pollSecs = 20) => {
  const rows = items.map(({ target, key }) => arcusPanelRow(target, key, nowMs, pollSecs));
  rows.sort((a, b) => a.wallet.localeCompare(b.wallet) || a.market.localeCompare(b.market));
  const totals = { ...arcusEmptyTotals(), quoting: 0, pulled: 0, halted: 0, stale: 0, stopsToday: null };
  const wallets = new Map();
  rows.forEach((row) => {
    arcusAddTotals(totals, row);
    if (row.stale) totals.stale += 1;
    else if (row.halted) totals.halted += 1;
    else if (row.quoting) totals.quoting += 1;
    else totals.pulled += 1;
    totals.stopsToday = arcusAddKnown(totals.stopsToday, row.stopsToday);
    if (!wallets.has(row.wallet)) wallets.set(row.wallet, { wallet: row.wallet, ...arcusEmptyTotals() });
    arcusAddTotals(wallets.get(row.wallet), row);
  });
  return { rows, totals, wallets: Array.from(wallets.values()) };
};

const arcusSignedClass = (n) => (n === null || n === 0 ? "" : n > 0 ? "positive" : "negative");
const arcusPct = (n) => (n === null ? "—" : `${Math.round(n * 100)}%`);
const arcusDist = (n) => (n === null ? "—" : n.toFixed(1));

// Pure: HTML for the panel body. `expanded` holds the row keys whose card
// is open.
const arcusPanelHtml = (model, expanded = new Set()) => {
  const t = model.totals;
  const money = (n) => escapeHtml(arcusMoney(n));
  const labelled = model.wallets.some((w) => w.wallet !== "—");
  const lastKnown = (n) => (n ? ` <span class="arcus-muted">(incl. ${n} last known)</span>` : "");
  const walletLine = labelled
    ? `<div class="arcus-panel-wallets">${model.wallets.map((w) =>
      `<span class="arcus-panel-wallet"><b>${escapeHtml(w.wallet)}</b> ${w.count} · ${escapeHtml(arcusUsd0(w.dayVol))} today · <span class="${arcusSignedClass(w.dayNet)}">${money(w.dayNet)}</span> today · <span class="${arcusSignedClass(w.cumNet)}">${money(w.cumNet)}</span> cum${lastKnown(w.cumLastKnown)}</span>`).join("")}</div>`
    : "";
  const counts = [
    `${t.quoting} quoting`,
    t.pulled ? `${t.pulled} pulled` : "",
    t.halted ? `<span class="tone-warn">${t.halted} halted</span>` : "",
    t.stale ? `<span class="tone-warn">${t.stale} stale/paused</span>` : "",
  ].filter(Boolean).join(" · ");
  const rows = model.rows.map((r) => {
    const rowTone = r.stale || r.halted ? " arcus-row-warn" : "";
    const open = expanded.has(r.key);
    const key = escapeHtml(r.key);
    const cumNote = r.stale && r.cumNet !== null ? `<div class="arcus-muted">last known</div>` : "";
    const cum = r.cumStop === null
      ? `${money(r.cumNet)}${cumNote}`
      : `${money(r.cumNet)}<div class="arcus-muted">${money(r.remainingCum)} left of ${money(r.cumStop)}${r.stale ? " · last known" : ""}</div>`;
    const stopsCount = r.stale ? "—" : r.stopsToday === null ? 0 : r.stopsToday;
    const stops = r.stopBps === null ? "off" : `${stopsCount} @${arcusDist(r.stopBps)} bp`;
    return `<tr class="arcus-row${rowTone}" data-arcus-row="${key}">
      <td><button type="button" class="arcus-row-toggle" data-arcus-key="${key}" aria-expanded="${open}" title="Show / hide this market's card">${open ? "▾" : "▸"}</button> <b>${escapeHtml(r.market)}</b><div class="arcus-muted">${escapeHtml(r.wallet)}</div></td>
      <td class="tone-${escapeHtml(r.state.tone)}">${escapeHtml(r.state.label)}</td>
      <td>${escapeHtml(r.session)}<div class="arcus-muted">${r.offsetBps === null ? "—" : `${arcusDist(r.offsetBps)} bp`}</div></td>
      <td>${arcusDist(r.bidBps)} / ${arcusDist(r.askBps)}</td>
      <td>${money(r.inventoryUsd)}</td>
      <td>${escapeHtml(arcusUsd0(r.dayVol))}<div class="arcus-muted">${r.fills === null ? "—" : r.fills} fills${r.makerShare === null ? "" : ` · ${arcusPct(r.makerShare)} maker`}</div></td>
      <td class="${arcusSignedClass(r.dayNet)}">${money(r.dayNet)}<div class="arcus-muted">${r.remainingDaily === null ? "" : `${money(r.remainingDaily)} left`}</div></td>
      <td class="${arcusSignedClass(r.cumNet)}">${cum}</td>
      <td>${escapeHtml(stops)}</td>
      <td>${arcusPct(r.presence)}</td>
    </tr>`;
  }).join("");
  return `
    <header class="arcus-panel-header">
      <h3>Arcus volume bots <span class="arcus-muted">${t.count} ${t.count === 1 ? "market" : "markets"}</span></h3>
      <div class="arcus-panel-totals">
        <span>Today ${escapeHtml(arcusUsd0(t.dayVol))} · <span class="${arcusSignedClass(t.dayNet)}">${money(t.dayNet)}</span></span>
        <span>Cumulative <span class="${arcusSignedClass(t.cumNet)}">${money(t.cumNet)}</span>${lastKnown(t.cumLastKnown)}</span>
        <span>${counts}</span>
        <span>Position stops today ${t.stopsToday === null ? "—" : t.stopsToday}</span>
      </div>
      ${walletLine}
    </header>
    <div class="arcus-panel-scroll">
      <table class="arcus-panel-table">
        <thead><tr><th>Market</th><th>State</th><th>Session · offset</th><th title="Distance of the resting bid / ask from the touch">Bid / ask bp</th><th>Inventory</th><th title="Volume today; fills and maker share are lifetime">Volume today</th><th title="Net of fees; room left before the daily stop">PnL today</th><th title="Room left before the cumulative stop">PnL cumulative</th><th title="Position stops fired today @ threshold">Stops</th><th title="Share of the last 24 h quoting both sides (dashboard sampling)">Presence 24h</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
};

const getOrCreateArcusPanel = (group) => {
  if (group.arcusPanel) return group.arcusPanel;
  const el = document.createElement("section");
  el.className = "arcus-panel";
  el.setAttribute("aria-label", "Arcus volume bots");
  el.innerHTML = '<div data-field="arcus-panel-body"></div><div class="arcus-panel-details" data-field="arcus-panel-details"></div>';
  const panel = {
    el,
    body: el.querySelector('[data-field="arcus-panel-body"]'),
    details: el.querySelector('[data-field="arcus-panel-details"]'),
    expanded: new Set(),
    cards: new Map(),
  };
  el.addEventListener("click", (event) => {
    const toggle = event.target && event.target.closest ? event.target.closest("button[data-arcus-key]") : null;
    if (!toggle) return;
    const key = toggle.getAttribute("data-arcus-key");
    const open = !panel.expanded.has(key);
    if (open) panel.expanded.add(key);
    else panel.expanded.delete(key);
    const card = panel.cards.get(key);
    if (card) card.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = open ? "▾" : "▸";
  });
  group.arcusPanel = panel;
  return panel;
};

const renderArcusPanel = (panel, items, pollSecs) => {
  const model = arcusPanelModel(items, Date.now(), pollSecs);
  const live = new Set(items.map((item) => item.key));
  for (const key of Array.from(panel.expanded)) {
    if (!live.has(key)) panel.expanded.delete(key);
  }
  panel.cards = new Map(items.map(({ key, card }) => [key, card]));
  panel.body.innerHTML = arcusPanelHtml(model, panel.expanded);
  // Cards follow the table order; only expanded ones are visible.
  const order = model.rows.map((row) => panel.cards.get(row.key)).filter(Boolean);
  order.forEach((card) => {
    card.hidden = !panel.expanded.has(card.dataset.key);
  });
  reconcileOrderInGrid(panel.details, order);
};

const formatHype = (value) => {
  const number = parseNumber(value);
  if (number === null) return "-";
  return `${number.toLocaleString("en-US", { maximumFractionDigits: AMOUNT_DIGITS })} HYPE`;
};

const formatDateWithAge = (value, nowMs = Date.now()) => {
  if (!value) return "Never";
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "-";
  return `${new Date(timestamp).toLocaleString()} · ${formatAge(nowMs - timestamp)} ago`;
};

// `operations` is the bot's identifier-free MetricsSnapshot projection
// (bot-strategy#908), a sibling of `accumulator` in the status document
// and present only once the bot has completed at least one
// `--dry-run-cycle` — the lightweight read-only `hype-status` observer
// never attaches it. `spent_usdc` is the durable ledger's cumulative
// authoritative USDC actually debited to acquire HYPE (fills only), so
// unrealized PnL is simply the current mark value of held HYPE minus that
// figure. `operations` may be null/undefined; the PnL row stays hidden
// in that case rather than rendering a misleading "$0.00".
const accumulatorViewModel = (accumulator, nowMs = Date.now(), operations = null) => {
  const spentUsdc = operations ? parseNumber(operations.spent_usdc) : null;
  const hypeBalance = parseNumber(accumulator.hype_balance);
  const hypePriceUsdc = parseNumber(accumulator.hype_price_usdc);
  // Staking yield is carry, not price β: it is HYPE the bot earned, not
  // HYPE it bought, so it gets its own row and is taken out of the
  // mark-to-market of what was purchased (bot-strategy#956 / #847).
  const stakingRewardsHype = parseNumber(accumulator.staking_rewards_hype);
  // HYPE the owner sent to the designated parent to stake (#847 option
  // (a)) has left the execution account but is still bought exposure:
  // leaving it out would book every staking transfer as a loss.
  const rawCustodianHype = parseNumber(accumulator.hype_transferred_to_custodian);
  const custodianHype = rawCustodianHype !== null && rawCustodianHype >= 0 ? rawCustodianHype : null;
  const purchasedHype = hypeBalance === null
    ? null
    : hypeBalance
      + (custodianHype === null ? 0 : custodianHype)
      - (stakingRewardsHype === null ? 0 : stakingRewardsHype);
  const unrealizedPnlUsdc = spentUsdc !== null && purchasedHype !== null && hypePriceUsdc !== null
    ? purchasedHype * hypePriceUsdc - spentUsdc
    : null;
  const stakingRewardsUsdc = stakingRewardsHype !== null && hypePriceUsdc !== null
    ? stakingRewardsHype * hypePriceUsdc
    : null;
  return {
    custodianHype,
    custodian: custodianHype === null || custodianHype === 0 ? null : formatHype(custodianHype),
    stakingRewardsHype,
    stakingRewards: stakingRewardsHype === null
      ? null
      : `${formatHype(stakingRewardsHype)}${stakingRewardsUsdc === null ? "" : ` (${formatUsdc(stakingRewardsUsdc)})`}`,
    total: formatUsdc(parseNumber(accumulator.total_equity_usdc)),
    usdc: formatUsdc(parseNumber(accumulator.usdc_balance)),
    hype: formatHype(accumulator.hype_balance),
    mark: formatUsdc(hypePriceUsdc),
    lastTrade: formatDateWithAge(accumulator.last_trade_at, nowMs),
    cadence: accumulator.trade_cadence || "-",
    observed: formatDateWithAge(accumulator.balance_observed_at, nowMs),
    unrealizedPnlUsdc,
    unrealizedPnl: unrealizedPnlUsdc === null ? null : formatPnl(unrealizedPnlUsdc),
  };
};

// Price per unit is read against a mark of the same size, so it keeps
// the card's money precision rather than the 4 decimals a cost-per-point
// needs.
const formatUnitPrice = (value) =>
  Number.isFinite(value) ? `${groupedFixed(Number(value), MONEY_DIGITS)} USDC` : "-";

const renderAccumulatorDCA = (card, data) => {
  const panel = card.querySelector('[data-field="accumulator-dca"]');
  if (!panel) return;
  const dca = data && data.accumulator_dca ? data.accumulator_dca : null;
  const set = (field, text, signed) => {
    const el = card.querySelector(`[data-field="${field}"]`);
    if (!el) return;
    el.textContent = text;
    if (signed !== undefined) applySignedClass(el, signed);
  };
  const basis = dca && Number.isFinite(dca.cost_basis_usd) ? Number(dca.cost_basis_usd) : null;
  const edge = dca && Number.isFinite(dca.edge_bps) ? Number(dca.edge_bps) : null;
  set("accumulator-basis", formatUnitPrice(basis));
  set("accumulator-dca-price", dca ? formatUnitPrice(dca.dca_price_usd) : "-");
  set(
    "accumulator-edge",
    edge === null ? "-" : `${edge > 0 ? "+" : ""}${edge.toFixed(0)} bps`,
    edge,
  );
  const labelEl = card.querySelector('[data-field="accumulator-dca-label"]');
  if (labelEl) {
    labelEl.textContent = dca && Number.isFinite(dca.days)
      ? `Naive DCA (${dca.days}d from ${dca.window_start})`
      : "Naive DCA";
    if (dca && dca.symbol) {
      labelEl.title =
        `Priced from ${dca.symbol} ${dca.market} daily closes. The current day's candle is still open, so it is not counted — ` +
        `a fill the bot made today is therefore in its cost basis while today is not yet in the schedule it is compared against. ` +
        `The two align at the next UTC rollover; the residual is at most one day's weight in a ${dca.days}-day window.`;
    }
  }
  // Execution edge: same dollars, same hour (fills_address configured).
  // Hidden entirely when not configured; a configured-but-failed read
  // shows its reason instead of a number.
  const execRow = card.querySelector('[data-field="accumulator-exec-row"]');
  const exec = dca && dca.execution ? dca.execution : null;
  const execErr = dca && typeof dca.execution_error === "string" ? dca.execution_error : "";
  if (execRow) execRow.hidden = !exec && execErr === "";
  const execEdge = exec && Number.isFinite(exec.edge_bps) ? Number(exec.edge_bps) : null;
  set(
    "accumulator-exec-edge",
    execEdge !== null
      ? `${execEdge > 0 ? "+" : ""}${execEdge.toFixed(0)} bps`
      : execErr || "-",
    execEdge,
  );
  const execLabel = card.querySelector('[data-field="accumulator-exec-label"]');
  if (execLabel) {
    const since = exec && Number.isFinite(exec.since_ms) && exec.since_ms > 0
      ? new Date(exec.since_ms).toISOString().slice(0, 10)
      : null;
    execLabel.textContent = exec && Number.isFinite(exec.fills)
      ? `Execution edge (${exec.fills} fills${since ? ` since ${since}` : ""})`
      : "Execution edge";
  }
  const noteEl = card.querySelector('[data-field="accumulator-dca-note"]');
  if (noteEl) {
    const note = !dca
      ? (data && data.accumulator_dca_error) || "DCA benchmark unavailable"
      : basis === null
        ? "No cost basis yet — it comes from the purchase journal's authoritative spend."
        : "";
    noteEl.textContent = note;
    noteEl.hidden = note === "";
  }
};

const renderAccumulatorStatus = (card, accumulator, operations, data = null) => {
  const view = accumulatorViewModel(accumulator, Date.now(), operations);
  const fields = {
    "accumulator-total": view.total,
    "accumulator-usdc": view.usdc,
    "accumulator-hype": view.hype,
    "accumulator-mark": view.mark,
    "accumulator-last-trade": view.lastTrade,
    "accumulator-cadence": view.cadence,
    "accumulator-observed": view.observed,
  };
  Object.entries(fields).forEach(([field, value]) => {
    const element = card.querySelector(`[data-field="${field}"]`);
    if (element) element.textContent = value;
  });
  const custodianRowEl = card.querySelector('[data-field="accumulator-custodian-row"]');
  const custodianEl = card.querySelector('[data-field="accumulator-custodian"]');
  if (custodianRowEl) custodianRowEl.hidden = view.custodian === null;
  if (custodianEl) custodianEl.textContent = view.custodian || "";
  const pnlRowEl = card.querySelector('[data-field="accumulator-pnl-row"]');
  const pnlEl = card.querySelector('[data-field="accumulator-pnl"]');
  if (pnlRowEl) pnlRowEl.hidden = view.unrealizedPnl === null;
  if (pnlEl) pnlEl.textContent = view.unrealizedPnl || "";
  // The carry row is always present: "-" says staking is not reported
  // yet, which is different from a bot that stakes and earned nothing.
  const stakingEl = card.querySelector('[data-field="accumulator-staking"]');
  if (stakingEl) {
    stakingEl.textContent = view.stakingRewards || "-";
    stakingEl.title = view.stakingRewards
      ? "Staking yield accrued, counted apart from price β and excluded from the mark-to-market above."
      : "The bot does not report staking yet (bot-strategy#847, live after 2026-09-18).";
  }
  renderAccumulatorDCA(card, data);
};

const setupRangeToggle = () => {
  if (!rangeToggleEl) {
    return;
  }
  rangeToggleEl.innerHTML = "";
  RANGE_OPTIONS.forEach((option) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "range-btn";
    button.textContent = option.label;
    if (option.id === currentRange) {
      button.classList.add("active");
    }
    button.addEventListener("click", () => {
      if (currentRange === option.id) {
        return;
      }
      currentRange = option.id;
      // Cache is range-independent now (full history is always stored,
      // only the chart filter changes), so we don't clear historyByKey
      // and we don't re-fetch with includeHistory=true. A snapshot
      // refresh is enough to trigger a re-render with the new chart
      // window. bot-strategy#333.
      [...rangeToggleEl.querySelectorAll(".range-btn")].forEach((el) =>
        el.classList.toggle("active", el === button)
      );
      loadStatus(false);
    });
    rangeToggleEl.appendChild(button);
  });
};

const updateHistoryCache = (key, data) => {
  // Cache stores the full unfiltered history; range narrowing happens
  // only at chart-render time. This is what allows CAGR (which needs
  // ≥ MIN_CAGR_DAYS of history) to be computed even when the user
  // is viewing the 1D chart. bot-strategy#333.
  let history = historyByKey.get(key) || [];
  if (Array.isArray(data.equity_history)) {
    history = data.equity_history
      .map((point) => ({
        ts: Number(point.ts),
        equity: Number(point.equity),
      }))
      .filter((point) => Number.isFinite(point.ts) && Number.isFinite(point.equity));
    historyByKey.set(key, history);
    // Recorded by the server, so it can anchor a month-to-date figure.
    // Sticky per key: a later poll without the field appends to this
    // same series rather than downgrading it.
    recordedHistoryKeys.add(key);
    return history;
  }
  const point = snapshotToPoint(data);
  if (point) {
    history = appendHistoryPoint(history, point);
    historyByKey.set(key, history);
  }
  return history;
};

// The benchmark series is cached exactly like the equity series (same
// keys, same timestamps) so that a drawdown or Calmar computed from the
// two is comparing the same window. Like the bull-holder equity history,
// this cache only spans the time this page has been open: the producer
// writes no equity_history file for a local target, so a fresh page has
// no past to compare against and the window-dependent rows say so.
// Identity of the benchmark book: which anchor it was bought at and for
// how much. Two series are only comparable when these agree.
const benchmarkAnchorId = (data) => {
  const benchmark = data && data.bull_holder ? data.bull_holder.benchmark : null;
  if (!benchmark) return null;
  // The whole book, not just its timestamp and size: correcting an
  // anchor price or a leg's spot symbol leaves those unchanged while
  // revaluing every point, and appending the new book to the old series
  // renders that step as return and drawdown (Codex, PR #41).
  //
  // The quantities belong in it for the same reason. An anchor can now
  // carry explicit per-leg `units` (bot-strategy#963), and moving
  // anchored value between two legs -- 0.02 BTC / 0.2 ETH corrected to
  // 0.024 / 0.16 at the same anchor prices -- leaves cost, cash, the
  // timestamp and every price identical while revaluing the book from
  // the next mark onwards (Codex, PR #51).
  const assets = Array.isArray(benchmark.assets)
    ? benchmark.assets.map((a) => `${a.symbol}@${a.anchor_price_usd}x${a.units}`).join(",")
    : "";
  return `${benchmark.anchor_ts}|${benchmark.cost_usd}|${benchmark.cash_usd}|${assets}`;
};

// The two series are compared only over the observations they share.
// Anything else -- an outage that stalls one side, a reset that lands
// between this tick's two cache calls -- silently shifts one window
// against the other, and a drawdown computed across that shift is an
// artifact. Intersecting by timestamp makes the alignment a property of
// the comparison rather than something every cache path has to preserve
// (Codex, PR #41).
const pairedSeries = (history, benchmarkHistory) => {
  const byTs = new Map();
  for (const point of benchmarkHistory || []) byTs.set(point.ts, point.equity);
  const bot = [];
  const benchmark = [];
  for (const point of history || []) {
    if (!byTs.has(point.ts)) continue;
    bot.push(point);
    benchmark.push({ ts: point.ts, equity: byTs.get(point.ts) });
  }
  return [bot, benchmark];
};

const updateBenchmarkCache = (key, data) => {
  // The book this series belongs to is recorded even on a tick that
  // contributes no sample, so a page watching the DRY_RUN → live
  // transition does not discover the anchor as "new" on the first live
  // poll and reset around a point it has already taken (Codex, PR #42).
  const anchor = benchmarkAnchorId(data);
  if (anchor !== null && benchmarkAnchorByKey.get(key) !== anchor) {
    // A different book: its values must not join the old book's series,
    // or the step between them is rendered as return and drawdown.
    //
    // Only the benchmark cache is dropped. Alignment is pairedSeries's
    // job now — it intersects the two series by timestamp, so equity
    // points that predate this book simply go unpaired — and deleting
    // the equity history here would also take the card's sparkline with
    // it for no benefit.
    benchmarkByKey.delete(key);
    benchmarkAnchorByKey.set(key, anchor);
  }
  // No samples while the bot is not trading: leaving the DRY_RUN ticks
  // out of the benchmark cache is what makes the drawdown comparison
  // start at the moment the bot goes live, with no flat pre-live stretch
  // dragged in from the equity history (bot-strategy#963).
  if (data && data.dry_run === true) {
    return benchmarkByKey.get(key) || [];
  }
  const point = snapshotToBenchmarkPoint(data);
  if (!point) {
    return benchmarkByKey.get(key) || [];
  }
  const history = appendHistoryPoint(benchmarkByKey.get(key) || [], point);
  benchmarkByKey.set(key, history);
  return history;
};

// bull_holder has its own equity field nested under its sub-object
// rather than the top-level pnl_total pairtrade-style bots report (it's
// an asset-value bot, not a PnL-cycle bot). Dispatch on the sub-object
// FIRST: StatusData.PnlTotal (main.go) has no `omitempty` and is a plain
// float64, so it always serializes as `pnl_total: 0` — including for
// bull_holder payloads that never set it — and checking it first would
// silently win with that zero instead of ever reaching the real fallback
// (Codex review, PR #32). Once a target is known to be
// bull_holder-shaped, its own field is authoritative
// even when unavailable (null rather than falling through to the
// meaningless pnl_total zero for that shape).
const snapshotEquityValue = (data) => {
  if (data.bull_holder) {
    return Number.isFinite(data.bull_holder.total_equity_usdc) ? Number(data.bull_holder.total_equity_usdc) : null;
  }
  // The accumulator reports a reconciled asset balance, not trading PnL.
  // That balance is exactly what the β bucket aggregates (the bot's job
  // is to hold the exposure), and its top-level pnl_total is a constant
  // zero, which would otherwise win here. bot-strategy#959.
  if (data.accumulator) {
    return Number.isFinite(data.accumulator.total_equity_usdc)
      ? Number(data.accumulator.total_equity_usdc)
      : null;
  }
  // The book runtime reports the same shape: its top-level pnl_total is
  // PnL against the equity reference, while book.equity_usd is the
  // capital. Using pnl_total here would understate the fleet total by
  // the whole reference and build the equity chart from PnL.
  if (data.book) {
    return Number.isFinite(data.book.equity_usd) ? Number(data.book.equity_usd) : null;
  }
  return Number.isFinite(data.pnl_total) ? Number(data.pnl_total) : null;
};

const snapshotToPoint = (data) => {
  if (!data) return null;
  const equity = snapshotEquityValue(data);
  if (equity === null) {
    return null;
  }
  const ts = snapshotPointTs(data);
  return ts === null ? null : { ts, equity };
};

// Current value of the buy & hold benchmark the server derived for this
// target (bull_holder only today). Null when the anchor isn't configured
// or a leg couldn't be priced — the card then renders "-" rather than a
// benchmark that silently dropped a leg.
const benchmarkEquityValue = (data) => {
  const benchmark = data && data.bull_holder ? data.bull_holder.benchmark : null;
  return benchmark && Number.isFinite(benchmark.equity_usd) ? Number(benchmark.equity_usd) : null;
};

const snapshotToBenchmarkPoint = (data) => {
  if (!data) return null;
  const equity = benchmarkEquityValue(data);
  if (equity === null) {
    return null;
  }
  const ts = snapshotPointTs(data);
  return ts === null ? null : { ts, equity };
};

const snapshotPointTs = (data) => {
  // bull_holder's total_equity_usdc is recomputed by the dashboard
  // server from live Hyperliquid/Lighter account queries every server
  // poll cycle (fetchBullHolder in bull_holder.go), decoupled from
  // `data.ts` — the bot's own local status-file heartbeat, which can
  // stay unchanged across many server poll cycles.
  //
  // Using `Date.now()` here (an earlier revision of this fix) is also
  // wrong: the frontend's own 5s poll and the server's `/api/status`
  // handler serve `StatusCache.Get()` for ordinary (no `range`) requests
  // — the same cached snapshot answers several client polls between
  // server poll cycles (main.go's pollLoop runs on PollIntervalSecs,
  // independent of client request rate). Stamping every one of those
  // repeated *identical* snapshots with a fresh wall-clock reading would
  // fabricate distinct-looking history points for equity that never
  // actually changed (Codex review, PR #32, round 2).
  //
  // hyperliquid.observed_at / lighter.observed_at are set fresh only
  // when fetchHLSpot/fetchLighterHolder actually run — i.e. once per
  // real server poll cycle, exactly matching how often total_equity_usdc
  // can actually change. Using the later of the two (equity sums both
  // accounts) means: a genuinely new server-side observation always gets
  // a new ts (so the chart accumulates a real trend), while repeated
  // deliveries of the same cached snapshot get the same ts every time
  // (so appendHistoryPoint's same-ts dedup correctly updates in place
  // instead of fabricating a fake new point). Every other shape writes
  // its equity and ts atomically in one bot write, so its own
  // ts/updated_at stay trustworthy.
  if (data.bull_holder) {
    const hlObserved = holderNumber(data.bull_holder.hyperliquid?.observed_at);
    const ltObserved = holderNumber(data.bull_holder.lighter?.observed_at);
    const observedSec =
      hlObserved !== null && ltObserved !== null
        ? Math.max(hlObserved, ltObserved)
        : hlObserved !== null
          ? hlObserved
          : ltObserved;
    return observedSec !== null ? observedSec * 1000 : Date.now();
  }
  const tsSeconds = Number.isFinite(data.ts) ? Number(data.ts) * 1000 : null;
  const ts =
    tsSeconds ||
    (data.updated_at ? Date.parse(data.updated_at) : null) ||
    Date.now();
  return Number.isFinite(ts) ? ts : null;
};

const appendHistoryPoint = (history, point) => {
  if (!history.length) {
    return [point];
  }
  const last = history[history.length - 1];
  if (point.ts > last.ts) {
    return [...history, point];
  }
  if (point.ts === last.ts) {
    const updated = history.slice();
    updated[updated.length - 1] = point;
    return updated;
  }
  return history;
};

const filterHistoryByRange = (history) => {
  const option = RANGE_OPTIONS.find((opt) => opt.id === currentRange);
  if (!option || !option.ms) {
    return history;
  }
  const cutoff = Date.now() - option.ms;
  return history.filter((point) => point.ts >= cutoff);
};

const computeStats = (history) => {
  const result = { maxDd: null, winRate: null, numTrades: null, cagr: null };
  if (!history || history.length < 2) return result;

  // Max Drawdown from equity curve
  let peak = -Infinity;
  let maxDd = 0;
  for (const point of history) {
    if (point.equity > peak) peak = point.equity;
    const dd = peak - point.equity;
    if (dd > maxDd) maxDd = dd;
  }
  result.maxDd = maxDd;

  // Win Rate & Num Trades: count up/down moves between consecutive points
  let wins = 0;
  let trades = 0;
  for (let i = 1; i < history.length; i++) {
    const delta = history[i].equity - history[i - 1].equity;
    if (Math.abs(delta) > 0.001) {
      trades++;
      if (delta > 0) wins++;
    }
  }
  result.numTrades = trades;
  result.winRate = trades > 0 ? (wins / trades) * 100 : null;

  // CAGR: annualized return from first to last equity. Only compute once
  // we have at least ~7 days of history -- otherwise the 365/daysElapsed
  // exponent blows up any small gain into absurd numbers (e.g. 0.1 day
  // with +1% becomes ~1e15 %) and the card becomes unreadable.
  const first = history[0];
  const last = history[history.length - 1];
  const daysElapsed = (last.ts - first.ts) / (24 * 60 * 60 * 1000);
  const MIN_CAGR_DAYS = 7;
  if (daysElapsed >= MIN_CAGR_DAYS && first.equity > 0) {
    const totalReturn = (last.equity - first.equity) / first.equity;
    const annualizedReturn = Math.pow(1 + totalReturn, 365 / daysElapsed) - 1;
    result.cagr = annualizedReturn * 100;
  }

  return result;
};

const renderEquityChart = (chartEl, emptyEl, history) => {
  if (!chartEl) {
    return;
  }
  if (!history || history.length < 2) {
    chartEl.innerHTML = "";
    if (emptyEl) {
      emptyEl.hidden = false;
    }
    return;
  }
  if (emptyEl) {
    emptyEl.hidden = true;
  }
  const values = history.map((point) => point.equity);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const start = history[0].ts;
  const end = history[history.length - 1].ts;
  const span = Math.max(1, end - start);
  const height = 40;
  const width = 100;
  const range = max - min;
  const pad =
    range === 0
      ? Math.max(Math.abs(max) * 0.02, 0.0001)
      : Math.max(range * 0.08, 0.0001);
  const minPad = min - pad;
  const maxPad = max + pad;
  const paddedRange = maxPad - minPad || 1;
  const xPad = 2.5;
  const points = history
    .map((point) => {
      const x = xPad + ((point.ts - start) / span) * (width - xPad * 2);
      const y = height - ((point.equity - minPad) / paddedRange) * height;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(" ");
  chartEl.setAttribute("viewBox", `0 0 ${width} ${height}`);
  chartEl.innerHTML = `<polyline points="${points}"></polyline>`;
};

// Risk progress bars (#231 Phase A5). Renders up to 3 bars per card
// covering the daily DD / session DD / circuit-breaker gates. Each
// bar shows a percentage fill driven by observed-vs-threshold and a
// severity class (`ok` < 50%, `warn` 50–80%, `danger` ≥ 80%) for
// colour. Bars are hidden when the underlying gate is disabled
// (effective threshold ≤ 0) so a clean steady-state has no bars at
// all. The whole panel collapses to hidden when no bar is visible —
// keeps disabled-everywhere cards looking the same as before.
const renderRiskPanel = (card, data, { blindResult = false } = {}) => {
  const panel = card.querySelector('[data-field="risk-panel"]');
  if (!panel) return;
  // The bars state the live drawdown in bps against its threshold, and
  // the halt-history strip states how often it has happened. Both are
  // the running result of a pre-registered study, so the whole panel is
  // withheld on an α candidate's card; the halt pills in the header keep
  // the state visible (Codex, PR #39).
  if (blindResult) {
    panel.hidden = true;
    return;
  }
  let anyVisible = false;

  // Daily DD bar.
  //
  // Display uses **equity-based** daily DD: `-pnl_today / session_start_equity * 10000`.
  // This is the same accounting basis as the Session DD bar below (peak →
  // current equity drop), so the two bars are directly comparable.
  //
  // The bot's halt logic (`risk_manager.block_reason` → `DailyDdHalted`)
  // continues to use the gross `daily_risk.daily_pnl_bps` field, which is
  // the sum of clean-cycle realised PnL (post-fees but excluding
  // EmergencyFlattening recovery cost — those record_close with 0.0
  // placeholder per xvenue-arb live.rs:677-693). That's intentional: the
  // halt gate asks "is the trading strategy itself bleeding?", while the
  // dashboard bar asks "what has happened to today's capital?". The two
  // diverge most on xvenue-arb during high-EmergencyFlattening days
  // (pairtrade stays close to equity-equal). Displaying the equity view
  // matches the operator's intuition with `PnL today` shown elsewhere on
  // the card. The halt indicator pill (`daily-dd-halt`, set above) still
  // reflects the bot's halt state correctly.
  const dailyBar = card.querySelector('[data-field="daily-dd-bar"]');
  if (dailyBar) {
    const dr = data.daily_risk;
    const eff = dr ? dr.effective_max_daily_loss_bps : 0;
    const startEq = dr ? dr.session_start_equity : 0;
    if (dr && eff > 0 && startEq > 0) {
      const lossBps =
        typeof data.pnl_today === "number" && data.pnl_today < 0
          ? -(data.pnl_today / startEq) * 10000
          : 0;
      const pct = clampPct((lossBps / eff) * 100);
      setRiskBar(card, "daily-dd", `${lossBps.toFixed(0)} / ${eff.toFixed(0)} bps (${pct.toFixed(0)}%)`, pct);
      dailyBar.hidden = false;
      anyVisible = true;
    } else {
      dailyBar.hidden = true;
    }
  }

  // Session DD bar.
  const sessionBar = card.querySelector('[data-field="session-dd-bar"]');
  if (sessionBar) {
    const sr = data.session_risk;
    const eff = sr ? sr.effective_max_session_loss_bps : 0;
    if (sr && eff > 0) {
      const dd = sr.dd_bps;
      const pct = clampPct((dd / eff) * 100);
      setRiskBar(card, "session-dd", `${dd.toFixed(0)} / ${eff.toFixed(0)} bps (${pct.toFixed(0)}%)`, pct);
      sessionBar.hidden = false;
      anyVisible = true;
    } else {
      sessionBar.hidden = true;
    }
  }

  // Circuit-breaker bar (uses tier1 as the "warn" denominator since
  // tier2 is a higher escalation; the fill represents progress toward
  // the next threshold).
  const circuitBar = card.querySelector('[data-field="circuit-bar"]');
  if (circuitBar) {
    const cb = data.circuit_breaker;
    if (cb && cb.tier1_threshold > 0) {
      const denom = cb.tier2_threshold > 0 ? cb.tier2_threshold : cb.tier1_threshold;
      const pct = clampPct((cb.consecutive_losses / denom) * 100);
      let label = `${cb.consecutive_losses} losses (tier1 ${cb.tier1_threshold} / tier2 ${cb.tier2_threshold})`;
      if (cb.active && cb.cooldown_remaining_secs) {
        label += ` · cooldown ${formatAge(cb.cooldown_remaining_secs * 1000)}`;
      }
      setRiskBar(card, "circuit", label, pct);
      circuitBar.hidden = false;
      anyVisible = true;
    } else {
      circuitBar.hidden = true;
    }
  }

  // Halt history strip (#231 Phase B). Renders a 30-d horizontal
  // axis with one colored dot per past halt event from
  // data.risk_history. Non-halt audit events are ignored.
  if (renderRiskHistory(card, data.risk_history)) {
    anyVisible = true;
  }

  panel.hidden = !anyVisible;
};

const RISK_HISTORY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const HALT_HISTORY_EVENT_TYPES = new Set(["activated", "cleared", "ack"]);

const renderRiskHistory = (card, events) => {
  const container = card.querySelector('[data-field="risk-history"]');
  const strip = card.querySelector('[data-field="risk-history-strip"]');
  if (!container || !strip) return false;
  if (!events || events.length === 0) {
    container.hidden = true;
    strip.innerHTML = "";
    return false;
  }
  const nowMs = Date.now();
  const cutoffMs = nowMs - RISK_HISTORY_WINDOW_MS;
  const dots = events
    // risk_history is also an audit stream for non-halt state changes
    // such as capital_rebaseline. The strip is explicitly halt history,
    // so only actual halt lifecycle transitions belong here (#748).
    .filter(
      (ev) =>
        HALT_HISTORY_EVENT_TYPES.has(ev.event_type) &&
        ev.ts * 1000 >= cutoffMs,
    )
    .map((ev) => {
      const tsMs = ev.ts * 1000;
      const ageFrac = (nowMs - tsMs) / RISK_HISTORY_WINDOW_MS; // 0 = now, 1 = 30d ago
      const leftPct = (1 - ageFrac) * 100;
      const kindClass = `kind-${ev.kind.replace(/_/g, "-")}`;
      const eventClass = `event-${ev.event_type}`;
      const tooltipParts = [
        new Date(tsMs).toLocaleString(),
        `${ev.kind} ${ev.event_type}`,
      ];
      if (ev.reason) tooltipParts.push(`reason: ${ev.reason}`);
      if (ev.detail) {
        const detailEntries = Object.entries(ev.detail)
          .map(([k, v]) => `${k}=${typeof v === "number" ? v.toFixed(2) : v}`)
          .join(", ");
        if (detailEntries) tooltipParts.push(detailEntries);
      }
      const tooltip = tooltipParts.join("\n");
      return `<span class="risk-history-dot ${kindClass} ${eventClass}" style="left:${leftPct.toFixed(2)}%" title="${escapeHtml(tooltip)}"></span>`;
    })
    .join("");
  if (!dots) {
    container.hidden = true;
    strip.innerHTML = "";
    return false;
  }
  strip.innerHTML = dots;
  container.hidden = false;
  return true;
};

const setRiskBar = (card, prefix, text, pct) => {
  const textEl = card.querySelector(`[data-field="${prefix}-text"]`);
  const fillEl = card.querySelector(`[data-field="${prefix}-fill"]`);
  if (textEl) textEl.textContent = text;
  if (fillEl) {
    fillEl.style.width = `${pct}%`;
    fillEl.classList.remove("severity-ok", "severity-warn", "severity-danger");
    let severity = "severity-ok";
    if (pct >= 80) severity = "severity-danger";
    else if (pct >= 50) severity = "severity-warn";
    fillEl.classList.add(severity);
  }
};

const clampPct = (pct) => {
  if (!Number.isFinite(pct) || pct < 0) return 0;
  if (pct > 100) return 100;
  return pct;
};

// Reorder cards within a single region's grid to match `orderedCards`.
// (Replaces the pre-#231 reconcileOrder which assumed cards lived
// directly under #cards.)
const reconcileOrderInGrid = (gridEl, orderedCards) => {
  let node = gridEl.firstElementChild;
  orderedCards.forEach((card) => {
    if (card !== node) {
      gridEl.insertBefore(card, node);
    } else {
      node = node.nextElementSibling;
    }
  });
};

// Bots self-report a bare lowercase venue slug (e.g. "lighter",
// "hyperliquid") — capitalize those for display. A config.yaml `dex`
// override is already a display-ready label and may have intentional
// casing (e.g. "zkLighter", "dYdX"), so leave anything that isn't fully
// lowercase untouched rather than mangling it.
const formatDexLabel = (dex) =>
  dex === dex.toLowerCase() ? dex.charAt(0).toUpperCase() + dex.slice(1) : dex;

// Display precision shared by every money figure on the page (fleet
// total, card headlines, holder/book detail rows) and by token
// quantities. Keep these two in one place so panels never drift apart
// again (a "1,301.004651 USDC" headline next to "2483.8 USDC").
const MONEY_DIGITS = 1;
const AMOUNT_DIGITS = 4;

// Fixed decimals with thousands separators: groupedFixed(1301.004651, 1) → "1,301.0".
// `+ 0` folds -0 (e.g. a negated zero max_dd) into 0 so it never renders "-0.0".
const groupedFixed = (number, digits) =>
  (number + 0).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

const formatPnl = (value) => {
  if (value === undefined || value === null || Number.isNaN(value)) {
    return "-";
  }
  const number = Number(value);
  const sign = number > 0 ? "+" : "";
  return `${sign}${groupedFixed(number, MONEY_DIGITS)}`;
};

const formatNumber = (value) => {
  if (value === undefined || value === null || Number.isNaN(value)) {
    return "-";
  }
  return groupedFixed(Number(value), MONEY_DIGITS);
};

// Signed money with its unit: "+100.0 USDC". formatPnl deliberately
// omits the unit for the compact key/value stats, but a benchmark
// comparison is read next to plain equity figures and must not be
// mistakable for a percentage or a count.
const formatSignedUsdc = (value) => {
  if (value === undefined || value === null || Number.isNaN(value)) {
    return "-";
  }
  const number = Number(value);
  const sign = number > 0 ? "+" : "";
  return `${sign}${groupedFixed(number, MONEY_DIGITS)} USDC`;
};
const formatUsdc = (value) => {
  if (value === undefined || value === null || Number.isNaN(value)) {
    return "-";
  }
  return `${groupedFixed(Number(value), MONEY_DIGITS)} USDC`;
};

const parseNumber = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const applySignedClass = (el, value) => {
  if (!el) {
    return;
  }
  el.classList.remove("positive", "negative");
  if (!Number.isFinite(value)) {
    return;
  }
  if (value > 0) {
    el.classList.add("positive");
  } else if (value < 0) {
    el.classList.add("negative");
  }
};

const formatStarted = (iso) => {
  if (!iso) {
    return "-";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "-";
  }
  const ageMs = Date.now() - date.getTime();
  return ageMs >= 0 ? `${formatAge(ageMs)} ago` : "-";
};

const formatAge = (ms) => {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) {
    return `${secs}s`;
  }
  const mins = Math.floor(secs / 60);
  if (mins < 60) {
    return `${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins - hours * 60;
  return remMins === 0 ? `${hours}h` : `${hours}h${remMins}m`;
};

// Aave v3 borrow positions (aave.go): the owner's collateral + debt
// accounts, read by the server straight from the Pool. The question the
// panel answers is "how far is each account from liquidation".
const AAVE_STALE_MS = 5 * 60 * 1000;
// Health-factor tones: liquidatable below 1.0; red under 1.1, amber under 1.25.
const aaveHfTone = (hf) => (hf === null ? "neutral" : hf < 1.1 ? "warn" : hf < 1.25 ? "caution" : "ok");
const aaveUsd = (v) => (Number.isFinite(v) ? `$${groupedFixed(v, 0)}` : "—");
const aavePrice = (v) => (Number.isFinite(v) ? `$${groupedFixed(v, v >= 100 ? 0 : 4)}` : "—");
const aaveAmount = (v) => (Number.isFinite(v) ? groupedFixed(v, Math.abs(v) >= 1000 ? 0 : 4) : "—");
const aavePct = (v, digits = 1) => (Number.isFinite(v) ? `${(v * 100).toFixed(digits)}%` : "—");

const aavePanelModel = (aave, nowMs = Date.now()) => {
  if (!aave || !Array.isArray(aave.accounts) || aave.accounts.length === 0) return null;
  const prices = new Map();
  let collateral = 0;
  let debt = 0;
  let minHf = null;
  let anyIssue = false;
  const rows = aave.accounts.map((a) => {
    const read = Number(a.at_ms) > 0;
    const stale = !read || nowMs - Number(a.at_ms) > AAVE_STALE_MS;
    const hf = read && Number.isFinite(a.health_factor) ? a.health_factor : null;
    const assets = Array.isArray(a.assets) ? a.assets : [];
    assets.forEach((x) => { if (Number.isFinite(x.price_usd)) prices.set(x.symbol, x.price_usd); });
    const liq = assets
      .filter((x) => x.collateral && Number.isFinite(x.liq_price_usd))
      .map((x) => ({ symbol: x.symbol, price: x.liq_price_usd, drop: x.price_usd > 0 ? x.liq_price_usd / x.price_usd - 1 : null }));
    const borrows = assets.filter((x) => x.borrowed > 0);
    const supplies = assets.filter((x) => x.supplied > 0);
    const debtUsd = borrows.reduce((s, x) => s + x.borrowed_usd, 0);
    const borrowApr = debtUsd > 0 ? borrows.reduce((s, x) => s + x.borrowed_usd * x.borrow_apr, 0) / debtUsd : null;
    if (read) {
      collateral += a.collateral_usd || 0;
      debt += a.debt_usd || 0;
    }
    if (hf !== null && (minHf === null || hf < minHf)) minHf = hf;
    if (stale || a.error) anyIssue = true;
    return {
      label: a.label,
      address: a.address,
      read,
      stale,
      error: a.error || "",
      hf,
      tone: aaveHfTone(hf),
      collateralUsd: read ? a.collateral_usd : null,
      debtUsd: read ? a.debt_usd : null,
      availableUsd: read ? a.available_borrow_usd : null,
      liqThreshold: a.liq_threshold,
      emode: a.emode_id,
      priceMismatch: Boolean(a.price_mismatch),
      supplies,
      borrows,
      borrowApr,
      // Yearly interest on today's debt, for "how fast does the
      // liquidation price creep up".
      interestYearUsd: borrowApr === null ? null : debtUsd * borrowApr,
      liq,
    };
  });
  return {
    chain: aave.chain || "",
    rows,
    collateral,
    debt,
    minHf,
    minTone: aaveHfTone(minHf),
    anyIssue,
    prices: Array.from(prices.entries()).filter(([sym]) => !/^USD/.test(sym)),
    plan: aavePlanModel(aave, nowMs),
  };
};

// The owner's written-down ladder (aave.go AavePlan): at each trigger price
// sell some collateral, repay part of the debt, move the rest elsewhere.
// Display only. The "after" columns replay the steps not yet marked done on
// top of the live position, so they follow the debt as interest accrues.
const aavePlanModel = (aave, nowMs = Date.now()) => {
  const plan = aave && aave.plan;
  if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) return null;
  const accounts = Array.isArray(aave.accounts) ? aave.accounts : [];
  // Every account must be freshly read: a ladder projected from part of
  // the position would understate the debt. A price mismatch means the
  // oracle price read here is not the one the Pool values the collateral
  // at, so nothing can be projected from it.
  const live = accounts.length > 0 && accounts.every((a) => Number(a.at_ms) > 0 && !a.error && !a.price_mismatch && nowMs - Number(a.at_ms) <= AAVE_STALE_MS);
  let price = null;
  // Aave liquidates each address on its own, so the ladder is replayed per
  // account — each takes its share of a step by how much of the asset it
  // holds — and the panel shows the worst account after the step.
  const books = accounts.map((a) => {
    let qty = 0;
    (Array.isArray(a.assets) ? a.assets : []).forEach((x) => {
      if (x.symbol !== plan.asset) return;
      if (Number.isFinite(x.price_usd) && x.price_usd > 0) price = x.price_usd;
      if (x.collateral) qty += x.supplied || 0;
    });
    return { qty, debt: a.debt_usd || 0, lt: a.liq_threshold || 0, collateralUsd: a.collateral_usd || 0 };
  });
  const qty = books.reduce((s, x) => s + x.qty, 0);
  const debt = books.reduce((s, x) => s + x.debt, 0);
  // The projection assumes the plan asset is (all but) the only collateral
  // of every account that holds any: one threshold, one liquidation price.
  const single = (x) => x.lt > 0 && Math.abs(x.qty * price - x.collateralUsd) <= x.collateralUsd * 0.01;
  const projectable = live && price !== null && qty > 0
    && books.every((x) => (x.qty > 0 ? single(x) : x.collateralUsd === 0 && x.debt === 0));
  const shares = books.map((x) => (qty > 0 ? x.qty / qty : 0));
  const state = books.map((x) => ({ qty: x.qty, debt: x.debt, lt: x.lt }));
  let nextSeen = false;
  const steps = plan.steps.map((st) => {
    const done = Boolean(st.done);
    // "Reached" asks for action, so it needs a live price: after a failed
    // or stale read the server still serves the last known one.
    const reached = !done && live && price !== null && price >= st.price_usd;
    const next = !done && !reached && !nextSeen;
    if (next) nextSeen = true;
    let after = null;
    if (!done && projectable) {
      state.forEach((x, i) => {
        x.qty -= st.sell * shares[i];
        x.debt = Math.max(0, x.debt - st.repay_usd * shares[i]);
      });
      const held = state.filter((x, i) => shares[i] > 0);
      const q = held.reduce((s, x) => s + x.qty, 0);
      const d = held.reduce((s, x) => s + x.debt, 0);
      if (held.some((x) => x.qty <= 0)) {
        after = { qty: q, debt: d, liqPrice: null, hf: null, oversold: true };
      } else {
        const owing = held.filter((x) => x.debt > 0);
        after = {
          qty: q,
          debt: d,
          liqPrice: owing.length === 0 ? null : Math.max(...owing.map((x) => x.debt / (x.qty * x.lt))),
          hf: owing.length === 0 ? null : Math.min(...owing.map((x) => (x.qty * st.price_usd * x.lt) / x.debt)),
        };
      }
    }
    return {
      price: st.price_usd,
      distance: price === null ? null : st.price_usd / price - 1,
      sell: st.sell,
      repayUsd: st.repay_usd,
      buyUsd: st.buy_usd,
      note: st.note || "",
      state: done ? "done" : reached ? "reached" : next ? "next" : "pending",
      after,
    };
  });
  const open = steps.filter((x) => x.state !== "done");
  let defend = null;
  if (plan.defend_price_usd > 0) {
    const hfTarget = plan.defend_hf > 1 ? plan.defend_hf : null;
    const p = plan.defend_price_usd;
    let repayUsd = null;
    let sellQty = null;
    let sellImpossible = false;
    if (projectable && hfTarget !== null && debt > 0) {
      // Per account. Repaying with outside cash: debt' = q·p·LT / HF.
      // Selling the collateral itself to repay shrinks both sides, so it
      // takes more — and past a point no sale gets there.
      repayUsd = 0;
      sellQty = 0;
      books.filter((x) => x.qty > 0 && x.debt > 0).forEach((x) => {
        repayUsd += Math.max(0, x.debt - (x.qty * p * x.lt) / hfTarget);
        const sell = Math.max(0, (hfTarget * x.debt - x.qty * p * x.lt) / (hfTarget - x.lt)) / p;
        if (sell >= x.qty) sellImpossible = true;
        sellQty += sell;
      });
      if (sellImpossible) sellQty = null;
    }
    defend = {
      price: p,
      hf: hfTarget,
      distance: price === null ? null : p / price - 1,
      // Like "reached": only a live price says the line is crossed now.
      breached: live && price !== null && price <= p,
      breachedLastKnown: !live && price !== null && price <= p,
      repayUsd,
      sellQty,
      sellImpossible,
    };
  }
  return {
    asset: plan.asset,
    price,
    live,
    projectable,
    multi: books.filter((x) => x.qty > 0).length > 1,
    steps,
    reached: steps.filter((x) => x.state === "reached").length,
    totals: {
      sell: open.reduce((s, x) => s + x.sell, 0),
      repayUsd: open.reduce((s, x) => s + x.repayUsd, 0),
      buyUsd: open.reduce((s, x) => s + x.buyUsd, 0),
    },
    defend,
    notes: Array.isArray(plan.notes) ? plan.notes : [],
  };
};

const AAVE_PLAN_STATE_LABELS = { done: "done", reached: "reached — act", next: "next", pending: "" };

const aavePlanHtml = (plan) => {
  if (!plan) return "";
  const e = escapeHtml;
  const signed = (v) => (v === null ? "" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}% from now`);
  const rows = plan.steps.map((s) => {
    const a = s.after;
    const after = s.state === "done" ? '<td colspan="3" class="arcus-muted">executed</td>'
      : !a ? '<td colspan="3" class="arcus-muted">—</td>'
      : a.oversold ? '<td colspan="3" class="tone-warn">sells more than is held</td>'
      : `<td>${e(aaveAmount(a.qty))} ${e(plan.asset)}<div class="arcus-muted">debt ${e(aaveUsd(a.debt))}</div></td>
      <td>${a.liqPrice === null ? "no debt" : e(aavePrice(a.liqPrice))}</td>
      <td>${a.hf === null ? "∞" : a.hf.toFixed(2)}</td>`;
    return `<tr class="aave-plan-${s.state}">
      <td><b>${e(aavePrice(s.price))}</b><div class="arcus-muted">${e(signed(s.distance))}</div></td>
      <td>${s.state === "reached" ? `<b class="tone-caution">${AAVE_PLAN_STATE_LABELS.reached}</b>` : e(AAVE_PLAN_STATE_LABELS[s.state])}${s.note ? `<div class="arcus-muted">${e(s.note)}</div>` : ""}</td>
      <td>${e(aaveAmount(s.sell))} ${e(plan.asset)}<div class="arcus-muted">≈ ${e(aaveUsd(s.sell * s.price))}</div></td>
      <td>${e(aaveUsd(s.repayUsd))}</td>
      <td>${e(aaveUsd(s.buyUsd))}</td>
      ${after}
    </tr>`;
  }).join("");
  const d = plan.defend;
  const defend = !d ? "" : `<div class="aave-plan-defend ${d.breached || d.breachedLastKnown ? "tone-warn" : ""}">
      <b>Downside line ${e(aavePrice(d.price))}</b> <span class="arcus-muted">${e(signed(d.distance))}</span>
      — ${d.breached ? "reached: repay now, " : d.breachedLastKnown ? "last known price was at or below it (reading is stale — check the position): repay " : "at or below it repay "}${d.hf === null ? "rather than wait for the liquidation" : `back to HF ${d.hf.toFixed(2)}`}${d.repayUsd === null ? "" : `: ≈ ${e(aaveUsd(d.repayUsd))} of outside USDC${d.sellImpossible ? `; selling ${e(plan.asset)} alone cannot get every account there` : `, or sell ≈ ${e(aaveAmount(d.sellQty))} ${e(plan.asset)}`}`}
    </div>`;
  const notes = plan.notes.length === 0 ? "" : `<ul class="aave-plan-notes">${plan.notes.map((n) => `<li>${e(n)}</li>`).join("")}</ul>`;
  return `
    <header class="arcus-panel-header aave-plan-header">
      <h3>Plan <span class="arcus-muted">${e(plan.asset)} ladder · display only, nothing here trades</span></h3>
      <div class="arcus-panel-totals">
        ${plan.reached > 0 ? `<span class="tone-caution"><b>${plan.reached} step${plan.reached === 1 ? "" : "s"} reached</b></span>` : ""}
        <span>Still to sell ${e(aaveAmount(plan.totals.sell))} ${e(plan.asset)}</span>
        <span>repay ${e(aaveUsd(plan.totals.repayUsd))}</span>
        <span>buy ${e(aaveUsd(plan.totals.buyUsd))}</span>
      </div>
    </header>
    ${defend}
    <div class="arcus-panel-scroll">
      <table class="arcus-panel-table aave-panel-table aave-plan-table">
        <thead><tr><th>${e(plan.asset)} price</th><th>Status</th><th>Sell</th><th>Repay</th><th title="Proceeds moved into other assets">Buy</th><th title="Collateral and debt left once this and every earlier open step is done, from the live position">After: left</th><th title="Liquidation price after the step; with several accounts, the highest of them (each sells and repays its share by holdings)">After: liq. price</th><th title="Health factor right after the step, at its trigger price; with several accounts, the lowest of them">After: HF</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    ${plan.live ? "" : '<div class="tone-warn">Reading is stale or failed: distances use the last known price and no step is marked reached.</div>'}
    ${plan.projectable && plan.multi ? '<div class="arcus-muted">Each account sells and repays its share by holdings; liquidation price and HF are the worst account\'s.</div>' : ""}
    ${plan.projectable ? "" : '<div class="arcus-muted">Projection unavailable (stale read, price mismatch, or the plan asset is not the only collateral).</div>'}
    ${notes}`;
};

const aavePanelHtml = (model, nowMs = Date.now()) => {
  const e = escapeHtml;
  const rows = model.rows.map((r) => {
    const amounts = (list, key) => list.map((x) => `${e(aaveAmount(x[key]))} ${e(x.symbol)}`).join(" + ") || "—";
    const liq = r.priceMismatch
      ? '<span class="tone-caution" title="Oracle prices disagree with the Pool\'s collateral total (custom e-mode price source?); liquidation price not computed">n/a — price mismatch</span>'
      : r.liq.length === 0
      ? (r.debtUsd > 0 ? "—" : "no debt")
      : r.liq.map((l) => `${e(l.symbol)} ${e(aavePrice(l.price))}<div class="arcus-muted">${l.drop === null ? "" : `${e(aavePct(l.drop))} from now`}</div>`).join("");
    const note = r.error
      ? `<div class="tone-warn">${e(r.error)}${r.read ? " · last known" : ""}</div>`
      : r.stale ? '<div class="tone-warn">stale</div>' : "";
    return `<tr class="${r.tone === "warn" || r.error || r.stale ? "arcus-row-warn" : ""}">
      <td><b>${e(r.label)}</b>${r.label !== r.address ? `<div class="arcus-muted">${e(r.address)}</div>` : ""}${note}</td>
      <td class="tone-${r.tone}"><b>${r.hf === null ? (r.read ? "∞" : "—") : r.hf.toFixed(3)}</b><div class="arcus-muted">LT ${e(aavePct(r.liqThreshold, 0))}${r.emode ? ` · e-mode ${e(r.emode)}` : ""}</div></td>
      <td>${e(aaveUsd(r.collateralUsd))}<div class="arcus-muted">${amounts(r.supplies, "supplied")}</div></td>
      <td>${e(aaveUsd(r.debtUsd))}<div class="arcus-muted">${amounts(r.borrows, "borrowed")}</div></td>
      <td>${liq}</td>
      <td>${e(aavePct(r.borrowApr, 2))}<div class="arcus-muted">${r.interestYearUsd === null ? "" : `≈ ${e(aaveUsd(r.interestYearUsd))}/yr`}</div></td>
      <td>${e(aaveUsd(r.availableUsd))}</td>
    </tr>`;
  }).join("");
  const prices = model.prices.map(([sym, p]) => `${e(sym)} ${e(aavePrice(p))}`).join(" · ");
  return `
    <header class="arcus-panel-header">
      <h3>Aave v3 positions <span class="arcus-muted">${e(model.chain)} · ${model.rows.length} ${model.rows.length === 1 ? "account" : "accounts"}</span></h3>
      <div class="arcus-panel-totals">
        <span title="Lowest health factor across the accounts; liquidation starts below 1.0">Lowest HF <b class="tone-${model.minTone}">${model.minHf === null ? "—" : model.minHf.toFixed(3)}</b></span>
        <span>Collateral ${e(aaveUsd(model.collateral))}</span>
        <span>Debt ${e(aaveUsd(model.debt))}</span>
        <span>Net ${e(aaveUsd(model.collateral - model.debt))}</span>
        ${prices ? `<span class="arcus-muted">Oracle ${prices}</span>` : ""}
      </div>
    </header>
    <div class="arcus-panel-scroll">
      <table class="arcus-panel-table aave-panel-table">
        <thead><tr><th>Account</th><th title="Health factor = Σ collateral × liquidation threshold / debt. Liquidatable below 1.0 (red < 1.1, amber < 1.25).">Health factor</th><th>Collateral</th><th>Debt</th><th title="Oracle price at which this collateral alone takes the health factor to 1.0, all else unchanged. Interest accrual raises it over time.">Liquidation price</th><th title="Variable borrow APR, debt-weighted; the yearly interest on today's debt">Borrow APR</th><th title="What the account can still borrow at its LTV">Borrow room</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>${aavePlanHtml(model.plan)}`;
};

const renderAavePanel = (el, aave) => {
  if (!el) return;
  const model = aavePanelModel(aave);
  el.hidden = model === null;
  if (model === null) return;
  el.innerHTML = aavePanelHtml(model);
};

const isStale = (updatedAt, staleAfterSecs = 180) => {
  if (!updatedAt) {
    return true;
  }
  const diffSecs = (Date.now() - updatedAt.getTime()) / 1000;
  const limit = Number.isFinite(staleAfterSecs) && staleAfterSecs > 0 ? staleAfterSecs : 180;
  return !Number.isFinite(diffSecs) || diffSecs < -30 || diffSecs > limit;
};

const formatPositionSize = (value) => {
  if (value === null || value === undefined || value === "") return "";
  const num = Number(value);
  if (!Number.isFinite(num)) return String(value);
  return num.toFixed(4);
};

const escapeHtml = (value) => {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
};

setupRangeToggle();
loadStatus(true);
setInterval(() => loadStatus(false), POLL_MS);
setInterval(loadStatus, POLL_MS);
