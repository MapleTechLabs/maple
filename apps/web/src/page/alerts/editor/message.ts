import { ChartEnvMessages } from "@maple/views/charts/chart-env"
import * as Policy from "@maple/domain/policy"
import {
	AlertDestinationId,
	AlertRulePreviewResponse,
	AnomalySignalType,
	DashboardDocument,
} from "@maple/domain/http"
import { V2ChatConnector, V2EscalationChain } from "@maple/domain/http/v2"
import {
	AlertDestinationRowSchema,
	AlertIncidentRowSchema,
	AlertRuleRowSchema,
	AlertRuleStateRowSchema,
} from "@maple/web-data/collections/alerts"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { RoutingFlows } from "../flows/shared/routed-by"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Combobox from "@maple/views/ui/combobox"
import * as Dialog from "@maple/views/ui/dialog"
import * as Menu from "@maple/views/ui/menu"
import * as Tooltip from "@maple/views/ui/tooltip"
import * as RadioGroup from "@maple/views/ui/radio-group"
import * as Select from "@maple/views/ui/select"
import { AutocompleteLookup, LookupNames } from "../../kit/autocomplete-lookups"
import { MetricPageSchema } from "../../kit/query-builder/metric-options"
import { MetricKeysSchema } from "../../kit/query-builder/metrics-body"
import * as QueryPanel from "../../kit/query-builder/panel"
import * as TimeRangePicker from "../../kit/time-range-picker"
import * as DestinationDialog from "../destination/dialog"
import * as ChatConnect from "../shared/chat-connect"
import { PreviewFailure } from "../shared/preview"
import { RuleCard, Tier } from "./form"
import { DryRun, TraceFacets } from "./model"

/** The form's free-text fields, each one input. */
export const TextField = Schema.Literals([
	"name",
	"notes",
	"apdexThresholdMs",
	"threshold",
	"thresholdUpper",
	"recoveryValue",
	"windowMinutes",
	"consecutiveBreachesRequired",
	"breachesOutOf",
	"minimumSampleCount",
	"consecutiveHealthyRequired",
	"renotifyIntervalMinutes",
	"notificationTitle",
	"notificationBody",
	"rawQuerySql",
])
export type TextField = typeof TextField.Type

export const SignalKind = Schema.Literals(["builtin", "builder_query", "raw_query", "anomaly"])
export type SignalKind = typeof SignalKind.Type

/** The warning tier's destinations, or the critical tier's. */
export { Tier }

const Failure = Schema.Struct({ title: Schema.String, message: Schema.String })

export const Message = defineMessageUnion({
	UpdatedRules: { orgId: Schema.String, rows: Schema.Array(AlertRuleRowSchema) },
	UpdatedRuleStates: { orgId: Schema.String, rows: Schema.Array(AlertRuleStateRowSchema) },
	UpdatedIncidents: { orgId: Schema.String, rows: Schema.Array(AlertIncidentRowSchema) },
	UpdatedDestinations: { orgId: Schema.String, rows: Schema.Array(AlertDestinationRowSchema) },
	/** The `alert_rules` sync gave up, or sat loading past the timeout, while an edit waited on it. */
	FailedLoadRules: { orgId: Schema.String },
	/** The widget's dashboard as the collection answers (empty when it has no such board). */
	UpdatedSourceDashboard: { orgId: Schema.String, dashboards: Schema.Array(DashboardDocument) },
	FailedLoadDashboards: { orgId: Schema.String },
	ClickedReloadPage: {},
	ReloadedPage: {},
	GeneratedDraftId: { id: Schema.String },
	CompletedReadClock: { nowMs: Schema.Number },
	CompletedReadGrants: { grants: Schema.Array(Policy.PermissionName) },
	CompletedFetchConnectors: { connectors: Schema.Array(V2ChatConnector) },
	/** Back on this tab: a chain made from "Create a chain" (a new tab) can now be picked. */
	ReturnedToTab: {},
	CompletedFetchEscalationChains: { chains: Schema.NullOr(Schema.Array(V2EscalationChain)) },
	CompletedFetchRoutingFlows: { flows: RoutingFlows },
	ClickedRetryRoutingFlows: {},
	CompletedFetchTraceFacets: { key: Schema.String, result: Schema.Result(TraceFacets, LoadFailure) },
	CompletedFetchAutocomplete: {
		key: Schema.String,
		lookup: AutocompleteLookup,
		result: Schema.Result(LookupNames, LoadFailure),
	},
	CompletedFetchMetricOptions: {
		search: Schema.String,
		result: Schema.Result(MetricPageSchema, LoadFailure),
	},
	CompletedFetchMetricKeys: {
		metric: Schema.String,
		result: Schema.Result(MetricKeysSchema, LoadFailure),
	},
	CompletedFetchPreview: {
		key: Schema.String,
		isSaved: Schema.Boolean,
		result: Schema.Result(AlertRulePreviewResponse, PreviewFailure),
	},
	...ChartEnvMessages,
	GotChartMessage: { message: Chart.Message },
	GotTimePickerMessage: { message: TimeRangePicker.Message },
	ClickedSignalKind: { kind: SignalKind },
	GotRadioMessage: {
		group: Schema.Literals(["signal", "severity"]),
		message: RadioGroup.Message,
	},
	ClickedOpenInBuilder: {},
	/** An anomaly rule's signal toggle: on adds the signal to its scope, off takes it out. */
	ToggledAnomalySignal: { signal: AnomalySignalType },
	GotQueryPanelMessage: { message: QueryPanel.Message },
	GotSelectMessage: { id: Schema.String, message: Select.Message },
	GotComboMessage: { id: Schema.String, message: Combobox.Message },
	ChangedField: { field: TextField, value: Schema.String },
	ChangedEscalationField: { field: Schema.Literals(["threshold", "recoveryValue"]), value: Schema.String },
	ClickedAddCriticalTier: {},
	ClickedRemoveCriticalTier: {},
	ToggledAlertOnNoData: {},
	/** The query time meter's switch to the shortest interval the query fits. */
	ClickedUseInterval: { minutes: Schema.String },
	ClickedDryRun: {},
	ClickedSendTest: {},
	CompletedTest: {
		isSending: Schema.Boolean,
		key: Schema.String,
		result: Schema.Result(DryRun, Failure),
	},
	ClickedSave: {},
	CompletedSave: { result: Schema.Result(Schema.Void, Failure) },
	/** `trackProduct("alert_rule_created")` was handed to the session SDK. */
	TrackedRuleCreated: {},
	ClickedShowTemplates: {},
	GotTemplatesMessage: { message: Dialog.Message },
	ClickedTemplate: { id: Schema.String },
	ClickedStartBlank: {},
	ClickedSuggestName: {},
	ChangedTagDraft: { value: Schema.String },
	PressedTagKey: { key: Schema.String },
	BlurredTagInput: {},
	ClickedRemoveTag: { tag: Schema.String },
	ClickedAddNotes: {},
	/** A closed sentence card's summary: opens the card for editing. */
	ClickedExpandCard: { card: RuleCard },
	/** An open card's Done, or Escape inside it: back to its summary. */
	ClickedCollapseCard: { card: RuleCard },
	CompletedFocusCard: {},
	/** A form control lost focus (by element id): its error may show from now on. */
	BlurredField: { id: Schema.String },
	/** One of the action bar's "Fix before saving" items: opens its card and focuses its field. */
	ClickedIssue: { issue: Schema.String },
	ToggledSqlCollapsed: {},
	ClickedSqlToken: { token: Schema.String },
	CompletedInsertSqlToken: { sql: Schema.String, caret: Schema.Number },
	CompletedFocusSql: {},
	ToggledMessageTemplate: {},
	ClickedTemplateVariable: { key: Schema.String },
	GotMenuMessage: { id: Schema.String, message: Menu.Message },
	ClickedRemoveDestination: { tier: Tier, id: AlertDestinationId },
	GotDestinationDialogMessage: { message: DestinationDialog.Message },
	GotIssuesTooltipMessage: { message: Tooltip.Message },
	GotChatConnectMessage: { message: ChatConnect.Message },
	FailedLoadProviderLogo: { type: Schema.String },
})
export type Message = typeof Message.Type
