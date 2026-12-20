import type { Strategy, StrategyContext } from "./types.ts";
import { Env } from "../../utils/config.ts";

type Side = "UP" | "DOWN";
type Mode = "baseline" | "binance-support" | "fixed05-peak";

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

type TunedConfig = {
  strategyName: string;
  mode: Mode;
  shares: number;
  sampleMs: number;
  trendWindowMs: number;
  entryScanDelayMs: number;
  entryTargetPrice: number;
  entryBand: number;
  entryMinRemainingSecs: number;
  entryCutoffRemainingSecs: number;
  minTrendSamples: number;
  minTrendDelta: number;
  minPositiveRatio: number;
  minStopLossFloor: number;
  minLiquidity: number;
  maxSpread: number;
  trailingOffset: number;
  trailingStep: number;
  forceExitRemainingSecs: number;
  preStopWindowMs: number;
  stopBreakContinueThreshold: number;
  postExitLogIntervalMs: number;
  takeProfitMinPrice: number;
  takeProfitMaWindowMs: number;
  takeProfitReversalGap: number;
  enableTakeProfitMa: boolean;
  fixedStop?: number;
  peakArmPrice?: number;
  peakReversalGap?: number;
  binanceInitialStop?: number;
  binanceSharpMovePct?: number;
  polyOppositeMove?: number;
};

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
  cfg: TunedConfig,
): {
  signal: EntryCandidate | null;
  details: string;
} {
  const candidates: EntryCandidate[] = [];
  const filterLog: Partial<Record<Side, string>> = {};

  for (const side of ["UP", "DOWN"] as const) {
    const quote = getQuote(ctx, side);
    const trend = getTrendStats(histories[side], cfg.trendWindowMs);
    if (quote.askPrice == null || quote.spread == null || trend == null) continue;

    const inEntryBand =
      quote.askPrice >= cfg.entryTargetPrice - cfg.entryBand &&
      quote.askPrice <= cfg.entryTargetPrice + cfg.entryBand;
    const spreadOk = quote.spread <= cfg.maxSpread;
    const sampleOk = trend.sampleCount >= cfg.minTrendSamples;
    const trendMoveOk = trend.delta >= cfg.minTrendDelta;
    const consistencyOk = trend.positiveRatio >= cfg.minPositiveRatio;

    if (!inEntryBand || !spreadOk || !sampleOk || !trendMoveOk || !consistencyOk) {
      filterLog[side] = [
        `band:${inEntryBand ? "OK" : "FAIL"}`,
        `spread:${spreadOk ? "OK" : "FAIL"}`,
        `liq:${quote.askLiquidity >= cfg.minLiquidity ? "OK" : "FAIL"}`,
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
  const upTrend = getTrendStats(histories.UP, cfg.trendWindowMs);
  const downTrend = getTrendStats(histories.DOWN, cfg.trendWindowMs);

  const upFilter = filterLog.UP ?? "";
  const downFilter = filterLog.DOWN ?? "";

  const details = [
    `upAsk=${upQuote.askPrice?.toFixed(2) ?? "n/a"}`,
    `upDelta=${upTrend?.delta?.toFixed(2) ?? "n/a"}`,
    `upPos=${upTrend != null ? `${(upTrend.positiveRatio * 100).toFixed(0)}%` : "n/a"}`,
    upFilter ? `up[${upFilter}]` : null,
    `downAsk=${downQuote.askPrice?.toFixed(2) ?? "n/a"}`,
    `downDelta=${downTrend?.delta?.toFixed(2) ?? "n/a"}`,
    `downPos=${downTrend != null ? `${(downTrend.positiveRatio * 100).toFixed(0)}%` : "n/a"}`,
    downFilter ? `down[${downFilter}]` : null,
    `decision=${signal ? `ENTER-${signal.side}` : "WAIT"}`,
  ].filter(Boolean).join(" | ");

  return { signal, details };
}

function computeTrailingStop(entryPrice: number, highestPrice: number, cfg: TunedConfig): number {
  const baseStop = entryPrice - cfg.trailingOffset;
  const steppedStop = Math.floor(highestPrice / cfg.trailingStep) * cfg.trailingStep - cfg.trailingOffset;
  return roundPrice(Math.max(cfg.minStopLossFloor, Math.max(baseStop, steppedStop)));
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

function detectSupportLevel(history: PricePoint[], currentAsk: number): number | null {
  if (history.length < 12) return null;

  const counts = new Map<number, number>();
  for (const p of history) {
    const lvl = Number(p.price.toFixed(2));
    counts.set(lvl, (counts.get(lvl) ?? 0) + 1);
  }

  let best: number | null = null;
  for (const [lvl, count] of counts.entries()) {
    if (count < 3) continue;
    if (lvl > currentAsk - 0.02) continue;
    if (best == null || lvl > best) best = lvl;
  }

  return best;
}

function priceAgo(history: PricePoint[], targetTs: number): number | null {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]!.ts <= targetTs) return history[i]!.price;
  }
  return null;
}

function makeCmtTuned(cfg: TunedConfig): Strategy {
  return async (ctx) => {
    if (Env.get("PROD")) {
      ctx.log(
        `[${cfg.strategyName}] strategy is simulation-first; remove this guard only after explicit production hardening`,
        "red",
      );
      process.exit(1);
    }

    const release = ctx.hold();
    const histories: Record<Side, PricePoint[]> = { UP: [], DOWN: [] };
    const binanceHistory: PricePoint[] = [];
    const sideAskHistory: PricePoint[] = [];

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
          const binanceNow = ctx.ticker.binancePrice;

          if (upAsk != null) pushPricePoint(histories.UP, upAsk, now, cfg.trendWindowMs);
          if (downAsk != null) pushPricePoint(histories.DOWN, downAsk, now, cfg.trendWindowMs);
          if (binanceNow != null) pushPricePoint(binanceHistory, binanceNow, now, 30_000);

          if (remaining <= 0) {
            releaseStrategy(state, interval, release);
            return;
          }

          if (!state.position && !state.entryPending && !state.exitPending && state.completedTrades === 0) {
            if (remaining <= cfg.entryCutoffRemainingSecs) {
              ctx.log(
                `[${ctx.slug}] ${cfg.strategyName}: no qualified setup before ${cfg.entryCutoffRemainingSecs}s remaining — standing down`,
                "yellow",
              );
              releaseStrategy(state, interval, release);
              return;
            }

            if (now >= ctx.slotStartMs + cfg.entryScanDelayMs && remaining >= cfg.entryMinRemainingSecs) {
              const evaluation = evaluateEntry(ctx, histories, cfg);
              const decisionLog = `[${ctx.slug}] ${cfg.strategyName}: entry-check | ${evaluation.details}`;
              if (decisionLog !== lastDecisionLog) {
                lastDecisionLog = decisionLog;
                ctx.log(decisionLog, "dim");
              }

              if (evaluation.signal) {
                const signal = evaluation.signal;
                const tokenId = signal.side === "UP" ? ctx.clobTokenIds[0] : ctx.clobTokenIds[1];
                state.entryPending = true;

                ctx.log(
                  `[${ctx.slug}] ${cfg.strategyName}: BUY ${signal.side} @ ${signal.ask.toFixed(2)} | trend=${signal.trend.delta.toFixed(2)} | consistency=${(signal.trend.positiveRatio * 100).toFixed(0)}%`,
                  "cyan",
                );

                ctx.postOrders([
                  {
                    req: {
                      tokenId,
                      action: "buy",
                      price: signal.ask,
                      shares: cfg.shares,
                    },
                    expireAtMs: ctx.slotEndMs - 25_000,
                    onFilled(filledShares) {
                      state.entryPending = false;
                      let stopLoss: number;
                      if (cfg.mode === "baseline") {
                        stopLoss = computeTrailingStop(signal.ask, signal.ask, cfg);
                      } else if (cfg.mode === "binance-support") {
                        stopLoss = cfg.binanceInitialStop ?? 0.5;
                      } else {
                        stopLoss = cfg.fixedStop ?? 0.5;
                      }

                      state.position = {
                        side: signal.side,
                        tokenId,
                        shares: filledShares,
                        entryPrice: signal.ask,
                        stopLossPrice: stopLoss,
                        highestPrice: signal.ask,
                        preStopReverseSeenAtMs: null,
                      };

                      sideAskHistory.length = 0;
                      sideAskHistory.push({ ts: now, price: signal.ask });

                      ctx.log(
                        `[${ctx.slug}] ${cfg.strategyName}: BUY filled ${signal.side} @ ${signal.ask.toFixed(2)} (${filledShares} shares) | initialSL=${stopLoss.toFixed(2)}`,
                        "green",
                      );
                    },
                    onExpired() {
                      state.entryPending = false;
                      ctx.log(
                        `[${ctx.slug}] ${cfg.strategyName}: entry BUY ${signal.side} expired`,
                        "yellow",
                      );
                    },
                    onFailed(reason) {
                      state.entryPending = false;
                      ctx.log(
                        `[${ctx.slug}] ${cfg.strategyName}: entry BUY ${signal.side} failed (${reason})`,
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
            const oppositeTrend = getTrendStats(histories[oppositeSide(position.side)], cfg.trendWindowMs);
            const oppositeTrendStrong =
              oppositeTrend != null &&
              oppositeTrend.delta >= cfg.minTrendDelta &&
              oppositeTrend.positiveRatio >= cfg.minPositiveRatio;
            const nearStop =
              quote.askPrice != null && quote.askPrice <= position.stopLossPrice + 0.03;

            if (
              position.preStopReverseSeenAtMs == null &&
              nearStop &&
              oppositeTrendStrong
            ) {
              position.preStopReverseSeenAtMs = now;
              ctx.log(
                `[${ctx.slug}] ${cfg.strategyName}: pre-stop reverse signal observed (${oppositeSide(position.side)} trend strengthening: delta=${oppositeTrend?.delta?.toFixed(2) ?? "n/a"}, pos=${oppositeTrend != null ? `${(oppositeTrend.positiveRatio * 100).toFixed(0)}%` : "n/a"})`,
                "yellow",
              );
            }

            if (quote.askPrice == null) return;
            pushPricePoint(sideAskHistory, quote.askPrice, now, cfg.trendWindowMs);

            if (quote.askPrice > position.highestPrice) {
              position.highestPrice = quote.askPrice;
            }

            if (cfg.mode === "baseline") {
              const nextStop = computeTrailingStop(position.entryPrice, position.highestPrice, cfg);
              if (nextStop > position.stopLossPrice) {
                const prev = position.stopLossPrice;
                position.stopLossPrice = nextStop;
                ctx.log(
                  `[${ctx.slug}] ${cfg.strategyName}: trail update | ${position.side} price=${position.highestPrice.toFixed(2)} | SL ${prev.toFixed(2)} -> ${nextStop.toFixed(2)}`,
                  "cyan",
                );
              }
            }

            if (cfg.mode === "binance-support") {
              const support = detectSupportLevel(sideAskHistory, quote.askPrice);
              if (support != null && support > position.stopLossPrice) {
                const prev = position.stopLossPrice;
                position.stopLossPrice = support;
                ctx.log(
                  `[${ctx.slug}] ${cfg.strategyName}: support level update | ${position.side} SL ${prev.toFixed(2)} -> ${support.toFixed(2)} (detected level)`,
                  "cyan",
                );
              }
            }

            const ma30 = movingAverage(histories[position.side], cfg.takeProfitMaWindowMs);
            const takeProfitReversal =
              cfg.enableTakeProfitMa &&
              quote.askPrice != null &&
              ma30 != null &&
              position.highestPrice >= cfg.takeProfitMinPrice &&
              quote.askPrice <= ma30 - cfg.takeProfitReversalGap;

            const rawStopHit = quote.askPrice <= position.stopLossPrice;

            let binanceReversalHit = false;
            if (cfg.mode === "binance-support") {
              const oldPx = priceAgo(binanceHistory, now - 10_000);
              if (
                binanceNow != null &&
                oldPx != null &&
                oldPx > 0 &&
                rawStopHit
              ) {
                const ret = (binanceNow - oldPx) / oldPx;
                const sharpReversal =
                  (position.side === "UP" && ret <= -(cfg.binanceSharpMovePct ?? 0.001)) ||
                  (position.side === "DOWN" && ret >= (cfg.binanceSharpMovePct ?? 0.001));
                const polyOpposite =
                  (position.side === "UP" && quote.askPrice <= position.entryPrice - (cfg.polyOppositeMove ?? 0.02)) ||
                  (position.side === "DOWN" && quote.askPrice >= position.entryPrice + (cfg.polyOppositeMove ?? 0.02));
                binanceReversalHit = sharpReversal && polyOpposite;
              }
            }

            const peakReversalHit =
              cfg.mode === "fixed05-peak" &&
              position.highestPrice >= (cfg.peakArmPrice ?? 0.94) &&
              quote.askPrice <= position.highestPrice - (cfg.peakReversalGap ?? 0.02);

            const stopHit = cfg.mode === "binance-support" ? false : rawStopHit;
            const forceExit = remaining <= cfg.forceExitRemainingSecs;

            if (!stopHit && !forceExit && !takeProfitReversal && !binanceReversalHit && !peakReversalHit) {
              return;
            }

            state.exitPending = true;
            state.position = null;

            const recentReverseSignal =
              position.preStopReverseSeenAtMs != null &&
              now - position.preStopReverseSeenAtMs <= cfg.preStopWindowMs;
            const continuedDownAfterStop =
              stopHit &&
              quote.askPrice <= position.stopLossPrice - cfg.stopBreakContinueThreshold;
            const fastExit = stopHit && (recentReverseSignal || continuedDownAfterStop);

            const reason = forceExit
              ? `time exit (${remaining}s remaining)`
              : peakReversalHit
                ? `peak reversal (highest=${position.highestPrice.toFixed(2)}, current=${quote.askPrice?.toFixed(2) ?? "n/a"})`
                : binanceReversalHit
                  ? `binance reversal gate (sharp move detected, poly opposite move confirmed)`
                  : takeProfitReversal
                    ? `take-profit MA reversal (price=${quote.askPrice.toFixed(2)}, ma30=${ma30?.toFixed(2) ?? "n/a"})`
                    : `stop loss hit (${quote.askPrice.toFixed(2)} <= ${position.stopLossPrice.toFixed(2)})`;
            ctx.log(
              `[${ctx.slug}] ${cfg.strategyName}: EXIT condition met | ${reason}${recentReverseSignal ? " (recent reverse signal active)" : ""}${continuedDownAfterStop ? " (continued down after stop)" : ""}`,
              "dim",
            );

            const sellPrice = roundPrice(
              fastExit
                ? (quote.bidPrice ?? position.stopLossPrice - 0.03)
                : (quote.bidPrice != null ? quote.bidPrice + 0.01 : position.stopLossPrice - 0.01),
            );

            ctx.log(
              `[${ctx.slug}] ${cfg.strategyName}: ${reason}${fastExit ? " | fast-exit" : ""} — SELL ${position.side} @ ${sellPrice.toFixed(2)}`,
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
                    `[${ctx.slug}] ${cfg.strategyName}: SELL filled @ ${sellPrice.toFixed(2)} — continue monitoring until slot end`,
                    "green",
                  );
                  state.exitPending = false;
                  state.completedTrades += 1;
                  state.lastPostExitLogMs = 0;
                },
                async onExpired() {
                  ctx.log(
                    `[${ctx.slug}] ${cfg.strategyName}: SELL expired — triggering emergency sell`,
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
                async onFailed(reasonText) {
                  ctx.log(
                    `[${ctx.slug}] ${cfg.strategyName}: SELL failed (${reasonText}) — triggering emergency sell`,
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
            if (now - state.lastPostExitLogMs >= cfg.postExitLogIntervalMs) {
              const upQuote = getQuote(ctx, "UP");
              const downQuote = getQuote(ctx, "DOWN");
              ctx.log(
                `[${ctx.slug}] ${cfg.strategyName}: post-exit monitor | remaining=${remaining}s | upAsk=${upQuote.askPrice?.toFixed(2) ?? "n/a"} | downAsk=${downQuote.askPrice?.toFixed(2) ?? "n/a"}`,
                "dim",
              );
              state.lastPostExitLogMs = now;
            }
          }
        } finally {
          busy = false;
        }
      })();
    }, cfg.sampleMs);

    return () => {
      clearInterval(interval);
      release();
    };
  };
}

const COMMON: Omit<TunedConfig, "strategyName" | "mode" | "entryTargetPrice" | "entryBand" | "minTrendDelta" | "minPositiveRatio" | "forceExitRemainingSecs" | "minStopLossFloor" | "trailingOffset" | "enableTakeProfitMa"> = {
  shares: 5,
  sampleMs: 500,
  trendWindowMs: 45_000,
  entryScanDelayMs: 20_000,
  entryMinRemainingSecs: 120,
  entryCutoffRemainingSecs: 75,
  minTrendSamples: 20,
  minLiquidity: 20,
  maxSpread: 0.03,
  trailingStep: 0.1,
  preStopWindowMs: 10_000,
  stopBreakContinueThreshold: 0.02,
  postExitLogIntervalMs: 5_000,
  takeProfitMinPrice: 0.9,
  takeProfitMaWindowMs: 30_000,
  takeProfitReversalGap: 0.03,
};

export const cmtBaselineTuned: Strategy = makeCmtTuned({
  ...COMMON,
  strategyName: "cmt-baseline-tuned",
  mode: "baseline",
  entryTargetPrice: 0.74,
  entryBand: 0.03,
  minTrendDelta: 0.05,
  minPositiveRatio: 0.35,
  minStopLossFloor: 0.55,
  trailingOffset: 0.08,
  forceExitRemainingSecs: 30,
  enableTakeProfitMa: true,
});

export const cmtBinanceSupportTuned: Strategy = makeCmtTuned({
  ...COMMON,
  strategyName: "cmt-binance-support-tuned",
  mode: "binance-support",
  entryTargetPrice: 0.75,
  entryBand: 0.03,
  minTrendDelta: 0.06,
  minPositiveRatio: 0.25,
  minStopLossFloor: 0.5,
  trailingOffset: 0.1,
  forceExitRemainingSecs: 15,
  enableTakeProfitMa: true,
  binanceInitialStop: 0.5,
  binanceSharpMovePct: 0.001,
  polyOppositeMove: 0.02,
});

export const cmtFixed05PeakFocused: Strategy = makeCmtTuned({
  ...COMMON,
  strategyName: "cmt-fixed05-peak-focused",
  mode: "fixed05-peak",
  entryTargetPrice: 0.72,
  entryBand: 0.015,
  minTrendDelta: 0.05,
  minPositiveRatio: 0.35,
  minStopLossFloor: 0.5,
  trailingOffset: 0.1,
  forceExitRemainingSecs: 15,
  enableTakeProfitMa: false,
  fixedStop: 0.5,
  peakArmPrice: 0.94,
  peakReversalGap: 0.02,
});
