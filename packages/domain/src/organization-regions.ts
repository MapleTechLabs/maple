import { Number as Num, Option, Schema, Array as Arr, String as Str } from "effect"

/**
 * The geographic instance an organization's data lives on. Each region is a full,
 * separate Maple deployment (`app.maple.dev`, `app.eu.maple.dev`); nothing crosses between them.
 */
export const MapleRegion = Schema.Literals(["us", "eu"])
export type MapleRegion = typeof MapleRegion.Type

export const DEFAULT_MAPLE_REGION: MapleRegion = "us"

/**
 * The model the EU instance runs chat, triage and reviews on. OpenRouter's EU catalogue is a subset
 * (66 models on 2026-09-25) and serves none of the US defaults. Saving an OpenRouter key on the EU
 * instance asks this model for one token, so the key check and the agents cannot drift apart.
 */
export const EU_DEFAULT_OPENROUTER_MODEL = "openai/gpt-6-luna"

const decodeRegion = Schema.decodeUnknownOption(MapleRegion)

/** Parses an instance's own region setting. Anything unrecognised is the default region. */
export function parseMapleRegion(value: unknown): MapleRegion {
	return Option.getOrElse(
		decodeRegion(typeof value === "string" ? Str.toLowerCase(Str.trim(value)) : value),
		() => DEFAULT_MAPLE_REGION,
	)
}

/**
 * An organization's regions, from the `regions` key of its Clerk public metadata.
 *
 * An array so an organization can span regions later; today every organization has exactly one.
 * Missing, malformed, or holding no known region means `["us"]`: every organization created
 * before regions existed lives on the US instance, so none needs a backfill.
 */
export function organizationRegionsFrom(metadata: unknown): readonly [MapleRegion, ...MapleRegion[]] {
	const raw =
		typeof metadata === "object" && metadata !== null && "regions" in metadata
			? metadata.regions
			: undefined
	const regions = Arr.isArray(raw)
		? Arr.dedupeWith(
				Arr.flatMap(raw, (value) => Option.toArray(decodeRegion(value))),
				(a, b) => a === b,
			)
		: []
	const [first, ...rest] = regions
	return first === undefined ? [DEFAULT_MAPLE_REGION] : [first, ...rest]
}

/**
 * Whether the organization's region was ever chosen. False for an organization that only has the
 * US default: one created before regions existed, or auto-created at sign-up and still onboarding.
 */
export function organizationRegionChosen(metadata: unknown): boolean {
	const raw =
		typeof metadata === "object" && metadata !== null && "regions" in metadata
			? metadata.regions
			: undefined
	return Arr.isArray(raw) && Arr.some(raw, (value) => Option.isSome(decodeRegion(value)))
}

/** How long after creation an organization without a region may still choose one. */
export const REGION_CHOICE_WINDOW_MS = Num.multiply(
	Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60),
	1000,
)

/**
 * Whether the organization may still choose its region: none chosen yet, and new enough that it
 * is the organization Clerk made at sign-up rather than one that predates regions and has data.
 */
export function organizationRegionOpen(
	metadata: unknown,
	createdAtMs: number | undefined,
	nowMs: number,
): boolean {
	if (organizationRegionChosen(metadata) || createdAtMs === undefined) return false
	return Num.subtract(nowMs, createdAtMs) < REGION_CHOICE_WINDOW_MS
}

/** The region an organization lives in: the first of its regions. */
export function organizationHomeRegion(metadata: unknown): MapleRegion {
	return organizationRegionsFrom(metadata)[0]
}

/** Whether an organization may be served by the instance running in `region`. */
export function organizationServedIn(metadata: unknown, region: MapleRegion): boolean {
	return organizationRegionsFrom(metadata).includes(region)
}

/** The Clerk public metadata an organization created in `region` starts with. */
export function organizationRegionMetadata(region: MapleRegion): {
	readonly regions: readonly MapleRegion[]
} {
	return { regions: [region] }
}

export const MAPLE_REGION_LABELS = {
	us: { short: "US", name: "United States" },
	eu: { short: "EU", name: "European Union (Frankfurt)" },
} as const satisfies Record<MapleRegion, { readonly short: string; readonly name: string }>
