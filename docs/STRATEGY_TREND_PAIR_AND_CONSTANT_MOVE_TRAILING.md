# Trend Pair and Constant Move Trailing Strategy Specification

## 1. Purpose and Scope

This document is an implementation-grade specification for two strategies used in this engine:

- trend-pair
- constant-move-trailing

It is intended to be sufficient for building a separate trading bot that reproduces the same behavior, including:

- filter logic
- state transitions
- order placement and callbacks
- fail/expiry handling
- logging semantics
- optional monitoring and analytics

This document reflects the strategy behavior currently implemented in:

- engine/strategy/trend-pair.ts
- engine/strategy/constant-move-trailing.ts
- engine/strategy/types.ts

## 2. Runtime and Interface Contract

Both strategies run under a shared strategy context with these critical fields and APIs:

- slug: unique market slug, used in all strategy logs
- slotStartMs / slotEndMs: market time boundaries
- clobTokenIds: [upTokenId, downTokenId]
- orderBook.bestAskInfo(side) / bestBidInfo(side)
- ticker.divergence and external ticker prices
- postOrders([{ req, expireAtMs, onFilled, onExpired, onFailed }])
- cancelOrders(orderIds)
- emergencySells(orderIds)
- hold() -> release(): lifecycle hold
- pendingOrders: active placed orders
- orderHistory: historical filled orders

Order request shape used by both strategies:

- action: buy | sell
- tokenId
- price
- shares
- orderType (optional): GTC | FOK

Important lifecycle semantics:

- Strategy must call hold() at start and release when done.
- Strategy loop runs once per second.
- If remaining <= 0 seconds, strategy should release and stop.
- onExpired and onFailed callbacks are the fallback safety rails.

## 3. Shared Utilities and Conventions

### 3.1 Price Normalization

Both strategies normalize prices to two decimals and clamp to [0.01, 0.99].

Implementation rule:

- roundPrice(x) = min(0.99, max(0.01, round(x, 2)))

### 3.2 Quote Snapshot

For a side (UP/DOWN), derive:

- askPrice, askLiquidity from best ask
- bidPrice from best bid
- spread = askPrice - bidPrice (rounded 2dp), null if either missing

### 3.3 Trend Stats

Given a list of timestamped prices and a lookback window:

- delta = lastPrice - firstPrice in window (2dp)
- positiveRatio = positive steps / total steps
- negativeRatio (trend-pair only) = negative steps / total steps
- sampleCount = number of points in window

If fewer than 2 points exist, trend is null.

### 3.4 Logging Style

All lines are structured and prefix with:

- [slug] strategy-name: event | key=value ...

Color semantics used by the current implementation:

- green: filled/completed positive flow
- yellow: expiry, caution, standing down
- red: failures, stop loss events, emergency flow
- cyan: active trade intent/updates
- dim: periodic diagnostics and decision checks

## 4. Strategy A: trend-pair

## 4.1 Concept

trend-pair is a two-phase strategy:

1. Enter a directional side after a short-term spread-trend confirmation.
2. Try normal take-profit.
3. If reversal is confirmed, buy the opposite side to build a complete pair under a cost cap.

This strategy is simulation-only by default and exits process if PROD mode is enabled unless guard is removed.

## 4.2 Constants

Entry and trend constants:

- SHARES = 5
- ENTRY_DELAY_MS = 30_000
- ENTRY_TREND_WINDOW_MS = 5_000
- TREND_WINDOW_MS = 30_000
- REVERSAL_WINDOW_MS = 12_000
- MIN_ENTRY_REMAINING_SECS = 90
- MIN_ENTRY_TREND_SAMPLES = 4
- MIN_TREND_SAMPLES = 20 (used in pair reversal windows)
- MIN_ENTRY_PRICE = 0.25
- MAX_ENTRY_PRICE = 0.75
- TAKE_PROFIT_DELTA = 0.05
- MAX_PAIR_COST = 0.99
- MIN_SPREAD_MOVE = 0.01
- MIN_REVERSAL_MOVE = 0.03
- MIN_LIQUIDITY = 25
- MAX_SPREAD = 0.03
- MAX_DIVERGENCE = 12 (informational in logs only, not a gate)

## 4.3 Data and State

Maintains:

- per-side ask histories: histories.UP, histories.DOWN
- spreadHistory: (upAsk - downAsk), sampled every second, 5s retention for entry slope

State machine fields:

- entryPending: entry order posted, waiting callback
- pairPending: pair-building order posted, waiting callback
- position: null or { side, tokenId, entryPrice, shares, takeProfitPrice }
- paired: true after opposite side bought
- finished: loop termination guard

## 4.4 Entry Decision Logic

Entry uses spread slope, not raw side delta directly.

Spread definition:

- spreadNow = upAsk - downAsk
- spreadTrend.delta over 5s:
  - > 0 means UP gaining
  - < 0 means DOWN gaining

Leader side:

- if spreadTrend.delta > 0 => leader = UP
- if spreadTrend.delta < 0 => leader = DOWN
- if delta == 0 and spreadNow available: fallback leader by sign(spreadNow)

Filters:

- booksReady: both asks available
- priceBandOk: leader ask in [0.25, 0.75]
- liquidityOk: leader ask liquidity >= 25
- spreadOk: leader spread <= 0.03
- sampleCountOk: spread trend sampleCount >= 4
- spreadMoveOk: abs(spreadTrend.delta) >= 0.01
- positiveRatioOk / negativeRatioOk: informational only
- divergence and MAX_DIVERGENCE: informational only

Entry signal triggers only if all hard gates pass:

- booksReady
- priceBandOk
- liquidityOk
- spreadOk
- sampleCountOk
- spreadMoveOk

Entry order behavior:

- BUY leader side at leader ask
- shares = 5
- expireAtMs = slotEndMs - 30_000

On entry fill:

- save position
- compute takeProfitPrice = round(entry + 0.05)
- immediately post take-profit SELL at takeProfitPrice, same shares

Take-profit sell behavior:

- expireAtMs = slotEndMs
- onFilled: clear position and release strategy
- onExpired: log yellow, keep position to resolution
- onFailed: log red, keep position

Standing down behavior:

- if no position and no pending entry and remaining <= 90s => log standing down and release

## 4.5 Pair/Reversal Logic

If position exists and not already paired and not pairPending:

1. Evaluate opposite side pair build using evaluatePair.
2. If pair signal exists:
   - cancel pending take-profit sells for current token/target price
   - post BUY for opposite side

Pair evaluation inputs:

- pairSide = otherSide(position.side)
- pairQuote = quote(pairSide)
- currentQuote = quote(position.side)
- pairCost = round(entryPrice + pairQuote.ask)
- oppositeTrend over 12s on pairSide history
- currentTrend over 12s on current side history
- oppositeTakingOver = pairAsk >= currentAsk (or currentAsk missing)

Pair filters (all required):

- bookReady: pair ask exists
- liquidityOk: pair liquidity >= 25
- spreadOk: pair spread <= 0.03
- pairCostOk: pairCost < 0.99
- oppositeTrendReady: opposite trend exists
- currentTrendReady: current trend exists
- oppositeMoveOk: oppositeTrend.delta >= 0.03
- oppositeStrengthOk: oppositeTrend.positiveRatio >= 0.6
- currentMoveOk: currentTrend.delta <= -0.03
- currentWeakeningOk: currentTrend.negativeRatio >= 0.5
- takeoverOk: opposite side taking over

On pair fill:

- paired = true
- log paired
- release strategy (wait for resolution payout path)

On pair expiry/failure:

- clear pairPending and continue holding original position

## 4.6 trend-pair Log Contract

Core messages emitted:

- entry-check with detailed filter and trend fields
- BUY intent and BUY filled
- exit-plan summary (entry/target delta)
- take-profit SELL filled / expired / failed
- pair-check with full reversal filters
- reversal confirmed BUY opposite
- paired success / pair expired / pair failed
- standing down

Diagnostics are deduplicated:

- entry-check lines only logged when content changes
- pair-check lines only logged when content changes

## 4.7 trend-pair Pseudocode

```text
init state, histories, spreadHistory
hold lifecycle

every 1s:
  update remaining
  update side histories
  if both asks present: update spreadHistory with (upAsk-downAsk)

  if remaining <= 0: release

  if no position and no pending entry and remaining <= 90:
    log standing down
    release

  if no position and no pending entry and now >= slotStart+30s:
    eval entry
    log dedup entry-check
    if entry signal:
      post buy entry (expires slotEnd-30s)
      onFilled:
        store position
        post take-profit sell
        onTPFill -> release

  if position and not paired and not pairPending:
    eval pair reversal
    log dedup pair-check
    if pair signal:
      cancel TP orders
      post buy opposite side
      onFilled -> paired=true, release
```

## 5. Strategy B: constant-move-trailing

## 5.1 Concept

constant-move-trailing is a single-trade momentum strategy with:

- side selection by strongest momentum score
- dynamic trailing stop
- support floor for SL
- optional fast-exit behavior on adverse reversal near stop
- optional take-profit via 30s MA reversal after 0.90+
- continued post-exit logging until slot end

Simulation-only guard is enabled by default.

## 5.2 Constants

Core timing and entry:

- SHARES = 5
- SAMPLE_MS = 1_000
- TREND_WINDOW_MS = 45_000
- ENTRY_SCAN_DELAY_MS = 20_000
- ENTRY_TARGET_PRICE = 0.75
- ENTRY_BAND = 0.03 (entry band [0.72, 0.78])
- ENTRY_MIN_REMAINING_SECS = 120
- ENTRY_CUTOFF_REMAINING_SECS = 75
- MIN_TREND_SAMPLES = 20
- MIN_TREND_DELTA = 0.06
- MIN_POSITIVE_RATIO = 0.25
- MIN_LIQUIDITY = 20
- MAX_SPREAD = 0.03

Stop and exit:

- TRAILING_OFFSET = 0.10
- TRAILING_STEP = 0.1
- MIN_STOP_LOSS_FLOOR = 0.55
- FORCE_EXIT_REMAINING_SECS = 20

Adverse/fast-exit:

- PRE_STOP_WINDOW_MS = 10_000
- STOP_BREAK_CONTINUE_THRESHOLD = 0.02

Take-profit reversal:

- TAKE_PROFIT_MIN_PRICE = 0.9
- TAKE_PROFIT_MA_WINDOW_MS = 30_000
- TAKE_PROFIT_REVERSAL_GAP = 0.03

Monitoring:

- POST_EXIT_LOG_INTERVAL_MS = 5_000

## 5.3 Data and State

Maintains:

- per-side 45-second ask price histories

Position object:

- side
- tokenId
- shares
- entryPrice
- stopLossPrice
- highestPrice
- preStopReverseSeenAtMs (nullable)

Global state:

- entryPending
- exitPending
- position
- completedTrades
- lastPostExitLogMs
- finished

Entry is locked after one completed trade in a slot:

- new entry allowed only when completedTrades == 0 and no exit pending

## 5.4 Entry Logic

For both sides independently:

- require quote and trend available
- compute filters:
  - inEntryBand
  - spreadOk
  - liquidityOk
  - sampleOk
  - trendMoveOk
  - consistencyOk

Hard gate:

- all six filters must pass

Score:

- score = trend.delta * trend.positiveRatio
- select highest-score side among passing candidates

Entry details log includes:

- up/down ask, trend delta, positive ratio
- per-side filter breakdown when waiting
- final decision ENTER-side or WAIT

Entry order:

- BUY at ask
- shares 5
- expiry slotEndMs - 25_000

On fill:

- initial stop = computeTrailingStop(entry, entry)
- set position and log initial SL

Standing down:

- if no position and no pending entry and remaining <= 75 => release

## 5.5 Trailing Stop and Exit Logic

Trailing stop formula:

- baseStop = entryPrice - 0.10
- steppedStop = floor(highestPrice / 0.1) * 0.1 - 0.10
- stopLoss = round(max(0.55, baseStop, steppedStop))

When new highs occur:

- update highestPrice
- recompute stop
- if stop increased, emit trail update log

Exit triggers:

- stopHit: ask <= stopLoss
- forceExit: remaining <= 20s
- takeProfitReversal:
  - 30s MA available on position side
  - highestPrice reached >= 0.90
  - current ask <= MA30 - 0.03

If none true, continue holding.

When exiting:

- set exitPending=true
- clear position immediately (avoid concurrent management)

Fast-exit conditions (stop-hit only):

- recentReverseSignal:
  - preStopReverseSeenAtMs exists and is within last 10s
- continuedDownAfterStop:
  - ask <= stopLoss - 0.02

If either true, fastExit=true.

Sell pricing:

- fastExit: sellPrice = bidPrice or stopLoss - 0.03 fallback
- normal: sellPrice = bidPrice + 0.01 or stopLoss - 0.01 fallback
- always rounded with roundPrice

Sell order type:

- fastExit => FOK
- normal => GTC

Sell callback behavior:

- onFilled: mark completedTrades+=1, clear exitPending, continue logging until slot end
- onExpired/onFailed: trigger emergencySells on pending sell ids, then same completion state

## 5.6 Pre-stop Reverse Marker

While in position, strategy tracks opposite-side trend over 45s.

If all true:

- no prior marker
- nearStop (ask <= stop + 0.03)
- opposite trend strong (delta >= 0.06 and positiveRatio >= 0.25)

Then set preStopReverseSeenAtMs = now and log pre-stop reverse observed.

This marker feeds fast-exit behavior when stop eventually hits.

## 5.7 Post-exit Monitoring

After a trade completes in a slot:

- strategy does not release immediately
- every 5 seconds, emit dim post-exit monitor log:
  - remaining seconds
  - up ask
  - down ask

This continues until slot end or strategy release due to lifecycle end.

## 5.8 constant-move-trailing Log Contract

Core messages:

- entry-check with per-side filter diagnostics
- BUY intent and BUY filled with initialSL
- trail update lines
- pre-stop reverse signal observed
- SELL reason lines:
  - stop loss hit
  - time exit
  - take-profit MA reversal
  - optional fast-exit marker
- SELL filled / expired / failed with emergency behavior
- post-exit monitor
- standing down

Decision logs are deduplicated by full string content.

## 5.9 constant-move-trailing Pseudocode

```text
init state and histories
hold lifecycle

every 1s:
  update remaining and side histories
  if remaining <= 0: release

  if no position and no entryPending and no exitPending and completedTrades==0:
    if remaining <= 75: standing down + release
    if now >= slotStart+20s and remaining >= 120:
      eval both sides, score best candidate
      log dedup entry-check
      if signal: post buy

  if position and not exitPending:
    maintain highestPrice and trailing stop
    record pre-stop reverse marker when near stop + opposite trend strong
    compute take-profit MA reversal condition
    if stopHit or forceExit or takeProfitReversal:
      choose fastExit when adverse conditions hold
      post sell with FOK (fast) else GTC

  if completed trade and no open position/exit:
    every 5s log post-exit monitor
```

## 6. Building a Separate Bot: Technical Blueprint

## 6.1 Minimal Module Layout

Recommended architecture:

- market-data/
  - order-book adapter
  - ticker adapter
  - market clock and slot scheduler
- strategy/
  - strategy context interface
  - trend-pair implementation
  - constant-move-trailing implementation
- execution/
  - order router (buy/sell)
  - pending-order store
  - cancel and emergency sell helpers
- logging/
  - structured logger
  - session log sink and per-market log sink
- runtime/
  - lifecycle loop (1 second tick)
  - shutdown handling

## 6.2 Required Behavior to Match Existing Strategies

- 1-second scheduling loop
- exact filter thresholds listed above
- deduplicated decision logs
- callback-driven order lifecycle
- expiry and failure callbacks
- emergency sell fallback on failed exits
- lifecycle hold/release semantics

## 6.3 Recommended Event Schema (for analytics)

Emit machine-readable events in parallel to human logs:

- strategy_tick
- entry_check
- entry_signal
- order_posted
- order_filled
- order_expired
- order_failed
- stop_update
- reversal_detected
- pair_check
- pair_signal
- post_exit_monitor
- strategy_release

Useful fields:

- ts, slug, strategy
- side, price, shares, orderType
- remainingSecs
- all filter booleans
- trend metrics (delta, ratio, sampleCount)
- pnl-related estimates

## 7. Optional Monitoring and Alerting

## 7.1 Real-time Dashboards

Track per strategy:

- entry attempts per market
- entry pass-rate by filter
- median and p95 entry-to-fill latency
- stop hits count
- fast-exit activation rate
- sell expiry/failure rate
- emergency sell usage
- unresolved inventory at slot close

## 7.2 Recommended Alerts

High-priority alerts:

- any sell order remains unfilled near slot end
- repeated sell failures on same market
- strategy loop stall (no tick log > 2-3 seconds)
- missing order callbacks after postOrders

Quality alerts:

- entry pass-rate drops sharply due to one filter
- unusual spread or liquidity regime changes
- post-exit monitors missing after completed trade

## 7.3 Post-run Analytics Queries

At minimum compute:

- top blocking filters per strategy
- realized vs intended stop-loss exit price slippage
- frequency of reversal markers before stop events
- take-profit MA reversals count and outcomes
- complete-pair conversion rate in trend-pair

## 8. Risk and Edge Cases

- Missing book data: all checks must tolerate null asks/bids.
- Re-entry races: prevent entry while exitPending is true.
- Take-profit stale orders (trend-pair): must cancel before pair build.
- FOK sell can fail: always keep emergency sell fallback.
- Slot boundary: if unresolved inventory remains, resolution PnL dominates outcome.
- Numeric precision: round all externally placed prices to 2 decimals and clamp.

## 9. Strategy Activation and CLI Notes

Current strategy keys in this engine:

- trend-pair
- constant-move-trailing

CLI usage pattern:

- bun run index.ts --strategy trend-pair --rounds N
- bun run index.ts --strategy constant-move-trailing --rounds N

Both strategies currently include a PROD guard that exits the process unless modified.

## 10. Implementation Checklist

For a new bot implementation, verify:

- strategy context API parity with section 2
- exact constants parity per strategy
- state machine transitions and pending flags
- callback flow parity for all orders
- log contract parity (names and fields)
- edge-case handling for null quotes, expiry, failure, and slot end
- optional metrics emissions enabled

If all above are satisfied, behavior should match current strategies closely enough for reproducible backtesting and further tuning.