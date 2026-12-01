import * as Policy from "@maple/domain/policy"
import {
	EscalationConfidence,
	EscalationPolicyEvaluationRequest,
	type IssueEscalationPolicyDocument,
	IssueEscalationPolicyRule,
	IssueEscalationPolicyUpsertRequest,
	type IssueSeverity,
} from "@maple/domain/http"
import { AlertDestinationId } from "@maple/primitives"
import { Array, Effect, Option, Result, Schema, Record as Rec } from "effect"
import { AsyncData, Command, Update } from "foldkit"
import { settleTo } from "@maple/views/data/load-failure"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import * as Select from "@maple/views/ui/select"
import { PageOutMessage, type PageReturn } from "../../contract"
import { revisitData } from "../kit/revisit"
import { SEVERITY_ORDER } from "../../kit/issue-severity"
import {
	canManage,
	ConfidenceChoice,
	DecisionSource,
	Message,
	type Model,
	PolicyDraft,
	type RuleDraft,
} from "./model"
import * as GroupingRules from "./grouping-rules"

type Return = PageReturn<Model, Message>

const FetchEscalationPolicy = Command.define("FetchEscalationPolicy", {
	messages: [Message.CompletedFetchPolicy],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.errors.getEscalationPolicy()).pipe(
		settleTo((result) => Message.CompletedFetchPolicy({ result })),
	),
})

const FetchRecentEscalations = Command.define("FetchRecentEscalations", {
	messages: [Message.CompletedFetchAttempts],
	execute: Effect.flatMap(MapleInternalApiClient, (client) =>
		client.errors.listRecentEscalations({ query: { limit: 20 } }),
	).pipe(settleTo((result) => Message.CompletedFetchAttempts({ result }))),
})

const SaveEscalationPolicy = Command.define("SaveEscalationPolicy", {
	args: { request: IssueEscalationPolicyUpsertRequest },
	messages: [Message.CompletedSavePolicy],
	execute: ({ request }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.errors.upsertEscalationPolicy({ payload: request }),
		).pipe(settleTo((result) => Message.CompletedSavePolicy({ result }))),
})

const EvaluateEscalationPolicy = Command.define("EvaluateEscalationPolicy", {
	args: { request: EscalationPolicyEvaluationRequest, revision: Schema.Number },
	messages: [Message.CompletedEvaluate],
	execute: ({ request, revision }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.errors.evaluateEscalationPolicy({ payload: request }),
		).pipe(settleTo((result) => Message.CompletedEvaluate({ revision, result }))),
})

const liftGroupingRules = (
	model: Model,
	step: PageReturn<GroupingRules.Model, GroupingRules.Message>,
): Return =>
	Update.withOutMessage(
		{
			model: { ...model, groupingRules: step.model },
			commands: Command.mapMessages(step.commands ?? [], (message) =>
				Message.GotGroupingRulesMessage({ message }),
			),
		},
		step.outMessage,
	)

export const init = (grants: ReadonlyArray<Policy.Permission>): Return => {
	const groupingRules = GroupingRules.init()
	const policy = initPolicy(grants, groupingRules.model)
	return {
		model: policy.model,
		commands: [
			...(policy.commands ?? []),
			...Command.mapMessages(groupingRules.commands ?? [], (message) =>
				Message.GotGroupingRulesMessage({ message }),
			),
		],
	}
}

const initPolicy = (
	grants: ReadonlyArray<Policy.Permission>,
	groupingRules: GroupingRules.Model,
): Return => ({
	model: {
		grants,
		policy: AsyncData.Loading(),
		draft: null,
		isDirty: false,
		revision: 0,
		isSaving: false,
		confidenceSelects: Rec.fromEntries(
			Array.map(SEVERITY_ORDER, (severity) => [
				severity,
				Select.init(`escalation-confidence-${severity}`, { value: "any", selectedIndex: 0 }),
			]),
		),
		destinations: null,
		brokenLogos: [],
		severitySelect: Select.init("simulator-severity", { value: "high", selectedIndex: 1 }),
		source: "ai",
		confidence: "high",
		evaluated: null,
		isEvaluating: false,
		attempts: AsyncData.Loading(),
		groupingRules,
	},
	commands: [FetchEscalationPolicy(), FetchRecentEscalations()],
})

const toast = (type: "success" | "error", title: string, description = "") =>
	PageOutMessage.RequestedToast({ type, title, description })

/** The stored policy as the form edits it: every severity, `any` where no floor is set. */
const draftOf = (policy: IssueEscalationPolicyDocument): PolicyDraft => {
	const ruleFor = (severity: IssueSeverity): RuleDraft =>
		Option.match(
			Array.findFirst(policy.rules, (rule) => rule.severity === severity),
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

const requestOf = (draft: PolicyDraft) =>
	new IssueEscalationPolicyUpsertRequest({
		enabled: draft.enabled,
		rules: Array.map(
			Array.filter(SEVERITY_ORDER, (severity) => draft[severity].destinationIds.length > 0),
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

const isSameDraft = Schema.toEquivalence(PolicyDraft)

/** An edit: dirty, and the revision moves so a stale simulation is dropped. */
const edit = (model: Model, change: (draft: PolicyDraft) => PolicyDraft): Return =>
	model.draft === null || !canManage(model) || model.isSaving
		? { model }
		: { model: { ...model, draft: change(model.draft), isDirty: true, revision: model.revision + 1 } }

/** Back on the tab: the policy and attempts stay up while they load again; an unsaved draft is kept. */
export const revisit = (model: Model): Return => {
	const policy = revisitData(model.policy, FetchEscalationPolicy)
	const attempts = revisitData(model.attempts, FetchRecentEscalations)
	const rules = liftGroupingRules(model, GroupingRules.revisit(model.groupingRules))
	return {
		model: { ...rules.model, policy: policy.data, attempts: attempts.data },
		commands: [...policy.commands, ...attempts.commands, ...(rules.commands ?? [])],
	}
}

const retrying = <A, E>(data: AsyncData.AsyncData<A, E>): AsyncData.AsyncData<A, E> =>
	AsyncData.isFailure(data) ? data : AsyncData.Loading()

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		CompletedFetchPolicy: ({ result }) => {
			const policy = AsyncData.settle(model.policy, result)
			// An untouched form follows the stored policy (a revisit reads it again); edits are kept.
			const stored = Option.getOrNull(Option.map(AsyncData.getData(policy), draftOf))
			if (
				model.isDirty ||
				stored === null ||
				(model.draft !== null && isSameDraft(model.draft, stored))
			) {
				return { model: { ...model, policy, draft: model.draft ?? stored } }
			}
			return { model: { ...model, policy, draft: stored, revision: model.revision + 1 } }
		},
		CompletedFetchAttempts: ({ result }) => ({
			model: { ...model, attempts: AsyncData.settle(model.attempts, result) },
		}),
		UpdatedDestinations: ({ destinations }) => ({ model: { ...model, destinations } }),
		FailedLoadProviderLogo: ({ type }) =>
			model.brokenLogos.includes(type)
				? { model }
				: { model: { ...model, brokenLogos: [...model.brokenLogos, type] } },
		// A retry (often an auto-retry probe) keeps the failure on screen until it answers.
		ClickedRetryPolicy: () => ({
			model: { ...model, policy: retrying(model.policy) },
			commands: [FetchEscalationPolicy()],
		}),
		ClickedRetryAttempts: () => ({
			model: { ...model, attempts: retrying(model.attempts) },
			commands: [FetchRecentEscalations()],
		}),
		ToggledEnabled: () => edit(model, (draft) => ({ ...draft, enabled: !draft.enabled })),
		GotConfidenceSelectMessage: ({ severity, message: child }) => {
			const current =
				model.confidenceSelects[severity] ??
				Select.init(`escalation-confidence-${severity}`, { value: "any", selectedIndex: 0 })
			const step = Select.update(current, child)
			const lifted: Return = {
				model: {
					...model,
					confidenceSelects: { ...model.confidenceSelects, [severity]: step.model },
				},
				commands: Command.mapMessages(step.commands ?? [], (inner) =>
					Message.GotConfidenceSelectMessage({ severity, message: inner }),
				),
			}
			return Option.match(
				Option.flatMap(Option.fromNullishOr(step.outMessage), (out) => asChoice(out.value)),
				{
					onNone: () => lifted,
					onSome: (minConfidence) => {
						const edited = edit(lifted.model, (draft) => ({
							...draft,
							[severity]: { ...draft[severity], minConfidence },
						}))
						return { ...edited, commands: lifted.commands ?? [] }
					},
				},
			)
		},
		ToggledDestination: ({ severity, destinationId }) =>
			edit(model, (draft) => {
				const ids = draft[severity].destinationIds
				const next = ids.includes(destinationId)
					? Array.filter(ids, (id) => id !== destinationId)
					: [...ids, destinationId]
				return { ...draft, [severity]: { ...draft[severity], destinationIds: next } }
			}),
		ClickedSavePolicy: () =>
			model.draft === null || model.isSaving || !canManage(model)
				? { model }
				: {
						model: { ...model, isSaving: true },
						commands: [SaveEscalationPolicy({ request: requestOf(model.draft) })],
					},
		CompletedSavePolicy: ({ result }) =>
			Result.match(result, {
				onSuccess: () => ({
					model: {
						...model,
						isSaving: false,
						isDirty: false,
						policy: Option.getOrElse(AsyncData.revalidate(model.policy), () => model.policy),
					},
					commands: [FetchEscalationPolicy()],
					outMessage: toast("success", "Escalation policy saved"),
				}),
				onFailure: (error) => ({
					model: { ...model, isSaving: false },
					outMessage: toast("error", "Couldn't save escalation policy", error.message),
				}),
			}),
		GotSeveritySelectMessage: ({ message: child }) => {
			const step = Select.update(model.severitySelect, child)
			const value = step.outMessage?.value
			return {
				model: {
					...model,
					severitySelect: value === undefined ? step.model : { ...step.model, value },
				},
				commands: Command.mapMessages(step.commands ?? [], (inner) =>
					Message.GotSeveritySelectMessage({ message: inner }),
				),
			}
		},
		ChangedSource: ({ value }) => ({ model: { ...model, source: value === "manual" ? "manual" : "ai" } }),
		ChangedConfidence: ({ value }) => ({
			model: { ...model, confidence: Option.getOrElse(asConfidence(value), () => "high" as const) },
		}),
		ClickedEvaluate: () => {
			if (model.isEvaluating || model.isDirty) return { model }
			const severity = Option.getOrElse(
				Schema.decodeOption(DecisionSource)(model.source),
				() => "ai" as const,
			)
			const request = new EscalationPolicyEvaluationRequest({
				severity: Option.getOrElse(
					Array.findFirst(SEVERITY_ORDER, (value) => value === model.severitySelect.value),
					() => "high" as const,
				),
				source: severity,
				...(severity === "ai" && { confidence: model.confidence }),
			})
			return {
				model: { ...model, isEvaluating: true, evaluated: null },
				commands: [EvaluateEscalationPolicy({ request, revision: model.revision })],
			}
		},
		GotGroupingRulesMessage: ({ message: inner }) =>
			liftGroupingRules(model, GroupingRules.update(model.groupingRules, inner, model.grants)),
		CompletedEvaluate: ({ revision, result }) =>
			Result.match(result, {
				onSuccess: (decision) => ({
					model: { ...model, isEvaluating: false, evaluated: { revision, decision } },
				}),
				onFailure: (error) => ({
					model: { ...model, isEvaluating: false },
					outMessage: toast("error", "Policy evaluation failed", error.message),
				}),
			}),
	})
