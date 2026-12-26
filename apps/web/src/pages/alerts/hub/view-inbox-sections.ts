/** The Inbox's sections below the open incidents: what fired, the blind spots and each rule's headroom. */
import { RelativeTime } from "../../../kit/RelativeTime"
import type { AlertIncidentDocument, AlertRuleDocument } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import {
	displaySignalType,
	formatResolutionDuration,
	formatSignalValue,
} from "@maple/web-data/alerts/form-utils"
import { type RuleHeadroom } from "@maple/web-data/alerts/headroom"
import {
	type BlindSpot,
	type BlindSpotKind,
	type FireLane,
	headroomTone,
} from "@maple/web-data/alerts/overview-derive"
import { HEADROOM_FILL, HEADROOM_TEXT } from "../model/shared/headroom-tone"
import { smartAlertsHref } from "../model/smart/data"
import { ruleHref } from "../../../kit/alert-links"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { barFillClass } from "@maple/views/kit/Meter"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack } from "@maple/views/kit/Stack"
import { RowLink } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

const HOUR_MS = Num.multiply(Num.multiply(60, 60), 1000)
const MAX_LANES = 8
const MAX_HEADROOM_ROWS = 8
// Below `sm` the bar has no room: the row keeps the name, the value and when it was checked.
const HEADROOM_GRID =
	"grid grid-cols-[minmax(0,1fr)_auto_44px] items-center gap-4 sm:grid-cols-[minmax(0,220px)_minmax(0,1fr)_130px_44px]"

type Range = Readonly<{ min: number; max: number }>

export const fireStrip = <M>(
	h: Html.H<M>,
	lanes: ReadonlyArray<FireLane>,
	incidents: ReadonlyArray<AlertIncidentDocument>,
	range: Range,
	enabledRuleIds: ReadonlyArray<string>,
) => {
	const inWindow = Arr.filter(incidents, (i) => toEpochMs(i.firstTriggeredAt) >= range.min)
	const resolved = Arr.filter(inWindow, (i) => i.resolvedAt !== null)
	const mttr =
		resolved.length === 0
			? "n/a"
			: formatResolutionDuration(
					Num.divideUnsafe(
						Arr.reduce(resolved, 0, (sum, i) =>
							Num.sum(
								sum,
								Num.subtract(
									toEpochMs(i.resolvedAt ?? i.firstTriggeredAt),
									toEpochMs(i.firstTriggeredAt),
								),
							),
						),
						resolved.length,
					),
				)
	const shown = lanes.slice(0, MAX_LANES)
	const fired = new Set(Arr.map(lanes, (lane) => lane.ruleId))
	const quiet = Arr.filter(enabledRuleIds, (id) => !fired.has(id)).length
	const hiddenFired = Num.subtract(lanes.length, shown.length)
	const footer = Arr.join(
		Arr.filter(
			[
				hiddenFired > 0 ? `+ ${hiddenFired} more fired` : null,
				quiet > 0 ? countLabel(quiet, "quiet rule") : null,
			],
			(part) => part !== null,
		),
		" · ",
	)
	const span = Num.subtract(range.max, range.min)

	return h.section
		.class("space-y-3")
		.children(
			HStack(h, { gap: "4", align: "baseline", justify: "between" }).children(
				Eyebrow(h, { as: "h3" }, ["Last 24 hours"]),
				Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
					`${countLabel(inWindow.length, "incident")} · MTTR ${mttr} · ${countLabel(lanes.length, "rule")} fired`,
				),
			),
			shown.length === 0
				? EmptyMessage(h, { className: "border-t" }).children("No rule fired in the last 24 hours")
				: DividedList(h, { as: "ul", bordered: false, className: "border-y" }).children(
						Arr.map(shown, (lane) => fireLaneRow(h, lane)),
					),
			h.div
				.class(
					"grid grid-cols-[minmax(0,180px)_minmax(0,1fr)] gap-4 text-2xs tabular-nums text-muted-foreground",
				)
				.children(
					h.span(footer),
					HStack(h, { align: "stretch", justify: "between" }).children(
						h.span(String(Num.round(Num.divideUnsafe(span, HOUR_MS), 0)), "h ago"),
						h.span(
							String(Num.round(Num.divideUnsafe(Num.divideUnsafe(span, HOUR_MS), 2), 0)),
							"h ago",
						),
						h.span("Now"),
					),
				),
		)
}

export const fireLaneRow = <M>(h: Html.H<M>, lane: FireLane) =>
	h.li
		.class("grid grid-cols-[minmax(0,180px)_minmax(0,1fr)] items-center gap-4 py-2")
		.key(lane.ruleId)
		.children(
			TextLink(h, {
				href: lane.signalType === "smart_alert" ? smartAlertsHref() : ruleHref(lane.ruleId),
				tone: "inherit",
				size: "sm",
				className: "block truncate",
			})
				.attr("title", lane.ruleName)
				.children(lane.ruleName),
			h.div.class("relative h-2.5 rounded-xs bg-surface-strong").children(
				Arr.map(lane.bars, (bar) =>
					h.span
						.class(
							cn(
								"absolute inset-y-0 rounded-xs",
								bar.held
									? "bg-foreground-subtle"
									: bar.severity === "critical"
										? "bg-severity-error"
										: "bg-severity-warn",
								!bar.open && "opacity-70",
							),
						)
						.key(bar.id)
						.attr(
							"style",
							styleText({
								left: `${Num.multiply(bar.start, 100)}%`,
								width: `${Num.multiply(Num.subtract(bar.end, bar.start), 100)}%`,
							}),
						),
				),
			),
		)

export const BLIND_SPOT_META = new Map<BlindSpotKind, { label: string; action: string; className: string }>([
	["error", { label: "Error", action: "Fix", className: "text-severity-error" }],
	["stale", { label: "Stale", action: "Check", className: "text-severity-warn" }],
	["few-samples", { label: "Few samples", action: "Tune", className: "text-severity-warn" }],
	["no-data", { label: "No data", action: "Tune", className: "text-severity-warn" }],
	["slowed", { label: "Slowed down", action: "Fix query", className: "text-severity-warn" }],
	["unrouted", { label: "Unrouted", action: "Route", className: "text-severity-warn" }],
	["delivery", { label: "Delivery", action: "Check", className: "text-severity-warn" }],
])

export const blindSpotsList = <M>(h: Html.H<M>, spots: ReadonlyArray<BlindSpot>) =>
	h.section
		.class("space-y-3")
		.children(
			HStack(h, { gap: "4", align: "baseline", justify: "between" }).children(
				Eyebrow(h, { as: "h3", className: "shrink-0 whitespace-nowrap" }, ["Blind spots"]),
				h.span
					.class("min-w-0 truncate font-prose text-xs text-muted-foreground")
					.children("Rules that can't fire, notify or keep up"),
			),
			spots.length === 0
				? h.p
						.class("border-t py-4 text-sm text-muted-foreground")
						.children("Every enabled rule is evaluating and routed somewhere.")
				: DividedList(h, { as: "ul", bordered: false, className: "border-t" }).children(
						Arr.map(spots, (spot) => blindSpotRow(h, spot)),
					),
		)

export const blindSpotRow = <M>(h: Html.H<M>, spot: BlindSpot) => {
	const meta = BLIND_SPOT_META.get(spot.kind) ?? { label: spot.kind, action: "Check", className: "" }
	return h.li
		.class(
			"group relative grid grid-cols-[88px_minmax(0,1fr)_auto] items-center gap-4 py-2.5 hover:bg-surface-sunken active:bg-surface-sunken",
		)
		.key(spot.rule.id)
		.children(
			h.span
				.class(cn(typographyClass({ size: "xs", numeric: true }), meta.className))
				.children(meta.label),
			h.div.class("min-w-0").children(
				Typography(h, { size: "sm", truncate: true, as: "p" }).children(spot.rule.name),
				Typography(h, {
					size: "xs",
					tone: "muted",
					truncate: true,
					as: "p",
					className: "font-prose",
				})
					.attr("title", spot.detail)
					.children(spot.detail),
			),
			RowLink(h, {
				href: ruleHref(spot.rule.id),
				className:
					"inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-foreground group-hover:bg-surface-sunken group-active:bg-surface-sunken",
			}).children(
				meta.action,
				Icon(h, "ArrowRightIcon", { className: "size-3 text-muted-foreground" }),
			),
		)
}

export const ruleValue = (rule: AlertRuleDocument, value: number): string => {
	const draft = rule.queryBuilderDraft
	return formatSignalValue(
		displaySignalType({
			signalType: rule.signalType,
			...(draft != null && {
				queryBuilderDraft: {
					dataSource: draft.dataSource ?? "",
					aggregation: draft.aggregation ?? "",
				},
			}),
		}),
		value,
	)
}

export const headroomList = <M>(
	h: Html.H<M>,
	rows: ReadonlyArray<RuleHeadroom>,
	now: number,
	timeZone: string,
) => {
	const shown = rows.slice(0, MAX_HEADROOM_ROWS)
	const hidden = Num.subtract(rows.length, shown.length)
	return h.section
		.class("space-y-3")
		.children(
			HStack(h, { gap: "4", align: "baseline", justify: "between" }).children(
				Eyebrow(h, { as: "h3" }, ["Headroom"]),
				Typography(h, { size: "xs", tone: "muted" }).children("latest check against each threshold"),
			),
			shown.length === 0
				? EmptyMessage(h, { className: "border-t" }).children(
						"No rule has reported a value yet. The first checks land within a minute.",
					)
				: DividedList(h, { as: "ul", bordered: false, className: "border-y" }).children(
						Arr.map(shown, (row) => headroomRow(h, row, now, timeZone)),
					),
			hidden > 0
				? [
						Typography(h, { size: "2xs", tone: "muted", numeric: true, as: "p" }).children(
							"+ ",
							countLabel(hidden, "more rule"),
						),
					]
				: [],
		)
}

export const headroomRow = <M>(h: Html.H<M>, row: RuleHeadroom, now: number, timeZone: string) => {
	const { rule, closeness } = row
	const tone = headroomTone(row)
	const valueTone = HEADROOM_TEXT[tone]
	const isFloor = rule.comparator === "lt" || rule.comparator === "lte"
	return h.li
		.class(cn(HEADROOM_GRID, "relative py-2.5 hover:bg-surface-sunken active:bg-surface-sunken"))
		.key(rule.id)
		.children(
			h.div.class("min-w-0").children(
				RowLink(h, { href: ruleHref(rule.id), className: "block truncate text-sm" })
					.attr("title", rule.name)
					.children(rule.name),
				row.groupLabel !== null
					? [
							Typography(h, {
								size: "2xs",
								tone: "muted",
								mono: true,
								truncate: true,
								as: "p",
							}).children(row.groupLabel),
						]
					: [],
			),
			h.div
				.class("relative hidden h-1.5 rounded-full bg-surface-strong sm:block")
				.attr("aria-hidden", "true")
				.children(
					closeness !== null
						? [
								h.span.class(barFillClass(HEADROOM_FILL[tone])).attr(
									"style",
									styleText({
										width: `${Num.ReducerMax.combine(Num.multiply(closeness, 100), 1.5)}%`,
									}),
								),
							]
						: [],
					h.span
						.class("absolute -inset-y-0.5 right-0 w-px bg-foreground/70")
						.attr("aria-hidden", "true"),
				),
			h.span
				.class("truncate text-right text-xs tabular-nums")
				.children(
					h.span.class(valueTone).children(ruleValue(rule, row.value)),
					Typography(h, { tone: "muted" }).children(
						isFloor ? " / min " : " / ",
						ruleValue(rule, rule.threshold),
					),
				),
			h.span
				.class("text-right text-2xs tabular-nums text-muted-foreground")
				.children(
					row.checkedAt === null
						? ""
						: RelativeTime(h, { value: row.checkedAt, nowMs: now, timeZone, variant: "short" }),
				),
		)
}
