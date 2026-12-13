// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2IngestRule, V2IngestRuleStats } from "@maple/domain/http/v2"
import { formatNumber, formatStorageBytes } from "@maple/ui/lib/format"
import { SettingsSection } from "../../../kit/SettingsSection"
import { Number as Num, Array as Arr, Option } from "effect"
import {
	bucketed,
	type Effect,
	EFFECT_UNITS,
	effectCount,
	effectKind,
	headline,
	hourlySeries,
	IMPACT_BAR_HOURS,
	IMPACT_HOURS,
	type ImpactWindow,
	type RuleCounts,
} from "./impact"
import { editingIdOf, IngestRuleMessage as Message, matchRead, ruleOf } from "./model"
import { SIGNAL_LABELS } from "./summary"
import type { H, V } from "./view-form"
import { Separator } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Meter } from "@maple/views/kit/Meter"
import { MiniBars } from "@maple/views/kit/MiniBars"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { Typography } from "@maple/views/kit/Typography"

// The saved rule's impact: what the gateway counted it matching, dropping and redacting.

const WINDOW_LABELS = { "24h": "last 24 hours", "7d": "last 7 days" } as const satisfies Record<
	ImpactWindow,
	string
>

const ZERO: RuleCounts = { matched: 0, dropped: 0, dropped_bytes: 0, redacted_values: 0 }

const percent = (part: number, whole: number): string =>
	whole > 0 ? `${Num.round(Num.multiply(Num.divideUnsafe(part, whole), 100), 0)}%` : "0%"

interface Tile {
	readonly label: string
	readonly value: string
	readonly unit?: string
	readonly caption?: string
}

/** A figure on its own sunken tile: a readable label, the value, an optional caption. */
const tile = (h: H, { label, value, unit, caption }: Tile, hero: boolean) =>
	VStack(h, {
		gap: "2",
		className: hero
			? "col-span-2 rounded-md border bg-surface-sunken p-4"
			: "rounded-md border bg-surface-sunken p-4",
	}).children(
		Typography(h, { size: "ui", tone: "soft", weight: "medium" }).children(label),
		StatFigure(h, { value, unit: unit ?? "", size: hero ? "lg" : "md" }),
		caption === undefined
			? []
			: [Typography(h, { size: "ui", tone: "muted", numeric: true }).children(caption)],
	)

/** The rule's main effect, with how much of what it matched that is. */
const heroTile = (effect: Effect, totals: RuleCounts, window: string): Tile =>
	effect === "drop"
		? {
				label: `Dropped, ${window}`,
				value: formatNumber(totals.dropped),
				unit: "records",
				caption:
					totals.dropped >= totals.matched
						? "Every record it matched"
						: `${percent(totals.dropped, totals.matched)} of the ${formatNumber(totals.matched)} records it matched`,
			}
		: effect === "parse"
			? {
					label: `Parsed, ${window}`,
					value: formatNumber(totals.matched),
					unit: "logs",
					caption: "Failed steps set maple.parse.error",
				}
			: {
					label: `Redacted, ${window}`,
					value: formatNumber(totals.redacted_values),
					unit: "values",
					caption: `In ${formatNumber(totals.matched)} records it matched`,
				}

/** Bytes, the busiest bar, and a second effect if the rule changed action in the window. */
const sideTiles = (effect: Effect, totals: RuleCounts, peak: number, perBar: string): ReadonlyArray<Tile> => [
	...(effect === "drop" || totals.dropped > 0
		? [{ label: "Bytes dropped", value: formatStorageBytes(totals.dropped_bytes) }]
		: []),
	...(effect === "drop" && totals.redacted_values > 0
		? [{ label: "Values redacted", value: formatNumber(totals.redacted_values) }]
		: []),
	...(effect === "redact" && totals.dropped > 0
		? [{ label: "Records dropped", value: formatNumber(totals.dropped) }]
		: []),
	{ label: perBar === "hour" ? "Peak hour" : "Peak 6h", value: formatNumber(peak) },
]

type Totals = RuleCounts & { readonly signals: V2IngestRuleStats["rules"][number]["signals"] }

/** One row per signal: its share of the rule's effect as a meter, then its counts. */
const signalRows = (h: H, rule: V2IngestRule, effect: Effect, totals: Totals) =>
	VStack(h, { gap: "3" }).children(
		Eyebrow(h, {}, ["By signal"]),
		VStack(h, { gap: "3" }).children(
			Arr.map(totals.signals, (entry) => {
				const own = effectKind(rule.action, entry)
				// Phone: name and counts on one line, the meter full width under them.
				return h.div
					.class(
						"grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 sm:grid-cols-[5rem_minmax(0,1fr)_16rem]",
					)
					.children(
						Typography(h, { size: "ui", weight: "medium" }).children(SIGNAL_LABELS[entry.signal]),
						Meter(h, {
							value: effectCount(effect, entry),
							max: Num.ReducerMax.combine(effectCount(effect, totals), 1),
							tone: "live",
							label: `${SIGNAL_LABELS[entry.signal]}: share of the rule's ${EFFECT_UNITS[effect]}`,
							className: "col-span-2 h-1.5 max-sm:order-last sm:col-span-1",
						}),
						HStack(h, { gap: "3", justify: "end" }).children(
							Typography(h, { size: "ui", numeric: true }).children(headline(own, entry)),
							own === "drop"
								? [
										Typography(h, {
											size: "ui",
											tone: "muted",
											numeric: true,
											className: "w-16 text-right",
										}).children(formatStorageBytes(entry.dropped_bytes)),
									]
								: [],
						),
					)
			}),
		),
	)

const body = (h: H, v: V, rule: V2IngestRule, stats: V2IngestRuleStats) => {
	const totals: Totals = Option.getOrElse(
		Arr.findFirst(stats.rules, (entry) => entry.id === rule.id),
		() => ({ ...ZERO, signals: [] }),
	)
	const window = WINDOW_LABELS[v.model.impactWindow]
	const effect = effectKind(rule.action, totals)
	if (totals.matched === 0)
		return VStack(h, { gap: "1", className: "px-4 pb-6" }).children(
			Typography(h, { size: "sm", weight: "medium" }).children(`No records matched in the ${window}.`),
			Typography(h, { size: "ui", tone: "muted" }).children(
				rule.enabled
					? "The rule applies to new data as it arrives. Counts lag by up to a minute."
					: "The rule is off, so the gateway skips it.",
			),
		)
	const perBar = v.model.impactWindow === "24h" ? "hour" : "6 hours"
	const bars = bucketed(
		hourlySeries(stats, rule.id, IMPACT_HOURS[v.model.impactWindow], (entry) =>
			effectCount(effect, entry),
		),
		IMPACT_BAR_HOURS[v.model.impactWindow],
	)
	const peak = Arr.reduce(bars, 0, (max, value) => Num.ReducerMax.combine(max, value))
	const side = sideTiles(effect, totals, peak, perBar)
	return VStack(h, { gap: "6", className: "px-4 pb-4" }).children(
		h.div
			.class(
				side.length > 1
					? "grid grid-cols-2 gap-3 sm:grid-cols-4"
					: "grid grid-cols-2 gap-3 sm:grid-cols-3",
			)
			.children(
				tile(h, heroTile(effect, totals, window), true),
				Arr.map(side, (entry) => tile(h, entry, false)),
			),
		VStack(h, { gap: "2" }).children(
			h.div.class("border-b border-border").children(
				MiniBars(h, {
					values: bars,
					floor: 3,
					floorColor: "var(--input)",
					gap: 1.2,
					minHeight: 4,
					className: "text-primary h-20 w-full",
					label: `${rule.name}: ${EFFECT_UNITS[effect]} per ${perBar}`,
				}),
			),
			HStack(h, { justify: "between" }).children(
				Typography(h, { size: "xs", tone: "muted" }).children(
					v.model.impactWindow === "24h" ? "24h ago" : "7d ago",
				),
				Typography(h, { size: "xs", tone: "muted" }).children(`Per ${perBar}, UTC`),
				Typography(h, { size: "xs", tone: "muted" }).children("Now"),
			),
		),
		totals.signals.length > 1
			? [Separator(h, "horizontal", undefined), signalRows(h, rule, effect, totals)]
			: [],
	)
}

/** Shown above the editor for a saved rule; nothing while creating one. */
export const impactPanel = (h: H, v: V) => {
	const rule = ruleOf(v.queries)
	if (editingIdOf(v.props) === null || rule === null) return []
	return [
		SettingsSection(
			h,
			{
				id: "ingest-rule-impact",
				title: "Impact",
				description: ["What the gateway did with the records this rule matched."],
				padded: false,
				actions: SegmentedSelect(h, {
					size: "xs",
					ariaLabel: "Impact window",
					value: v.model.impactWindow,
					onChange: (window) => Message.PickedImpactWindow({ window }),
					options: [
						{ value: "24h", label: "24h" },
						{ value: "7d", label: "7d" },
					],
				}),
			},
			[
				VStack(h, { className: "pt-4" }).children(
					matchRead(v.queries.impact, {
						onEmpty: () =>
							VStack(h, { gap: "3", className: "px-4 pb-4" }).children(
								Skeleton(h, { className: "h-24 w-full" }),
								Skeleton(h, { className: "h-20 w-full" }),
							),
						onFailure: (error) =>
							ErrorState(h, {
								failure: error,
								title: "Couldn't load this rule's counts",
								onRetry: Message.ClickedRetryImpact(),
								className: "border-0",
							}),
						onData: (stats) => body(h, v, rule, stats),
					}),
				),
			],
		),
	]
}
