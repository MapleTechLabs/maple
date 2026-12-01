import { isRoutingUnknown, routingUnknownLine } from "../flows/shared/routed-by"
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
import { createKeyedLazy, type Html, type HtmlBuilder } from "foldkit/html"
import { alert, alertDescription } from "@maple/views/ui/alert"
import { badge } from "@maple/views/ui/display"
import { button } from "@maple/views/ui/button"
import { filterChip } from "@maple/views/ui/filter-chip"
import * as Menu from "@maple/views/ui/menu"
import type { MenuEntry } from "@maple/views/ui/menu-view"
import { rowActionsMenu } from "@maple/views/ui/row-actions-menu"
import { statusDot } from "@maple/views/ui/status-dot"
import { ROW_LINK_LIFT, rowNameLink } from "@maple/views/ui/table"
import { listToolbar, toolbarCount } from "../../kit/list-toolbar"
import { filteredEmpty } from "@maple/views/ui/signal-empty-state"
import { HEADROOM_FILL } from "../shared/headroom-tone"
import { ruleHref } from "../../kit/alert-links"
import { Message, type RuleBucket } from "./message"
import { type Model } from "./model"
import { ruleMenuId } from "./update"
import { Equal } from "effect"
import { searchInput } from "@maple/views/ui/search-input"
import { gridListRow } from "../../kit/grid-list-row"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { stripClass, dividedList } from "@maple/views/ui/rule"
import { hstack, vstack } from "@maple/views/ui/stack"
import { borderedBox } from "@maple/views/ui/bordered-box"
import { Array as Arr, String as Str } from "effect"
import { gatedEntries } from "../../kit/gated-controls"
import { toEpochMs } from "@maple/ui/lib/time-format"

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

type H = HtmlBuilder<Message>

export type RulesTabInputs = Readonly<{
	data: AlertsOverviewReady
	destinations: ReadonlyArray<AlertDestinationDocument>
	status: RuleBucket | undefined
	emptyState: Html
}>

const rulesTabBody = (h: H, model: Model, inputs: RulesTabInputs, rendered: Set<string>): Html => {
	const { data, destinations, status } = inputs
	const { rules, derivedByRuleId, incidentsByRule, timelineRange } = data
	const now = timelineRange.max
	if (rules.length === 0) return inputs.emptyState

	const bucketByRuleId = new Map(
		Arr.map(rules, (rule) => [rule.id, ruleBucket(derivedByRuleId.get(rule.id))]),
	)
	const bucketCounts = new Map<RuleBucket, number>()
	for (const bucket of bucketByRuleId.values())
		bucketCounts.set(bucket, (bucketCounts.get(bucket) ?? 0) + 1)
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
		rendered.add(menuId)
		const inputs = stableRowInputs(menuId, {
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
			menuEntries: gatedEntries(
				model,
				"alerts:manage",
				ruleMenuEntries(rule, model.togglingRuleId !== null),
				["open"],
			),
		})
		return lazyRuleRow(menuId, ruleRow, [h, inputs, model.menus[menuId]])
	}

	return h.div(
		[h.Class("space-y-4")],
		[
			listToolbar(h, {
				className: "pb-0",
				leading: hstack(h, { gap: "2", wrap: true }, [
					rulesSearch(h, model.rulesQuery),
					...Arr.map(BUCKETS, (bucket) =>
						filterChip(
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
				]),
				trailing: [
					toolbarCount(h, [
						countLabel(rules.length, "rule"),
						" · ",
						String(totalFired),
						" fired in ",
						String(FIRED_WINDOW_DAYS),
						"d",
					]),
				],
			}),
			...(model.hasToggleFailed
				? [
						alert(h, { variant: "crit", size: "sm" }, [
							alertDescription(h, ["Couldn't update the rule. Try again."]),
						]),
					]
				: []),
			filtered.length === 0
				? filteredEmpty(h, {
						noun: "rules",
						description: "Try a different search term or status.",
						onClear: Message.ClickedClearRuleFilters(),
						className: "py-12",
					})
				: borderedBox(h, { overflow: "hidden", className: "@container/rules" }, [
						h.div(
							[],
							[
								h.div(
									[
										h.Class(
											cn(
												ROW_GRID,
												typographyClass({
													size: "xs",
													tone: "muted",
													className: stripClass("head"),
												}),
											),
										),
									],
									[
										h.span([], []),
										h.span([], ["Rule"]),
										h.span([h.Class(WIDE_ONLY)], ["Headroom now"]),
										h.span([h.Class(WIDE_ONLY)], ["Last ", String(RIBBON_DAYS), " days"]),
										h.span([h.Class(WIDE_ONLY)], ["Routes to"]),
										h.span(
											[h.Class(cn("whitespace-nowrap text-right", WIDE_ONLY))],
											["Fired ", String(FIRED_WINDOW_DAYS), "d"],
										),
										h.span([], []),
									],
								),
								...Arr.map(visibleGroups, (group) => {
									const firingInGroup = Arr.filter(
										group.items,
										(r) => bucketByRuleId.get(r.id) === "firing",
									).length
									return h.section(
										[h.Key(group.key), h.Class("border-b last:border-b-0")],
										[
											...(isLoneUntagged
												? []
												: [
														h.div(
															[
																h.Class(
																	"border-b bg-surface-sunken px-4 py-2 text-xs",
																),
															],
															[
																typography(h, { weight: "medium" }, [
																	group.key === UNTAGGED_KEY
																		? "No tag"
																		: group.label,
																]),
																typography(h, { tone: "muted" }, [
																	" ",
																	countLabel(group.count, "rule"),
																	...(firingInGroup > 0
																		? [` · ${firingInGroup} firing`]
																		: []),
																]),
															],
														),
													]),
											dividedList(
												h,
												{ as: "ul", bordered: false },
												Arr.map(group.items, (rule) => rowOf(rule, group.key)),
											),
										],
									)
								}),
							],
						),
					]),
			...(isCapped
				? [
						hstack(h, { align: "stretch", justify: "center" }, [
							button(
								h,
								{
									variant: "outline",
									size: "sm",
									attributes: [h.OnClick(Message.ClickedShowAllRules())],
								},
								[`Show all ${totalRows.toLocaleString("en-US")}`],
							),
						]),
					]
				: []),
		],
	)
}

const rulesSearch = (h: H, value: string): Html =>
	searchInput(h, {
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
	menuEntries: ReadonlyArray<MenuEntry>
}>

// Live updates and the clock rebuild every row's inputs as new objects. A row whose inputs are
// structurally unchanged keeps the previous object, so its keyed slot reuses the row's tree.
// Holds only the rows of the latest render: `rulesTab` drops the rest after each pass.
const lastRowInputs = new Map<string, RowInputs>()
const stableRowInputs = (key: string, next: RowInputs): RowInputs => {
	const previous = lastRowInputs.get(key)
	if (previous !== undefined && Equal.equals(previous, next)) return previous
	lastRowInputs.set(key, next)
	return next
}

export const rulesTab = (h: H, model: Model, inputs: RulesTabInputs): Html => {
	const rendered = new Set<string>()
	const tree = rulesTabBody(h, model, inputs, rendered)
	Arr.forEach(Arr.fromIterable(lastRowInputs.keys()), (key) => {
		if (!rendered.has(key)) lastRowInputs.delete(key)
	})
	// Unread flows leave "notifies nobody" unsaid for every rule, so say why.
	return isRoutingUnknown(model.routingFlows)
		? vstack(h, { gap: "3" }, [routingUnknownLine(h, Message.ClickedRetryHubRoutingFlows()), tree])
		: tree
}
const lazyRuleRow = createKeyedLazy()

/** The row menu: open, and enable or disable unless it is the default anomaly rule. */
const ruleMenuEntries = (rule: AlertRuleDocument, isToggling: boolean): ReadonlyArray<MenuEntry> => [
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

const ruleRow = (h: H, row: RowInputs, menu: Menu.Model | undefined): Html => {
	const { rule, menuId } = row
	const isDefault = isDefaultAnomalyRule(rule)
	return gridListRow(h, { key: rule.id, grid: ROW_GRID }, [
		statusDot(h, { tone: BUCKET_TONE.get(row.bucket) ?? "neutral", size: "lg" }),
		h.div(
			[h.Class("min-w-0 space-y-0.5")],
			[
				hstack(h, { gap: "2", shrink: true }, [
					rowNameLink(h, {
						href: ruleHref(rule.id),
						name: rule.name,
						isMuted: !rule.enabled,
					}),
					...(isDefault
						? [badge(h, { variant: "outline", size: "sm", className: "shrink-0" }, ["Default"])]
						: []),
				]),
				typography(h, { size: "xs", tone: "muted", mono: true, truncate: true, as: "p" }, [
					ruleConditionSummary(rule),
				]),
			],
		),
		h.div(
			[h.Class("col-start-2 min-w-0 @min-[900px]/rules:col-start-auto")],
			[headroomMeter(h, rule, row.derived, row.lastValue)],
		),
		h.div([h.Class(WIDE_ONLY)], [stateRibbon(h, row.ribbon)]),
		h.div([h.Class(WIDE_ONLY)], [routesTo(h, row.destinations, rule.enabled && !isDefault)]),
		h.span(
			[
				h.Class(
					cn(
						WIDE_ONLY,
						typographyClass({
							size: "xs",
							numeric: true,
							className: "text-right",
						}),
						row.fired === 0 && "text-muted-foreground",
					),
				),
			],
			[String(row.fired)],
		),
		h.span(
			[h.Class(ROW_LINK_LIFT)],
			[
				rowActionsMenu(h, {
					slotId: menuId,
					model: menu ?? Menu.init(menuId),
					entries: row.menuEntries,
					label: `Actions for ${rule.name}`,
					toParentMessage: (message) => Message.GotRowMenuMessage({ menuId, message }),
				}),
			],
		),
	])
}

const headroomMeter = (
	h: H,
	rule: AlertRuleDocument,
	derived: DerivedRuleStatus | undefined,
	value: number | null,
): Html => {
	if (!rule.enabled) return typography(h, { size: "xs", tone: "muted" }, ["Not evaluating"])
	if (derived?.status === "error")
		return typography(h, { size: "xs", tone: "error" }, ["Query fails to run"])
	// An anomaly rule's reading is the worst open anomaly's severity, not a value against a threshold.
	if (rule.signalType === "anomaly")
		return value === null || value < 1
			? typography(h, { size: "xs", tone: "muted" }, ["No open anomaly"])
			: typography(h, { size: "xs", tone: value >= 2 ? "error" : "warning" }, [
					`${anomalySeverityLabel(value)} anomaly open`,
				])
	if (derived?.status === "few-samples")
		return typography(h, { size: "xs", tone: "muted" }, ["Too few samples to check"])
	if (value === null) return typography(h, { size: "xs", tone: "muted" }, ["Waiting on data"])
	const meter = ruleHeadroom(rule, value)
	const tone = headroomTone(meter)
	const label = meter.breached
		? "over threshold"
		: meter.headroom !== null
			? `${Math.round(meter.headroom * 100)}% headroom`
			: "within threshold"
	return h.div(
		[h.Class("min-w-0 space-y-1")],
		[
			h.div(
				[h.Class("relative h-1.5 rounded-full bg-muted")],
				[
					h.span([
						h.Class(cn("absolute inset-y-0 left-0 rounded-full", HEADROOM_FILL[tone])),
						h.Style({ width: `${meter.fill * 100}%` }),
					]),
					...Arr.map(meter.ticks, (tick) =>
						h.span([
							h.Key(String(tick)),
							h.AriaHidden(true),
							h.Class("absolute -top-0.5 h-2.5 w-px bg-foreground/70"),
							h.Style({ left: `${tick * 100}%` }),
						]),
					),
				],
			),
			h.p(
				[
					h.Class(
						cn(
							"truncate font-mono text-2xs",
							meter.breached ? "text-severity-error" : "text-muted-foreground",
						),
					),
				],
				[formatSignalValue(rule.signalType, value), " · ", label],
			),
		],
	)
}

const RIBBON_CLASS = new Map<RibbonCell, string>([
	["quiet", "bg-muted"],
	["warning", "bg-severity-warn"],
	["critical", "bg-severity-error"],
])

const stateRibbon = (h: H, cells: ReadonlyArray<RibbonCell>): Html =>
	hstack(
		h,
		{
			align: "stretch",
			className: "h-3.5 gap-px",
			attributes: [h.AriaLabel("Incidents over the last 7 days")],
		},
		Arr.map(cells, (cell) => h.span([h.Class(cn("flex-1 rounded-2xs", RIBBON_CLASS.get(cell)))])),
	)

/** `warnWhenEmpty` is off for rules that may sit unrouted, like the default anomaly rule. */
const routesTo = (
	h: H,
	destinations: ReadonlyArray<AlertDestinationDocument>,
	warnWhenEmpty: boolean,
): Html => {
	if (destinations.length === 0)
		return h.span(
			[h.Class(cn("text-xs", warnWhenEmpty ? "text-severity-warn" : "text-muted-foreground"))],
			["Nobody"],
		)
	const names = Arr.join(
		Arr.map(destinations, (d) => d.name),
		", ",
	)
	return typography(h, { size: "xs", truncate: true, attributes: [h.Title(names)] }, [names])
}
