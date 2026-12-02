// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { FilterChip } from "@maple/views/kit/FilterChip"
import { ListToolbar, ToolbarCount } from "../../../kit/ListToolbar"
import { GridListRow } from "../../../kit/GridListRow"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import type { AlertDestinationDocument, AlertRuleDocument } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { anomalySeverityLabel, isDefaultAnomalyRule } from "@maple/web-data/alerts/anomaly-rule"
import { formatSignalValue } from "@maple/web-data/alerts/form-utils"
import type { AlertsOverviewReady } from "@maple/web-data/alerts/overview"
import {
	type RibbonCell,
	headroomTone,
	ruleBucket,
	ruleConditionSummary,
	ruleHeadroom,
	ruleRibbon,
} from "@maple/web-data/alerts/overview-derive"
import { type DerivedRuleStatus, worstState } from "@maple/web-data/alerts/rule-status"
import { groupByTag, type TagGroup, UNTAGGED_KEY } from "@maple/web-data/alerts/tag-grouping"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { ROW_LINK_LIFT } from "@maple/views/ui/table"
import { HEADROOM_FILL } from "../../../../page/alerts/shared/headroom-tone"
import { ruleHref } from "../../../../page/kit/alert-links"
import { HubMessage as Message, type RuleBucket } from "./messages"
import { ruleMenuId } from "./def"
import type { HubState } from "./state"
import { typographyClass } from "@maple/views/ui/typography"
import { stripClass } from "@maple/views/ui/rule"
import { Array as Arr, String as Str } from "effect"
import { GatedMenuEntries } from "../../../kit/GatedControl"
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { DividedList } from "@maple/views/kit/Rule"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { RowNameLink } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"

const DAY_MS = 24 * 60 * 60 * 1000
const RIBBON_DAYS = 7
const RIBBON_CELLS = RIBBON_DAYS * 4
const FIRED_WINDOW_DAYS = 30
const RENDER_LIMIT = 100

const BUCKETS: ReadonlyArray<{ value: RuleBucket; label: string; tone: Tone }> = [
	{ value: "firing", label: "Firing", tone: "crit" },
	{ value: "blind", label: "Blind", tone: "warn" },
	{ value: "healthy", label: "Healthy", tone: "ok" },
	{ value: "disabled", label: "Disabled", tone: "neutral" },
]
const BUCKET_TONE = new Map<RuleBucket, Tone>(Arr.map(BUCKETS, (bucket) => [bucket.value, bucket.tone]))

// The ribbon is 28 cells of 4px; Routes takes the width that leaves, and Fired fits its heading on one line.
// Below 900px of list (a phone) a row keeps its dot, name and menu, with the headroom on a line under
// the name; the ribbon, routes and fired count drop rather than make the list scroll sideways.
const ROW_GRID =
	"grid grid-flow-row-dense grid-cols-[12px_minmax(0,1fr)_32px] items-center gap-x-4 gap-y-2 @min-[900px]/rules:gap-y-4 @min-[900px]/rules:grid-cols-[12px_minmax(0,1fr)_170px_112px_minmax(0,200px)_68px_32px]"
const WIDE_ONLY = "hidden min-w-0 @min-[900px]/rules:block"

const capGroups = <T>(groups: ReadonlyArray<TagGroup<T>>, limit: number): Array<TagGroup<T>> =>
	Arr.reduce<TagGroup<T>, { out: Array<TagGroup<T>>; left: number }>(
		groups,
		{ out: [], left: limit },
		(acc, group) =>
			acc.left <= 0
				? acc
				: {
						out: [...acc.out, { ...group, items: group.items.slice(0, acc.left) }],
						left: acc.left - group.items.length,
					},
	).out

type H = Html.H<Message>

export type RulesTabInputs = Readonly<{
	data: AlertsOverviewReady
	destinations: ReadonlyArray<AlertDestinationDocument>
	status: RuleBucket | undefined
	emptyState: View.Content<Message>
}>

/** The Rules section: the filters, the rules grouped by tag, and each one's headroom and history. */
export const rulesTab = (h: H, s: HubState, inputs: RulesTabInputs) => {
	const model = s.model
	const { data, destinations, status } = inputs
	const { rules, derivedByRuleId, incidentsByRule, timelineRange } = data
	const now = timelineRange.max
	if (rules.length === 0) return inputs.emptyState

	const bucketByRuleId = new Map(
		Arr.map(rules, (rule) => [rule.id, ruleBucket(derivedByRuleId.get(rule.id))]),
	)
	const bucketCounts = new Map<RuleBucket, number>()
	Arr.forEach(Arr.fromIterable(bucketByRuleId.values()), (bucket) => {
		bucketCounts.set(bucket, (bucketCounts.get(bucket) ?? 0) + 1)
	})
	const cutoff = now - FIRED_WINDOW_DAYS * DAY_MS
	const firedByRuleId = new Map(
		Arr.map(rules, (rule) => [
			rule.id,
			Arr.filter(incidentsByRule.get(rule.id) ?? [], (i) => toEpochMs(i.firstTriggeredAt) >= cutoff)
				.length,
		]),
	)
	const totalFired = Arr.reduce([...firedByRuleId.values()], 0, (sum, n) => sum + n)
	const query = Str.toLowerCase(Str.trim(model.rulesQuery))
	const filtered = Arr.filter(rules, (rule) => {
		if (status !== undefined && bucketByRuleId.get(rule.id) !== status) return false
		if (query === "") return true
		return (
			Str.includes(query)(Str.toLowerCase(rule.name)) ||
			Arr.some(rule.serviceNames, (s) => Str.includes(query)(Str.toLowerCase(s))) ||
			Arr.some(rule.tags, (t) => Str.includes(query)(Str.toLowerCase(t)))
		)
	})
	const groups = groupByTag(filtered, (rule) => rule.tags)
	// One group of untagged rules is the whole list: its "No tag" header says nothing.
	const isLoneUntagged = groups.length === 1 && groups[0]?.key === UNTAGGED_KEY
	const totalRows = Arr.reduce(groups, 0, (sum, group) => sum + group.items.length)
	const isCapped = !model.isShowingAllRules && totalRows > RENDER_LIMIT
	const visibleGroups = isCapped ? capGroups(groups, RENDER_LIMIT) : groups
	const destinationsById = new Map(Arr.map(destinations, (d) => [d.id, d]))
	const ribbonRange = { min: now - RIBBON_DAYS * DAY_MS, max: now }

	const rowOf = (rule: AlertRuleDocument, groupKey: string) => {
		const menuId = ruleMenuId(rule.id, groupKey)
		const row: RowInputs = {
			rule,
			derived: derivedByRuleId.get(rule.id),
			bucket: bucketByRuleId.get(rule.id) ?? "healthy",
			// A skipped window can keep a value (too few samples) but can't fire: not headroom.
			lastValue:
				worstState(
					Arr.filter(
						data.statesByRule.get(rule.id) ?? [],
						(state) => state.last_status !== "skipped",
					),
				)?.last_value ?? null,
			ribbon: ruleRibbon(incidentsByRule.get(rule.id) ?? [], ribbonRange, RIBBON_CELLS),
			destinations: Arr.flatMap(Arr.dedupe(rule.destinationIds), (id) => {
				const destination = destinationsById.get(id)
				return destination === undefined ? [] : [destination]
			}),
			fired: firedByRuleId.get(rule.id) ?? 0,
			menuId,
			menuEntries: GatedMenuEntries(
				s,
				"alerts:manage",
				ruleMenuEntries(rule, model.togglingRuleId !== null),
				["open"],
			),
		}
		return ruleRow(h, row)
	}

	return h.div.class("space-y-4").children(
		ListToolbar(h, {
			className: "pb-0",
			leading: HStack(h, { gap: "2", wrap: true }).children(
				rulesSearch(h, model.rulesQuery),
				Arr.map(BUCKETS, (bucket) =>
					FilterChip(
						h,
						{
							isPressed: status === bucket.value,
							onClick: Message.ClickedStatusFilter({ bucket: bucket.value }),
							tone: bucket.tone,
							hasDot: true,
							count: String(bucketCounts.get(bucket.value) ?? 0),
						},
						[bucket.label],
					),
				),
			),
			trailing: [
				ToolbarCount(h).children(
					countLabel(rules.length, "rule"),
					" · ",
					String(totalFired),
					" fired in ",
					String(FIRED_WINDOW_DAYS),
					"d",
				),
			],
		}),
		model.hasToggleFailed
			? [
					Alert(h, { variant: "crit", size: "sm" }).children(
						AlertDescription(h).children("Couldn't update the rule. Try again."),
					),
				]
			: [],
		filtered.length === 0
			? FilteredEmpty(h, {
					noun: "rules",
					description: "Try a different search term or status.",
					onClear: Message.ClickedClearRuleFilters(),
					className: "py-12",
				})
			: BorderedBox(h, { overflow: "hidden", className: "@container/rules" }).children(
					h.div(
						h.div
							.class(
								cn(
									ROW_GRID,
									typographyClass({
										size: "xs",
										tone: "muted",
										className: stripClass("head"),
									}),
								),
							)
							.children(
								h.span,
								h.span("Rule"),
								h.span.class(WIDE_ONLY).children("Headroom now"),
								h.span.class(WIDE_ONLY).children("Last ", String(RIBBON_DAYS), " days"),
								h.span.class(WIDE_ONLY).children("Routes to"),
								h.span
									.class(cn("whitespace-nowrap text-right", WIDE_ONLY))
									.children("Fired ", String(FIRED_WINDOW_DAYS), "d"),
								h.span,
							),
						Arr.map(visibleGroups, (group) => {
							const firingInGroup = Arr.filter(
								group.items,
								(r) => bucketByRuleId.get(r.id) === "firing",
							).length
							return h.section
								.class("border-b last:border-b-0")
								.key(group.key)
								.children(
									isLoneUntagged
										? []
										: [
												h.div
													.class("border-b bg-surface-sunken px-4 py-2 text-xs")
													.children(
														Typography(h, { weight: "medium" }).children(
															group.key === UNTAGGED_KEY
																? "No tag"
																: group.label,
														),
														Typography(h, { tone: "muted" }).children(
															" ",
															countLabel(group.count, "rule"),
															firingInGroup > 0
																? [` · ${firingInGroup} firing`]
																: [],
														),
													),
											],
									DividedList(h, { as: "ul", bordered: false }).children(
										Arr.map(group.items, (rule) => rowOf(rule, group.key)),
									),
								)
						}),
					),
				),
		isCapped
			? [
					HStack(h, { align: "stretch", justify: "center" }).children(
						Button(h, { variant: "outline", size: "sm" }, [
							`Show all ${totalRows.toLocaleString("en-US")}`,
						]).on("click", Message.ClickedShowAllRules()),
					),
				]
			: [],
	)
}

const rulesSearch = (h: H, value: string) =>
	SearchInput(h, {
		id: "alerts-rules-search",
		size: "sm",
		// A fixed width: a fluid one makes the row measure short, and the last filter chip wraps alone.
		className: "w-64 max-w-full shrink-0",
		placeholder: "Search rules, services, tags…",
		value,
		onInput: (next) => Message.ChangedRulesQuery({ value: next }),
		onClear: Message.ChangedRulesQuery({ value: "" }),
	})

type RowInputs = Readonly<{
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
const ruleMenuEntries = (rule: AlertRuleDocument, isToggling: boolean): ReadonlyArray<MenuEntry<Message>> => [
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

const ruleRow = (h: H, row: RowInputs) => {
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

const headroomMeter = (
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
			? `${Math.round(meter.headroom * 100)}% headroom`
			: "within threshold"
	return h.div.class("min-w-0 space-y-1").children(
		h.div.class("relative h-1.5 rounded-full bg-muted").children(
			h.span
				.class(cn("absolute inset-y-0 left-0 rounded-full", HEADROOM_FILL[tone]))
				.attr("style", styleText({ width: `${meter.fill * 100}%` })),
			Arr.map(meter.ticks, (tick) =>
				h.span
					.class("absolute -top-0.5 h-2.5 w-px bg-foreground/70")
					.attr("aria-hidden", "true")
					.key(String(tick))
					.attr("style", styleText({ left: `${tick * 100}%` })),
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

const RIBBON_CLASS = new Map<RibbonCell, string>([
	["quiet", "bg-muted"],
	["warning", "bg-severity-warn"],
	["critical", "bg-severity-error"],
])

const stateRibbon = (h: H, cells: ReadonlyArray<RibbonCell>) =>
	HStack(h, { align: "stretch", className: "h-3.5 gap-px" })
		.attr("aria-label", "Incidents over the last 7 days")
		.children(Arr.map(cells, (cell) => h.span.class(cn("flex-1 rounded-2xs", RIBBON_CLASS.get(cell)))))

/** `warnWhenEmpty` is off for rules that may sit unrouted, like the default anomaly rule. */
const routesTo = (h: H, destinations: ReadonlyArray<AlertDestinationDocument>, warnWhenEmpty: boolean) => {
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
