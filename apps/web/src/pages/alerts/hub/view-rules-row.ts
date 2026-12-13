// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One row of the Rules section: its status, headroom, seven days of incidents and where it routes. */
import { GridListRow } from "../../../kit/GridListRow"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import type { AlertDestinationDocument, AlertRuleDocument } from "@maple/domain/http"
import { cn } from "@maple/ui/lib/utils"
import { anomalySeverityLabel, isDefaultAnomalyRule } from "@maple/web-data/alerts/anomaly-rule"
import { formatSignalValue } from "@maple/web-data/alerts/form-utils"
import {
	type RibbonCell,
	headroomTone,
	ruleConditionSummary,
	ruleHeadroom,
} from "@maple/web-data/alerts/overview-derive"
import { type DerivedRuleStatus } from "@maple/web-data/alerts/rule-status"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { ROW_LINK_LIFT } from "@maple/views/kit/table.helpers"
import { HEADROOM_FILL } from "../model/shared/headroom-tone"
import { ruleHref } from "../../../kit/alert-links"
import type { Html } from "effect/ui/html"
import type { Tone } from "@maple/ui/lib/tone"
import { HubMessage as Message, type RuleBucket } from "./messages"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { styleText } from "@maple/views/kit/style-text"
import { Badge } from "@maple/views/kit/Display"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { RowNameLink } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

export const BUCKETS: ReadonlyArray<{ value: RuleBucket; label: string; tone: Tone }> = [
	{ value: "firing", label: "Firing", tone: "crit" },
	{ value: "blind", label: "Blind", tone: "warn" },
	{ value: "healthy", label: "Healthy", tone: "ok" },
	{ value: "disabled", label: "Disabled", tone: "neutral" },
]
export const BUCKET_TONE = new Map<RuleBucket, Tone>(
	Arr.map(BUCKETS, (bucket) => [bucket.value, bucket.tone]),
)
// The ribbon is 28 cells of 4px; Routes takes the width that leaves, and Fired fits its heading on one line.
// Below 900px of list (a phone) a row keeps its dot, name and menu, with the headroom on a line under
// the name; the ribbon, routes and fired count drop rather than make the list scroll sideways.
export const ROW_GRID =
	"grid grid-flow-row-dense grid-cols-[12px_minmax(0,1fr)_32px] items-center gap-x-4 gap-y-2 @min-[900px]/rules:gap-y-4 @min-[900px]/rules:grid-cols-[12px_minmax(0,1fr)_170px_112px_minmax(0,200px)_68px_32px]"
export const WIDE_ONLY = "hidden min-w-0 @min-[900px]/rules:block"

export type RowInputs = Readonly<{
	rule: AlertRuleDocument
	derived: DerivedRuleStatus | undefined
	bucket: RuleBucket
	lastValue: number | null
	ribbon: ReadonlyArray<RibbonCell>
	destinations: ReadonlyArray<AlertDestinationDocument>
	fired: number
	/** A rule with several tags is listed once per tag: its menu is one per row. */
	menuId: string
	menuEntries: ReadonlyArray<MenuEntry<Message>>
}>

/** The row menu: open, and enable or disable unless it is the default anomaly rule. */
export const ruleMenuEntries = (
	rule: AlertRuleDocument,
	isToggling: boolean,
): ReadonlyArray<MenuEntry<Message>> => [
	{ _tag: "Item", value: "open", label: "Open rule" },
	// The default anomaly rule stays on: anomaly detection itself is what turns it off.
	...(isDefaultAnomalyRule(rule)
		? []
		: [
				{
					_tag: "Item" as const,
					value: "toggle",
					label: rule.enabled ? "Disable rule" : "Enable rule",
					isDisabled: isToggling,
				},
			]),
]

export const ruleRow = (h: H, row: RowInputs) => {
	const { rule, menuId } = row
	const isDefault = isDefaultAnomalyRule(rule)
	return GridListRow(h, { key: rule.id, grid: ROW_GRID }, [
		StatusDot(h, { tone: BUCKET_TONE.get(row.bucket) ?? "neutral", size: "lg" }),
		h.div.class("min-w-0 space-y-0.5").children(
			HStack(h, { gap: "2", shrink: true }).children(
				RowNameLink(h, {
					href: ruleHref(rule.id),
					name: rule.name,
					isMuted: !rule.enabled,
				}),
				isDefault
					? [
							Badge(h, { variant: "outline", size: "sm", className: "shrink-0" }).children(
								"Default",
							),
						]
					: [],
			),
			Typography(h, { size: "xs", tone: "muted", mono: true, truncate: true, as: "p" }).children(
				ruleConditionSummary(rule),
			),
		),
		h.div
			.class("col-start-2 min-w-0 @min-[900px]/rules:col-start-auto")
			.children(headroomMeter(h, rule, row.derived, row.lastValue)),
		h.div.class(WIDE_ONLY).children(stateRibbon(h, row.ribbon)),
		h.div.class(WIDE_ONLY).children(routesTo(h, row.destinations, rule.enabled && !isDefault)),
		h.span
			.class(
				cn(
					WIDE_ONLY,
					typographyClass({
						size: "xs",
						numeric: true,
						className: "text-right",
					}),
					row.fired === 0 && "text-muted-foreground",
				),
			)
			.children(String(row.fired)),
		h.span.class(ROW_LINK_LIFT).children(
			RowActionsMenu(h, {
				key: menuId,
				id: menuId,
				entries: row.menuEntries,
				label: `Actions for ${rule.name}`,
				onEmit: (event) =>
					event._tag === "SelectedItem"
						? Message.PickedRowAction({ menuId, value: event.value })
						: undefined,
			}),
		),
	])
}

export const headroomMeter = (
	h: H,
	rule: AlertRuleDocument,
	derived: DerivedRuleStatus | undefined,
	value: number | null,
) => {
	if (!rule.enabled) return Typography(h, { size: "xs", tone: "muted" }).children("Not evaluating")
	if (derived?.status === "error")
		return Typography(h, { size: "xs", tone: "error" }).children("Query fails to run")
	// An anomaly rule's reading is the worst open anomaly's severity, not a value against a threshold.
	if (rule.signalType === "anomaly")
		return value === null || value < 1
			? Typography(h, { size: "xs", tone: "muted" }).children("No open anomaly")
			: Typography(h, { size: "xs", tone: value >= 2 ? "error" : "warning" }).children(
					`${anomalySeverityLabel(value)} anomaly open`,
				)
	if (derived?.status === "few-samples")
		return Typography(h, { size: "xs", tone: "muted" }).children("Too few samples to check")
	if (value === null) return Typography(h, { size: "xs", tone: "muted" }).children("Waiting on data")
	const meter = ruleHeadroom(rule, value)
	const tone = headroomTone(meter)
	const label = meter.breached
		? "over threshold"
		: meter.headroom !== null
			? `${Num.round(Num.multiply(meter.headroom, 100), 0)}% headroom`
			: "within threshold"
	return h.div.class("min-w-0 space-y-1").children(
		h.div.class("relative h-1.5 rounded-full bg-muted").children(
			h.span
				.class(cn("absolute inset-y-0 left-0 rounded-full", HEADROOM_FILL[tone]))
				.attr("style", styleText({ width: `${Num.multiply(meter.fill, 100)}%` })),
			Arr.map(meter.ticks, (tick) =>
				h.span
					.class("absolute -top-0.5 h-2.5 w-px bg-foreground/70")
					.attr("aria-hidden", "true")
					.key(String(tick))
					.attr("style", styleText({ left: `${Num.multiply(tick, 100)}%` })),
			),
		),
		h.p
			.class(
				cn(
					"truncate font-mono text-2xs",
					meter.breached ? "text-severity-error" : "text-muted-foreground",
				),
			)
			.children(formatSignalValue(rule.signalType, value), " · ", label),
	)
}

export const RIBBON_CLASS = new Map<RibbonCell, string>([
	["quiet", "bg-muted"],
	["warning", "bg-severity-warn"],
	["critical", "bg-severity-error"],
])

export const stateRibbon = (h: H, cells: ReadonlyArray<RibbonCell>) =>
	HStack(h, { align: "stretch", className: "h-3.5 gap-px" })
		.attr("aria-label", "Incidents over the last 7 days")
		.children(Arr.map(cells, (cell) => h.span.class(cn("flex-1 rounded-2xs", RIBBON_CLASS.get(cell)))))

/** `warnWhenEmpty` is off for rules that may sit unrouted, like the default anomaly rule. */
export const routesTo = (
	h: H,
	destinations: ReadonlyArray<AlertDestinationDocument>,
	warnWhenEmpty: boolean,
) => {
	if (destinations.length === 0)
		return h.span
			.class(cn("text-xs", warnWhenEmpty ? "text-severity-warn" : "text-muted-foreground"))
			.children("Nobody")
	const names = Arr.join(
		Arr.map(destinations, (d) => d.name),
		", ",
	)
	return Typography(h, { size: "xs", truncate: true }).attr("title", names).children(names)
}
