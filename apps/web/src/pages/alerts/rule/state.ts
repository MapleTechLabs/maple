// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rule page's state read off its props, Model and reads, shared by its update and view. */
import {
	type AlertCheckDocument,
	type AlertDeliveryEventDocument,
	type AlertDestinationDocument,
	type AlertIncidentDocument,
	type AlertRuleDocument,
	IsoDateTimeString,
} from "@maple/domain/http"
import type { V2AlertRulePreviewParams } from "@maple/domain/http/v2"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { normalizeTimestampInput } from "@maple/ui/lib/timezone-format"
import { ruleToFormState } from "@maple/web-data/alerts/form-utils"
import {
	type AlertDestinationRow,
	type AlertIncidentRow,
	type AlertRuleRow,
	type AlertRuleStateRow,
	buildRuleStatesByRuleId,
	rowsToAlertDestinationDocuments,
	rowsToAlertIncidentDocuments,
	rowToAlertRuleDocument,
} from "@maple/web-data/collections/alerts"
import { DateTime, Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { summaryChecksOf } from "../model/shared/check-summary"
import { previewPayload } from "../model/shared/preview"
import type { PresetValue } from "../../../kit/time-controls"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import type { AlertRuleSearch } from "../../../route/search"
import type { ChecksResponse, RuleWindow } from "../../../queries/alert-rule"

export const DEFAULT_PRESET: PresetValue = "24h"
/** How long the rules' sync may take before the page says it is unavailable. */
export const RULES_LOAD_TIMEOUT_MS = 10_000
/** The incidents wait as long; the History tab shows its skeleton meanwhile. */
export const INCIDENTS_LOAD_TIMEOUT_MS = 10_000

type Live<A> = AsyncResult.AsyncResult<
	Readonly<{ _tag: "Rows"; rows: ReadonlyArray<A> }> | Readonly<{ _tag: "Unavailable" }>,
	unknown
>
type Read<A> = AsyncResult.AsyncResult<A, unknown>

export type StateInputs = Readonly<{
	props: Readonly<{ ruleId: string; search: typeof AlertRuleSearch.Type }>
	queries: Readonly<{
		window: Read<RuleWindow>
		rules: Live<AlertRuleRow>
		incidents: Live<AlertIncidentRow>
		states: Read<ReadonlyArray<AlertRuleStateRow>>
		destinations: Read<ReadonlyArray<AlertDestinationRow>>
		deliveries: Read<ReadonlyArray<AlertDeliveryEventDocument>>
		/** Absent in a read that runs before the checks are asked for. */
		checks?: Read<ChecksResponse> | undefined
	}>
}>

/** The rows once the sync delivered them; `null` while loading or after it stalled. */
const rowsOf = <A>(live: Live<A>): ReadonlyArray<A> | null =>
	AsyncResult.isSuccess(live) && live.value._tag === "Rows" ? live.value.rows : null

const isUnavailable = <A>(live: Live<A>): boolean =>
	AsyncResult.isFailure(live) || (AsyncResult.isSuccess(live) && live.value._tag === "Unavailable")

const valueOr = <A>(read: Read<A>, fallback: A): A => (AsyncResult.isSuccess(read) ? read.value : fallback)

const isoTime = (iso: string | null): number =>
	iso ? (Option.getOrUndefined(DateTime.make(iso))?.epochMilliseconds ?? Number.NaN) : 0

export type PageState = Readonly<{
	/** The rules' sync stalled before it delivered any rows. */
	isUnavailable: boolean
	rules: ReadonlyArray<AlertRuleRow> | null
	incidentRows: ReadonlyArray<AlertIncidentRow> | null
	states: ReadonlyArray<AlertRuleStateRow> | null
	window: RuleWindow["window"] | null
	rule: AlertRuleDocument | null
	/** Every incident of this rule, latest trigger first. */
	incidents: ReadonlyArray<AlertIncidentDocument>
	destinations: ReadonlyArray<AlertDestinationDocument>
	deliveries: ReadonlyArray<AlertDeliveryEventDocument>
	/** The newest checks page once it answered (kept while a newer one loads). */
	page: ChecksResponse | null
}>

/** The resolved window, once read. */
export const windowFrom = (read: Read<RuleWindow>): RuleWindow["window"] | null =>
	AsyncResult.isSuccess(read) ? read.value.window : null

/** This rule's document from the synced rules and states; `null` before they arrive or when it is gone. */
export const ruleFrom = (
	ruleId: string,
	rules: ReadonlyArray<AlertRuleRow> | null,
	states: ReadonlyArray<AlertRuleStateRow> | null,
): AlertRuleDocument | null =>
	Option.getOrNull(
		Option.flatMap(
			Arr.findFirst(rules ?? [], (row) => row.id === ruleId),
			(row) =>
				rowToAlertRuleDocument(
					row,
					buildRuleStatesByRuleId(Arr.filter(states ?? [], (state) => state.rule_id === ruleId)),
				),
		),
	)

/** The rule as its reads stand (for a query's args, which may not read later queries). */
export const ruleOfReads = (
	ruleId: string,
	rules: Live<AlertRuleRow>,
	states: Read<ReadonlyArray<AlertRuleStateRow>>,
): AlertRuleDocument | null => ruleFrom(ruleId, rowsOf(rules), valueOr(states, null))

export const stateOf = ($: StateInputs): PageState => {
	const rules = rowsOf($.queries.rules)
	const states = valueOr($.queries.states, null)
	const incidentRows = rowsOf($.queries.incidents)
	const ruleId = $.props.ruleId
	const rule = ruleFrom(ruleId, rules, states)
	return {
		isUnavailable: isUnavailable($.queries.rules),
		rules,
		incidentRows,
		states,
		window: windowFrom($.queries.window),
		rule,
		incidents: [
			...rowsToAlertIncidentDocuments(Arr.filter(incidentRows ?? [], (row) => row.rule_id === ruleId)),
		].sort((a, b) => Num.subtract(isoTime(b.lastTriggeredAt), isoTime(a.lastTriggeredAt))),
		destinations: rowsToAlertDestinationDocuments(valueOr($.queries.destinations, [])),
		deliveries: Arr.filter(valueOr($.queries.deliveries, []), (event) => event.ruleId === ruleId),
		page: $.queries.checks === undefined ? null : valueOr($.queries.checks, null),
	}
}

export const isoOf = (warehouseTime: string): IsoDateTimeString =>
	IsoDateTimeString.make(DateTime.formatIso(DateTime.makeUnsafe(normalizeTimestampInput(warehouseTime))))

export const formatBucketSpan = (seconds: number): string => {
	if (seconds < 60) return `${Num.round(seconds, 0)}s`
	const minutes = Num.round(Num.divideUnsafe(seconds, 60), 0)
	if (minutes < 60) return `${minutes}m`
	const hours = Num.divideUnsafe(minutes, 60)
	return `${Number.isInteger(hours) ? hours : hours.toFixed(1)}h`
}

/** The rail reads the summary buckets as checks; without a summary, the checks page itself. */
export const chartChecksOf = (
	rule: AlertRuleDocument,
	page: ChecksResponse | null,
): ReadonlyArray<AlertCheckDocument> => {
	if (page === null) return []
	return page.summary.points.length === 0 ? page.checks : summaryChecksOf(rule, page.summary)
}

export const payloadOf = (
	rule: AlertRuleDocument | null,
	window: RuleWindow["window"] | null,
): Option.Option<V2AlertRulePreviewParams> =>
	rule === null || window === null ? Option.none() : previewPayload(ruleToFormState(rule), window)

/** The picker's label: a preset's, else the range (not yet zone-aware). */
export const rangeLabelOf = (search: typeof AlertRuleSearch.Type): string =>
	search.startTime !== undefined && search.endTime !== undefined
		? `${search.startTime} - ${search.endTime}`
		: presetLabel(search.timePreset ?? DEFAULT_PRESET)

export const timelineRangeOf = (window: RuleWindow["window"] | null) =>
	window === null
		? { min: 0, max: 0 }
		: {
				min:
					Option.getOrUndefined(DateTime.make(normalizeTimestampInput(window.startTime)))
						?.epochMilliseconds ?? Number.NaN,
				max:
					Option.getOrUndefined(DateTime.make(normalizeTimestampInput(window.endTime)))
						?.epochMilliseconds ?? Number.NaN,
			}

export const breadcrumbsOf = (state: PageState): ReadonlyArray<BreadcrumbEntry> => [
	{ label: "Alerts", href: "/alerts" },
	{ label: "Rules", href: "/alerts/rules" },
	{
		label: state.isUnavailable
			? "Unavailable"
			: state.rules === null
				? "Loading…"
				: state.rule === null
					? "Not found"
					: state.rule.name,
	},
]
