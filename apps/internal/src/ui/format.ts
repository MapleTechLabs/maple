/** Pure text helpers for the pages: numbers, dates, relative times and the tier copy. */
import { Array as Arr, DateTime, Number as Num, Option } from "effect"
import type { FeatureArea, FeatureSource, Tier, WindowDays } from "../model"

const NUMBER = new Intl.NumberFormat("en-US")
const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 })

export const formatCount = (value: number): string => NUMBER.format(Num.round(value, 0))

/** Event counts get large; compact them above ten thousand. */
export const formatEvents = (value: number): string =>
	value >= 10_000 ? COMPACT.format(value) : formatCount(value)

export const formatShare = (part: number, whole: number): string =>
	Option.match(Num.divide(part, whole), {
		onNone: () => "0%",
		onSome: (ratio) => `${Num.round(Num.multiply(ratio, 100), 0)}%`,
	})

/** "Dec 20" in UTC, the day the collector counted in. */
export const formatDay = (ms: number): string =>
	DateTime.formatUtc(DateTime.makeUnsafe(ms), { month: "short", day: "numeric", locale: "en-US" })

export const formatIso = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms))

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"} ago`

/** How long before `now` the moment `at` was, in the largest whole unit. */
export const formatAgo = (at: number, now: number): string => {
	const elapsed = Num.subtract(now, at)
	if (elapsed < MINUTE) return "just now"
	if (elapsed < HOUR) return unit(Math.floor(Num.divideUnsafe(elapsed, MINUTE)), "minute")
	if (elapsed < DAY) return unit(Math.floor(Num.divideUnsafe(elapsed, HOUR)), "hour")
	return unit(Math.floor(Num.divideUnsafe(elapsed, DAY)), "day")
}

export const AREA_LABEL = {
	data: "Data",
	alerting: "Alerting",
	ai: "AI",
	dashboard: "Dashboard",
	integrations: "Integrations",
	platform: "Platform",
} as const satisfies Record<FeatureArea, string>

export const SOURCE_LABEL = {
	warehouse: "Warehouse rows",
	page: "Dashboard visits",
	api: "API writes",
	ai: "MCP and AI calls",
	postgres: "Postgres rows",
} as const satisfies Record<FeatureSource, string>

export interface TierMeta {
	readonly tier: Tier
	readonly label: string
	readonly rule: string
}

/** Tiers in page order, with the rule `tierOf` applies. */
export const TIERS: ReadonlyArray<TierMeta> = [
	{ tier: "core", label: "Core", rule: "40%+ of active orgs" },
	{ tier: "build", label: "Build out", rule: "15%+ reach and a quarter come back" },
	{ tier: "watch", label: "Watch", rule: "visited but rarely set up or come back" },
	{ tier: "cut", label: "Cut candidates", rule: "3 orgs or fewer" },
]

export const tierLabel = (tier: Tier): string =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(TIERS, (meta) => meta.tier === tier),
			(meta) => meta.label,
		),
		() => tier,
	)

export const windowLabel = (window: WindowDays): string => `${window}d`
