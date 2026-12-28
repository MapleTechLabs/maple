import { DashboardShareMode, type TimeRange } from "@maple/domain/http"
import { isZoneDependentShorthand } from "@maple/query-client"
import { Schema, DateTime, Option, Array as Arr, Record as Rec } from "effect"
import { searchText } from "../../../../route/tanstack-search"

export const ShareRow = Schema.Struct({
	widgetId: Schema.NullOr(Schema.String),
	mode: DashboardShareMode,
	token: Schema.String,
	/** ISO instant the link stops resolving; absent = never. */
	expiresAt: Schema.optionalKey(Schema.String),
})
export type ShareRow = typeof ShareRow.Type

export const Access = Schema.Literals(["off", "org", "public"])
export type Access = typeof Access.Type

/** Expiry presets for the board link, in days from now; "never" clears it. */
export const EXPIRY_PRESETS = [
	{ value: "never", label: "Never", days: null },
	{ value: "1", label: "In 1 day", days: 1 },
	{ value: "7", label: "In 7 days", days: 7 },
	{ value: "30", label: "In 30 days", days: 30 },
	{ value: "90", label: "In 90 days", days: 90 },
] as const

/** A share write: the board's mode, a link replaced, a chart link minted. */
export const ShareWrite = Schema.Union([
	Schema.TaggedStruct("SetBoardMode", { access: Access }),
	Schema.TaggedStruct("SetBoardExpiry", {
		mode: DashboardShareMode,
		days: Schema.NullOr(Schema.Number),
	}),
	Schema.TaggedStruct("RotateBoard", {}),
	Schema.TaggedStruct("RotateChart", { widgetId: Schema.String }),
	Schema.TaggedStruct("MintChart", { widgetId: Schema.String }),
])
export type ShareWrite = typeof ShareWrite.Type

export const boardShareOf = (shares: ReadonlyArray<ShareRow>): ShareRow | undefined =>
	Option.getOrUndefined(Arr.findFirst(shares, (share) => share.widgetId === null))

export const chartShareOf = (shares: ReadonlyArray<ShareRow>, widgetId: string): ShareRow | undefined =>
	Option.getOrUndefined(
		Arr.findFirst(shares, (share) => share.widgetId === widgetId && share.mode === "public"),
	)

/** The board link's expiry has passed: it, and every chart embed of the board, stopped resolving. */
export const isShareExpired = (share: ShareRow | undefined, nowMs: number | null): boolean =>
	nowMs !== null &&
	Option.exists(
		Option.flatMap(Option.fromUndefinedOr(share?.expiresAt), DateTime.make),
		(expiresAt) => DateTime.toEpochMillis(expiresAt) <= nowMs,
	)

/** What a share link pins: the viewer's picked range (null for the board's saved one) and zone. */
export interface ShareLinkRange {
	readonly range: TimeRange | null
	readonly timeZone: string
	/** The viewer's picked variable values, by name: the board link carries them as `?var-<name>=`. */
	readonly variables?: Readonly<Record<string, string>>
}

/** The share page's `?range=` or `?from=&to=` for a viewer's picked range. */
const rangeParams = (range: TimeRange | null): Array<[string, string]> =>
	range === null
		? []
		: range.type === "relative"
			? [["range", range.value]]
			: [
					["from", range.startTime],
					["to", range.endTime],
				]

/**
 * `?tz=` so a zone-dependent range resolves on the sender's wall clock. A link without its own
 * range always carries it: the board's saved range can later change to one that needs it.
 */
const zoneParams = (link: ShareLinkRange): Array<[string, string]> =>
	link.range === null || (link.range.type === "relative" && isZoneDependentShorthand(link.range.value))
		? [["tz", link.timeZone]]
		: []

const linkParams = (link: ShareLinkRange): Array<[string, string]> => [
	...rangeParams(link.range),
	...zoneParams(link),
]

const withParams = (url: string, params: Array<[string, string]>): string =>
	params.length === 0 ? url : `${url}?${new URLSearchParams(params).toString()}`

const variableParams = (link: ShareLinkRange): Array<[string, string]> =>
	Arr.map(Rec.toEntries(link.variables ?? {}), ([name, value]): [string, string] => [
		`var-${name}`,
		searchText(value),
	])

/** A share link: with the viewer's own range and variables, so the recipient sees what they picked. */
export const shareUrl = (origin: string, token: string, link: ShareLinkRange): string =>
	withParams(`${origin}/share/${token}`, [...linkParams(link), ...variableParams(link)])

/** `?embed=true` drops the share page's own header, leaving only the chart. */
export const embedUrl = (origin: string, token: string, link: ShareLinkRange): string =>
	withParams(`${origin}/share/${token}`, [["embed", "true"], ...linkParams(link)])
