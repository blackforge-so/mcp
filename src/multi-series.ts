// Several metrics of one pair in one series call: blackforge_series and
// blackforge_futures_series take `metrics` (an array of keys) beside `metric`,
// and send the API's `metrics=a,b,c` form. The single form is untouched; this
// file only holds what the multi form adds.

import type { MultiSeriesResponse, SeriesPoint } from "./types.js";

export type SeriesSelection =
  | { mode: "single"; metric: string }
  | { mode: "multi"; metrics: string[] };

/**
 * Exactly one of `metric` and `metrics`, as the API requires. Checked before
 * the network so a malformed call costs no request. `metrics` is trimmed, with
 * empties and duplicates dropped (first occurrence kept), the way the API reads
 * it. Throws a plain Error, which `respond()` turns into a tool error.
 */
export function seriesSelection(args: { metric?: string; metrics?: string[] }): SeriesSelection {
  const hasMetric = typeof args.metric === "string" && args.metric !== "";
  const hasMetrics = Array.isArray(args.metrics);
  if (hasMetric && hasMetrics) {
    throw new Error("send either `metric` (one key) or `metrics` (several keys), not both.");
  }
  if (hasMetric) return { mode: "single", metric: args.metric as string };
  if (!hasMetrics) {
    throw new Error("`metric` (one key) or `metrics` (several keys) is required.");
  }
  const seen = new Set<string>();
  const metrics: string[] = [];
  for (const raw of args.metrics as string[]) {
    const key = raw.trim();
    if (key && !seen.has(key)) {
      seen.add(key);
      metrics.push(key);
    }
  }
  if (!metrics.length) throw new Error("`metrics` names no metric key.");
  return { mode: "multi", metrics };
}

/**
 * The chart widget draws one metric. For a several-metric result it draws the
 * first metric served (the first requested key the plan includes), as the
 * single-metric points it already knows; the widget itself is unchanged. With
 * nothing served, it is the first requested key with no points.
 */
export function firstMetricSeries(
  data: MultiSeriesResponse,
  requested: string[],
): { metric: string; points: SeriesPoint[] } {
  const served = Array.isArray(data.metrics) ? data.metrics : [];
  const metric = served[0] ?? requested[0];
  if (served.length === 0) return { metric, points: [] };
  return {
    metric,
    points: data.points.map((p) => ({
      ts: p.ts,
      value: p.values?.[metric] ?? null,
      ...(typeof p.quality === "number" ? { quality: p.quality } : {}),
      ...(typeof p.qualityAll === "number" ? { qualityAll: p.qualityAll } : {}),
    })),
  };
}
