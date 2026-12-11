/** The rule editor's states, as the answers its reads give and what the viewer did; parity draws each. */
import type { AlertRulePreviewResponse, DashboardDocument } from "@maple/domain/http"
import type { V2AlertFlow, V2ChatConnector, V2EscalationChain } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { AlertDestinationRow, AlertIncidentRow, AlertRuleRow } from "@maple/web-data/collections/alerts"
import { defaultAnomalyRuleRow, scopedAnomalyRuleRow } from "../model/shared/anomaly-test-fixtures"
import { chainDestinations, populatedChains } from "../model/shared/escalation-test-fixtures"
import type { RuleCard } from "./form"
import type { SignalKind, TextField } from "./form"
import { destinationRow, incidentRow, ruleId, ruleRow } from "../../../kit/alert-test-rows"
import type { AlertsCreateSearch } from "../../../route/search"
import { CHAT_DESTINATION, ERROR_RATE_RULE, timedPreview } from "./fixture-wire"

/** A read that answered, failed, or has not answered yet (`undefined`). */
export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: string | null }> | undefined

/** What the viewer did, in order, once the reads answered. */
export type EditorAction =
	| Readonly<{ _tag: "StartBlank" }>
	| Readonly<{ _tag: "Expand"; card: RuleCard }>
	| Readonly<{ _tag: "Field"; field: TextField; value: string }>
	| Readonly<{ _tag: "Escalation"; field: "threshold" | "recoveryValue"; value: string }>
	| Readonly<{ _tag: "AddCritical" }>
	| Readonly<{ _tag: "Kind"; kind: SignalKind }>
	| Readonly<{ _tag: "Save" }>
	| Readonly<{ _tag: "Touch"; id: string }>
	| Readonly<{
			_tag: "DryRun"
			answer?: Readonly<{ status: "breached" | "healthy" | "skipped"; value: number | null }>
	  }>
	| Readonly<{ _tag: "OpenNotes" }>
	| Readonly<{ _tag: "ToggleTemplate" }>
	| Readonly<{ _tag: "ToggleSql" }>
	| Readonly<{ _tag: "TagDraft"; value: string }>

/** A preview answer: fixed, or `"series"`, the fixture series over the preview window (`previewOf`). */
export type PreviewAnswer = Answer<AlertRulePreviewResponse | "series">

export type EditorAnswers = Readonly<{
	search?: typeof AlertsCreateSearch.Type | undefined
	/** `undefined` while the live rows have not arrived. */
	rules?: ReadonlyArray<AlertRuleRow> | undefined
	isRulesLoadFailed?: boolean | undefined
	incidents?: ReadonlyArray<AlertIncidentRow> | undefined
	destinations?: ReadonlyArray<AlertDestinationRow> | undefined
	/** Every permission unless given. */
	grants?: ReadonlyArray<Policy.Permission> | undefined
	connectors?: ReadonlyArray<V2ChatConnector> | undefined
	/** `null` is a failed read; `undefined` none yet. */
	chains?: ReadonlyArray<V2EscalationChain> | null | undefined
	/** The org is in the `alertFlows` rollout. */
	hasAlertFlows?: boolean | undefined
	/** The org's alert flows; `null` is a failed read, `undefined` none yet. */
	flows?: ReadonlyArray<V2AlertFlow> | null | undefined
	/** The widget's dashboard for the id lookup; `"failed"` when its read gave up. */
	dashboards?: ReadonlyArray<DashboardDocument> | "failed" | undefined
	isChartReady?: boolean | undefined
	/** The first preview of the draft (and of the saved rule, which is the same request). */
	preview?: PreviewAnswer
	/** The preview of the draft after the viewer's edits, when they change what it evaluates. */
	editedPreview?: PreviewAnswer
	ui?: ReadonlyArray<EditorAction> | undefined
}>

export const ANALYST = Policy.grantsOf(["org:analyst"])
export const ENGINEER = Policy.grantsOf(["org:engineer"])

const ok = <A>(value: A): Readonly<{ ok: A }> => ({ ok: value })
const noData = { failed: null }
const SERIES: PreviewAnswer = { ok: "series" }

const SAVED: EditorAnswers = {
	search: { ruleId: ruleId(2) },
	rules: [ERROR_RATE_RULE],
	destinations: [destinationRow(), CHAT_DESTINATION, ...chainDestinations],
	connectors: [],
	chains: populatedChains([]),
	isChartReady: true,
	preview: SERIES,
}

const NEW: EditorAnswers = {
	rules: [],
	destinations: [],
	connectors: [],
	chains: [],
	isChartReady: true,
	preview: noData,
	ui: [{ _tag: "StartBlank" }],
}

const ALL_CARDS: ReadonlyArray<EditorAction> = [
	{ _tag: "Expand", card: "watch" },
	{ _tag: "Expand", card: "condition" },
	{ _tag: "Expand", card: "notify" },
	{ _tag: "Expand", card: "name" },
]

const RAW_SQL = ruleRow(3, {
	name: "Slow checkout SQL",
	signal_type: "raw_query",
	raw_query_sql:
		"SELECT quantile(0.95)(Duration) / 1e6 AS value\nFROM traces\nWHERE $__orgFilter\n  AND $__timeFilter(Timestamp)",
	reducer: "identity",
	threshold: 5,
	severity: "warning",
	destination_ids_json: [],
})

/** Split by service and alerting on no data: it fires for a service that stops reporting. */
const SPLIT_NO_DATA: AlertRuleRow = {
	...ERROR_RATE_RULE,
	id: ruleId(4),
	name: "Error rate by service",
	service_names_json: [],
	group_by: '["service.name"]',
	no_data_behavior: "alert",
}

export const EDITOR_STATES: ReadonlyArray<readonly [string, EditorAnswers]> = [
	["loading", { search: { ruleId: ruleId(2) } }],
	["load-failed", { search: { ruleId: ruleId(2) }, isRulesLoadFailed: true }],
	["unreadable", { ...SAVED, rules: [ruleRow(2, { signal_type: "a_future_signal" })] }],
	["new-templates", { ...NEW, ui: [] }],
	["new", NEW],
	["new-chart-loading", { ...NEW, isChartReady: false, preview: undefined }],
	[
		"new-default-destination",
		{ ...NEW, rules: [ruleRow(2)], destinations: [destinationRow()], preview: SERIES },
	],
	["template", { ...NEW, search: { template: "high_error_rate" }, ui: [] }],
	["anomaly-new", { ...NEW, search: { template: "anomaly" }, ui: [] }],
	["service-prefill", { ...NEW, search: { serviceName: "checkout-api" }, ui: [] }],
	["missing-rule", { ...NEW, search: { ruleId: ruleId(9) }, ui: [] }],
	[
		"dashboard-failed",
		{ ...NEW, search: { dashboardId: "dash-1", widgetId: "w-1" }, dashboards: "failed", ui: [] },
	],
	["edit", SAVED],
	["edit-open", { ...SAVED, ui: ALL_CARDS }],
	[
		"edit-changed",
		{
			...SAVED,
			incidents: [incidentRow({ rule_id: ruleId(2) })],
			editedPreview: SERIES,
			ui: [
				{ _tag: "Expand", card: "condition" },
				{ _tag: "Field", field: "threshold", value: "0.04" },
				{ _tag: "Field", field: "windowMinutes", value: "10" },
			],
		},
	],
	["edit-preview-failed", { ...SAVED, preview: { failed: "The preview query failed" } }],
	["edit-preview-loading", { ...SAVED, preview: undefined }],
	["edit-chains-failed", { ...SAVED, chains: null, ui: [{ _tag: "Expand", card: "notify" }] }],
	[
		"edit-anomaly-scoped",
		{ ...SAVED, search: { ruleId: ruleId(8) }, rules: [scopedAnomalyRuleRow()], ui: ALL_CARDS },
	],
	[
		"edit-anomaly-default",
		{ ...SAVED, search: { ruleId: ruleId(7) }, rules: [defaultAnomalyRuleRow()], ui: ALL_CARDS },
	],
	[
		"raw-sql",
		{
			...SAVED,
			search: { ruleId: ruleId(3) },
			rules: [RAW_SQL],
			preview: ok(timedPreview(7_800)),
			ui: [{ _tag: "Expand", card: "watch" }],
		},
	],
	[
		"raw-sql-collapsed",
		{
			...SAVED,
			search: { ruleId: ruleId(3) },
			rules: [RAW_SQL],
			preview: ok(timedPreview(900)),
			ui: [{ _tag: "Expand", card: "watch" }, { _tag: "ToggleSql" }],
		},
	],
	[
		"split-no-data",
		{
			...SAVED,
			search: { ruleId: ruleId(4) },
			rules: [SPLIT_NO_DATA],
			ui: [{ _tag: "Expand", card: "condition" }],
		},
	],
	[
		"split-no-data-services",
		{
			...SAVED,
			search: { ruleId: ruleId(4) },
			rules: [{ ...SPLIT_NO_DATA, service_names_json: ["checkout-api", "payment-svc"] }],
			ui: [{ _tag: "Expand", card: "condition" }],
		},
	],
	["builtin-kind", { ...NEW, ui: [{ _tag: "StartBlank" }, { _tag: "Kind", kind: "builtin" }] }],
	["sql-kind", { ...NEW, ui: [{ _tag: "StartBlank" }, { _tag: "Kind", kind: "raw_query" }] }],
	["critical-tier", { ...NEW, ui: [{ _tag: "StartBlank" }, { _tag: "AddCritical" }] }],
	["save-blocked", { ...NEW, ui: [{ _tag: "StartBlank" }, { _tag: "Save" }] }],
	["touched-name", { ...NEW, ui: [{ _tag: "StartBlank" }, { _tag: "Touch", id: "rule-name" }] }],
	[
		"saving",
		{ ...SAVED, ui: [{ _tag: "Field", field: "name", value: "Checkout errors" }, { _tag: "Save" }] },
	],
	["dry-run", { ...SAVED, ui: [{ _tag: "DryRun", answer: { status: "breached", value: 0.072 } }] }],
	["dry-run-healthy", { ...SAVED, ui: [{ _tag: "DryRun", answer: { status: "healthy", value: 0.02 } }] }],
	["dry-run-skipped", { ...SAVED, ui: [{ _tag: "DryRun", answer: { status: "skipped", value: null } }] }],
	["testing", { ...SAVED, ui: [{ _tag: "DryRun" }] }],
	[
		"details-open",
		{
			...SAVED,
			ui: [
				{ _tag: "Expand", card: "name" },
				{ _tag: "Expand", card: "notify" },
				{ _tag: "ToggleTemplate" },
				{ _tag: "TagDraft", value: "pay" },
			],
		},
	],
	[
		"notes-open",
		{
			...NEW,
			rules: [ERROR_RATE_RULE],
			ui: [{ _tag: "StartBlank" }, { _tag: "OpenNotes" }, { _tag: "Field", field: "name", value: "" }],
		},
	],
	[
		"critical-values",
		{
			...SAVED,
			ui: [
				{ _tag: "Expand", card: "condition" },
				{ _tag: "Escalation", field: "threshold", value: "0.2" },
				{ _tag: "Escalation", field: "recoveryValue", value: "0.15" },
			],
		},
	],
	["analyst", { ...NEW, grants: ANALYST, destinations: [] }],
	["engineer", { ...SAVED, grants: ENGINEER, ui: ALL_CARDS }],
	[
		"many-issues",
		{
			...NEW,
			ui: [
				{ _tag: "StartBlank" },
				{ _tag: "Field", field: "threshold", value: "" },
				{ _tag: "Field", field: "windowMinutes", value: "" },
				{ _tag: "Field", field: "consecutiveHealthyRequired", value: "" },
			],
		},
	],
]
