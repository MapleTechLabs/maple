import type { ChartTooltip } from "./chart-spec"

// The tooltip body of a time-bucketed chart (fixed metrics, query-builder areas): the bucket
// heading, then one swatch, label and value per series; a dashed swatch for a partial series.

export type BucketTooltip = Extract<ChartTooltip, { readonly _tag: "Bucket" }>
