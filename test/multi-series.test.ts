import { afterEach, describe, expect, it, vi } from "vitest";
import { BlackForgeClient } from "../src/client.js";
import { firstMetricSeries, seriesSelection } from "../src/multi-series.js";
import { shapeMultiSeries, summarizeQuality } from "../src/shape.js";
import type { MultiSeriesResponse } from "../src/types.js";

// Several metrics in one series call (`metrics` -> `metrics=a,b,c`): the
// argument check, the client paths, the shaper and the chart adaptor, against
// a mocked fetch. Runs without a build and without an API.

function mockFetch(body: unknown) {
  return vi.fn(
    async (..._args: unknown[]) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const MULTI: MultiSeriesResponse = {
  metrics: ["price", "buyTradeVol", "sellTradeVol"],
  exchange: "binance",
  symbol: "BTCUSDT",
  interval: "1d",
  points: [
    { ts: 1, values: { price: 91234.5, buyTradeVol: 1234.5, sellTradeVol: 1100.2 }, quality: 0, qualityAll: 0 },
    { ts: 2, values: { price: 91800, buyTradeVol: null, sellTradeVol: 990 }, quality: 1, qualityAll: 0 },
  ],
};

describe("seriesSelection", () => {
  it("`metric` alone is the single form, as given", () => {
    expect(seriesSelection({ metric: "price" })).toEqual({ mode: "single", metric: "price" });
  });

  it("`metrics` is the multi form: trimmed, empties and duplicates dropped, order kept", () => {
    expect(seriesSelection({ metrics: [" price", "buyTradeVol", "", "price"] })).toEqual({
      mode: "multi",
      metrics: ["price", "buyTradeVol"],
    });
  });

  it("refuses both, neither, or a list with no key", () => {
    expect(() => seriesSelection({ metric: "price", metrics: ["buyTradeVol"] })).toThrow(/not both/);
    expect(() => seriesSelection({})).toThrow(/required/);
    expect(() => seriesSelection({ metrics: [" "] })).toThrow(/no metric key/);
  });
});

describe("client: the metrics= form", () => {
  it("seriesMulti hits /v1/series with metrics=a,b,c and no metric=", async () => {
    const spy = mockFetch(MULTI);
    vi.stubGlobal("fetch", spy);
    const c = new BlackForgeClient({ baseUrl: "https://api.example/api", apiKey: "bf_test" });
    const { data } = await c.seriesMulti({
      exchange: "binance",
      symbol: "BTCUSDT",
      metrics: ["price", "buyTradeVol", "sellTradeVol"],
      from: "2026-11-01T00:00:00Z",
      to: "2026-11-20T00:00:00Z",
      interval: "1d",
    });
    expect(data).toEqual(MULTI);
    const url = new URL((spy.mock.calls[0][0] as URL).toString());
    expect(url.pathname).toBe("/api/v1/series");
    expect(url.searchParams.get("metrics")).toBe("price,buyTradeVol,sellTradeVol");
    expect(url.searchParams.has("metric")).toBe(false);
    expect(url.searchParams.get("interval")).toBe("1d");
  });

  it("futuresSeriesMulti hits /v1/futures/series with metrics=", async () => {
    const spy = mockFetch({ ...MULTI, metrics: ["markPrice", "fundingRate"], points: [] });
    vi.stubGlobal("fetch", spy);
    const c = new BlackForgeClient({ baseUrl: "https://api.example/api", apiKey: "bf_test" });
    await c.futuresSeriesMulti({
      exchange: "bybit",
      symbol: "BTCUSDT",
      metrics: ["markPrice", "fundingRate"],
      from: "2026-11-08T00:00:00Z",
      to: "2026-11-09T00:00:00Z",
      interval: "1h",
    });
    const url = new URL((spy.mock.calls[0][0] as URL).toString());
    expect(url.pathname).toBe("/api/v1/futures/series");
    expect(url.searchParams.get("metrics")).toBe("markPrice,fundingRate");
  });
});

describe("shapeMultiSeries", () => {
  it("spreads the payload, strips per-point quality into qualitySummary, adds pointCount and columnsOmitted", () => {
    const summary = summarizeQuality(MULTI.points, [{ bit: 0, name: "BOOK_DESYNCED" }]);
    const out = shapeMultiSeries(
      MULTI,
      { columnsOmitted: [] },
      { exchange: "binance", symbol: "BTCUSDT", metrics: ["price", "buyTradeVol", "sellTradeVol"], interval: "1d" },
      summary,
    );
    expect(out).toEqual({
      ...MULTI,
      points: [
        { ts: 1, values: { price: 91234.5, buyTradeVol: 1234.5, sellTradeVol: 1100.2 } },
        { ts: 2, values: { price: 91800, buyTradeVol: null, sellTradeVol: 990 } },
      ],
      pointCount: 2,
      qualitySummary: { flaggedBuckets: 1, of: 2, flags: { BOOK_DESYNCED: 1 } },
      columnsOmitted: [],
    });
  });

  it("the served `metrics` wins over the requested list; omitted keys are reported", () => {
    const served = { ...MULTI, metrics: ["price"], points: [{ ts: 1, values: { price: 1 } }] };
    const out = shapeMultiSeries(
      served,
      { columnsOmitted: ["liqLongCount"] },
      { exchange: "binance", symbol: "BTCUSDT", metrics: ["price", "liqLongCount"], interval: "1d" },
    ) as Record<string, unknown>;
    expect(out.metrics).toEqual(["price"]);
    expect(out.columnsOmitted).toEqual(["liqLongCount"]);
    expect(out).not.toHaveProperty("qualitySummary");
  });
});

describe("firstMetricSeries (the chart draws one metric)", () => {
  it("is the first served metric, as single-metric points with the row quality", () => {
    expect(firstMetricSeries(MULTI, MULTI.metrics)).toEqual({
      metric: "price",
      points: [
        { ts: 1, value: 91234.5, quality: 0, qualityAll: 0 },
        { ts: 2, value: 91800, quality: 1, qualityAll: 0 },
      ],
    });
  });

  it("falls back to the first requested key with no points when nothing was served", () => {
    expect(firstMetricSeries({ ...MULTI, metrics: [], points: [] }, ["liqLongCount"])).toEqual({
      metric: "liqLongCount",
      points: [],
    });
  });
});
