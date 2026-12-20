import { parseSlugInfo } from "./parse";
import type { ParsedRun } from "./types";

export type SessionMarket = {
  run: ParsedRun;
  label: string;
  hasTrade: boolean;
  pnl: number | null;
};

export type RunSession = {
  id: string;
  strategy: string | null;
  asset: string | null;
  duration: string | null;
  startMs: number;
  endMs: number;
  markets: SessionMarket[];
  totalMarkets: number;
  tradedMarkets: number;
  zeroTradeMarkets: number;
  wins: number;
  losses: number;
  skipped: number;
  incomplete: number;
  spend: number;
  pnl: number;
};

function durationToMs(duration: string | null): number {
  if (!duration) return 5 * 60_000;
  const m = duration.match(/^(\d+)([mh])$/i);
  if (!m) return 5 * 60_000;
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value <= 0) return 5 * 60_000;
  return m[2].toLowerCase() === "h" ? value * 3_600_000 : value * 60_000;
}

function marketLabel(run: ParsedRun): string {
  const date = new Date(run.startTime);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function runHasTrade(run: ParsedRun): boolean {
  return run.raw.some(
    (e) =>
      e.type === "order" &&
      e.action === "buy" &&
      e.status === "filled" &&
      typeof e.shares === "number" &&
      e.shares > 0,
  );
}

export function groupRunsIntoSessions(runs: ParsedRun[]): RunSession[] {
  const sorted = [...runs].sort((a, b) => a.startTime - b.startTime);
  if (sorted.length === 0) return [];

  const sessions: ParsedRun[][] = [];
  let current: ParsedRun[] = [];

  for (const run of sorted) {
    const info = parseSlugInfo(run.slug);

    if (current.length === 0) {
      current.push(run);
      continue;
    }

    const prev = current[current.length - 1]!;
    const prevInfo = parseSlugInfo(prev.slug);
    const expectedMs = durationToMs(info.duration ?? prevInfo.duration);
    const gapMs = run.startTime - prev.startTime;

    const strategyChanged = (prev.strategy ?? "") !== (run.strategy ?? "");
    const assetChanged = prevInfo.asset !== info.asset;
    const durationChanged = prevInfo.duration !== info.duration;
    const gapTooLarge = gapMs > expectedMs * 2;

    if (strategyChanged || assetChanged || durationChanged || gapTooLarge) {
      sessions.push(current);
      current = [run];
      continue;
    }

    current.push(run);
  }

  if (current.length > 0) sessions.push(current);

  return sessions
    .map((sessionRuns, idx) => {
      const first = sessionRuns[0]!;
      const last = sessionRuns[sessionRuns.length - 1]!;
      const info = parseSlugInfo(first.slug);

      const markets: SessionMarket[] = sessionRuns.map((run) => {
        const hasTrade = runHasTrade(run);
        return {
          run,
          label: marketLabel(run),
          hasTrade,
          pnl: run.resolution ? run.resolution.pnl : null,
        };
      });

      let tradedMarkets = 0;
      let wins = 0;
      let losses = 0;
      let skipped = 0;
      let incomplete = 0;
      let spend = 0;
      let pnl = 0;

      for (const m of markets) {
        if (m.hasTrade) tradedMarkets++;
        if (!m.run.resolution) {
          incomplete++;
          continue;
        }
        spend += m.run.spend;
        pnl += m.run.resolution.pnl;
        if (m.run.outcome === "win") wins++;
        else if (m.run.outcome === "loss") losses++;
        else skipped++;
      }

      return {
        id: `${first.filename}-${last.filename}-${idx}`,
        strategy: first.strategy,
        asset: info.asset,
        duration: info.duration,
        startMs: first.startTime,
        endMs: last.startTime,
        markets,
        totalMarkets: markets.length,
        tradedMarkets,
        zeroTradeMarkets: markets.length - tradedMarkets,
        wins,
        losses,
        skipped,
        incomplete,
        spend,
        pnl,
      } satisfies RunSession;
    })
    .sort((a, b) => b.startMs - a.startMs);
}
