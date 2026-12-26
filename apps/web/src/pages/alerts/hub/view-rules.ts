import { FilterChip } from "@maple/views/kit/FilterChip"
import { ListToolbar, ToolbarCount } from "../../../kit/ListToolbar"
import type { AlertDestinationDocument, AlertRuleDocument } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { isDefaultAnomalyRule } from "@maple/web-data/alerts/anomaly-rule"
import type { AlertsOverviewReady } from "@maple/web-data/alerts/overview"
import { ruleBucket, ruleRibbon } from "@maple/web-data/alerts/overview-derive"
import { worstState } from "@maple/web-data/alerts/rule-status"
import {
	groupByTag,
	type TagGroup,
	UNTAGGED_KEY,
	visibleAlertTags,
} from "@maple/web-data/alerts/tag-grouping"
import { HubMessage as Message, type RuleBucket } from "./messages"
import { isRoutingUnknown } from "../model/flows/routed-by"
import { RoutingUnknownLine } from "../flows/routed-by-view"
import { ruleMenuId } from "./def"
import type { HubState } from "./state"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { GatedMenuEntries } from "../../../kit/GatedControl"
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Button } from "@maple/views/kit/Button"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { DividedList } from "@maple/views/kit/Rule"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { MapleAiHeroCard } from "./view-maple-ai"
import { BUCKETS, ROW_GRID, type RowInputs, ruleMenuEntries, ruleRow, WIDE_ONLY } from "./view-rules-row"

const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)
const RIBBON_DAYS = 7
const RIBBON_CELLS = Num.multiply(RIBBON_DAYS, 4)
const FIRED_WINDOW_DAYS = 30
const RENDER_LIMIT = 100

const capGroups = <T>(groups: ReadonlyArray<TagGroup<T>>, limit: number): Array<TagGroup<T>> =>
	Arr.reduce<TagGroup<T>, { out: Array<TagGroup<T>>; left: number }>(
		groups,
		{ out: [], left: limit },
		(acc, group) =>
			acc.left <= 0
				? acc
				: {
						out: [...acc.out, { ...group, items: group.items.slice(0, acc.left) }],
						left: Num.subtract(acc.left, group.items.length),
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
	const { derivedByRuleId, incidentsByRule, timelineRange } = data
	// Maple AI Alerts replaces the default anomaly rule; the org's own anomaly rules still run.
	const rules = s.hasSmartAlerts
		? Arr.filter(data.rules, (rule) => !isDefaultAnomalyRule(rule))
		: data.rules
	const now = timelineRange.max
	if (rules.length === 0)
		return s.hasSmartAlerts
			? h.div.class("space-y-6").children(MapleAiHeroCard(h, s), inputs.emptyState)
			: inputs.emptyState

	const bucketByRuleId = new Map(
		Arr.map(rules, (rule) => [rule.id, ruleBucket(derivedByRuleId.get(rule.id))]),
	)
	const bucketCounts = new Map<RuleBucket, number>()
	Arr.forEach(Arr.fromIterable(bucketByRuleId.values()), (bucket) => {
		bucketCounts.set(bucket, Num.increment(bucketCounts.get(bucket) ?? 0))
	})
	const cutoff = Num.subtract(now, Num.multiply(FIRED_WINDOW_DAYS, DAY_MS))
	const firedByRuleId = new Map(
		Arr.map(rules, (rule) => [
			rule.id,
			Arr.filter(incidentsByRule.get(rule.id) ?? [], (i) => toEpochMs(i.firstTriggeredAt) >= cutoff)
				.length,
		]),
	)
	const totalFired = Arr.reduce([...firedByRuleId.values()], 0, (sum, n) => Num.sum(sum, n))
	const query = Str.toLowerCase(Str.trim(model.rulesQuery))
	const filtered = Arr.filter(rules, (rule) => {
		if (status !== undefined && bucketByRuleId.get(rule.id) !== status) return false
		if (query === "") return true
		return (
			Str.includes(query)(Str.toLowerCase(rule.name)) ||
			Arr.some(rule.serviceNames, (s) => Str.includes(query)(Str.toLowerCase(s))) ||
			Arr.some(visibleAlertTags(rule.tags), (t) => Str.includes(query)(Str.toLowerCase(t)))
		)
	})
	const groups = groupByTag(filtered, (rule) => rule.tags)
	// One group of untagged rules is the whole list: its "No tag" header says nothing.
	const isLoneUntagged = groups.length === 1 && groups[0]?.key === UNTAGGED_KEY
	const totalRows = Arr.reduce(groups, 0, (sum, group) => Num.sum(sum, group.items.length))
	const isCapped = !model.isShowingAllRules && totalRows > RENDER_LIMIT
	const visibleGroups = isCapped ? capGroups(groups, RENDER_LIMIT) : groups
	const destinationsById = new Map(Arr.map(destinations, (d) => [d.id, d]))
	const ribbonRange = { min: Num.subtract(now, Num.multiply(RIBBON_DAYS, DAY_MS)), max: now }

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
		...(s.hasSmartAlerts
			? [
					MapleAiHeroCard(h, s),
					HStack(h, { gap: "2", align: "center", justify: "between", className: "pt-2" }).children(
						Eyebrow(h, { as: "h2" }, ["Custom threshold rules"]),
						Typography(h, { size: "xs", tone: "muted" }).children(
							"Optional overrides for specific SLAs, queries, or metrics",
						),
					),
				]
			: []),
		// Unread flows leave "notifies nobody" unsaid for every rule, so say why.
		isRoutingUnknown(s.routingFlows) ? [RoutingUnknownLine(h, Message.ClickedRetryRoutingFlows())] : [],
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
		shortcutFocus: "search",
		size: "sm",
		// A fixed width: a fluid one makes the row measure short, and the last filter chip wraps alone.
		className: "w-64 max-w-full shrink-0",
		placeholder: "Search rules, services, tags…",
		value,
		onInput: (next) => Message.ChangedRulesQuery({ value: next }),
		onClear: Message.ChangedRulesQuery({ value: "" }),
	})
