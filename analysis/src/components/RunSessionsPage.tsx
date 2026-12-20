import { useEffect, useMemo, useRef, useState } from "react";
import { Chart, registerables } from "chart.js";
import { InfoPanel, type Stat } from "./InfoPanel";
import { formatDateTime, useSettings } from "../settings";
import { groupRunsIntoSessions, type RunSession } from "../runSessions";
import { useChartResize } from "../hooks/useChartResize";
import type { ParsedRun } from "../types";

Chart.register(...registerables);

type Props = {
  runs: ParsedRun[];
};

const fmt$ = (n: number) => `$${n.toFixed(2)}`;
const fmtPnl = (n: number) => (n >= 0 ? `+$${n.toFixed(2)}` : `-$${Math.abs(n).toFixed(2)}`);

export function RunSessionsPage({ runs }: Props) {
  const { tz } = useSettings();
  const sessions = useMemo(() => groupRunsIntoSessions(runs), [runs]);
  const [sessionId, setSessionId] = useState<string>("");

  useEffect(() => {
    if (sessions.length === 0) {
      setSessionId("");
      return;
    }
    if (!sessions.some((s) => s.id === sessionId)) {
      setSessionId(sessions[0]!.id);
    }
  }, [sessions, sessionId]);

  const selected = useMemo(
    () => sessions.find((s) => s.id === sessionId) ?? null,
    [sessions, sessionId],
  );

  const labelFor = (s: RunSession) => {
    const strategy = s.strategy ?? "unknown";
    const from = formatDateTime(s.startMs, tz);
    const pnl = fmtPnl(s.pnl);
    return `${from} — ${strategy} — ${s.totalMarkets} mkts — ${pnl}`;
  };

  return (
    <div className="card">
      <div className="card-header">
        <div className="card-toolbar-left">
          <span className="card-title">RUN SESSION ANALYSIS</span>
          <select
            className="dropdown dropdown-wide"
            value={sessionId}
            onChange={(e) => setSessionId(e.target.value)}
          >
            {sessions.length === 0 && <option value="">No sessions found</option>}
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {labelFor(s)}
              </option>
            ))}
          </select>
        </div>
      </div>

      {!selected ? (
        <div className="rd-empty">
          No session data available for current filters.
        </div>
      ) : (
        <RunSessionChart session={selected} />
      )}
    </div>
  );
}

function RunSessionChart({ session }: { session: RunSession }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const chartRef = useRef<Chart | null>(null);
  useChartResize(chartRef, canvasRef);

  useEffect(() => {
    if (!canvasRef.current) return;
    chartRef.current?.destroy();

    let cumulative = 0;
    const cumulativeData = session.markets.map((m) => {
      const v = m.pnl ?? 0;
      cumulative += v;
      return Number(cumulative.toFixed(4));
    });

    const pnlData = session.markets.map((m) => m.pnl ?? 0);
    const barColors = session.markets.map((m) => {
      if (!m.hasTrade) return "#64748b";
      if ((m.pnl ?? 0) > 0) return "#22c55e";
      if ((m.pnl ?? 0) < 0) return "#ef4444";
      return "#f59e0b";
    });

    chartRef.current = new Chart(canvasRef.current, {
      type: "bar",
      data: {
        labels: session.markets.map((_m, idx) => `${idx + 1}`),
        datasets: [
          {
            type: "bar",
            label: "Market PnL",
            data: pnlData,
            backgroundColor: barColors,
            borderWidth: 0,
            yAxisID: "y",
          },
          {
            type: "line",
            label: "Cumulative PnL",
            data: cumulativeData,
            borderColor: "#38bdf8",
            backgroundColor: "transparent",
            borderWidth: 2,
            pointRadius: 0,
            pointHoverRadius: 4,
            tension: 0.2,
            yAxisID: "y1",
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { labels: { color: "#94a3b8", font: { size: 11 } } },
          tooltip: {
            backgroundColor: "#0f172a",
            borderColor: "#334155",
            borderWidth: 1,
            titleColor: "#94a3b8",
            bodyColor: "#cbd5e1",
            callbacks: {
              title: (items) => {
                const idx = items[0]?.dataIndex ?? 0;
                const m = session.markets[idx];
                return `Market ${idx + 1} · ${m?.run.slug ?? ""}`;
              },
              beforeBody: (items) => {
                const idx = items[0]?.dataIndex ?? 0;
                const m = session.markets[idx];
                if (!m) return [];
                return [
                  `strategy: ${m.run.strategy ?? "unknown"}`,
                  `outcome: ${m.run.outcome}`,
                  `traded: ${m.hasTrade ? "yes" : "no"}`,
                ];
              },
            },
          },
        },
        scales: {
          x: {
            ticks: { color: "#64748b", maxRotation: 0, autoSkip: true },
            grid: { color: "#1e293b" },
            title: { display: true, text: "Market Index In Session", color: "#64748b" },
          },
          y: {
            position: "left",
            ticks: { color: "#64748b" },
            grid: { color: "#334155" },
            title: { display: true, text: "Per-market PnL (USD)", color: "#64748b" },
          },
          y1: {
            position: "right",
            ticks: { color: "#38bdf8" },
            grid: { drawOnChartArea: false },
            title: { display: true, text: "Cumulative PnL (USD)", color: "#38bdf8" },
          },
        },
      },
    });

    return () => {
      chartRef.current?.destroy();
      chartRef.current = null;
    };
  }, [session]);

  const stats: Stat[] = [
    { label: "Markets", value: session.totalMarkets },
    { label: "Traded", value: session.tradedMarkets, badgeClass: "win" },
    { label: "Zero Trade", value: session.zeroTradeMarkets, badgeClass: "muted" },
    { label: "Wins", value: session.wins, badgeClass: "win" },
    { label: "Losses", value: session.losses, badgeClass: "loss" },
    { label: "Skipped", value: session.skipped },
    { label: "Incomplete", value: session.incomplete, badgeClass: "muted" },
    { label: "Spend", value: fmt$(session.spend) },
    {
      label: "Total PnL",
      value: fmtPnl(session.pnl),
      badgeClass: session.pnl >= 0 ? "win" : "loss",
    },
  ];

  return (
    <div className="card-body">
      <div className="card-chart">
        <canvas ref={canvasRef} />
      </div>
      <div className="card-side">
        <InfoPanel
          title="SESSION"
          stats={stats}
          fromMs={session.startMs}
          toMs={session.endMs}
          footer="Bars show per-market PnL; cyan line shows cumulative PnL across the session."
        />
      </div>
    </div>
  );
}
