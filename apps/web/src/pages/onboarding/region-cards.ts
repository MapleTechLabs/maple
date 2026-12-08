import type { MapleRegion as Region } from "@maple/domain/organization-regions"

/** Each region's card copy and map colour, as the region step and the create-org form show them. */
export const REGION_CARDS = {
	us: {
		name: "United States",
		place: "North America",
		residency: "Data stays in the US",
		dot: "bg-region-us",
	},
	eu: {
		name: "European Union",
		place: "Frankfurt, Germany",
		residency: "Data stays in the EU",
		dot: "bg-region-eu",
	},
} as const satisfies Record<Region, { name: string; place: string; residency: string; dot: string }>
