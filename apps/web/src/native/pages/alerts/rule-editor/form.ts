import {
	AlertComparator,
	AlertDestinationId,
	AlertSeverity,
	AlertSignalType,
	AnomalySignalType,
	EscalationChainId,
} from "@maple/domain/http"
import { QueryEngineAlertReducer } from "@maple/domain/query-engine"
import { defaultRuleForm, type RuleFormState } from "@maple/web-data/alerts/form-utils"
import { switchSignalKind } from "@maple/web-data/alerts/rule-modes"
import { Option, Result, Schema } from "effect"
import { Base64Url } from "effect/encoding"
import { QueryDraft } from "../../../../page/kit/query-builder/draft"

// `RuleFormState` (@maple/web-data/alerts/form-utils) as a Schema, so the editor's draft lives in
// the Model. Arrays are mutable to stay assignable to the shared form helpers.

const Strings = Schema.mutable(Schema.Array(Schema.String))
const DestinationIds = Schema.mutable(Schema.Array(AlertDestinationId))

export const EscalationTier = Schema.Struct({
	threshold: Schema.String,
	recoveryValue: Schema.String,
	destinationIds: DestinationIds,
	escalationChainId: Schema.NullOr(EscalationChainId),
})

export const RuleForm = Schema.Struct({
	name: Schema.String,
	notes: Schema.String,
	enabled: Schema.Boolean,
	severity: AlertSeverity,
	serviceNames: Strings,
	excludeServiceNames: Strings,
	environments: Strings,
	anomalySignals: Schema.mutable(Schema.Array(AnomalySignalType)),
	tags: Strings,
	groupBy: Strings,
	signalType: AlertSignalType,
	comparator: AlertComparator,
	threshold: Schema.String,
	thresholdUpper: Schema.String,
	recoveryValue: Schema.String,
	escalation: Schema.NullOr(EscalationTier),
	windowMinutes: Schema.String,
	evaluationIntervalMinutes: Schema.String,
	minimumSampleCount: Schema.String,
	alertOnNoData: Schema.Boolean,
	consecutiveBreachesRequired: Schema.String,
	breachesOutOf: Schema.String,
	consecutiveHealthyRequired: Schema.String,
	renotifyIntervalMinutes: Schema.String,
	apdexThresholdMs: Schema.String,
	queryBuilderDraft: QueryDraft,
	rawQuerySql: Schema.String,
	rawQueryReducer: QueryEngineAlertReducer,
	destinationIds: DestinationIds,
	escalationChainId: Schema.NullOr(EscalationChainId),
	notificationTitle: Schema.String,
	notificationBody: Schema.String,
})
export type RuleForm = typeof RuleForm.Type

/** Both directions are checked: a field added to one side fails the build. */
export const asFormState = (form: RuleForm): RuleFormState => form
export const fromFormState = (form: RuleFormState): RuleForm => form

/** The editor's sentence cards: "When" (signal and scope), "Alert when", "Notify", "Name". */
export const RuleCard = Schema.Literals(["watch", "condition", "notify", "name"])
export type RuleCard = typeof RuleCard.Type

/** The warning tier's destinations, or the critical tier's. */
export { AlertSeverity as Tier } from "@maple/domain/http"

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

export const Notice = Schema.Struct({
	severity: Schema.Literals(["warning", "error"]),
	message: Schema.String,
})
export type Notice = typeof Notice.Type

/**
 * The draft exists only once ready; `Failed` is the rules sync that never answered, `Unreadable` a
 * rule this build cannot read (a newer build saved it).
 */
export const Status = Schema.Literals(["Loading", "Ready", "Failed", "Unreadable"])
export type Status = typeof Status.Type

/** A dry run's verdict, tagged with the rule it was produced from (`previewIdentityKey`). */
export const DryRun = Schema.Struct({
	key: Schema.String,
	status: Schema.Literals(["breached", "healthy", "skipped"]),
	value: Schema.NullOr(Schema.Number),
})
export type DryRun = typeof DryRun.Type

/** A fresh draft's query takes the id read on entry, so the form is a function of the Model. */
export const withDraftId = (form: RuleForm, id: string): RuleForm => ({
	...form,
	queryBuilderDraft: { ...form.queryBuilderDraft, id },
})

/** New rules open in the query builder; the default error-rate signal carries over as a query. */
export const baseForm = (serviceName: string | undefined, draftId: string): RuleForm =>
	fromFormState(switchSignalKind(withDraftId(defaultRuleForm(serviceName), draftId), "builder_query").form)

const AlertChartContext = Schema.Struct({
	dashboardId: Schema.String,
	widget: Schema.Struct({
		id: Schema.String,
		visualization: Schema.optional(Schema.String),
		dataSource: Schema.optional(Schema.Unknown),
		display: Schema.optional(Schema.Struct({ title: Schema.optional(Schema.String) })),
	}),
})
const decodeChart = Schema.decodeUnknownOption(Schema.fromJsonString(AlertChartContext))
const fromBase64Url = (input: string): Option.Option<string> =>
	Result.getSuccess(Base64Url.decodeString(input))

/** A chart link's `chart` param: the widget snapshot it carries, or `None` for one that is not. */
export const decodeChartParam = (raw: string) => Option.flatMap(fromBase64Url(raw), decodeChart)
