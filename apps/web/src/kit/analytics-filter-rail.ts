import { Schema } from "effect"

// The session-dimension filter rail of /analytics and /product-analytics,
// its options from `getWebAnalyticsBreakdowns`. Every filter is one value in the page's URL.

const FacetRow = Schema.Struct({ name: Schema.String, count: Schema.Number })

export const Breakdowns = Schema.Struct({
	referrerHosts: Schema.Array(FacetRow),
	countries: Schema.Array(FacetRow),
	deviceTypes: Schema.Array(FacetRow),
	browsers: Schema.Array(FacetRow),
	operatingSystems: Schema.Array(FacetRow),
	languages: Schema.Array(FacetRow),
	utmSources: Schema.Array(FacetRow),
	utmMediums: Schema.Array(FacetRow),
	utmCampaigns: Schema.Array(FacetRow),
	entryPaths: Schema.Array(FacetRow),
	exitPaths: Schema.Array(FacetRow),
	hosts: Schema.Array(FacetRow),
})

export type Breakdowns = typeof Breakdowns.Type

/** A dotted name a favicon could exist for. */
export const isHostLike = (value: string): boolean => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(value)
