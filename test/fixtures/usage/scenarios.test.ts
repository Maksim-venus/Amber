import { describe, expect, it } from "vitest";
import {
  USAGE_CURRENCY_ORDER,
  usageActivitiesResponseSchema,
  usageCacheObservedResponseSchema,
  usageCallsResponseSchema,
  USAGE_RANGES,
  usageSummaryResponseSchema,
} from "../../../src/shared/dto/usage-analytics.ts";
import { activitiesResponse, cacheObservedResponse, callsResponse, summaryResponse } from "./engine.ts";
import { SCENARIOS, type ScenarioId } from "./scenarios.ts";
import type { FixtureScenario } from "./types.ts";

/** The preset ranges, with the simulation on and off. */
const RANGES = USAGE_RANGES.filter((range) => range !== "custom");

function check(scenario: FixtureScenario): void {
  for (const range of RANGES) {
    for (const simulate of [undefined, "1"] as const) {
      const summary = summaryResponse(scenario, { range, ...(simulate === undefined ? {} : { simulate }) });
      expect(usageSummaryResponseSchema.safeParse(summary).success).toBe(true);
    }
  }
  const activities = activitiesResponse(scenario, { range: "all", page: 1, pageSize: 50 });
  expect(usageActivitiesResponseSchema.safeParse(activities).success).toBe(true);
  for (const activity of activities.items) {
    const calls = callsResponse(scenario, { range: "all", group: activity.group });
    expect(usageCallsResponseSchema.safeParse(calls).success).toBe(true);
    expect(calls.items).toHaveLength(activity.requests);
  }
  expect(usageCacheObservedResponseSchema.safeParse(cacheObservedResponse(scenario)).success).toBe(true);
}

describe("usage fixtures", () => {
  for (const id of Object.keys(SCENARIOS) as ScenarioId[]) {
    it(`scenario ${id} produces responses that satisfy the contract`, () => {
      check(SCENARIOS[id]());
    });
  }

  it("keeps the summary, the chart and the records in agreement", () => {
    const scenario = SCENARIOS.main();
    const summary = summaryResponse(scenario, { range: "30d" });
    const activities = activitiesResponse(scenario, { range: "30d", page: 1, pageSize: 50 });
    expect(activities.items.reduce((total, item) => total + item.requests, 0)).toBe(summary.summary.requests);
    const requests = summary.series.find((block) => block.metric === "requests");
    expect(requests?.buckets.reduce((total, bucket) => total + Number(bucket.total), 0)).toBe(summary.summary.requests);
    expect(summary.models.reduce((total, model) => total + model.requests, 0)).toBe(summary.summary.requests);
  });

  it("groups several models and key versions into one activity, as a mixed task does", () => {
    const activities = activitiesResponse(SCENARIOS.main(), { range: "all", page: 1, pageSize: 50 });
    expect(activities.items.some((item) => item.models.length > 1)).toBe(true);
    expect(activities.items.some((item) => item.credentialVersions.length > 1)).toBe(true);
    expect(new Set(activities.items.map((item) => item.kind))).toEqual(new Set(["task", "chat", "test", "content_day", "deleted_day"]));
  });

  /** The currencies of a summary's cost amounts, and every per-call status of the scenario. */
  function currenciesOf(id: ScenarioId): { cost: string[]; statuses: Set<string> } {
    const scenario = SCENARIOS[id]();
    const summary = summaryResponse(scenario, { range: "all" });
    const activities = activitiesResponse(scenario, { range: "all", page: 1, pageSize: 50 });
    const statuses = new Set(activities.items.flatMap((item) => callsResponse(scenario, { range: "all", group: item.group }).items.map((call) => `${call.cost.status}:${call.cost.currency}`)));
    return { cost: summary.summary.cost.amounts.map((money) => money.currency), statuses };
  }

  it("prices every call in its own currency: yuan only, dollars only, both, and unknown", () => {
    expect(currenciesOf("main").cost).toEqual(["CNY"]);
    expect(currenciesOf("usd-only").cost).toEqual(["USD"]);
    expect(currenciesOf("dual").cost).toEqual(["USD", "CNY"]);
    expect(currenciesOf("unknown-currency").cost).toEqual([]);
    expect([...currenciesOf("dual").statuses].filter((status) => status.startsWith("counted:")).sort()).toEqual(["counted:CNY", "counted:USD"]);
    expect([...currenciesOf("unknown-currency").statuses]).toEqual(["not_counted:null"]);
  });

  it("splits the dual scenario's cost per currency and keeps two cost series", () => {
    const summary = summaryResponse(SCENARIOS.dual(), { range: "all", simulate: "1" });
    const cost = summary.series.filter((block) => block.metric === "cost");
    expect(cost.map((block) => block.currency)).toEqual([...USAGE_CURRENCY_ORDER]);
    for (const money of summary.summary.cost.amounts) {
      const block = cost.find((item) => item.currency === money.currency);
      const total = block?.buckets.reduce((sum, bucket) => sum + Number(bucket.total), 0) ?? 0;
      expect(total).toBeCloseTo(Number(money.amount), 6);
    }
    expect(summary.series.filter((block) => block.metric !== "cost").every((block) => block.currency === null)).toBe(true);
    const cell = summary.summary.cost;
    expect(cell.withCurrency + cell.unknownCurrency).toBe(summary.summary.requests);
  });

  it("has no cost in an empty history, with both cost series still present", () => {
    const empty = summaryResponse(SCENARIOS.empty(), { range: "all" });
    expect(empty.summary.requests).toBe(0);
    expect(empty.range.from).toBeNull();
    expect(empty.summary.cost.amounts).toEqual([]);
    expect(empty.series.filter((block) => block.metric === "cost").map((block) => block.currency)).toEqual([...USAGE_CURRENCY_ORDER]);
  });

  it("names no_snapshot as the reason when no call has a currency, and simulates at the current prices", () => {
    const summary = summaryResponse(SCENARIOS["unknown-currency"](), { range: "all", simulate: "1" });
    expect(summary.summary.cost).toMatchObject({ amounts: [], counted: 0, withCurrency: 0, topReason: "no_snapshot" });
    expect(summary.costDetail.simulated?.amounts.map((money) => money.currency)).toEqual(["CNY"]);
  });
});
