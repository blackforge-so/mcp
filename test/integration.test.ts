// Spawns the BUILT server (dist/index.js) as a child process over stdio and
// drives it with the real MCP client. Requires the local BlackForge API dev
// server at http://localhost:3001/api with the seeded `max` demo key.
//
// If the local API is not reachable, the data-dependent assertions are skipped
// (the tool-listing / keyless-catalog assertions still run against the server).

import { createServer, type Server } from "node:http";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distEntry = path.resolve(__dirname, "../dist/index.js");
const BASE_URL = "http://localhost:3001/api";
const MAX_KEY = "bf_demoMaxKey_0000000000000000";
const FREE_KEY = "bf_freeSeedKey_0000000000000000";

async function localApiUp(): Promise<boolean> {
  try {
    const res = await fetch(`${BASE_URL}/v1/catalog`);
    return res.ok;
  } catch {
    return false;
  }
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
}

async function makeClient(apiKey: string | undefined) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [distEntry],
    env: {
      PATH: process.env.PATH ?? "",
      BLACKFORGE_BASE_URL: BASE_URL,
      ...(apiKey ? { BLACKFORGE_API_KEY: apiKey } : {}),
    },
  });
  const client = new Client({ name: "blackforge-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

describe("stdio integration", () => {
  let apiUp = false;

  beforeAll(async () => {
    if (!existsSync(distEntry)) throw new Error("dist/index.js missing — run `npm run build` first");
    apiUp = await localApiUp();
  });

  it("lists every tool: the history tools, the futures tools and the live ones", async () => {
    const client = await makeClient(MAX_KEY);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "blackforge_alert_create",
        "blackforge_alert_delete",
        "blackforge_alert_list",
        "blackforge_book",
        "blackforge_catalog",
        "blackforge_fill",
        "blackforge_formula_create",
        "blackforge_formula_delete",
        "blackforge_formula_list",
        "blackforge_formula_validate",
        "blackforge_formula_watch",
        "blackforge_futures_latest",
        "blackforge_futures_liquidations",
        "blackforge_futures_series",
        "blackforge_futures_symbols",
        "blackforge_futures_top",
        "blackforge_latest",
        "blackforge_series",
        "blackforge_spread_map",
        "blackforge_symbols",
        "blackforge_usage",
      ]);
    } finally {
      await client.close();
    }
  });

  it("blackforge_catalog returns 9 venues keyless (no API key set)", async () => {
    if (!apiUp) return; // needs the local API
    const client = await makeClient(undefined); // no key at all
    try {
      const res = (await client.callTool({ name: "blackforge_catalog", arguments: {} })) as {
        content: Array<{ type: string; text?: string }>;
        isError?: boolean;
      };
      expect(res.isError).toBeFalsy();
      const parsed = JSON.parse(textOf(res));
      expect(parsed.venues).toHaveLength(9);
      expect(parsed.metricCount).toBeGreaterThan(90);
    } finally {
      await client.close();
    }
  });

  it("blackforge_latest for binance/BTCUSDT (max key) returns a values object", async () => {
    if (!apiUp) return;
    const client = await makeClient(MAX_KEY);
    try {
      const res = (await client.callTool({
        name: "blackforge_latest",
        arguments: { exchange: "binance", symbol: "BTCUSDT" },
      })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
      expect(res.isError).toBeFalsy();
      const parsed = JSON.parse(textOf(res));
      expect(parsed.values).toBeTypeOf("object");
      expect(parsed.valueCount).toBeGreaterThan(10);
      expect(parsed.ts).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  it("blackforge_symbols (max key) proves multi-venue: okx has symbols", async () => {
    if (!apiUp) return;
    const client = await makeClient(MAX_KEY);
    try {
      const res = (await client.callTool({
        name: "blackforge_symbols",
        arguments: { exchange: "okx" },
      })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
      expect(res.isError).toBeFalsy();
      const parsed = JSON.parse(textOf(res));
      expect(Array.isArray(parsed.symbols)).toBe(true);
      expect(parsed.count).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  it("403 passthrough: free key hitting okx returns a tool error with the upgrade URL", async () => {
    if (!apiUp) return;
    const client = await makeClient(FREE_KEY);
    try {
      const res = (await client.callTool({
        name: "blackforge_symbols",
        arguments: { exchange: "okx" },
      })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
      expect(res.isError).toBe(true);
      const text = textOf(res);
      expect(text).toContain("403");
      expect(text).toContain("blackforge.so/pricing");
    } finally {
      await client.close();
    }
  });

  it("keyed tool without a key returns a clear tool error; catalog still works", async () => {
    const client = await makeClient(undefined); // no key
    try {
      const res = (await client.callTool({
        name: "blackforge_usage",
        arguments: {},
      })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("BLACKFORGE_API_KEY");
    } finally {
      await client.close();
    }
  });
});

// ── the quality surface, against a stub API ─────────────────────────────────
// These run everywhere: a tiny in-process HTTP server stands in for /v1, so the
// end-to-end tool payloads are asserted without a local BlackForge stack. The
// first test is the one that matters most — today's API sends no `quality`, and
// the tool output must be exactly what it was before the field existed.

interface StubBodies {
  latest?: unknown;
  series?: unknown;
  catalog?: unknown;
}

async function withStubApi(
  bodies: StubBodies,
  fn: (client: Client) => Promise<void>,
  /** Declared verbatim on the test client, to stand in for a widget-capable host. */
  clientCapabilities?: Record<string, unknown>,
): Promise<void> {
  const catalog = bodies.catalog ?? {
    venues: [],
    metrics: [
      {
        key: "qualityFlags",
        label: "Quality flags",
        family: "quality",
        unit: "bitmask",
        quoteRelative: false,
        nullable: false,
        description: "",
        howToRead: "",
        minPlan: "free",
        bits: [
          { bit: 0, name: "BOOK_DESYNCED" },
          { bit: 11, name: "EVENTS_LOST" },
        ],
      },
    ],
  };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const body =
      url.pathname.endsWith("/v1/latest")
        ? bodies.latest
        : url.pathname.endsWith("/v1/series")
          ? bodies.series
          : catalog;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [distEntry],
    env: {
      PATH: process.env.PATH ?? "",
      BLACKFORGE_BASE_URL: `http://127.0.0.1:${port}/api`,
      BLACKFORGE_API_KEY: MAX_KEY,
    },
  });
  const client = new Client(
    { name: "blackforge-test", version: "0.0.0" },
    clientCapabilities ? { capabilities: clientCapabilities } : undefined,
  );
  await client.connect(transport);
  try {
    await fn(client);
  } finally {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as {
    content: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  expect(res.isError).toBeFalsy();
  return JSON.parse(textOf(res)) as Record<string, unknown>;
}

const LATEST_ARGS = { exchange: "binance", symbol: "BTCUSDT" };
const SERIES_ARGS = {
  exchange: "binance",
  symbol: "BTCUSDT",
  metric: "upDepth30",
  from: "2026-07-01T00:00:00Z",
  to: "2026-07-01T01:00:00Z",
  interval: "5m",
};

describe("quality surface (stub API)", () => {
  it("no quality on the wire → the payload is exactly today's", async () => {
    await withStubApi(
      {
        latest: { ts: 1785162300000, values: { bestBid: 118240.1 } },
        series: {
          metric: "upDepth30",
          exchange: "binance",
          symbol: "BTCUSDT",
          points: [{ ts: 1785162300000, value: 123.4 }],
        },
      },
      async (client) => {
        const latest = await call(client, "blackforge_latest", LATEST_ARGS);
        expect(latest).not.toHaveProperty("quality");
        expect(latest).not.toHaveProperty("qualityNote");
        expect(latest.values).toEqual({ bestBid: 118240.1 });

        const series = await call(client, "blackforge_series", SERIES_ARGS);
        expect(series).not.toHaveProperty("qualitySummary");
        expect(series.points).toEqual([{ ts: 1785162300000, value: 123.4 }]);
      },
    );
  });

  it("a flagged latest row carries quality through and adds a readable note", async () => {
    await withStubApi(
      {
        latest: {
          ts: 1785162300000,
          values: { bestBid: 118240.1, qualityFlags: 6 },
          quality: {
            raw: 6,
            all: 6,
            flags: ["BOOK_DESYNCED", "BOOK_CROSSED"],
            contaminates: ["bookMicro", "bookWalls", "orderLadders"],
            observedAt: 1785162298412,
          },
        },
      },
      async (client) => {
        const latest = await call(client, "blackforge_latest", LATEST_ARGS);
        expect(latest.quality).toMatchObject({ raw: 6, flags: ["BOOK_DESYNCED", "BOOK_CROSSED"] });
        expect(String(latest.qualityNote)).toContain("BOOK_DESYNCED");
        expect(String(latest.qualityNote)).toContain("orderLadders");
      },
    );
  });

  it("a 32768 row reads as unassessed, not as a warning", async () => {
    await withStubApi(
      {
        latest: {
          ts: 1785162300000,
          values: { bestBid: 1 },
          quality: { raw: 32768, all: 32768, flags: [], contaminates: [] },
        },
      },
      async (client) => {
        const latest = await call(client, "blackforge_latest", LATEST_ARGS);
        expect(String(latest.qualityNote)).toContain("predates the quality rail");
        expect(String(latest.qualityNote)).toContain("unknown, not as bad");
      },
    );
  });

  it("series aggregates per-point quality using the catalog bit names, and drops it from points", async () => {
    await withStubApi(
      {
        series: {
          metric: "upDepth30",
          exchange: "binance",
          symbol: "BTCUSDT",
          points: [
            { ts: 1, value: 1, quality: 0, qualityAll: 0 },
            { ts: 2, value: 2, quality: 1, qualityAll: 0 },
            { ts: 3, value: 3, quality: 2048, qualityAll: 0 },
          ],
        },
      },
      async (client) => {
        const series = await call(client, "blackforge_series", SERIES_ARGS);
        expect(series.qualitySummary).toEqual({
          flaggedBuckets: 2,
          of: 3,
          flags: { BOOK_DESYNCED: 1, EVENTS_LOST: 1 },
        });
        expect(series.points).toEqual([
          { ts: 1, value: 1 },
          { ts: 2, value: 2 },
          { ts: 3, value: 3 },
        ]);
      },
    );
  });

  it("a new sibling key on the catalog reaches the model (no key allowlist)", async () => {
    await withStubApi(
      { catalog: { venues: [], metrics: [], somethingNew: { hello: "world" } } },
      async (client) => {
        const catalog = await call(client, "blackforge_catalog", {});
        expect(catalog.somethingNew).toEqual({ hello: "world" });
        expect(catalog.metricCount).toBe(0);
      },
    );
  });
});

// ── MCP Apps widget (stub API) ───────────────────────────────────────────────
// The whole point of these: the widget is additive. A host that does not
// implement the extension — which is every host `cli/` and `skill/` drive —
// must see byte-for-byte the tool result it saw before the widget existed.

const UI_CAPABILITY = {
  extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
};

const SERIES_BODY = {
  metric: "upDepth30",
  exchange: "binance",
  symbol: "BTCUSDT",
  points: [
    { ts: 1, value: 1, quality: 0, qualityAll: 0 },
    { ts: 2, value: 2, quality: 1, qualityAll: 1 },
  ],
};

/** `contents[]` is a text-or-blob union; the widget resource is always text. */
async function readWidget(client: Client) {
  const read = await client.readResource({ uri: "ui://blackforge/series-chart.html" });
  const first = read.contents[0] as { mimeType?: string; text?: string };
  return { mimeType: first?.mimeType, html: String(first?.text ?? "") };
}

async function rawSeries(client: Client) {
  return (await client.callTool({ name: "blackforge_series", arguments: SERIES_ARGS })) as {
    content: Array<{ type: string; text?: string }>;
    _meta?: Record<string, unknown>;
    structuredContent?: unknown;
  };
}

describe("widget (stub API)", () => {
  it("declares the ui:// resource with the MCP Apps mime type", async () => {
    await withStubApi({}, async (client) => {
      const { resources } = await client.listResources();
      const widget = resources.find((r) => r.uri === "ui://blackforge/series-chart.html");

      expect(widget).toBeDefined();
      expect(widget?.mimeType).toBe("text/html;profile=mcp-app");
    });
  });

  it("serves a self-contained HTML document with no external script or link", async () => {
    await withStubApi({}, async (client) => {
      const { mimeType, html } = await readWidget(client);

      expect(mimeType).toBe("text/html;profile=mcp-app");
      expect(html).toContain("<!doctype html>");
      // Under the deny-by-default CSP an external asset would simply not load,
      // so a src= or href= pointing off-document is a broken widget.
      expect(html).not.toMatch(/<script[^>]+src=/i);
      expect(html).not.toMatch(/<link[^>]+rel=["']?stylesheet/i);
    });
  });

  it("ships no dev fixture in the built bundle", async () => {
    // `widget/src/fixture.ts` is reachable only under `vite dev` and guarded by
    // `import.meta.env.DEV`. If that guard ever stops eliminating the branch,
    // a synthetic BTCUSDT series would ride along in the published package.
    await withStubApi({}, async (client) => {
      const { html } = await readWidget(client);
      expect(html).not.toContain("__blackforge_dev_fixture__");
    });
  });

  it("points blackforge_series at the widget without touching its input schema", async () => {
    await withStubApi({}, async (client) => {
      const { tools } = await client.listTools();
      const series = tools.find((t) => t.name === "blackforge_series");
      const meta = series?._meta as { ui?: { resourceUri?: string } } | undefined;

      expect(meta?.ui?.resourceUri).toBe("ui://blackforge/series-chart.html");
      // `metrics` (several keys in one call) is the one input added since; the
      // widget itself added none.
      expect(Object.keys(series?.inputSchema.properties ?? {}).sort()).toEqual([
        "exchange",
        "from",
        "interval",
        "metric",
        "metrics",
        "symbol",
        "to",
      ]);
      const interval = (series?.inputSchema.properties as Record<string, { enum?: string[] }>).interval;
      expect(interval.enum).toEqual(["1m", "5m", "1h", "1d"]);
    });
  });

  it("attaches the payload even when the client announces NOTHING", async () => {
    // Regression test for a real defect. This was gated on the client having
    // negotiated `io.modelcontextprotocol/ui`; the official reference host
    // (`ext-apps/examples/basic-host`) announces no capabilities at all, so it
    // rendered the iframe and then showed "No chart data on this result".
    await withStubApi({ series: SERIES_BODY }, async (client) => {
      const res = await rawSeries(client);
      expect(res._meta?.["so.blackforge/chart"]).toBeDefined();
    });
  });

  it("puts the payload in _meta and leaves the model text identical either way", async () => {
    let plain = "";
    let plainMeta: unknown;
    await withStubApi({ series: SERIES_BODY }, async (client) => {
      const res = await rawSeries(client);
      plain = textOf(res);
      plainMeta = res._meta?.["so.blackforge/chart"];
    });

    await withStubApi(
      { series: SERIES_BODY },
      async (client) => {
        const res = await rawSeries(client);

        // THE contract: the bytes the model reads do not move, with or without
        // the capability. This is what keeps `skill/` unaffected.
        expect(textOf(res)).toBe(plain);
        // And the payload rides out-of-band, never in structuredContent —
        // core MCP treats that field as model-facing result data.
        expect(res.structuredContent).toBeUndefined();

        const chart = res._meta?.["so.blackforge/chart"] as Record<string, unknown>;
        expect(chart).toEqual(plainMeta);
        expect(chart).toMatchObject({ v: 1, exchange: "binance", symbol: "BTCUSDT" });
        // Per-point quality is stripped from the model's copy but the widget
        // needs it back, or it cannot draw a flagged bucket at all.
        expect(chart.points).toEqual([
          { t: 1, v: 1, q: 0, qa: 0 },
          { t: 2, v: 2, q: 1, qa: 1 },
        ]);
      },
      UI_CAPABILITY,
    );
  });

  it("forwards the SERVED bit table rather than a local copy", async () => {
    await withStubApi(
      { series: SERIES_BODY },
      async (client) => {
        const res = await rawSeries(client);
        const chart = res._meta?.["so.blackforge/chart"] as { bits: Array<{ name: string }> };

        // Exactly the two bits the stub catalog serves — no more, no invented names.
        expect(chart.bits.map((b) => b.name)).toEqual(["BOOK_DESYNCED", "EVENTS_LOST"]);
      },
      UI_CAPABILITY,
    );
  });
});

// ── futures tools (stub API) ─────────────────────────────────────────────────

const FUTURES_STUB_CATALOG = {
  venues: [],
  metrics: [],
  futures: {
    venues: [
      { venue: "binance", minPlan: "free", liquidations: "lowerBound" },
      { venue: "bybit", minPlan: "pro", liquidations: "complete" },
    ],
    metrics: [
      { key: "fundingRate", label: "Funding rate", family: "funding", unit: "ratio", minPlan: "free" },
      { key: "rowVersion", label: "Row version", family: "quality", unit: "count", minPlan: null, internal: true },
    ],
    qualityBits: [{ bit: 0, mask: 1, name: "QUOTE_MISSING", contaminates: ["price", "funding", "openInterest"] }],
    liquidationEvents: { minPlan: "max", fields: [] },
    availableFrom: "2026-11-07T22:04:00.000Z",
    historyDays: null,
  },
};

async function withFuturesStub(
  routes: Record<string, { status?: number; body: unknown }>,
  fn: (client: Client, seen: string[]) => Promise<void>,
): Promise<void> {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    seen.push(url.pathname + url.search);
    const route = Object.entries(routes).find(([suffix]) => url.pathname.endsWith(suffix));
    const { status, body } = route ? route[1] : { status: 200, body: FUTURES_STUB_CATALOG };
    res.writeHead(status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [distEntry],
    env: {
      PATH: process.env.PATH ?? "",
      BLACKFORGE_BASE_URL: `http://127.0.0.1:${port}/api`,
      BLACKFORGE_API_KEY: MAX_KEY,
    },
  });
  const client = new Client({ name: "blackforge-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    await fn(client, seen);
  } finally {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("futures tools (stub API)", () => {
  it("every futures tool is read-only and open-world, like the history tools", async () => {
    await withFuturesStub({}, async (client) => {
      const { tools } = await client.listTools();
      const futures = tools.filter((t) => t.name.startsWith("blackforge_futures_"));
      expect(futures).toHaveLength(5);
      for (const tool of futures) {
        expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
        // copy rules: no em dash anywhere a host shows the user
        expect(tool.description ?? "").not.toContain("\u2014");
      }
      const series = futures.find((t) => t.name === "blackforge_futures_series");
      expect((series?._meta as { ui?: { resourceUri?: string } }).ui?.resourceUri).toBe(
        "ui://blackforge/series-chart.html",
      );
    });
  });

  it("catalog carries the futures block through and adds futuresMetricCount", async () => {
    await withFuturesStub({}, async (client) => {
      const catalog = await call(client, "blackforge_catalog", {});
      expect(catalog.futures).toEqual(FUTURES_STUB_CATALOG.futures);
      expect(catalog.futuresMetricCount).toBe(1);
    });
  });

  it("futures_latest hits /v1/futures/latest and keeps text values", async () => {
    const body = { ts: 1794614400000, interval: "1m", values: { contractType: "perpetual", fundingRate: 0.0001 } };
    await withFuturesStub({ "/v1/futures/latest": { body } }, async (client, seen) => {
      const latest = await call(client, "blackforge_futures_latest", {
        exchange: "bybit",
        symbol: "BTCUSDT",
        columns: ["contractType", "fundingRate"],
      });
      expect(latest.values).toEqual(body.values);
      expect(latest.tsIso).toBe("2026-11-14T00:00:00.000Z");
      expect(seen.find((u) => u.includes("/v1/futures/latest"))).toContain("columns=contractType%2CfundingRate");
    });
  });

  it("futures_series summarises futures flags and attaches the chart with the futures meta", async () => {
    const body = {
      metric: "fundingRate",
      exchange: "bybit",
      symbol: "BTCUSDT",
      interval: "1h",
      points: [
        { ts: 1, value: 0.0001, quality: 0, qualityAll: 0 },
        { ts: 2, value: null, quality: 1, qualityAll: 1 },
      ],
    };
    await withFuturesStub({ "/v1/futures/series": { body } }, async (client) => {
      const res = (await client.callTool({
        name: "blackforge_futures_series",
        arguments: {
          exchange: "bybit",
          symbol: "BTCUSDT",
          metric: "fundingRate",
          from: "2026-11-08T00:00:00Z",
          to: "2026-11-09T00:00:00Z",
          interval: "1h",
        },
      })) as { content: Array<{ type: string; text?: string }>; _meta?: Record<string, unknown> };
      const parsed = JSON.parse(textOf(res));
      expect(parsed.qualitySummary).toEqual({ flaggedBuckets: 1, of: 2, flags: { QUOTE_MISSING: 1 } });
      expect(parsed.points).toEqual([
        { ts: 1, value: 0.0001 },
        { ts: 2, value: null },
      ]);
      const chart = res._meta?.["so.blackforge/chart"] as Record<string, unknown>;
      expect(chart).toMatchObject({ v: 1, label: "Funding rate", unit: "fraction", family: "funding" });
    });
  });

  it("futures_top passes the filters through", async () => {
    const body = {
      metric: "fundingRate",
      interval: "1h",
      ts: 1794614400000,
      order: "desc",
      rows: [{ exchange: "bybit", symbol: "BTCUSDT", baseAsset: "BTC", value: 0.0001 }],
    };
    await withFuturesStub({ "/v1/futures/top": { body } }, async (client, seen) => {
      const top = await call(client, "blackforge_futures_top", {
        metric: "fundingRate",
        baseAsset: "BTC",
        contractType: "perpetual",
        limit: 5,
      });
      expect(top.rowCount).toBe(1);
      const url = seen.find((u) => u.includes("/v1/futures/top")) ?? "";
      expect(url).toContain("baseAsset=BTC");
      expect(url).toContain("contractType=perpetual");
      expect(url).toContain("limit=5");
    });
  });

  it("futures_liquidations adds the feed note from the catalog; a 403 becomes a tool error", async () => {
    const body = {
      from: 1794610800000,
      to: 1794614400000,
      events: [{ ts: 1, exchange: "binance", symbol: "ETHUSDT", side: "long", price: 1, quantity: 1, notional: 1 }],
    };
    await withFuturesStub({ "/v1/futures/liquidations": { body } }, async (client) => {
      const liq = await call(client, "blackforge_futures_liquidations", {});
      expect(liq.eventCount).toBe(1);
      expect(String(liq.feedNote)).toContain("binance throttles its public liquidation feed");
    });
    await withFuturesStub(
      {
        "/v1/futures/liquidations": {
          status: 403,
          body: { message: "Liquidation events are not included in the pro plan. Upgrade at https://blackforge.so/pricing." },
        },
      },
      async (client) => {
        const res = (await client.callTool({ name: "blackforge_futures_liquidations", arguments: {} })) as {
          content: Array<{ type: string; text?: string }>;
          isError?: boolean;
        };
        expect(res.isError).toBe(true);
        expect(textOf(res)).toContain("HTTP 403");
        expect(textOf(res)).toContain("blackforge.so/pricing");
      },
    );
  });
});

// ── several metrics in one series call (stub API) ────────────────────────────
// `metrics` sends the API's `metrics=a,b,c` form: one request, one point per
// bucket, the single form untouched.

const MULTI_STUB_CATALOG = {
  venues: [],
  metrics: [
    {
      key: "qualityFlags",
      label: "Quality flags",
      family: "quality",
      unit: "bitmask",
      quoteRelative: false,
      nullable: false,
      description: "",
      howToRead: "",
      minPlan: "free",
      bits: [{ bit: 0, name: "BOOK_DESYNCED" }],
    },
    {
      key: "price",
      label: "Price",
      family: "price",
      unit: "price",
      quoteRelative: false,
      nullable: true,
      description: "",
      howToRead: "",
      minPlan: "free",
    },
  ],
  futures: FUTURES_STUB_CATALOG.futures,
};

async function withMultiStub(
  routes: Record<string, { status?: number; body: unknown; headers?: Record<string, string> }>,
  fn: (client: Client, seen: string[]) => Promise<void>,
): Promise<void> {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    seen.push(url.pathname + url.search);
    const route = Object.entries(routes).find(([suffix]) => url.pathname.endsWith(suffix));
    const { status, body, headers } = route ? route[1] : { status: 200, body: MULTI_STUB_CATALOG, headers: {} };
    res.writeHead(status ?? 200, { "content-type": "application/json", ...(headers ?? {}) });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [distEntry],
    env: {
      PATH: process.env.PATH ?? "",
      BLACKFORGE_BASE_URL: `http://127.0.0.1:${port}/api`,
      BLACKFORGE_API_KEY: MAX_KEY,
    },
  });
  const client = new Client({ name: "blackforge-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    await fn(client, seen);
  } finally {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const MULTI_BODY = {
  metrics: ["price", "buyTradeVol", "sellTradeVol"],
  exchange: "binance",
  symbol: "BTCUSDT",
  interval: "1d",
  points: [
    { ts: 1, values: { price: 91234.5, buyTradeVol: 1234.5, sellTradeVol: 1100.2 }, quality: 0, qualityAll: 0 },
    { ts: 2, values: { price: 91800, buyTradeVol: null, sellTradeVol: 990 }, quality: 1, qualityAll: 0 },
  ],
};

const MULTI_ARGS = {
  exchange: "binance",
  symbol: "BTCUSDT",
  metrics: ["price", "buyTradeVol", "sellTradeVol"],
  from: "2026-11-01T00:00:00Z",
  to: "2026-11-20T00:00:00Z",
  interval: "1d",
};

type RawResult = {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
};

describe("series with `metrics` (stub API)", () => {
  it("one request with metrics=, one point per bucket, quality summarised, chart on the first metric", async () => {
    await withMultiStub({ "/v1/series": { body: MULTI_BODY } }, async (client, seen) => {
      const res = (await client.callTool({ name: "blackforge_series", arguments: MULTI_ARGS })) as RawResult;
      expect(res.isError).toBeFalsy();
      const calls = seen.filter((u) => u.startsWith("/api/v1/series?"));
      expect(calls).toHaveLength(1);
      const q = new URL(calls[0], "http://x").searchParams;
      expect(q.get("metrics")).toBe("price,buyTradeVol,sellTradeVol");
      expect(q.has("metric")).toBe(false);

      const parsed = JSON.parse(textOf(res));
      expect(parsed).toEqual({
        metrics: ["price", "buyTradeVol", "sellTradeVol"],
        exchange: "binance",
        symbol: "BTCUSDT",
        interval: "1d",
        points: [
          { ts: 1, values: { price: 91234.5, buyTradeVol: 1234.5, sellTradeVol: 1100.2 } },
          { ts: 2, values: { price: 91800, buyTradeVol: null, sellTradeVol: 990 } },
        ],
        pointCount: 2,
        qualitySummary: { flaggedBuckets: 1, of: 2, flags: { BOOK_DESYNCED: 1 } },
        columnsOmitted: [],
      });

      const chart = res._meta?.["so.blackforge/chart"] as Record<string, unknown>;
      expect(chart).toMatchObject({ v: 1, metric: "price", label: "Price", unit: "price" });
      expect(chart.points).toEqual([
        { t: 1, v: 91234.5, q: 0, qa: 0 },
        { t: 2, v: 91800, q: 1, qa: 0 },
      ]);
    });
  });

  it("a key above the plan is dropped and reported in columnsOmitted", async () => {
    const body = { ...MULTI_BODY, metrics: ["price"], points: [{ ts: 1, values: { price: 1 }, quality: 0, qualityAll: 0 }] };
    await withMultiStub(
      { "/v1/series": { body, headers: { "x-blackforge-columns-omitted": "buyTradeVol,sellTradeVol" } } },
      async (client) => {
        const parsed = await call(client, "blackforge_series", MULTI_ARGS);
        expect(parsed.metrics).toEqual(["price"]);
        expect(parsed.columnsOmitted).toEqual(["buyTradeVol", "sellTradeVol"]);
      },
    );
  });

  it("`metric` and `metrics` together, or neither, is a tool error with no request", async () => {
    await withMultiStub({ "/v1/series": { body: MULTI_BODY } }, async (client, seen) => {
      const both = (await client.callTool({
        name: "blackforge_series",
        arguments: { ...MULTI_ARGS, metric: "price" },
      })) as RawResult;
      expect(both.isError).toBe(true);
      expect(textOf(both)).toContain("not both");

      const { metrics: _m, ...noMetric } = MULTI_ARGS;
      const neither = (await client.callTool({ name: "blackforge_series", arguments: noMetric })) as RawResult;
      expect(neither.isError).toBe(true);
      expect(textOf(neither)).toContain("is required");
      expect(seen.filter((u) => u.includes("/v1/series"))).toEqual([]);
    });
  });

  it("an unknown key comes back as the API's 400, verbatim", async () => {
    await withMultiStub(
      { "/v1/series": { status: 400, body: { message: "Unknown metric(s): nope" } } },
      async (client) => {
        const res = (await client.callTool({
          name: "blackforge_series",
          arguments: { ...MULTI_ARGS, metrics: ["price", "nope"] },
        })) as RawResult;
        expect(res.isError).toBe(true);
        expect(textOf(res)).toBe("BlackForge API error (HTTP 400): Unknown metric(s): nope");
      },
    );
  });

  it("`metric` alone still sends metric= and returns the single-metric shape", async () => {
    const body = {
      metric: "price",
      exchange: "binance",
      symbol: "BTCUSDT",
      points: [{ ts: 1, value: 1, quality: 0, qualityAll: 0 }],
    };
    await withMultiStub({ "/v1/series": { body } }, async (client, seen) => {
      const { metrics: _m, ...single } = MULTI_ARGS;
      const parsed = await call(client, "blackforge_series", { ...single, metric: "price" });
      expect(parsed.points).toEqual([{ ts: 1, value: 1 }]);
      expect(parsed.metric).toBe("price");
      const q = new URL(seen.find((u) => u.startsWith("/api/v1/series?")) as string, "http://x").searchParams;
      expect(q.get("metric")).toBe("price");
      expect(q.has("metrics")).toBe(false);
    });
  });

  it("futures_series with `metrics`: /v1/futures/series?metrics=, futures flags, futures chart meta", async () => {
    const body = {
      metrics: ["fundingRate", "markPrice"],
      exchange: "bybit",
      symbol: "BTCUSDT",
      interval: "1h",
      points: [
        { ts: 1, values: { fundingRate: 0.0001, markPrice: 110000.5 }, quality: 0, qualityAll: 0 },
        { ts: 2, values: { fundingRate: null, markPrice: 110010 }, quality: 1, qualityAll: 1 },
      ],
    };
    await withMultiStub({ "/v1/futures/series": { body } }, async (client, seen) => {
      const res = (await client.callTool({
        name: "blackforge_futures_series",
        arguments: {
          exchange: "bybit",
          symbol: "BTCUSDT",
          metrics: ["fundingRate", "markPrice"],
          from: "2026-11-08T00:00:00Z",
          to: "2026-11-09T00:00:00Z",
          interval: "1h",
        },
      })) as RawResult;
      expect(res.isError).toBeFalsy();
      const call0 = seen.find((u) => u.startsWith("/api/v1/futures/series?")) as string;
      expect(new URL(call0, "http://x").searchParams.get("metrics")).toBe("fundingRate,markPrice");
      const parsed = JSON.parse(textOf(res));
      expect(parsed.qualitySummary).toEqual({ flaggedBuckets: 1, of: 2, flags: { QUOTE_MISSING: 1 } });
      expect(parsed.points).toEqual([
        { ts: 1, values: { fundingRate: 0.0001, markPrice: 110000.5 } },
        { ts: 2, values: { fundingRate: null, markPrice: 110010 } },
      ]);
      const chart = res._meta?.["so.blackforge/chart"] as Record<string, unknown>;
      expect(chart).toMatchObject({ v: 1, metric: "fundingRate", label: "Funding rate", unit: "fraction" });
    });
  });

  it("both series tools advertise `metrics` as an optional array of at most 50 keys", async () => {
    await withMultiStub({}, async (client) => {
      const { tools } = await client.listTools();
      for (const name of ["blackforge_series", "blackforge_futures_series"]) {
        const tool = tools.find((t) => t.name === name);
        const props = tool?.inputSchema.properties as Record<string, { type?: string; maxItems?: number }>;
        expect(props.metrics).toMatchObject({ type: "array", maxItems: 50 });
        expect(props.metric).toMatchObject({ type: "string" });
        expect(tool?.inputSchema.required ?? []).not.toContain("metric");
        expect(tool?.description ?? "").not.toContain("\u2014");
      }
    });
  });
});
