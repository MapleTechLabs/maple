// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Automation tab: severity escalation routing, its simulator, recent deliveries and grouping rules. */
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import {
	EscalationConfidence,
	EscalationPolicyEvaluationDocument,
	EscalationPolicyEvaluationRequest,
	IssueEscalationPolicyDocument,
	IssueEscalationPolicyRule,
	IssueEscalationPolicyUpsertRequest,
	IssueSeverity,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { AlertDestinationId } from "@maple/primitives"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SEVERITY_ORDER } from "../../../kit/issue-severity"
import { ConfidenceChoice, PolicyDraft, type RuleDraft } from "./policy-draft"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { ShowToast } from "../../../app-requests"
import {
	EscalationAttemptsTag,
	EscalationPolicyTag,
	ListRecentEscalations,
	ReadEscalationDestinations,
	ReadEscalationPolicy,
} from "../../../queries/settings-automation"
import {
	ErrorNotifications,
	type ErrorNotificationsModel,
	errorNotificationsLayers,
	seededErrorNotifications,
} from "./ErrorNotifications"
import {
	GroupingRules,
	type GroupingRulesModel,
	groupingRulesLayers,
	seededGroupingRules,
} from "./GroupingRules"
import { automationTabView } from "./view"

export { ConfidenceChoice, PolicyDraft }

export const AutomationTabProps = Schema.Struct({
	orgId: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	nowMs: Schema.Number,
	timeZone: Schema.String,
	isKnownMember: Schema.Boolean,
})
export type AutomationTabProps = typeof AutomationTabProps.Type

export const DecisionSource = Schema.Literals(["ai", "manual"])

export const AutomationTabModel = Schema.Struct({
	/** The policy as edited, `null` while the form follows what is stored. */
	edits: Schema.NullOr(PolicyDraft),
	isSaving: Schema.Boolean,
	brokenLogos: Schema.Array(Schema.String),
	severity: IssueSeverity,
	source: DecisionSource,
	confidence: EscalationConfidence,
	/** The last simulation, and the saved policy it ran against: it shows only while that policy stands. */
	evaluated: Schema.NullOr(
		Schema.Struct({ draft: PolicyDraft, decision: EscalationPolicyEvaluationDocument }),
	),
	isEvaluating: Schema.Boolean,
})
export type AutomationTabModel = typeof AutomationTabModel.Type

export const AUTOMATION_TAB_ENTRY: AutomationTabModel = {
	edits: null,
	isSaving: false,
	brokenLogos: [],
	severity: "high",
	source: "ai",
	confidence: "high",
	evaluated: null,
	isEvaluating: false,
}

export const AutomationTabMessage = UiSchema.TaggedEnum({
	FailedLoadProviderLogo: { type: Schema.String },
	ClickedRetryPolicy: {},
	ClickedRetryAttempts: {},
	ToggledEnabled: {},
	PickedConfidence: { severity: IssueSeverity, value: Schema.String },
	ToggledDestination: { severity: IssueSeverity, destinationId: Schema.String },
	ClickedSavePolicy: {},
	SavedPolicy: { policy: IssueEscalationPolicyDocument },
	FailedSavePolicy: { error: Schema.String },
	PickedSeverity: { value: Schema.String },
	ChangedSource: { value: Schema.String },
	ChangedConfidence: { value: Schema.String },
	ClickedEvaluate: {},
	Evaluated: { draft: PolicyDraft, decision: EscalationPolicyEvaluationDocument },
	FailedEvaluate: { error: Schema.String },
})
export type AutomationTabMessage = typeof AutomationTabMessage.Type
const Msg = AutomationTabMessage

/** The stored policy as the form edits it: every severity, `any` where no floor is set. */
export const draftOfPolicy = (policy: IssueEscalationPolicyDocument): PolicyDraft => {
	const ruleFor = (severity: IssueSeverity): RuleDraft =>
		Option.match(
			Arr.findFirst(policy.rules, (rule) => rule.severity === severity),
			{
				onNone: (): RuleDraft => ({ destinationIds: [], minConfidence: "any" }),
				onSome: (rule): RuleDraft => ({
					destinationIds: [...rule.destinationIds],
					minConfidence: rule.minConfidence ?? "any",
				}),
			},
		)
	return {
		enabled: policy.enabled,
		critical: ruleFor("critical"),
		high: ruleFor("high"),
		medium: ruleFor("medium"),
		low: ruleFor("low"),
	}
}

const decodeDestinationIds = Schema.decodeUnknownSync(Schema.Array(AlertDestinationId))
const asConfidence = Schema.decodeUnknownOption(EscalationConfidence)
const asChoice = Schema.decodeUnknownOption(ConfidenceChoice)
const asSeverity = Schema.decodeUnknownOption(IssueSeverity)

const requestOf = (draft: PolicyDraft) =>
	new IssueEscalationPolicyUpsertRequest({
		enabled: draft.enabled,
		rules: Arr.map(
			Arr.filter(SEVERITY_ORDER, (severity) => draft[severity].destinationIds.length > 0),
			(severity) => {
				const minConfidence = draft[severity].minConfidence
				return new IssueEscalationPolicyRule({
					severity,
					destinationIds: decodeDestinationIds(draft[severity].destinationIds),
					...(minConfidence !== "any" && { minConfidence }),
				})
			},
		),
	})

export const isSameDraft = Schema.toEquivalence(PolicyDraft)

export class SaveEscalationPolicy extends Command.Service<SaveEscalationPolicy>()("automation/SavePolicy", {
	args: { orgId: Schema.String, request: IssueEscalationPolicyUpsertRequest },
	success: Msg,
	writes: (success, { orgId }) =>
		success._tag === "SavedPolicy" ? [ReadEscalationPolicy.set({ orgId }, success.policy)] : [],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ request }) =>
					client.errors.upsertEscalationPolicy({ payload: request }).pipe(
						Effect.match({
							onSuccess: (policy) => Msg.SavedPolicy({ policy }),
							onFailure: (error) =>
								Msg.FailedSavePolicy({ error: toLoadFailure(error).message }),
						}),
					),
		),
	)
}

export class EvaluateEscalationPolicy extends Command.Service<EvaluateEscalationPolicy>()(
	"automation/EvaluatePolicy",
	{ args: { request: EscalationPolicyEvaluationRequest, draft: PolicyDraft }, success: Msg },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ request, draft }) =>
					client.errors.evaluateEscalationPolicy({ payload: request }).pipe(
						Effect.match({
							onSuccess: (decision) => Msg.Evaluated({ draft, decision }),
							onFailure: (error) => Msg.FailedEvaluate({ error: toLoadFailure(error).message }),
						}),
					),
		),
	)
}

/** Retry: the read goes again. */
export class RetryAutomationRead extends Command.Service<RetryAutomationRead>()("automation/Retry", {
	args: { read: Schema.Literals(["policy", "attempts"]) },
	invalidates: ({ read }) => [read === "policy" ? EscalationPolicyTag : EscalationAttemptsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const AutomationTabDef = Html.component({
	name: "AutomationTab",
	props: AutomationTabProps,
	model: AutomationTabModel,
	message: AutomationTabMessage,
	queries: {
		policy: { query: ReadEscalationPolicy, args: ({ props }) => ({ orgId: props.orgId }) },
		attempts: { query: ListRecentEscalations, args: ({ props }) => ({ orgId: props.orgId }) },
		destinations: { query: ReadEscalationDestinations, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

type Impl = Parameters<typeof AutomationTabDef.make>[0]
type Update = Extract<Impl["update"], { readonly ToggledEnabled: unknown }>
type Step = Parameters<Update["ToggledEnabled"]>[0]

/** The viewer may change the escalation policy (`error_policy:manage`). */
export const canManage = (props: Pick<AutomationTabProps, "grants">): boolean =>
	Policy.can(props.grants, "error_policy:manage")

export const storedDraftOf = (queries: Step["queries"]): PolicyDraft | null =>
	Option.getOrNull(Option.map(AsyncResult.value(queries.policy), draftOfPolicy))

/** The policy the form shows: the edits, else what is stored; `null` until the stored one loads. */
export const draftOf = ($: { readonly model: AutomationTabModel; readonly queries: Step["queries"] }) =>
	$.model.edits ?? storedDraftOf($.queries)

const edit = ($: Step, change: (draft: PolicyDraft) => PolicyDraft) => {
	const draft = draftOf($)
	return draft === null || !canManage($.props) || $.model.isSaving
		? $.model
		: $.evolve({ edits: change(draft) })
}

const update: Update = {
	FailedLoadProviderLogo: ($, { type }) =>
		$.model.brokenLogos.includes(type)
			? $.model
			: $.evolve({ brokenLogos: [...$.model.brokenLogos, type] }),
	ClickedRetryPolicy: ($) => $.run(RetryAutomationRead.make({ read: "policy" })),
	ClickedRetryAttempts: ($) => $.run(RetryAutomationRead.make({ read: "attempts" })),
	ToggledEnabled: ($) => edit($, (draft) => ({ ...draft, enabled: !draft.enabled })),
	PickedConfidence: ($, { severity, value }) =>
		Option.match(asChoice(value), {
			onNone: () => $.model,
			onSome: (minConfidence) =>
				edit($, (draft) => ({ ...draft, [severity]: { ...draft[severity], minConfidence } })),
		}),
	ToggledDestination: ($, { severity, destinationId }) =>
		edit($, (draft) => {
			const ids = draft[severity].destinationIds
			const next = ids.includes(destinationId)
				? Arr.filter(ids, (id) => id !== destinationId)
				: [...ids, destinationId]
			return { ...draft, [severity]: { ...draft[severity], destinationIds: next } }
		}),
	ClickedSavePolicy: ($) => {
		const draft = draftOf($)
		return draft === null || $.model.isSaving || !canManage($.props)
			? $.model
			: $.evolve({ isSaving: true }).run(
					SaveEscalationPolicy.make({ orgId: $.props.orgId, request: requestOf(draft) }),
				)
	},
	// The saved policy is what is stored now: the form follows it again.
	SavedPolicy: ($) =>
		$.evolve({ isSaving: false, edits: null }).run(
			ShowToast.make({ type: "success", title: "Escalation policy saved", description: "" }),
		),
	FailedSavePolicy: ($, { error }) =>
		$.evolve({ isSaving: false }).run(
			ShowToast.make({ type: "error", title: "Couldn't save escalation policy", description: error }),
		),
	PickedSeverity: ($, { value }) =>
		Option.match(asSeverity(value), {
			onNone: () => $.model,
			onSome: (severity) => $.evolve({ severity }),
		}),
	ChangedSource: ($, { value }) => $.evolve({ source: value === "manual" ? "manual" : "ai" }),
	ChangedConfidence: ($, { value }) =>
		$.evolve({ confidence: Option.getOrElse(asConfidence(value), () => "high" as const) }),
	ClickedEvaluate: ($) => {
		const draft = draftOf($)
		if ($.model.isEvaluating || $.model.edits !== null || draft === null) return $.model
		const request = new EscalationPolicyEvaluationRequest({
			severity: $.model.severity,
			source: $.model.source,
			...($.model.source === "ai" && { confidence: $.model.confidence }),
		})
		return $.evolve({ isEvaluating: true, evaluated: null }).run(
			EvaluateEscalationPolicy.make({ request, draft }),
		)
	},
	Evaluated: ($, { draft, decision }) => $.evolve({ isEvaluating: false, evaluated: { draft, decision } }),
	FailedEvaluate: ($, { error }) =>
		$.evolve({ isEvaluating: false }).run(
			ShowToast.make({ type: "error", title: "Policy evaluation failed", description: error }),
		),
}

const viewWith =
	(notifications: typeof ErrorNotifications, rules: typeof GroupingRules): Impl["view"] =>
	(h, model) =>
		automationTabView(h, { model, props: h.props, queries: h.queries }, notifications, rules)

export const AutomationTab = AutomationTabDef.make({
	init: () => AUTOMATION_TAB_ENTRY,
	update,
	view: viewWith(ErrorNotifications, GroupingRules),
})

/** The tab, its error notifications editor and its grouping rules editor, entered with seeds over their entry Models. */
export const seededAutomationTab = (
	seed: Partial<AutomationTabModel>,
	rulesSeed: Partial<GroupingRulesModel> = {},
	notificationsSeed: Partial<ErrorNotificationsModel> = {},
) =>
	AutomationTabDef.make({
		init: () => ({ ...AUTOMATION_TAB_ENTRY, ...seed }),
		update,
		view: viewWith(seededErrorNotifications(notificationsSeed), seededGroupingRules(rulesSeed)),
	})

export const automationTabLayers = [
	ReadEscalationPolicy.layer,
	ListRecentEscalations.layer,
	ReadEscalationDestinations.layer,
	SaveEscalationPolicy.layer,
	EvaluateEscalationPolicy.layer,
	RetryAutomationRead.layer,
	...errorNotificationsLayers,
	...groupingRulesLayers,
] as const
