// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import {
	fromV2IngestRuleAction,
	type V2IngestRule,
	type V2IngestRuleStats,
	type V2IngestRuleSuggestion,
} from "@maple/domain/http/v2"
import { formatNumber, formatStorageBytes } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { LockedControl } from "@maple/views/kit/LockedControl"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { MiniBars } from "@maple/views/kit/MiniBars"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/ui/rule"
import { Array as Arr, Option, Order } from "effect"
import { AsyncResult } from "effect/reactivity"
import { denialReason } from "../../../../page/kit/session-grants"
import { newRuleHref } from "../../../../page/settings/ingest-rule/hrefs"
import {
	detail,
	EFFECT_UNITS,
	effectCount,
	effectKind,
	headline,
	hourlySeries,
} from "../../../../page/settings/ingest-rule/impact"
import { SEVERITY_BELOW, suggestedRuleHref } from "../../../../page/settings/ingest-rule/suggested"
import { SIGNAL_LABELS, summaryParts } from "../../../../page/settings/ingest-rule/summary"
import { TEMPLATE_IDS, TEMPLATES } from "../../../../page/settings/ingest-rule/templates"
import { SettingsSection } from "../../../kit/SettingsSection"
import { canManageRules, failureOf, type IngestionCtx, IngestionTabMessage as Msg } from "./model"
import { listSkeleton } from "./view-mappings"

type H = Html.H<Msg>

const ACTION_BADGE = {
	drop: { label: "Drop", variant: "warn" },
	redact: { label: "Redact", variant: "info" },
	parse: { label: "Parse", variant: "done" },
} as const

const DENIAL = denialReason("ingest_rules:manage")

/** `control` as is, or locked with the denial for a viewer who cannot manage rules. */
const gate = (h: H, canManage: boolean, control: View.Content<Msg>) =>
	canManage ? control : LockedControl(h, DENIAL, control)

type RuleLinkOptions = Readonly<{ href: string; variant?: "outline"; ariaLabel?: string }>

/** A link to the rule editor, or the same label disabled with the denial for a viewer who cannot manage rules. */
const ruleLink = (
	h: H,
	canManage: boolean,
	options: RuleLinkOptions,
	children: ReadonlyArray<View.Content<Msg> | string>,
) => {
	const label = options.ariaLabel === undefined ? {} : { "aria-label": options.ariaLabel }
	return canManage
		? LinkButton(h, { size: "sm", href: options.href, variant: options.variant }, children).attrs(label)
		: LockedControl(
				h,
				DENIAL,
				Button(h, { size: "sm", variant: options.variant, isDisabled: true }, children).attrs(label),
			)
}

const addRuleButton = (h: H, canManage: boolean) =>
	ruleLink(h, canManage, { href: newRuleHref() }, [
		Icon(h, "PlusIcon").attr("data-icon", "inline-start"),
		"Add rule",
	])

const summary = (h: H, rule: V2IngestRule) =>
	Typography(h, { size: "xs", tone: "muted", className: "min-w-0 break-words" }).children(
		Arr.map(
			summaryParts({ conditions: rule.conditions, action: fromV2IngestRuleAction(rule.action) }),
			(part) =>
				part._tag === "code"
					? InlineCode(h, {
							variant: "plain",
							tone: "foreground",
							className: "break-all",
						}).children(part.text)
					: part.text,
		),
	)

const rowEntries = (canManage: boolean, index: number, count: number): ReadonlyArray<MenuEntry<Msg>> => {
	const locked = canManage ? {} : { isDisabled: true, tooltip: { content: [DENIAL] } }
	return [
		{ _tag: "Item", value: "edit", label: "Edit rule", icon: "PencilIcon", ...locked },
		...(index > 0
			? [
					{
						_tag: "Item" as const,
						value: "up",
						label: "Move up",
						icon: "ArrowUpIcon" as const,
						...locked,
					},
				]
			: []),
		...(index < count - 1
			? [
					{
						_tag: "Item" as const,
						value: "down",
						label: "Move down",
						icon: "ArrowDownIcon" as const,
						...locked,
					},
				]
			: []),
		{
			_tag: "Item",
			value: "delete",
			label: "Delete rule",
			icon: "TrashIcon",
			variant: "destructive",
			...locked,
		},
	]
}

const muted = (h: H, text: string) => Typography(h, { size: "xs", tone: "muted" }).children(text)

/** Last 24h: what the rule did, the bytes or records behind it, and its effect per hour; `-` when the stats did not load. */
const hitsCell = (h: H, stats: AsyncResult.AsyncResult<V2IngestRuleStats, unknown>, rule: V2IngestRule) => {
	const content = (() => {
		if (AsyncResult.isFailure(stats)) return [muted(h, "-")]
		if (!AsyncResult.isSuccess(stats)) return [Skeleton(h, { className: "h-3.5 w-16" })]
		const found = Arr.findFirst(stats.value.rules, (entry) => entry.id === rule.id)
		if (Option.isNone(found) || found.value.matched === 0) return [muted(h, "No hits")]
		const totals = found.value
		const effect = effectKind(rule.action, totals)
		return [
			Typography(h, { size: "xs", numeric: true }).children(headline(effect, totals)),
			Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(detail(effect, totals)),
			MiniBars(h, {
				values: hourlySeries(stats.value, rule.id, 24, (entry) => effectCount(effect, entry)),
				// Empty hours draw a baseline so a single busy hour reads as a chart, not a stray tick.
				floor: 12.5,
				floorColor: "var(--input)",
				gap: 1,
				className: "text-muted-foreground h-3 w-full",
				label: `${rule.name}: ${EFFECT_UNITS[effect]} per hour`,
			}),
		]
	})()
	return h.div.class("hidden w-36 shrink-0 flex-col gap-1 sm:flex").children(content)
}

const ruleRow = (h: H, ctx: IngestionCtx, rule: V2IngestRule, index: number, count: number) => {
	const canManage = canManageRules(ctx.props)
	const menuId = `ingest-rule-row-${rule.id}`
	const action = ACTION_BADGE[rule.action.type]
	return h.div
		.key(rule.id)
		.class(
			cn(
				"hover:bg-surface-sunken active:bg-surface-sunken flex items-center gap-3 border-t px-4 py-2.5",
				!rule.enabled && "text-muted-foreground",
			),
		)
		.children(
			VStack(h, {
				gap: "1",
				className: "min-w-0 flex-1 sm:w-28 sm:flex-none sm:shrink-0 md:w-40",
			}).children(
				TruncatedText(h, { text: rule.name, className: "text-sm" }),
				Typography(h, { size: "2xs", tone: "muted" }).children(
					Arr.join(
						Arr.map(rule.signals, (signal) => SIGNAL_LABELS[signal]),
						", ",
					),
				),
			),
			h.div
				.class("w-16 shrink-0")
				.children(Badge(h, { variant: action.variant, size: "sm" }).children(action.label)),
			// Below `sm` a row is its name, action and switch; the summary needs the width.
			HStack(h, { align: "stretch", shrink: true, grow: true, className: "hidden sm:flex" }).children(
				summary(h, rule),
			),
			hitsCell(h, ctx.queries.stats, rule),
			HStack(h, { align: "center", className: "w-10 shrink-0" }).children(
				gate(
					h,
					canManage,
					HStack(h, { inline: true, as: "span" }).children(
						SwitchControl(h, {
							id: `${menuId}-switch`,
							inputId: `${menuId}-switch-input`,
							isChecked: rule.enabled,
							isDisabled: !canManage || ctx.model.pendingRules.includes(rule.id),
							ariaLabel: `${rule.enabled ? "Turn off" : "Turn on"} ${rule.name}`,
							onToggle: Msg.ToggledRule({ id: rule.id }),
						}),
					),
				),
			),
			HStack(h, { align: "stretch", justify: "end", className: "w-7 shrink-0" }).children(
				RowActionsMenu(h, {
					key: menuId,
					id: menuId,
					label: `Actions for ${rule.name}`,
					entries: rowEntries(canManage, index, count),
					onEmit: (event) =>
						event._tag === "SelectedItem"
							? Msg.PickedRuleAction({ id: rule.id, value: event.value })
							: undefined,
				}),
			),
		)
}

const rulesTable = (h: H, ctx: IngestionCtx, rules: ReadonlyArray<V2IngestRule>) =>
	h.div.children(
		HStack(h, { gap: "3", align: "center", className: "px-4 py-1.5" }).children(
			Eyebrow(
				h,
				{
					variant: "mono",
					className: "min-w-0 flex-1 sm:w-28 sm:flex-none sm:shrink-0 md:w-40",
					as: "div",
				},
				["Name"],
			),
			Eyebrow(h, { variant: "mono", className: "w-16 shrink-0", as: "div" }, ["Action"]),
			Eyebrow(h, { variant: "mono", className: "hidden min-w-0 flex-1 sm:block", as: "div" }, ["Rule"]),
			Eyebrow(h, { variant: "mono", className: "hidden w-36 shrink-0 sm:block", as: "div" }, [
				"Last 24h",
			]),
			Eyebrow(h, { variant: "mono", className: "w-10 shrink-0", as: "div" }, ["On"]),
			h.div.class("w-7 shrink-0"),
		),
		Arr.map(rules, (rule, index) => ruleRow(h, ctx, rule, index, rules.length)),
	)

const rulesEmpty = (h: H, canManage: boolean) =>
	Empty(h, "py-10").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "FilterIcon", { size: 16 })),
			EmptyTitle(h).children("No ingest rules yet"),
			EmptyDescription(h).children(
				"Drop noisy records or redact sensitive values before Maple stores them. Dropped data is not billed.",
			),
		),
		EmptyActions(h).children(
			Arr.map(TEMPLATE_IDS, (id) =>
				ruleLink(h, canManage, { variant: "outline", href: newRuleHref(id) }, [TEMPLATES[id].label]),
			),
		),
	)

// Under the rule list: rules the last 24 hours of stored data suggest, each a link to a prefilled
// editor. Hidden when there are none or they did not load.

const percent = (share: number) => `${Math.round(share * 1000) / 10}%`

const titleOf = (suggestion: V2IngestRuleSuggestion): string =>
	suggestion.signal === "traces"
		? `${suggestion.span_name ?? "Spans"} in ${suggestion.service_name}`
		: `${suggestion.level === "info" ? "Info and debug" : "Debug"} logs from ${suggestion.service_name}`

/** The button's text: what the suggested rule does. */
const actionOf = (suggestion: V2IngestRuleSuggestion): string =>
	suggestion.keep_percent === 0 ? "Drop" : `Sample ${suggestion.keep_percent}%`

const reasonOf = (suggestion: V2IngestRuleSuggestion): string => {
	const ofSignal = `${percent(suggestion.share)} of stored ${suggestion.signal === "logs" ? "logs" : "spans"}`
	switch (suggestion.reason) {
		case "debug_logs":
			return `Debug logs, ${ofSignal}`
		case "health_checks":
			return `Health-check spans, ${ofSignal}`
		case "info_logs":
			return `Logs below warn, ${ofSignal}`
	}
}

const suggestionRow = (h: H, canManage: boolean, suggestion: V2IngestRuleSuggestion) =>
	HStack(h, { gap: "3", align: "center", className: stripClass("row") }).children(
		VStack(h, { gap: "1", shrink: true, grow: true }).children(
			TruncatedText(h, { text: titleOf(suggestion), className: "text-sm" }),
			Typography(h, { size: "2xs", tone: "muted" }).children(reasonOf(suggestion)),
		),
		VStack(h, { gap: "1", className: "hidden w-36 shrink-0 sm:flex" }).children(
			Typography(h, { size: "xs", numeric: true }).children(
				`${formatStorageBytes(suggestion.saved_bytes)} a day`,
			),
			Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(
				`${formatNumber(suggestion.records)} records`,
			),
		),
		HStack(h, { justify: "end", className: "w-24 shrink-0" }).children(
			ruleLink(
				h,
				canManage,
				{
					variant: "outline",
					href: suggestedRuleHref(suggestion),
					ariaLabel: `${actionOf(suggestion)}: ${titleOf(suggestion)}`,
				},
				[actionOf(suggestion)],
			),
		),
	)

/** The conditions a suggestion's rule would have, as `field op value` keys in any order. */
const conditionKeys = (conditions: ReadonlyArray<{ field: string; op: string; value?: string }>) =>
	Arr.sort(
		Arr.map(conditions, (condition) => `${condition.field} ${condition.op} ${condition.value ?? ""}`),
		Order.String,
	)

const suggestedKeys = (suggestion: V2IngestRuleSuggestion) =>
	conditionKeys([
		{ field: "service_name", op: "eq", value: suggestion.service_name },
		suggestion.span_name === null
			? { field: "severity", op: "lt", value: SEVERITY_BELOW[suggestion.level ?? "debug"] }
			: { field: "name", op: "eq", value: suggestion.span_name },
	])

/**
 * An enabled drop rule already does what the suggestion would: the same conditions, no more and
 * no fewer, keeping no more than the suggestion keeps. Anything looser or stricter is not covered.
 */
export const isCovered = (
	rules: ReadonlyArray<V2IngestRule>,
	suggestion: V2IngestRuleSuggestion,
): boolean => {
	const wanted = Arr.join(suggestedKeys(suggestion), "\n")
	return Arr.some(
		rules,
		(rule) =>
			rule.enabled &&
			rule.action.type === "drop" &&
			rule.action.keep_percent <= suggestion.keep_percent &&
			rule.signals.includes(suggestion.signal) &&
			Arr.join(conditionKeys(rule.conditions), "\n") === wanted,
	)
}

const ruleSuggestions = (h: H, ctx: IngestionCtx) => {
	const { rules, suggestions } = ctx.queries
	if (!AsyncResult.isSuccess(rules) || !AsyncResult.isSuccess(suggestions)) return null
	const open = Arr.filter(suggestions.value.data, (suggestion) => !isCovered(rules.value, suggestion))
	if (open.length === 0) return null
	const canManage = canManageRules(ctx.props)
	return h.div.attrs({ "aria-label": "Suggested rules", role: "group" }).children(
		HStack(h, { gap: "3", align: "center", className: stripClass("head", "border-t py-1.5") }).children(
			Eyebrow(h, { variant: "mono", as: "div" }, ["Suggested from the last 24 hours"]),
		),
		Arr.map(open, (suggestion) => suggestionRow(h, canManage, suggestion)),
	)
}

export const ingestRulesSection = (h: H, ctx: IngestionCtx) => {
	const canManage = canManageRules(ctx.props)
	const result = ctx.queries.rules
	const failure = failureOf(result)
	return SettingsSection(
		h,
		{
			id: "ingestion-rules-heading",
			title: "Ingest rules",
			description: [
				"Drop, parse or redact telemetry before it is stored or billed. Applies to new data only.",
			],
			padded: false,
			actions: addRuleButton(h, canManage),
		},
		[
			h.div.children(
				failure !== null
					? ErrorState(h, {
							failure,
							title: "Couldn't load ingest rules",
							onRetry: Msg.ClickedRetryRules(),
							className: "border-0",
						})
					: !AsyncResult.isSuccess(result)
						? listSkeleton(h)
						: result.value.length === 0
							? rulesEmpty(h, canManage)
							: rulesTable(h, ctx, result.value),
				ruleSuggestions(h, ctx),
			),
		],
	)
}

export const deleteRuleDialog = (h: H, ctx: IngestionCtx) =>
	ConfirmDialog(h, {
		id: "ingest-rule-delete",
		open: ctx.model.isRuleDeleteOpen,
		onClose: Msg.ClosedRuleDelete(),
		title: "Delete ingest rule?",
		description: [
			"Are you sure you want to delete",
			" ",
			Typography(h, { tone: "foreground", weight: "medium" }).children(
				ctx.model.deletingRule?.name ?? "",
			),
			"? Data already stored is unchanged.",
		],
		confirmLabel: "Delete rule",
		onConfirm: Msg.ClickedConfirmRuleDelete(),
		isPending: ctx.model.isDeletingRule,
	})
