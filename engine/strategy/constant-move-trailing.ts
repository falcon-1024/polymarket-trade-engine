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
  sampleCount: number;
};

type EntryCandidate = {
  side: Side;
  ask: number;
  liquidity: number;
  spread: number;
  trend: TrendStats;
  score: number;
};

type PositionState = {
  side: Side;
  tokenId: string;
  shares: number;
  entryPrice: number;
  stopLossPrice: number;
  highestPrice: number;
  preStopReverseSeenAtMs: number | null;
};

type StrategyState = {
  entryPending: boolean;
  exitPending: boolean;
  position: PositionState | null;
  completedTrades: number;
  lastPostExitLogMs: number;
  finished: boolean;
};

const SHARES = 5;
const SAMPLE_MS = 1_000;
const TREND_WINDOW_MS = 45_000;
const ENTRY_SCAN_DELAY_MS = 20_000;
const ENTRY_TARGET_PRICE = 0.75;
const ENTRY_BAND = 0.03;
const ENTRY_MIN_REMAINING_SECS = 120;
const ENTRY_CUTOFF_REMAINING_SECS = 75;
const MIN_TREND_SAMPLES = 20;
const MIN_TREND_DELTA = 0.06;
const MIN_POSITIVE_RATIO = 0.25;
const MIN_STOP_LOSS_FLOOR = 0.55;
const MIN_LIQUIDITY = 20;
const MAX_SPREAD = 0.03;
const TRAILING_OFFSET = 0.10;
const TRAILING_STEP = 0.1;
const FORCE_EXIT_REMAINING_SECS = 20;
const PRE_STOP_WINDOW_MS = 10_000;
const STOP_BREAK_CONTINUE_THRESHOLD = 0.02;
const POST_EXIT_LOG_INTERVAL_MS = 5_000;
const TAKE_PROFIT_MIN_PRICE = 0.9;
const TAKE_PROFIT_MA_WINDOW_MS = 30_000;
const TAKE_PROFIT_REVERSAL_GAP = 0.03;

function oppositeSide(side: Side): Side {
  return side === "UP" ? "DOWN" : "UP";
}

function movingAverage(history: PricePoint[], windowMs: number): number | null {
  if (history.length === 0) return null;
  const now = history[history.length - 1]!.ts;
  const cutoff = now - windowMs;
  const window = history.filter((point) => point.ts >= cutoff);
  if (window.length === 0) return null;

  const sum = window.reduce((acc, point) => acc + point.price, 0);
  return sum / window.length;
}

function roundPrice(value: number): number {
  return Math.min(0.99, Math.max(0.01, Number(value.toFixed(2))));
}

function pushPricePoint(
  history: PricePoint[],
  price: number,
  now: number,
  windowMs: number,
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

  for (let i = 1; i < window.length; i++) {
    const delta = window[i]!.price - window[i - 1]!.price;
    if (delta > 0) positiveSteps++;
  }

  const stepCount = window.length - 1;
  return {
    delta: Number((window[window.length - 1]!.price - window[0]!.price).toFixed(2)),
    positiveRatio: stepCount > 0 ? positiveSteps / stepCount : 0,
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

function evaluateEntry(
  ctx: StrategyContext,
  histories: Record<Side, PricePoint[]>,
): {
  signal: EntryCandidate | null;
  details: string;
} {
  const candidates: EntryCandidate[] = [];
  const filterLog: Partial<Record<Side, string>> = {};

  for (const side of ["UP", "DOWN"] as const) {
    const quote = getQuote(ctx, side);
    const trend = getTrendStats(histories[side], TREND_WINDOW_MS);
    if (quote.askPrice == null || quote.spread == null || trend == null) continue;

    const inEntryBand =
      quote.askPrice >= ENTRY_TARGET_PRICE - ENTRY_BAND &&
      quote.askPrice <= ENTRY_TARGET_PRICE + ENTRY_BAND;
    const spreadOk = quote.spread <= MAX_SPREAD;
    const liquidityOk = quote.askLiquidity >= MIN_LIQUIDITY;
    const sampleOk = trend.sampleCount >= MIN_TREND_SAMPLES;
    const trendMoveOk = trend.delta >= MIN_TREND_DELTA;
    const consistencyOk = trend.positiveRatio >= MIN_POSITIVE_RATIO;

    if (!inEntryBand || !spreadOk || !liquidityOk || !sampleOk || !trendMoveOk || !consistencyOk) {
      // Log which filter(s) blocked entry for this side
      filterLog[side] = [
        `band:${inEntryBand ? "OK" : "FAIL"}`,
        `spread:${spreadOk ? "OK" : "FAIL"}`,
        `liq:${liquidityOk ? "OK" : "FAIL"}`,
        `samples:${sampleOk ? "OK" : "FAIL"}`,
        `delta:${trendMoveOk ? "OK" : "FAIL"}`,
        `consistency:${consistencyOk ? "OK" : "FAIL"}`,
      ].join(",");
      continue;
    }

    const score = Number((trend.delta * trend.positiveRatio).toFixed(4));
    candidates.push({
      side,
      ask: quote.askPrice,
      liquidity: quote.askLiquidity,
      spread: quote.spread,
      trend,
      score,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const signal = candidates[0] ?? null;

  const upQuote = getQuote(ctx, "UP");
  const downQuote = getQuote(ctx, "DOWN");
  const upTrend = getTrendStats(histories.UP, TREND_WINDOW_MS);
  const downTrend = getTrendStats(histories.DOWN, TREND_WINDOW_MS);

  const upFilter = filterLog.UP ?? "";
  const downFilter = filterLog.DOWN ?? "";

  const details = [
    `upAsk=${upQuote.askPrice?.toFixed(2) ?? "n/a"}`,
    `upDelta45s=${upTrend?.delta?.toFixed(2) ?? "n/a"}`,
    `upPos45s=${upTrend != null ? `${(upTrend.positiveRatio * 100).toFixed(0)}%` : "n/a"}`,
    upFilter ? `up[${upFilter}]` : null,
    `downAsk=${downQuote.askPrice?.toFixed(2) ?? "n/a"}`,
    `downDelta45s=${downTrend?.delta?.toFixed(2) ?? "n/a"}`,
    `downPos45s=${downTrend != null ? `${(downTrend.positiveRatio * 100).toFixed(0)}%` : "n/a"}`,
    downFilter ? `down[${downFilter}]` : null,
    `decision=${signal ? `ENTER-${signal.side}` : "WAIT"}`,
  ].filter(Boolean).join(" | ");

  return { signal, details };
}

function computeTrailingStop(entryPrice: number, highestPrice: number): number {
  const baseStop = entryPrice - TRAILING_OFFSET;
  const steppedStop = Math.floor(highestPrice / TRAILING_STEP) * TRAILING_STEP - TRAILING_OFFSET;
  return roundPrice(Math.max(MIN_STOP_LOSS_FLOOR, Math.max(baseStop, steppedStop)));
}

function releaseStrategy(
  state: StrategyState,
  interval: NodeJS.Timeout,
  release: () => void,
): void {
  if (state.finished) return;
  state.finished = true;
  clearInterval(interval);
  release();
}

function pendingSellIds(ctx: StrategyContext, tokenId: string): string[] {
  return ctx.pendingOrders
    .filter((order) => order.action === "sell" && order.tokenId === tokenId)
    .map((order) => order.orderId);
}

export const constantMoveTrailing: Strategy = async (ctx) => {
  if (Env.get("PROD")) {
    ctx.log(
      "[constant-move-trailing] This strategy is specially designed for simulation only. " +
        "If you still want to run it in production, remove this guard and make " +
        "the necessary changes to the strategy logic as per your needs.",
      "red",
    );
    process.exit(1);
  }

  const release = ctx.hold();
  const histories: Record<Side, PricePoint[]> = { UP: [], DOWN: [] };
  const state: StrategyState = {
    entryPending: false,
    exitPending: false,
    position: null,
    completedTrades: 0,
    lastPostExitLogMs: 0,
    finished: false,
  };
  let busy = false;
  let lastDecisionLog = "";

  const interval = setInterval(() => {
    if (busy || state.finished) return;

    void (async () => {
      busy = true;
      try {
        const now = Date.now();
        const remaining = Math.floor((ctx.slotEndMs - now) / 1000);

        const upAsk = ctx.orderBook.bestAskInfo("UP")?.price;
        const downAsk = ctx.orderBook.bestAskInfo("DOWN")?.price;
        if (upAsk != null) pushPricePoint(histories.UP, upAsk, now, TREND_WINDOW_MS);
        if (downAsk != null) pushPricePoint(histories.DOWN, downAsk, now, TREND_WINDOW_MS);

        if (remaining <= 0) {
          releaseStrategy(state, interval, release);
          return;
        }

        if (!state.position && !state.entryPending && !state.exitPending && state.completedTrades === 0) {
          if (remaining <= ENTRY_CUTOFF_REMAINING_SECS) {
            ctx.log(
              `[${ctx.slug}] constant-move-trailing: no qualified setup before ${ENTRY_CUTOFF_REMAINING_SECS}s remaining — standing down`,
              "yellow",
            );
            releaseStrategy(state, interval, release);
            return;
          }

          if (now >= ctx.slotStartMs + ENTRY_SCAN_DELAY_MS && remaining >= ENTRY_MIN_REMAINING_SECS) {
            const evaluation = evaluateEntry(ctx, histories);
            const decisionLog = `[${ctx.slug}] constant-move-trailing: entry-check | ${evaluation.details}`;
            if (decisionLog !== lastDecisionLog) {
              lastDecisionLog = decisionLog;
              ctx.log(decisionLog, "dim");
            }

            if (evaluation.signal) {
              const signal = evaluation.signal;
              const tokenId = signal.side === "UP" ? ctx.clobTokenIds[0] : ctx.clobTokenIds[1];
              state.entryPending = true;

              ctx.log(
                `[${ctx.slug}] constant-move-trailing: BUY ${signal.side} @ ${signal.ask.toFixed(2)} | trend45s=${signal.trend.delta.toFixed(2)} | consistency=${(signal.trend.positiveRatio * 100).toFixed(0)}%`,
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
                  expireAtMs: ctx.slotEndMs - 25_000,
                  onFilled(filledShares) {
                    state.entryPending = false;
                    const stopLoss = computeTrailingStop(signal.ask, signal.ask);
                    state.position = {
                      side: signal.side,
                      tokenId,
                      shares: filledShares,
                      entryPrice: signal.ask,
                      stopLossPrice: stopLoss,
                      highestPrice: signal.ask,
                      preStopReverseSeenAtMs: null,
                    };

                    ctx.log(
                      `[${ctx.slug}] constant-move-trailing: BUY filled ${signal.side} @ ${signal.ask.toFixed(2)} (${filledShares} shares) | initialSL=${stopLoss.toFixed(2)}`,
                      "green",
                    );
                  },
                  onExpired() {
                    state.entryPending = false;
                    ctx.log(
                      `[${ctx.slug}] constant-move-trailing: entry BUY ${signal.side} expired`,
                      "yellow",
                    );
                  },
                  onFailed(reason) {
                    state.entryPending = false;
                    ctx.log(
                      `[${ctx.slug}] constant-move-trailing: entry BUY ${signal.side} failed (${reason})`,
                      "red",
                    );
                  },
                },
              ]);
            }
          }
        }

        if (state.position && !state.exitPending) {
          const position = state.position;
          const quote = getQuote(ctx, position.side);
          const oppositeTrend = getTrendStats(histories[oppositeSide(position.side)], TREND_WINDOW_MS);
          const oppositeTrendStrong =
            oppositeTrend != null &&
            oppositeTrend.delta >= MIN_TREND_DELTA &&
            oppositeTrend.positiveRatio >= MIN_POSITIVE_RATIO;
          const nearStop =
            quote.askPrice != null && quote.askPrice <= position.stopLossPrice + 0.03;

          if (
            position.preStopReverseSeenAtMs == null &&
            nearStop &&
            oppositeTrendStrong
          ) {
            position.preStopReverseSeenAtMs = now;
            ctx.log(
              `[${ctx.slug}] constant-move-trailing: pre-stop reverse signal observed (${oppositeSide(position.side)} trend strengthening)`,
              "yellow",
            );
          }

          const ma30 = movingAverage(histories[position.side], TAKE_PROFIT_MA_WINDOW_MS);
          const takeProfitReversal =
            quote.askPrice != null &&
            ma30 != null &&
            position.highestPrice >= TAKE_PROFIT_MIN_PRICE &&
            quote.askPrice <= ma30 - TAKE_PROFIT_REVERSAL_GAP;

          if (quote.askPrice != null && quote.askPrice > position.highestPrice) {
            position.highestPrice = quote.askPrice;
            const nextStop = computeTrailingStop(position.entryPrice, position.highestPrice);
            if (nextStop > position.stopLossPrice) {
              const prev = position.stopLossPrice;
              position.stopLossPrice = nextStop;
              ctx.log(
                `[${ctx.slug}] constant-move-trailing: trail update | ${position.side} price=${position.highestPrice.toFixed(2)} | SL ${prev.toFixed(2)} -> ${nextStop.toFixed(2)}`,
                "cyan",
              );
            }
          }

          const stopHit = quote.askPrice != null && quote.askPrice <= position.stopLossPrice;
          const forceExit = remaining <= FORCE_EXIT_REMAINING_SECS;
          if (!stopHit && !forceExit && !takeProfitReversal) return;

          state.exitPending = true;
          state.position = null;

          const recentReverseSignal =
            position.preStopReverseSeenAtMs != null &&
            now - position.preStopReverseSeenAtMs <= PRE_STOP_WINDOW_MS;
          const continuedDownAfterStop =
            stopHit &&
            quote.askPrice != null &&
            quote.askPrice <= position.stopLossPrice - STOP_BREAK_CONTINUE_THRESHOLD;
          const fastExit = stopHit && (recentReverseSignal || continuedDownAfterStop);

          const reason = forceExit
            ? `time exit (${remaining}s remaining)`
            : takeProfitReversal
              ? `take-profit MA reversal (price=${quote.askPrice?.toFixed(2) ?? "n/a"}, ma30=${ma30?.toFixed(2) ?? "n/a"})`
            : `stop loss hit (${quote.askPrice?.toFixed(2) ?? "n/a"} <= ${position.stopLossPrice.toFixed(2)})`;
          const sellPrice = roundPrice(
            fastExit
              ? (quote.bidPrice ?? position.stopLossPrice - 0.03)
              : (quote.bidPrice != null ? quote.bidPrice + 0.01 : position.stopLossPrice - 0.01),
          );

          ctx.log(
            `[${ctx.slug}] constant-move-trailing: ${reason}${fastExit ? " | fast-exit" : ""} — SELL ${position.side} @ ${sellPrice.toFixed(2)}`,
            forceExit ? "yellow" : "red",
          );

          ctx.postOrders([
            {
              req: {
                tokenId: position.tokenId,
                action: "sell",
                price: sellPrice,
                shares: position.shares,
                orderType: fastExit ? "FOK" : "GTC",
              },
              expireAtMs: ctx.slotEndMs,
              onFilled() {
                ctx.log(
                  `[${ctx.slug}] constant-move-trailing: SELL filled @ ${sellPrice.toFixed(2)} — continue monitoring until slot end`,
                  "green",
                );
                state.exitPending = false;
                state.completedTrades += 1;
                state.lastPostExitLogMs = 0;
              },
              async onExpired() {
                ctx.log(
                  `[${ctx.slug}] constant-move-trailing: SELL expired — triggering emergency sell`,
                  "red",
                );
                const ids = pendingSellIds(ctx, position.tokenId);
                if (ids.length > 0) {
                  await ctx.emergencySells(ids);
                }
                state.exitPending = false;
                state.completedTrades += 1;
                state.lastPostExitLogMs = 0;
              },
              async onFailed(reason) {
                ctx.log(
                  `[${ctx.slug}] constant-move-trailing: SELL failed (${reason}) — triggering emergency sell`,
                  "red",
                );
                const ids = pendingSellIds(ctx, position.tokenId);
                if (ids.length > 0) {
                  await ctx.emergencySells(ids);
                }
                state.exitPending = false;
                state.completedTrades += 1;
                state.lastPostExitLogMs = 0;
              },
            },
          ]);
        }

        if (!state.position && state.completedTrades > 0 && !state.exitPending) {
          if (now - state.lastPostExitLogMs >= POST_EXIT_LOG_INTERVAL_MS) {
            const upQuote = getQuote(ctx, "UP");
            const downQuote = getQuote(ctx, "DOWN");
            ctx.log(
              `[${ctx.slug}] constant-move-trailing: post-exit monitor | remaining=${remaining}s | upAsk=${upQuote.askPrice?.toFixed(2) ?? "n/a"} | downAsk=${downQuote.askPrice?.toFixed(2) ?? "n/a"}`,
              "dim",
            );
            state.lastPostExitLogMs = now;
          }
        }
      } finally {
        busy = false;
      }
    })();
  }, SAMPLE_MS);

  return () => {
    clearInterval(interval);
    release();
  };
};
