import type { Strategy, StrategyContext } from "./types.ts";
import { Env } from "../../utils/config.ts";

type Side = "UP" | "DOWN";

type PricePoint = {
  ts: number;
  price: number;
};

type TrendStats = {
  delta: number;
  positiveRatio: number;
  negativeRatio: number;
  sampleCount: number;
};

type EntrySignal = {
  side: Side;
  ask: number;
  liquidity: number;
};

type EntryEvaluation = {
  signal: EntrySignal | null;
  leader: Side | null;
  leaderAsk: number | null;
  leaderLiquidity: number;
  leaderSpread: number | null;
  upAsk: number | null;
  downAsk: number | null;
  divergence: number | null;
  /** Live UP-DOWN ask spread (upAsk - downAsk). Positive = UP leading. */
  spreadNow: number | null;
  /** 5-second trend of the UP-DOWN spread. */
  spreadTrend: TrendStats | null;
  filters: {
    booksReady: boolean;
    // divergenceOk is logged but NOT a gate — removed from decision
    priceBandOk: boolean;
    liquidityOk: boolean;
    spreadOk: boolean;
    sampleCountOk: boolean;
    spreadMoveOk: boolean;
    // positiveRatioOk and negativeRatioOk are logged only — removed from gate
    positiveRatioOk: boolean;
    negativeRatioOk: boolean;
  };
};

type PairSignal = {
  pairSide: Side;
  pairPrice: number;
  pairCost: number;
};

type PairEvaluation = {
  signal: PairSignal | null;
  pairSide: Side;
  pairAsk: number | null;
  pairLiquidity: number;
  pairSpread: number | null;
  currentAsk: number | null;
  pairCost: number | null;
  oppositeTrend: TrendStats | null;
  currentTrend: TrendStats | null;
  filters: {
    bookReady: boolean;
    liquidityOk: boolean;
    spreadOk: boolean;
    pairCostOk: boolean;
    oppositeTrendReady: boolean;
    currentTrendReady: boolean;
    oppositeMoveOk: boolean;
    oppositeStrengthOk: boolean;
    currentMoveOk: boolean;
    currentWeakeningOk: boolean;
    takeoverOk: boolean;
  };
};

type PositionState = {
  side: Side;
  tokenId: string;
  entryPrice: number;
  shares: number;
  takeProfitPrice: number;
};

type StrategyState = {
  entryPending: boolean;
  pairPending: boolean;
  position: PositionState | null;
  paired: boolean;
  finished: boolean;
};

const SHARES = 5;
const ENTRY_DELAY_MS = 30_000;          // wait 30s after market open before scanning
const ENTRY_TREND_WINDOW_MS = 5_000;   // measure spread trend over 5s for entry
const TREND_WINDOW_MS = 30_000;        // individual side history retention (used by pair-check)
const REVERSAL_WINDOW_MS = 12_000;     // window for pair-building reversal check
const MIN_ENTRY_REMAINING_SECS = 90;
const MIN_ENTRY_TREND_SAMPLES = 4;     // ≥4 data-points in the 5s spread window to trust trend
const MIN_TREND_SAMPLES = 20;          // kept for pair-check reversal window
const MIN_ENTRY_PRICE = 0.25;          // widened band (was 0.60)
const MAX_ENTRY_PRICE = 0.75;          // widened band (was 0.80)
const TAKE_PROFIT_DELTA = 0.05;
const MAX_PAIR_COST = 0.99;
const MIN_SPREAD_MOVE = 0.01;          // minimum spread (upAsk-downAsk) delta over 5s to confirm trend (loose)
const MIN_REVERSAL_MOVE = 0.03;
const MIN_LIQUIDITY = 25;
const MAX_SPREAD = 0.03;
// MAX_DIVERGENCE is kept for logging; divergence is no longer a gate
const MAX_DIVERGENCE = 12;

function otherSide(side: Side): Side {
  return side === "UP" ? "DOWN" : "UP";
}

function roundPrice(price: number): number {
  return Math.min(0.99, Math.max(0.01, Number(price.toFixed(2))));
}

function pushPricePoint(
  history: PricePoint[],
  price: number,
  now: number,
  windowMs: number = TREND_WINDOW_MS,
): void {
  history.push({ ts: now, price });

  while (history.length > 0 && now - history[0]!.ts > windowMs) {
    history.shift();
  }
}

function getTrendStats(history: PricePoint[], windowMs: number): TrendStats | null {
  if (history.length < 2) return null;

  const cutoff = history[history.length - 1]!.ts - windowMs;
  const window = history.filter((point) => point.ts >= cutoff);
  if (window.length < 2) return null;

  let positiveSteps = 0;
  let negativeSteps = 0;

  for (let index = 1; index < window.length; index++) {
    const delta = window[index]!.price - window[index - 1]!.price;
    if (delta > 0) positiveSteps++;
    if (delta < 0) negativeSteps++;
  }

  const stepCount = window.length - 1;
  return {
    delta: Number((window[window.length - 1]!.price - window[0]!.price).toFixed(2)),
    positiveRatio: stepCount > 0 ? positiveSteps / stepCount : 0,
    negativeRatio: stepCount > 0 ? negativeSteps / stepCount : 0,
    sampleCount: window.length,
  };
}

function getQuote(ctx: StrategyContext, side: Side) {
  const ask = ctx.orderBook.bestAskInfo(side);
  const bid = ctx.orderBook.bestBidInfo(side);
  return {
    askPrice: ask?.price ?? null,
    askLiquidity: ask?.liquidity ?? 0,
    bidPrice: bid?.price ?? null,
    spread:
      ask?.price != null && bid?.price != null
        ? Number((ask.price - bid.price).toFixed(2))
        : null,
  };
}

function formatNumber(value: number | null | undefined, digits = 2): string {
  return value == null ? "n/a" : value.toFixed(digits);
}

function formatRatio(value: number | null | undefined): string {
  return value == null ? "n/a" : `${(value * 100).toFixed(0)}%`;
}

function formatFlag(name: string, value: boolean): string {
  return `${name}=${value ? "Y" : "N"}`;
}

function buildEntryDecisionLog(evaluation: EntryEvaluation): string {
  const filters = evaluation.filters;
  return [
    `leader=${evaluation.leader ?? "n/a"}`,
    `upAsk=${formatNumber(evaluation.upAsk)}`,
    `downAsk=${formatNumber(evaluation.downAsk)}`,
    `spreadNow=${formatNumber(evaluation.spreadNow)}`,
    `leaderAsk=${formatNumber(evaluation.leaderAsk)}`,
    `leaderLiq=${formatNumber(evaluation.leaderLiquidity)}`,
    `leaderSpread=${formatNumber(evaluation.leaderSpread)}`,
    // divergence: logged for reference, not a gate
    `div=${formatNumber(evaluation.divergence)}`,
    // spread5s = change in (upAsk-downAsk) over last 5s — positive means UP gaining, negative means DOWN gaining
    `spread5s=${formatNumber(evaluation.spreadTrend?.delta)}`,
    `upSteps5s=${formatRatio(evaluation.spreadTrend?.positiveRatio)}`,
    `downSteps5s=${formatRatio(evaluation.spreadTrend?.negativeRatio)}`,
    `samples5s=${evaluation.spreadTrend?.sampleCount ?? 0}`,
    formatFlag("books", filters.booksReady),
    // div flag is informational only
    `div>12=${evaluation.divergence != null && evaluation.divergence > MAX_DIVERGENCE ? "Y" : "N"}`,
    formatFlag("band", filters.priceBandOk),
    formatFlag("liq", filters.liquidityOk),
    formatFlag("spread", filters.spreadOk),
    formatFlag("samples", filters.sampleCountOk),
    formatFlag("move", filters.spreadMoveOk),
    // pos/neg are informational only
    `pos=${formatRatio(evaluation.spreadTrend?.positiveRatio)}`,
    `neg=${formatRatio(evaluation.spreadTrend?.negativeRatio)}`,
    `decision=${evaluation.signal ? "ENTER" : "WAIT"}`,
  ].join(" | ");
}

function buildPairDecisionLog(evaluation: PairEvaluation): string {
  const filters = evaluation.filters;
  return [
    `pairSide=${evaluation.pairSide}`,
    `pairAsk=${formatNumber(evaluation.pairAsk)}`,
    `pairLiq=${formatNumber(evaluation.pairLiquidity)}`,
    `pairSpread=${formatNumber(evaluation.pairSpread)}`,
    `currentAsk=${formatNumber(evaluation.currentAsk)}`,
    `pairCost=${formatNumber(evaluation.pairCost)}`,
    `oppMove12s=${formatNumber(evaluation.oppositeTrend?.delta)}`,
    `oppUpSteps=${formatRatio(evaluation.oppositeTrend?.positiveRatio)}`,
    `currMove12s=${formatNumber(evaluation.currentTrend?.delta)}`,
    `currDownSteps=${formatRatio(evaluation.currentTrend?.negativeRatio)}`,
    formatFlag("book", filters.bookReady),
    formatFlag("liq", filters.liquidityOk),
    formatFlag("spread", filters.spreadOk),
    formatFlag("cost", filters.pairCostOk),
    formatFlag("oppTrend", filters.oppositeTrendReady),
    formatFlag("currTrend", filters.currentTrendReady),
    formatFlag("oppMove", filters.oppositeMoveOk),
    formatFlag("oppStrength", filters.oppositeStrengthOk),
    formatFlag("currMove", filters.currentMoveOk),
    formatFlag("currWeak", filters.currentWeakeningOk),
    formatFlag("takeover", filters.takeoverOk),
    `decision=${evaluation.signal ? "PAIR" : "HOLD"}`,
  ].join(" | ");
}

function evaluateEntry(
  ctx: StrategyContext,
  spreadHistory: PricePoint[],
): EntryEvaluation {
  const divergence = ctx.ticker.divergence ?? null;

  const up = getQuote(ctx, "UP");
  const down = getQuote(ctx, "DOWN");
  const booksReady = up.askPrice != null && down.askPrice != null;

  // Spread = upAsk - downAsk. Positive → UP is pricier (market favours UP).
  // A RISING spread means UP is gaining; a FALLING spread means DOWN is gaining.
  const spreadNow =
    booksReady ? Number((up.askPrice! - down.askPrice!).toFixed(2)) : null;

  // 5-second trend of the spread.  Positive delta → UP trending.  Negative → DOWN.
  const spreadTrend = getTrendStats(spreadHistory, ENTRY_TREND_WINDOW_MS);

  // Determine entry direction from the 5-second spread slope.
  let leader: Side | null = null;
  if (spreadTrend != null) {
    if (spreadTrend.delta > 0) leader = "UP";
    else if (spreadTrend.delta < 0) leader = "DOWN";
  }
  // Fall back to current snapshot if the spread is exactly flat (rare).
  if (leader == null && spreadNow != null) {
    leader = spreadNow >= 0 ? "UP" : "DOWN";
  }

  const leaderQuote = leader === "UP" ? up : leader === "DOWN" ? down : null;

  const filters = {
    booksReady,
    // priceBandOk: check the side we intend to buy
    priceBandOk:
      leaderQuote?.askPrice != null &&
      leaderQuote.askPrice >= MIN_ENTRY_PRICE &&
      leaderQuote.askPrice <= MAX_ENTRY_PRICE,
    liquidityOk: leaderQuote != null && leaderQuote.askLiquidity >= MIN_LIQUIDITY,
    spreadOk: leaderQuote?.spread != null && leaderQuote.spread <= MAX_SPREAD,
    // At least MIN_ENTRY_TREND_SAMPLES points in the 5s window
    sampleCountOk: spreadTrend != null && spreadTrend.sampleCount >= MIN_ENTRY_TREND_SAMPLES,
    // Spread must have moved at least MIN_SPREAD_MOVE in the 5s window
    spreadMoveOk: spreadTrend != null && Math.abs(spreadTrend.delta) >= MIN_SPREAD_MOVE,
    // Informational only — not gating the signal
    positiveRatioOk: spreadTrend != null && spreadTrend.positiveRatio >= 0.5,
    negativeRatioOk: spreadTrend != null && spreadTrend.negativeRatio <= 0.5,
  };

  // Divergence is logged but intentionally NOT a gate.
  const signal =
    leader != null &&
    leaderQuote?.askPrice != null &&
    filters.booksReady &&
    filters.priceBandOk &&
    filters.liquidityOk &&
    filters.spreadOk &&
    filters.sampleCountOk &&
    filters.spreadMoveOk
      ? {
          side: leader,
          ask: leaderQuote.askPrice,
          liquidity: leaderQuote.askLiquidity,
        }
      : null;

  return {
    signal,
    leader,
    leaderAsk: leaderQuote?.askPrice ?? null,
    leaderLiquidity: leaderQuote?.askLiquidity ?? 0,
    leaderSpread: leaderQuote?.spread ?? null,
    upAsk: up.askPrice,
    downAsk: down.askPrice,
    divergence,
    spreadNow,
    spreadTrend,
    filters,
  };
}

function evaluatePair(
  ctx: StrategyContext,
  position: PositionState,
  histories: Record<Side, PricePoint[]>,
): PairEvaluation {
  const pairSide = otherSide(position.side);
  const pairQuote = getQuote(ctx, pairSide);
  const currentQuote = getQuote(ctx, position.side);
  const pairCost =
    pairQuote.askPrice != null
      ? roundPrice(position.entryPrice + pairQuote.askPrice)
      : null;
  const oppositeTrend = getTrendStats(histories[pairSide], REVERSAL_WINDOW_MS);
  const currentTrend = getTrendStats(histories[position.side], REVERSAL_WINDOW_MS);
  const oppositeTakingOver =
    currentQuote.askPrice == null ||
    (pairQuote.askPrice != null && pairQuote.askPrice >= currentQuote.askPrice);

  const filters = {
    bookReady: pairQuote.askPrice != null,
    liquidityOk: pairQuote.askLiquidity >= MIN_LIQUIDITY,
    spreadOk: pairQuote.spread != null && pairQuote.spread <= MAX_SPREAD,
    pairCostOk: pairCost != null && pairCost < MAX_PAIR_COST,
    oppositeTrendReady: oppositeTrend != null,
    currentTrendReady: currentTrend != null,
    oppositeMoveOk: oppositeTrend != null && oppositeTrend.delta >= MIN_REVERSAL_MOVE,
    oppositeStrengthOk:
      oppositeTrend != null && oppositeTrend.positiveRatio >= 0.6,
    currentMoveOk:
      currentTrend != null && currentTrend.delta <= -MIN_REVERSAL_MOVE,
    currentWeakeningOk:
      currentTrend != null && currentTrend.negativeRatio >= 0.5,
    takeoverOk: Boolean(oppositeTakingOver),
  };

  const signal =
    pairQuote.askPrice != null &&
    pairCost != null &&
    filters.bookReady &&
    filters.liquidityOk &&
    filters.spreadOk &&
    filters.pairCostOk &&
    filters.oppositeTrendReady &&
    filters.currentTrendReady &&
    filters.oppositeMoveOk &&
    filters.oppositeStrengthOk &&
    filters.currentMoveOk &&
    filters.currentWeakeningOk &&
    filters.takeoverOk
      ? { pairSide, pairPrice: pairQuote.askPrice, pairCost }
      : null;

  return {
    signal,
    pairSide,
    pairAsk: pairQuote.askPrice,
    pairLiquidity: pairQuote.askLiquidity,
    pairSpread: pairQuote.spread,
    currentAsk: currentQuote.askPrice,
    pairCost,
    oppositeTrend,
    currentTrend,
    filters,
  };
}

function getPendingTakeProfitIds(ctx: StrategyContext, position: PositionState): string[] {
  return ctx.pendingOrders
    .filter(
      (order) =>
        order.action === "sell" &&
        order.tokenId === position.tokenId &&
        order.price === position.takeProfitPrice,
    )
    .map((order) => order.orderId);
}

function releaseStrategy(
  release: () => void,
  state: StrategyState,
  interval: NodeJS.Timeout,
): void {
  if (state.finished) return;
  state.finished = true;
  clearInterval(interval);
  release();
}

export const trendPair: Strategy = async (ctx) => {
  if (Env.get("PROD")) {
    ctx.log(
      "[trend-pair] This strategy is specially designed for simulation only. " +
        "If you still want to run it in production, remove this guard and make " +
        "the necessary changes to the strategy logic as per your needs.",
      "red",
    );
    process.exit(1);
  }

  const release = ctx.hold();
  const histories: Record<Side, PricePoint[]> = { UP: [], DOWN: [] };
  // Spread = upAsk - downAsk sampled every second; used for 5-second entry trend.
  const spreadHistory: PricePoint[] = [];
  const state: StrategyState = {
    entryPending: false,
    pairPending: false,
    position: null,
    paired: false,
    finished: false,
  };

  let busy = false;
  let lastEntryDecisionLog = "";
  let lastPairDecisionLog = "";

  const logDecisionIfChanged = (
    next: string,
    last: "entry" | "pair",
    color: "dim" | "yellow" | "cyan" = "dim",
  ) => {
    if (last === "entry") {
      if (next === lastEntryDecisionLog) return;
      lastEntryDecisionLog = next;
    } else {
      if (next === lastPairDecisionLog) return;
      lastPairDecisionLog = next;
    }
    ctx.log(next, color);
  };

  const interval = setInterval(() => {
    if (busy || state.finished) return;

    void (async () => {
      busy = true;

      try {
        const now = Date.now();
        const remaining = Math.floor((ctx.slotEndMs - now) / 1000);

        const upAsk = ctx.orderBook.bestAskInfo("UP")?.price;
        const downAsk = ctx.orderBook.bestAskInfo("DOWN")?.price;

        if (upAsk != null) pushPricePoint(histories.UP, upAsk, now);
        if (downAsk != null) pushPricePoint(histories.DOWN, downAsk, now);
        // Track spread for entry trend detection (5s window).
        if (upAsk != null && downAsk != null) {
          pushPricePoint(spreadHistory, upAsk - downAsk, now, ENTRY_TREND_WINDOW_MS);
        }

        if (remaining <= 0) {
          releaseStrategy(release, state, interval);
          return;
        }

        if (!state.position && !state.entryPending && remaining <= MIN_ENTRY_REMAINING_SECS) {
          ctx.log(
            `[${ctx.slug}] trend-pair: no clean trend before ${MIN_ENTRY_REMAINING_SECS}s remaining — standing down`,
            "yellow",
          );
          releaseStrategy(release, state, interval);
          return;
        }

        if (
          !state.position &&
          !state.entryPending &&
          now >= ctx.slotStartMs + ENTRY_DELAY_MS
        ) {
          const evaluation = evaluateEntry(ctx, spreadHistory);
          logDecisionIfChanged(
            `[${ctx.slug}] trend-pair: entry-check | ${buildEntryDecisionLog(evaluation)}`,
            "entry",
          );

          const signal = evaluation.signal;
          if (signal) {
            state.entryPending = true;
            const tokenId = signal.side === "UP" ? ctx.clobTokenIds[0] : ctx.clobTokenIds[1];
            const takeProfitPrice = roundPrice(signal.ask + TAKE_PROFIT_DELTA);

            ctx.log(
              `[${ctx.slug}] trend-pair: BUY ${signal.side} @ ${signal.ask.toFixed(2)} after 30s trend confirmation`,
              "cyan",
            );

            ctx.postOrders([
              {
                req: {
                  tokenId,
                  action: "buy",
                  price: signal.ask,
                  shares: SHARES,
                },
                expireAtMs: ctx.slotEndMs - 30_000,
                onFilled(filledShares) {
                  state.entryPending = false;
                  state.position = {
                    side: signal.side,
                    tokenId,
                    entryPrice: signal.ask,
                    shares: filledShares,
                    takeProfitPrice,
                  };

                  ctx.log(
                    `[${ctx.slug}] trend-pair: BUY ${signal.side} filled @ ${signal.ask.toFixed(2)} (${filledShares} shares)`,
                    "green",
                  );
                  ctx.log(
                    `[${ctx.slug}] trend-pair: exit-plan | entry=${signal.ask.toFixed(2)} | target=${takeProfitPrice.toFixed(2)} | targetMove=+${TAKE_PROFIT_DELTA.toFixed(2)} | shares=${filledShares}`,
                    "cyan",
                  );

                  ctx.postOrders([
                    {
                      req: {
                        tokenId,
                        action: "sell",
                        price: takeProfitPrice,
                        shares: filledShares,
                      },
                      expireAtMs: ctx.slotEndMs,
                      onFilled() {
                        ctx.log(
                          `[${ctx.slug}] trend-pair: take-profit SELL filled @ ${takeProfitPrice.toFixed(2)} | exitMove=+${(takeProfitPrice - signal.ask).toFixed(2)} | shares=${filledShares}`,
                          "green",
                        );
                        state.position = null;
                        releaseStrategy(release, state, interval);
                      },
                      onExpired() {
                        ctx.log(
                          `[${ctx.slug}] trend-pair: take-profit SELL expired @ ${takeProfitPrice.toFixed(2)} — exit not achieved, holding inventory into resolution`,
                          "yellow",
                        );
                      },
                      onFailed(reason) {
                        ctx.log(
                          `[${ctx.slug}] trend-pair: take-profit SELL failed (${reason})`,
                          "red",
                        );
                      },
                    },
                  ]);
                },
                onExpired() {
                  state.entryPending = false;
                  ctx.log(
                    `[${ctx.slug}] trend-pair: entry BUY ${signal.side} expired — waiting for the next trend`,
                    "yellow",
                  );
                },
                onFailed(reason) {
                  state.entryPending = false;
                  ctx.log(
                    `[${ctx.slug}] trend-pair: entry BUY ${signal.side} failed (${reason})`,
                    "red",
                  );
                },
              },
            ]);
          }
        }

        if (state.position && !state.paired && !state.pairPending) {
          const evaluation = evaluatePair(ctx, state.position, histories);
          logDecisionIfChanged(
            `[${ctx.slug}] trend-pair: pair-check | entry=${state.position.entryPrice.toFixed(2)} | ${buildPairDecisionLog(evaluation)}`,
            "pair",
          );

          const pairSignal = evaluation.signal;
          if (!pairSignal) return;

          state.pairPending = true;
          const pendingTakeProfitIds = getPendingTakeProfitIds(ctx, state.position);

          if (pendingTakeProfitIds.length > 0) {
            ctx.log(
              `[${ctx.slug}] trend-pair: reversal detected — canceling take-profit sell before pairing`,
              "yellow",
            );
            await ctx.cancelOrders(pendingTakeProfitIds);
          }

          if (!state.position) {
            state.pairPending = false;
            return;
          }

          const pairTokenId =
            pairSignal.pairSide === "UP" ? ctx.clobTokenIds[0] : ctx.clobTokenIds[1];

          ctx.log(
            `[${ctx.slug}] trend-pair: reversal confirmed — BUY ${pairSignal.pairSide} @ ${pairSignal.pairPrice.toFixed(2)} to lock pair cost ${pairSignal.pairCost.toFixed(2)} | moveAgainstEntry=${(pairSignal.pairPrice - state.position.entryPrice).toFixed(2)}`,
            "cyan",
          );

          ctx.postOrders([
            {
              req: {
                tokenId: pairTokenId,
                action: "buy",
                price: pairSignal.pairPrice,
                shares: state.position.shares,
              },
              expireAtMs: ctx.slotEndMs,
              onFilled(filledShares) {
                state.pairPending = false;
                state.paired = true;
                ctx.log(
                  `[${ctx.slug}] trend-pair: paired with ${filledShares} ${pairSignal.pairSide} shares @ ${pairSignal.pairPrice.toFixed(2)} — waiting for resolution`,
                  "green",
                );
                releaseStrategy(release, state, interval);
              },
              onExpired() {
                state.pairPending = false;
                ctx.log(
                  `[${ctx.slug}] trend-pair: pair BUY ${pairSignal.pairSide} expired — keeping original position`,
                  "yellow",
                );
              },
              onFailed(reason) {
                state.pairPending = false;
                ctx.log(
                  `[${ctx.slug}] trend-pair: pair BUY ${pairSignal.pairSide} failed (${reason})`,
                  "red",
                );
              },
            },
          ]);
        }
      } finally {
        busy = false;
      }
    })();
  }, 1000);

  return () => {
    clearInterval(interval);
    release();
  };
};