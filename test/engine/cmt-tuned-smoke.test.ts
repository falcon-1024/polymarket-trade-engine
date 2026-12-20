import { describe, test, expect } from "bun:test";
import { FixtureRunner, SLOT_END_MS } from "./helpers/fixture-runner.ts";
import {
  cmtBaselineTuned,
  cmtBinanceSupportTuned,
  cmtFixed05PeakFocused,
} from "../../engine/strategy/cmt-tuned.ts";

const SMOKE_TIMEOUT = 30_000;

async function runTwoFixtureRounds(strategy: typeof cmtBaselineTuned): Promise<void> {
  for (let i = 0; i < 2; i++) {
    const runner = new FixtureRunner();
    try {
      await runner.setup(strategy);
      await runner.advanceTo(SLOT_END_MS + 60_000);
      await runner.waitForState("DONE", SLOT_END_MS + 120_000);
      expect(runner.lifecycle.state).toBe("DONE");
    } finally {
      runner.teardown();
    }
  }
}

describe("cmt tuned strategies smoke", () => {
  test(
    "cmt-baseline-tuned completes two fixture rounds",
    async () => {
      await runTwoFixtureRounds(cmtBaselineTuned);
    },
    SMOKE_TIMEOUT,
  );

  test(
    "cmt-binance-support-tuned completes two fixture rounds",
    async () => {
      await runTwoFixtureRounds(cmtBinanceSupportTuned);
    },
    SMOKE_TIMEOUT,
  );

  test(
    "cmt-fixed05-peak-focused completes two fixture rounds",
    async () => {
      await runTwoFixtureRounds(cmtFixed05PeakFocused);
    },
    SMOKE_TIMEOUT,
  );
});
