import type { Strategy } from "./types.ts";
import { simulationStrategy } from "./simulation.ts";
import { lateEntry } from "./late-entry.ts";
import { trendPair } from "./trend-pair.ts";
import { constantMoveTrailing } from "./constant-move-trailing.ts";
import {
  cmtBaselineTuned,
  cmtBinanceSupportTuned,
  cmtFixed05PeakFocused,
} from "./cmt-tuned.ts";

export const strategies: Record<string, Strategy> = {
  "simulation": simulationStrategy,
  "late-entry": lateEntry,
  "trend-pair": trendPair,
  "constant-move-trailing": constantMoveTrailing,
  "cmt-baseline-tuned": cmtBaselineTuned,
  "cmt-binance-support-tuned": cmtBinanceSupportTuned,
  "cmt-fixed05-peak-focused": cmtFixed05PeakFocused,
};

export const DEFAULT_STRATEGY = "simulation";

export type { Strategy, StrategyContext } from "./types.ts";
