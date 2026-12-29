/** `/settings/ingestion/rules/new` and `/:id`: the rule as a sentence, its preview and its impact. */
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { Array as Arr } from "effect"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import { confirmUnsavedEdits, reportBreadcrumbs } from "../../../chrome"
import { ReadSessionGrants } from "../../../queries/session-grants"
import {
	ReadIngestRule,
	ReadIngestRuleEstimate,
	ReadIngestRuleImpact,
	ReadIngestRuleKeys,
	ReadIngestRuleSamples,
	ReadIngestRuleServices,
} from "../../../queries/settings-ingest-rule"
import { RetryEstimate, RetryImpact, RetryPreview, RetryRule, SaveIngestRule } from "./commands"
import {
	addedCondition,
	addedStep,
	changedStepKind,
	mapCondition,
	mapStep,
	moveStep,
	pickAction,
	savePayload,
	toggled,
} from "./edit"
import { estimateParamsOf } from "./estimate"
import { defaultCondition, type Draft, draftProblems, joinList, splitList } from "./form"
import { ingestionHref } from "./hrefs"
import {
	canManage,
	type Ctx,
	type DraftCtx,
	currentDraft,
	editingIdOf,
	INGEST_RULE_ENTRY,
	IngestRuleMessage as Msg,
	IngestRuleModel,
	IngestRuleProps,
	isDirty,
	isFormReady,
	isPreviewable,
	previewSignalFor,
	previewSignalOf,
} from "./model"
import { ingestRuleView } from "./view"

export const ingestRuleBreadcrumbs = [
	{ label: "Settings", href: "/settings" },
	{ label: "Ingestion", href: ingestionHref() },
]

/** The draft once the form can be drawn, else `null`: nothing reads for a rule not read yet. */
const readyDraft = (args: DraftCtx): Draft | null => (isFormReady(args) ? currentDraft(args) : null)

export const IngestRuleDef = Html.component({
	name: "IngestRulePage",
	props: IngestRuleProps,
	model: IngestRuleModel,
	message: Msg,
	queries: {
		rule: {
			query: ReadIngestRule,
			args: ({ props }) => {
				const id = editingIdOf(props)
				return id === null ? undefined : { id }
			},
		},
		grants: { query: ReadSessionGrants, args: ({ props }) => ({ orgId: props.context.orgId }) },
		spanKeys: {
			query: ReadIngestRuleKeys,
			args: ({ props }) => ({ orgId: props.context.orgId, scope: "span" as const }),
		},
		logKeys: {
			query: ReadIngestRuleKeys,
			args: ({ props }) => ({ orgId: props.context.orgId, scope: "log" as const }),
		},
		resourceKeys: {
			query: ReadIngestRuleKeys,
			args: ({ props }) => ({ orgId: props.context.orgId, scope: "resource" as const }),
		},
		services: { query: ReadIngestRuleServices, args: ({ props }) => ({ orgId: props.context.orgId }) },
		samples: {
			query: ReadIngestRuleSamples,
			args: ({ props, model, queries }) => {
				const draft = readyDraft({ props, model, queries })
				return draft === null || !isPreviewable(draft.signals)
					? undefined
					: {
							orgId: props.context.orgId,
							signal: previewSignalFor(draft.signals, model.previewSignal),
							service: model.previewService,
						}
			},
		},
		impact: {
			query: ReadIngestRuleImpact,
			args: ({ props, model }) =>
				editingIdOf(props) === null
					? undefined
					: { orgId: props.context.orgId, window: model.impactWindow },
		},
		estimate: {
			query: ReadIngestRuleEstimate,
			args: ({ props, model, queries }) => {
				const draft = readyDraft({ props, model, queries })
				const payload = draft === null ? null : estimateParamsOf(draft)
				return payload === null ? undefined : { orgId: props.context.orgId, payload }
			},
		},
	},
})

type Impl = Parameters<typeof IngestRuleDef.make>[0]
type Dollar = Parameters<Extract<Impl["update"], { readonly ClickedSave: unknown }>["ClickedSave"]>[0]

const ctxOf = ($: Dollar): Ctx => ({ model: $.model, props: $.props, queries: $.queries })

/** Sets the draft; a change of signals can move the preview to another signal. */
const editDraft = ($: Dollar, edit: (draft: Draft) => Draft) => {
	const ctx = ctxOf($)
	if (!isFormReady(ctx)) return $.model
	const draft = edit(currentDraft(ctx))
	return $.evolve({
		draft,
		saveFailure: null,
		previewSignal: previewSignalFor(draft.signals, previewSignalOf(ctx)),
	})
}

const update: Impl["update"] = {
	ChangedText: ($, { part, value }) => editDraft($, (draft) => ({ ...draft, [part]: value })),
	ToggledEnabled: ($) => editDraft($, (draft) => ({ ...draft, enabled: !draft.enabled })),
	ToggledSignal: ($, { signal }) =>
		editDraft($, (draft) => ({ ...draft, signals: toggled(draft.signals, signal) })),
	PickedAction: ($, { actionType }) => editDraft($, (draft) => pickAction(draft, actionType)),
	AddedStep: ($, { kind }) => editDraft($, (draft) => addedStep(draft, kind)),
	RemovedStep: ($, { id }) =>
		editDraft($, (draft) => ({ ...draft, steps: Arr.filter(draft.steps, (step) => step.id !== id) })),
	MovedStep: ($, { id, by }) =>
		editDraft($, (draft) => ({ ...draft, steps: moveStep(draft.steps, id, by) })),
	ChangedStepKind: ($, { id, kind }) => editDraft($, (draft) => changedStepKind(draft, id, kind)),
	ChangedStepSource: ($, { id, source }) =>
		editDraft($, (draft) => mapStep(draft, id, (step) => ({ ...step, source }))),
	ChangedStepText: ($, { id, part, value }) =>
		editDraft($, (draft) => mapStep(draft, id, (step) => ({ ...step, [part]: value }))),
	ChangedStepFormat: ($, { id, format }) =>
		editDraft($, (draft) => mapStep(draft, id, (step) => ({ ...step, format }))),
	AddedCondition: ($) => editDraft($, addedCondition),
	RemovedCondition: ($, { id }) =>
		editDraft($, (draft) => ({
			...draft,
			conditions: Arr.filter(draft.conditions, (condition) => condition.id !== id),
		})),
	// The key autocomplete is keyed by field, so a new field starts it empty with the key.
	ChangedConditionField: ($, { id, field }) =>
		editDraft($, (draft) => mapCondition(draft, id, () => defaultCondition(id, field))),
	ChangedConditionOp: ($, { id, op }) =>
		editDraft($, (draft) => mapCondition(draft, id, (condition) => ({ ...condition, op }))),
	ChangedConditionKey: ($, { id, key }) =>
		editDraft($, (draft) => mapCondition(draft, id, (condition) => ({ ...condition, key }))),
	ChangedConditionValue: ($, { id, value }) =>
		editDraft($, (draft) => mapCondition(draft, id, (condition) => ({ ...condition, value }))),
	ChangedConditionValues: ($, { id, values }) =>
		editDraft($, (draft) => mapCondition(draft, id, (condition) => ({ ...condition, values }))),
	ToggledConditionValue: ($, { id, value }) =>
		editDraft($, (draft) =>
			mapCondition(draft, id, (condition) => ({
				...condition,
				values: joinList(toggled(splitList(condition.values), value)),
			})),
		),
	ToggledDetector: ($, { detector }) =>
		editDraft($, (draft) => ({ ...draft, detectors: toggled(draft.detectors, detector) })),
	ToggledScope: ($, { scope }) =>
		editDraft($, (draft) => ({ ...draft, scopes: toggled(draft.scopes, scope) })),
	PickedMethod: ($, { method }) => editDraft($, (draft) => ({ ...draft, method })),
	PickedPreviewSignal: ($, { signal }) =>
		signal === previewSignalOf(ctxOf($)) ? $.model : $.evolve({ previewSignal: signal }),
	PickedPreviewService: ($, { service }) =>
		service === $.model.previewService ? $.model : $.evolve({ previewService: service }),
	ClickedRetryRule: ($) => $.run(RetryRule.make({})),
	ClickedRetryPreview: ($) => $.run(RetryPreview.make({})),
	PickedImpactWindow: ($, { window }) =>
		window === $.model.impactWindow || editingIdOf($.props) === null
			? $.model
			: $.evolve({ impactWindow: window }),
	ClickedRetryImpact: ($) => (editingIdOf($.props) === null ? $.model : $.run(RetryImpact.make({}))),
	ClickedRetryEstimate: ($) => $.run(RetryEstimate.make({})),
	ClickedSave: ($) => {
		const ctx = ctxOf($)
		const draft = currentDraft(ctx)
		if ($.model.isSaving || !isFormReady(ctx) || !canManage($.queries) || draftProblems(draft).length > 0)
			return $.model
		return $.evolve({ isSaving: true, saveFailure: null }).run(
			SaveIngestRule.make({ editingId: editingIdOf($.props), payload: savePayload(draft) }),
		)
	},
	SucceededSave: ($, { isEnabled }) =>
		$.evolve({ isSaving: false }).run(
			Navigate.make({
				url: ingestionHref(),
				isReplace: false,
				toast: {
					type: "success",
					title: editingIdOf($.props) === null ? "Ingest rule created" : "Changes saved",
					description: isEnabled
						? "Applies to new data within 30 seconds."
						: "The rule is off. Turn it on to apply it.",
				},
			}),
		),
	FailedSave: ($, { failure }) => $.evolve({ isSaving: false, saveFailure: failure }),
}

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const ingestRuleImpl: Impl = {
	init: ($) => $.set(INGEST_RULE_ENTRY),
	update,
	subscriptions: ($) => [
		reportBreadcrumbs(ingestRuleBreadcrumbs),
		confirmUnsavedEdits(
			!$.model.isSaving && isDirty($),
			"This rule has changes you have not saved. Leave without saving them?",
		),
	],
	view: (h, model) => ingestRuleView(h, { model, props: h.props, queries: h.queries }),
}

/** The editor entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededIngestRule = (seed: Partial<IngestRuleModel>) =>
	IngestRuleDef.make({ ...ingestRuleImpl, init: ($) => $.set({ ...INGEST_RULE_ENTRY, ...seed }) })

export const ingestRuleLayers = [
	ReadIngestRule.layer,
	ReadSessionGrants.layer,
	ReadIngestRuleKeys.layer,
	ReadIngestRuleServices.layer,
	ReadIngestRuleSamples.layer,
	ReadIngestRuleImpact.layer,
	ReadIngestRuleEstimate.layer,
	SaveIngestRule.layer,
	RetryRule.layer,
	RetryPreview.layer,
	RetryImpact.layer,
	RetryEstimate.layer,
	...appRequestsLayer,
] as const

export const IngestRulePageNoDeps = IngestRuleDef.make(ingestRuleImpl)

export const IngestRulePage = IngestRulePageNoDeps.pipe(Component.provide([...ingestRuleLayers]))
