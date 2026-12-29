/** The ingest rule editor's props, Model, messages, and the draft as it derives from the rule. */
import { UiSchema } from "effect/ui"
import type { IngestRuleId } from "@maple/domain"
import type { V2IngestRule, V2IngestRulePreview, V2IngestRuleStats } from "@maple/domain/http/v2"
import {
	IngestParseSource,
	IngestRuleDetector,
	IngestRuleField,
	IngestRuleOp,
	IngestRuleRedactMethod,
	IngestRuleScope,
	IngestRuleSignal,
	IngestTimestampFormat,
} from "@maple/domain/ingest-rules"
import * as Policy from "@maple/domain/policy"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { failureOf } from "../../../queries/result"
import { IngestRuleNewSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { ActionType, Draft, emptyDraft, isSameRule, StepKind, StepText, TextPart } from "./form"
import { ruleIdFromUrl } from "./hrefs"
import { ImpactWindow } from "./impact"
import { PreviewSignal, type Samples } from "./preview"
import { draftFromSuggestion } from "./suggested"
import { draftFromRule, isTemplateId, TEMPLATES } from "./templates"

// `/settings/ingestion/rules/new` and `/settings/ingestion/rules/:id`: the rule editor and its
// preview. The draft reads from the rule (or the new rule's template) until it is edited.

/** `ruleId` is the URL's id on `/rules/:id`, `null` on `/rules/new` (whose `search` it reads). */
export const IngestRuleProps = nativePageProps({
	ruleId: Schema.NullOr(Schema.String),
	search: IngestRuleNewSearch,
})
export type IngestRuleProps = typeof IngestRuleProps.Type

export const IngestRuleModel = Schema.Struct({
	/** The draft once edited; until then it reads from the rule or the template. */
	draft: Schema.NullOr(Draft),
	/** The signal the preview reads, as last picked or moved by an edit of the signals. */
	previewSignal: PreviewSignal,
	/** `""` previews every service. */
	previewService: Schema.String,
	impactWindow: ImpactWindow,
	isSaving: Schema.Boolean,
	saveFailure: Schema.NullOr(LoadFailure),
})
export type IngestRuleModel = typeof IngestRuleModel.Type

export const INGEST_RULE_ENTRY: IngestRuleModel = {
	draft: null,
	previewSignal: "logs",
	previewService: "",
	impactWindow: "24h",
	isSaving: false,
	saveFailure: null,
}

export const IngestRuleMessage = UiSchema.TaggedEnum({
	ChangedText: { part: TextPart, value: Schema.String },
	ToggledEnabled: {},
	ToggledSignal: { signal: IngestRuleSignal },
	PickedAction: { actionType: ActionType },
	AddedCondition: {},
	RemovedCondition: { id: Schema.Number },
	ChangedConditionField: { id: Schema.Number, field: IngestRuleField },
	ChangedConditionOp: { id: Schema.Number, op: IngestRuleOp },
	ChangedConditionKey: { id: Schema.Number, key: Schema.String },
	ChangedConditionValue: { id: Schema.Number, value: Schema.String },
	ChangedConditionValues: { id: Schema.Number, values: Schema.String },
	ToggledConditionValue: { id: Schema.Number, value: Schema.String },
	ToggledDetector: { detector: IngestRuleDetector },
	ToggledScope: { scope: IngestRuleScope },
	PickedMethod: { method: IngestRuleRedactMethod },
	AddedStep: { kind: StepKind },
	RemovedStep: { id: Schema.Number },
	MovedStep: { id: Schema.Number, by: Schema.Literals([-1, 1]) },
	ChangedStepKind: { id: Schema.Number, kind: StepKind },
	ChangedStepSource: { id: Schema.Number, source: IngestParseSource },
	ChangedStepText: { id: Schema.Number, part: StepText, value: Schema.String },
	ChangedStepFormat: { id: Schema.Number, format: IngestTimestampFormat },
	PickedPreviewSignal: { signal: PreviewSignal },
	PickedPreviewService: { service: Schema.String },
	ClickedRetryRule: {},
	ClickedRetryPreview: {},
	PickedImpactWindow: { window: ImpactWindow },
	ClickedRetryImpact: {},
	ClickedRetryEstimate: {},
	ClickedSave: {},
	SucceededSave: { isEnabled: Schema.Boolean },
	FailedSave: { failure: LoadFailure },
})
export type IngestRuleMessage = typeof IngestRuleMessage.Type

export type IngestRuleQueries = Readonly<{
	rule: AsyncResult.AsyncResult<V2IngestRule, LoadFailure>
	grants: AsyncResult.AsyncResult<ReadonlyArray<Policy.Permission> | null>
	spanKeys: AsyncResult.AsyncResult<ReadonlyArray<string>>
	logKeys: AsyncResult.AsyncResult<ReadonlyArray<string>>
	resourceKeys: AsyncResult.AsyncResult<ReadonlyArray<string>>
	services: AsyncResult.AsyncResult<ReadonlyArray<string>>
	samples: AsyncResult.AsyncResult<Samples, LoadFailure>
	impact: AsyncResult.AsyncResult<V2IngestRuleStats, LoadFailure>
	estimate: AsyncResult.AsyncResult<V2IngestRulePreview, LoadFailure>
}>

/** What the editor's views read: its Model, props and queries. */
export type Ctx = Readonly<{
	model: IngestRuleModel
	props: IngestRuleProps
	queries: IngestRuleQueries
}>

/** What the draft derives from: the rule read is the only query it needs. */
export type DraftCtx = Readonly<{
	model: IngestRuleModel
	props: IngestRuleProps
	queries: Pick<IngestRuleQueries, "rule">
}>

/** The rule being edited; `null` creates (or the URL's id does not parse). */
export const editingIdOf = (props: Pick<IngestRuleProps, "ruleId">): IngestRuleId | null =>
	props.ruleId === null ? null : Option.getOrNull(ruleIdFromUrl(props.ruleId))

/** The URL named a rule id that does not parse. */
export const isBadIdOf = (props: Pick<IngestRuleProps, "ruleId">): boolean =>
	props.ruleId !== null && editingIdOf(props) === null

/** A new rule's starting draft: its template, else the suggestion it was opened from, else blank. */
export const startingDraft = (props: Pick<IngestRuleProps, "ruleId" | "search">): Draft => {
	if (props.ruleId !== null) return emptyDraft
	const template = props.search.template
	return template !== undefined && isTemplateId(template)
		? TEMPLATES[template].draft
		: (draftFromSuggestion(props.search) ?? emptyDraft)
}

/** The saved rule, once read. */
export const ruleOf = (queries: Pick<IngestRuleQueries, "rule">): V2IngestRule | null =>
	AsyncResult.isSuccess(queries.rule) ? queries.rule.value : null

/** The draft the form shows: the edits, else the rule as saved, else the starting draft. */
export const currentDraft = (ctx: DraftCtx): Draft => {
	if (ctx.model.draft !== null) return ctx.model.draft
	const rule = ruleOf(ctx.queries)
	return rule === null ? startingDraft(ctx.props) : draftFromRule(rule)
}

/** The draft differs from the one the editor opened with. */
export const isDirty = (ctx: DraftCtx): boolean =>
	ctx.model.draft !== null &&
	!isSameRule(ctx.model.draft, currentDraft({ ...ctx, model: { ...ctx.model, draft: null } }))

/** The editor has what it needs to draw the form: a new rule, or the saved one read. */
export const isFormReady = (ctx: Pick<DraftCtx, "props" | "queries">): boolean =>
	editingIdOf(ctx.props) === null || ruleOf(ctx.queries) !== null

export const isPreviewable = (signals: ReadonlyArray<IngestRuleSignal>) =>
	signals.includes("logs") || signals.includes("traces")

/** The signal the preview reads: the current one while still chosen, else the first previewable one. */
export const previewSignalFor = (
	signals: ReadonlyArray<IngestRuleSignal>,
	current: PreviewSignal,
): PreviewSignal =>
	signals.includes(current)
		? current
		: signals.includes("logs")
			? "logs"
			: signals.includes("traces")
				? "traces"
				: current

/** The signal the preview reads for the draft the form shows. */
export const previewSignalOf = (ctx: DraftCtx): PreviewSignal =>
	previewSignalFor(currentDraft(ctx).signals, ctx.model.previewSignal)

/** The viewer's grants: none until the session answers, and none kept when it could not be read. */
export const grantsOf = (queries: Pick<IngestRuleQueries, "grants">): ReadonlyArray<Policy.Permission> =>
	AsyncResult.isSuccess(queries.grants) ? (queries.grants.value ?? []) : []

/** The session answered with the viewer's grants. */
export const isSessionLoaded = (queries: Pick<IngestRuleQueries, "grants">): boolean =>
	AsyncResult.isSuccess(queries.grants) && queries.grants.value !== null

/** The viewer may change what this page edits (`ingest_rules:manage`). */
export const canManage = (queries: Pick<IngestRuleQueries, "grants">): boolean =>
	Policy.can(grantsOf(queries), "ingest_rules:manage")

/** A read's failure, once it failed. */
export { failureOf }

/**
 * A read drawn as the Foldkit page drew its `AsyncData`: not answered yet, or asked again after a
 * failure, is empty; a failure; or its data.
 */
export const matchRead = <A, _E extends LoadFailure, R>(
	result: AsyncResult.AsyncResult<A, LoadFailure>,
	cases: Readonly<{ onEmpty: () => R; onFailure: (error: LoadFailure) => R; onData: (data: A) => R }>,
): R => {
	if (AsyncResult.isSuccess(result)) return cases.onData(result.value)
	const failure = result.waiting ? null : failureOf(result)
	return failure === null ? cases.onEmpty() : cases.onFailure(failure)
}
