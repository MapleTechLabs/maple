// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A threshold rule's configuration panel: its scope, tiers, cadence, query and destinations. */
import type { AlertRuleDocument } from "@maple/domain/http"
import { breachSideFor } from "@maple/alerting-core/tiers"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { comparatorLabels, formatSignalValue, signalLabels } from "@maple/web-data/alerts/form-utils"
import { Badge } from "@maple/views/kit/Display"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { tokenizeSql } from "@maple/views/lib/sql-highlight"
import { Array as Arr, Option } from "effect"
import type { FlowRef } from "../../../model/alerts/flows/routed-by"
import { FlowLink } from "../flows/routed-by-view"
import { ALERT_SEVERITY_LABEL } from "../../../model/alerts/shared/badges"
import { formatSql } from "../../../model/alerts/shared/sql-format"
import { AlertStatusBadge } from "../../../kit/AlertMarks"

/** One tier's condition, e.g. "> 2.00% (recovers < 1.50%)". */
const tierCondition = (rule: AlertRuleDocument, tier: AlertRuleDocument["thresholds"][number]): string => {
	const value = (n: number) => formatSignalValue(rule.signalType, n)
	const bound = tier.upper === null ? value(tier.value) : `${value(tier.value)} – ${value(tier.upper)}`
	const healthy = breachSideFor(rule.comparator) === "above" ? "<" : ">"
	const recovery = tier.recoveryValue === null ? "" : ` (recovers ${healthy} ${value(tier.recoveryValue)})`
	return `${comparatorLabels[rule.comparator]} ${bound}${recovery}`
}

const Row = <M>(
	h: Html.H<M>,
	label: string,
	children: ReadonlyArray<View.Content<M> | string>,
	isWide = false,
) => KeyValue(h, { label, wrap: true, className: cn("items-center", isWide && "sm:col-span-2") }, children)

const BadgeList = <M>(h: Html.H<M>, values: ReadonlyArray<string>, className: string) =>
	HStack(h, { gap: "1", align: "stretch", justify: "end", wrap: true }).children(
		Arr.map(values, (value) => Badge(h, { variant: "outline", className }).children(value)),
	)

const MonoAll = <M>(h: Html.H<M>, text: string) =>
	HStack(h, { gap: "1", align: "stretch", justify: "end", wrap: true }).children(
		Typography(h, { weight: "medium", mono: true }).children(text),
	)

const RawSql = <M>(h: Html.H<M>, sql: string) =>
	VStack(h, { gap: "1.5", className: "sm:col-span-2" }).children(
		h.dt.class("text-muted-foreground").children("Raw SQL"),
		h.dd.children(
			h.pre
				.class(
					"overflow-x-auto whitespace-pre rounded-md border bg-surface-sunken p-3 font-mono text-xs leading-relaxed",
				)
				.children(
					h.code.children(
						Arr.map(tokenizeSql(formatSql(sql)), (token) =>
							h.span
								.key(String(token.start))
								.attrs({ class: token.className })
								.children(token.text),
						),
					),
				),
		),
	)

const BuilderRows = <M>(h: Html.H<M>, rule: AlertRuleDocument) => {
	const draft = rule.queryBuilderDraft
	if (rule.signalType !== "builder_query" || !draft) return []
	return [
		Row(h, "Data source", [
			Typography(h, { weight: "medium", mono: true, className: "capitalize" }).children(
				draft.dataSource ?? "",
			),
		]),
		Row(h, "Aggregation", [
			Typography(h, { weight: "medium", mono: true }).children(draft.aggregation ?? ""),
		]),
		...(draft.whereClause
			? [
					Row(
						h,
						"Where",
						[h.span.class("font-mono font-medium text-right").children(draft.whereClause)],
						true,
					),
				]
			: []),
	]
}

/** `routedBy`: the live alert flow that reads the rule, which notifies in place of its destinations. */
export const Configuration = <M>(h: Html.H<M>, rule: AlertRuleDocument, routedBy: Option.Option<FlowRef>) =>
	Panel(h, {}).children(
		PanelHeader(h, { title: "Configuration" }),
		PanelBody(h, "p-5").children(
			KeyValueList(h, {
				className: "grid grid-cols-1 gap-x-8 gap-y-2 text-sm sm:grid-cols-2",
			}).children(
				rule.notes
					? KeyValue(
							h,
							{
								label: "Notes",
								wrap: true,
								className: "sm:col-span-2",
								valueClassName: "whitespace-pre-wrap",
							},
							[rule.notes],
						)
					: null,
				Row(h, "Signal", [
					Typography(h, { weight: "medium" }).children(signalLabels[rule.signalType]),
				]),
				Row(h, "Scope", [
					rule.serviceNames?.length > 0
						? BadgeList(h, rule.serviceNames, "text-xs")
						: MonoAll(
								h,
								rule.groupBy && rule.groupBy.length > 0
									? `all (per ${Arr.join(rule.groupBy, " · ")})`
									: "all",
							),
				]),
				Row(h, "Environments", [
					rule.environments?.length > 0
						? BadgeList(h, rule.environments, "text-xs")
						: MonoAll(h, "all"),
				]),
				rule.excludeServiceNames?.length > 0
					? Row(h, "Excluded", [BadgeList(h, rule.excludeServiceNames, "text-xs line-through")])
					: null,
				...Arr.map(rule.thresholds, (tier) =>
					Row(h, ALERT_SEVERITY_LABEL[tier.severity], [
						Typography(h, { weight: "medium", mono: true }).children(
							tierCondition(rule, tier),
							" / ",
							String(rule.windowMinutes),
							"min",
						),
					]),
				),
				Row(h, "Breaches to fire", [
					Typography(h, { weight: "medium", numeric: true }).children(
						rule.breachesOutOf === null
							? `${rule.consecutiveBreachesRequired} in a row`
							: `${rule.consecutiveBreachesRequired} of last ${rule.breachesOutOf}`,
					),
				]),
				Row(h, "Healthy to resolve", [
					Typography(h, { weight: "medium", numeric: true }).children(
						String(rule.consecutiveHealthyRequired),
					),
				]),
				Row(h, "Min samples", [
					Typography(h, { weight: "medium", numeric: true }).children(
						String(rule.minimumSampleCount),
					),
				]),
				Row(h, "Renotify interval", [
					Typography(h, { weight: "medium" }).children(String(rule.renotifyIntervalMinutes), "min"),
				]),
				...BuilderRows(h, rule),
				rule.signalType === "raw_query" && rule.rawQuerySql ? RawSql(h, rule.rawQuerySql) : null,
				Option.match(routedBy, {
					onSome: (flow) =>
						Row(h, "Notify", [
							Typography(h, { weight: "medium" }).children("Routed by ", FlowLink(h, flow)),
						]),
					onNone: () =>
						Row(h, "Destinations", [
							Typography(h, { weight: "medium" }).children(
								String(rule.destinationIds.length),
								" configured",
							),
						]),
				}),
				Row(h, "Status", [
					AlertStatusBadge(h, rule.enabled ? "ok" : "disabled", {
						label: rule.enabled ? "Enabled" : "Disabled",
					}),
				]),
			),
		),
	)
