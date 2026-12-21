import { describe, expect, it } from "vitest";
import type { UsageSummaryResponse } from "../../../../src/shared/dto/usage-analytics.ts";
import { rankModels } from "../../../../src/web/pages/usage/usage-models-view.tsx";
import { summaryResponse } from "../../../fixtures/usage/engine.ts";
import { SCENARIOS } from "../../../fixtures/usage/scenarios.ts";

type Model = UsageSummaryResponse["models"][number];

/** The dual scenario's models with their cost amounts replaced, by model id. */
function modelsWith(amounts: Record<string, Model["cost"]["amounts"]>): Model[] {
  return summaryResponse(SCENARIOS.dual(), { range: "7d" }).models.map((model) =>
    amounts[model.modelId] === undefined ? model : { ...model, cost: { ...model.cost, amounts: amounts[model.modelId] ?? [] } },
  );
}

describe("rankModels by cost", () => {
  it("groups by currency in the page's order, puts a model of both currencies with its first, and leaves the uncounted last", () => {
    const ranked = rankModels(
      modelsWith({
        "gpt-5.6-sol": [{ currency: "USD", amount: "3" }],
        "claude-sonnet-4-5": [
          { currency: "USD", amount: "1" },
          { currency: "CNY", amount: "50" },
        ],
        "fun-asr": [{ currency: "CNY", amount: "6" }],
        "qwen-audio-3.1-asr-flash-filetrans": [{ currency: "CNY", amount: "2" }],
        "deepseek-v4-chat": [],
      }),
      "cost",
    );
    expect(ranked.map(({ model }) => model.modelId)).toEqual(["gpt-5.6-sol", "claude-sonnet-4-5", "fun-asr", "qwen-audio-3.1-asr-flash-filetrans", "deepseek-v4-chat"]);
    // Shares are taken within a currency: the yuan of the two-currency model never counts against the yuan group.
    expect(ranked.map(({ share }) => share)).toEqual([0.75, 0.25, 0.75, 0.25, 0]);
  });

  it("never compares a large yuan amount with a small dollar one", () => {
    const ranked = rankModels(
      modelsWith({
        "gpt-5.6-sol": [{ currency: "USD", amount: "0.01" }],
        "claude-sonnet-4-5": [{ currency: "CNY", amount: "900" }],
        "fun-asr": [],
        "qwen-audio-3.1-asr-flash-filetrans": [],
        "deepseek-v4-chat": [],
      }),
      "cost",
    );
    expect(ranked.slice(0, 2).map(({ model, share }) => [model.modelId, share])).toEqual([
      ["gpt-5.6-sol", 1],
      ["claude-sonnet-4-5", 1],
    ]);
  });
});
