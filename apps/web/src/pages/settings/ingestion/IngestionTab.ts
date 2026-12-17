// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Ingestion tab: the connection check, the OTLP endpoint and ingest keys, install steps,
 * recommendations, ingest rules and attribute mappings.
 */
import { Command, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { AttributeMappingPublicId, RecommendationPublicId, V2IngestRule } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Effect, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { backoffPollTicks, pollTicks, type Presence } from "../../../data/poll"
import {
	readQuickStartState,
	storageKeyOf,
	writeQuickStartState,
} from "../../onboarding/model/quick-start-state"
import { sendTestTrace } from "../../onboarding/model/quick-start-connect"
import { agentHandoffLayers } from "../../onboarding/quick-start/AgentHandoff"
import { ruleHref } from "../ingest-rule/hrefs"
import { moved } from "./rules"
import { MapleApiV2Client } from "../../../platform/api-clients"
import type { Resources } from "../../../platform/resources"
import { Navigate, toast } from "../../../app-requests"
import { isFrameworkId } from "../../../kit/sdk-snippets"
import { QuickStartTag, ReadQuickStart } from "../../../queries/overview"
import {
	AttributeMappingsTag,
	ListAttributeMappings,
	ListRecommendations,
	RecommendationsTag,
} from "../../../queries/recommendations"
import {
	IngestKeysTag,
	IngestOverviewTag,
	IngestRulesRetryTag,
	IngestRulesTag,
	ListIngestRules,
	ReadIngestKeys,
	ReadIngestOverview,
	ReadIngestRuleStats,
	ReadIngestRuleSuggestions,
	ReadMappingAttributeKeys,
} from "../../../queries/settings-ingestion"
import { mappingDialogLayers } from "./MappingDialog"
import {
	canManageMappings,
	canManageRules,
	canRollKeys,
	INGESTION_TAB_ENTRY,
	IngestKeyKind,
	type IngestionCtx,
	IngestionTabMessage,
	IngestionTabModel,
	IngestionTabProps,
	ownServiceRows,
	type RecommendationAction,
} from "./model"
import { ingestionTabView } from "./view"

const Msg = IngestionTabMessage

/** What a write reads again once it lands (a failed write leaves the reads as they are). */
export const IngestionRead = Schema.Literals([
	"overview",
	"keys",
	"recommendations",
	"mappings",
	"rules",
	"allRules",
])
export type IngestionRead = typeof IngestionRead.Type

const TAG_OF = {
	overview: IngestOverviewTag,
	keys: IngestKeysTag,
	recommendations: RecommendationsTag,
	mappings: AttributeMappingsTag,
	rules: IngestRulesTag,
	allRules: IngestRulesRetryTag,
} as const

export class RefreshIngestion extends Command.Service<RefreshIngestion>()("ingestion/Refresh", {
	args: { reads: Schema.Array(IngestionRead) },
	invalidates: ({ reads }) => Arr.map(reads, (read) => TAG_OF[read]),
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const errorText = (error: unknown) => toLoadFailure(error).message

/** `ingestKeys.rollPublic` / `rollPrivate`: the previous key stops working immediately. */
export class RollIngestKey extends Command.Service<RollIngestKey>()("ingestion/RollKey", {
	args: { kind: IngestKeyKind },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ kind }) =>
					(kind === "public"
						? client.ingestKeys.rollPublic()
						: client.ingestKeys.rollPrivate()
					).pipe(
						Effect.match({
							onSuccess: () => Msg.RolledKey({ kind }),
							onFailure: (error) => Msg.FailedRoll({ error: errorText(error) }),
						}),
					),
		),
	)
}

export class SaveQuickStartFramework extends Command.Service<SaveQuickStartFramework>()(
	"ingestion/SaveFramework",
	{
		args: { storageKey: Schema.String, framework: Schema.String },
		success: Msg,
		invalidates: () => [QuickStartTag],
	},
) {
	static readonly layer = this.toLayer(({ storageKey, framework }) =>
		Effect.flatMap(readQuickStartState(storageKey), (state) =>
			writeQuickStartState(storageKey, { ...state, selectedFramework: framework }),
		).pipe(Effect.as(Msg.SavedFramework())),
	)
}

export class ResetOverviewChecklist extends Command.Service<ResetOverviewChecklist>()(
	"ingestion/ResetOverviewChecklist",
	{
		args: { storageKey: Schema.String },
		success: Msg,
		invalidates: () => [QuickStartTag],
	},
) {
	static readonly layer = this.toLayer(({ storageKey }) =>
		Effect.flatMap(readQuickStartState(storageKey), (state) =>
			writeQuickStartState(storageKey, {
				...state,
				checklistDismissed: false,
				checklistExpanded: true,
			}),
		).pipe(Effect.as(Msg.ResetOverviewChecklist())),
	)
}

export class SendIngestionTestTrace extends Command.Service<SendIngestionTestTrace>()(
	"ingestion/SendTestTrace",
	{ args: { apiKey: Schema.String }, success: Msg },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<Resources>(),
			(context) =>
				({ apiKey }) =>
					Effect.map(sendTestTrace(apiKey), (sent) =>
						sent._tag === "FailedSendTestTrace"
							? Msg.FailedSendTestTrace({ message: sent.message })
							: Msg.SucceededSendTestTrace(),
					).pipe(Effect.provideContext(context)),
		),
	)
}

export class ApplyRecommendation extends Command.Service<ApplyRecommendation>()(
	"ingestion/ApplyRecommendation",
	{
		args: { id: RecommendationPublicId, sourceKey: Schema.String, canonicalKey: Schema.String },
		success: Msg,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, sourceKey, canonicalKey }) =>
					client.attributeMappings
						.create({
							payload: {
								name: `Rename ${sourceKey} → ${canonicalKey}`,
								source_context: "span",
								source_key: sourceKey,
								target_key: canonicalKey,
								operation: "copy",
							},
						})
						.pipe(
							Effect.match({
								onSuccess: () =>
									Msg.CompletedRecommendationAction({
										id,
										action: "apply",
										label: `${sourceKey} → ${canonicalKey}`,
									}),
								onFailure: (error) =>
									Msg.FailedRecommendationAction({
										id,
										action: "apply",
										error: errorText(error),
									}),
							}),
						),
		),
	)
}

export class TriageRecommendation extends Command.Service<TriageRecommendation>()(
	"ingestion/TriageRecommendation",
	{ args: { id: RecommendationPublicId, action: Schema.Literals(["dismiss", "reopen"]) }, success: Msg },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, action }) =>
					(action === "dismiss"
						? client.instrumentationRecommendations.dismiss({ params: { id } })
						: client.instrumentationRecommendations.reopen({ params: { id } })
					).pipe(
						Effect.match({
							onSuccess: () => Msg.CompletedRecommendationAction({ id, action, label: "" }),
							onFailure: (error) =>
								Msg.FailedRecommendationAction({ id, action, error: errorText(error) }),
						}),
					),
		),
	)
}

export class ToggleMapping extends Command.Service<ToggleMapping>()("ingestion/ToggleMapping", {
	args: { id: AttributeMappingPublicId, isEnabled: Schema.Boolean },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, isEnabled }) =>
					client.attributeMappings.update({ params: { id }, payload: { enabled: isEnabled } }).pipe(
						Effect.match({
							onSuccess: () => Msg.ToggledMappingDone({ id }),
							onFailure: (error) => Msg.FailedToggleMapping({ id, error: errorText(error) }),
						}),
					),
		),
	)
}

export class DeleteMapping extends Command.Service<DeleteMapping>()("ingestion/DeleteMapping", {
	args: { id: AttributeMappingPublicId },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					client.attributeMappings.delete({ params: { id } }).pipe(
						Effect.match({
							onSuccess: () => Msg.DeletedMapping(),
							onFailure: (error) => Msg.FailedDeleteMapping({ error: errorText(error) }),
						}),
					),
		),
	)
}

const RuleId = V2IngestRule.fields.id

export class ToggleIngestRule extends Command.Service<ToggleIngestRule>()("ingestion/ToggleRule", {
	args: { id: RuleId, isEnabled: Schema.Boolean },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, isEnabled }) =>
					client.ingestRules.update({ params: { id }, payload: { enabled: isEnabled } }).pipe(
						Effect.match({
							onSuccess: () => Msg.ToggledRuleDone({ id }),
							onFailure: (error) => Msg.FailedToggleRule({ id, error: errorText(error) }),
						}),
					),
		),
	)
}

/** Writes the whole new order in one request, so a failure never leaves it half applied. */
export class MoveIngestRules extends Command.Service<MoveIngestRules>()("ingestion/MoveRules", {
	args: { ids: Schema.Array(RuleId) },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ ids }) =>
					client.ingestRules.reorder({ payload: { ids } }).pipe(
						Effect.match({
							onSuccess: () => Msg.MovedRules(),
							onFailure: (error) => Msg.FailedMoveRules({ error: errorText(error) }),
						}),
					),
		),
	)
}

export class DeleteIngestRule extends Command.Service<DeleteIngestRule>()("ingestion/DeleteRule", {
	args: { id: RuleId },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					client.ingestRules.delete({ params: { id } }).pipe(
						Effect.match({
							onSuccess: () => Msg.DeletedRule(),
							onFailure: (error) => Msg.FailedDeleteRule({ error: errorText(error) }),
						}),
					),
		),
	)
}

/** The quick-start storage key of the tab's org. */
export const quickStartKeyOf = (orgKey: string) => storageKeyOf(Option.some(orgKey))

const orgArgs = ({ props }: { readonly props: IngestionTabProps }) => ({ orgId: props.orgId })

export const IngestionTabDef = Html.component({
	name: "IngestionTab",
	props: IngestionTabProps,
	model: IngestionTabModel,
	message: IngestionTabMessage,
	queries: {
		overview: {
			query: ReadIngestOverview,
			args: ({ props }) => ({
				orgId: props.orgId,
				timeZone: props.timeZone,
				pinnedNamespace: props.pinnedNamespace,
			}),
		},
		keys: { query: ReadIngestKeys, args: orgArgs },
		recommendations: { query: ListRecommendations, args: orgArgs },
		mappings: { query: ListAttributeMappings, args: orgArgs },
		rules: { query: ListIngestRules, args: orgArgs },
		stats: { query: ReadIngestRuleStats, args: orgArgs },
		suggestions: { query: ReadIngestRuleSuggestions, args: orgArgs },
		quickStart: {
			query: ReadQuickStart,
			args: ({ props }) => ({ storageKey: quickStartKeyOf(props.orgKey) }),
		},
	},
})

type Impl = Parameters<typeof IngestionTabDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedConfirmRoll: unknown }>
type Step = Parameters<Update["ClickedConfirmRoll"]>[0]

const refresh = (...reads: ReadonlyArray<IngestionRead>) => RefreshIngestion.make({ reads })

const without = (ids: ReadonlyArray<string>, id: string) => Arr.filter(ids, (entry) => entry !== id)

const listOf = <A>(result: AsyncResult.AsyncResult<ReadonlyArray<A>, unknown>): ReadonlyArray<A> =>
	Option.getOrElse(AsyncResult.value(result), (): ReadonlyArray<A> => [])

const triage = ($: Step, id: typeof RecommendationPublicId.Type, action: "dismiss" | "reopen") =>
	$.model.pendingRecommendations.includes(id)
		? $.model
		: $.evolve({ pendingRecommendations: [...$.model.pendingRecommendations, id] }).run(
				TriageRecommendation.make({ id, action }),
			)

const FAILED_ACTION = {
	apply: "Couldn't create mapping",
	dismiss: "Couldn't dismiss recommendation",
	reopen: "Couldn't reopen recommendation",
} as const satisfies Record<RecommendationAction, string>

const update: Update = {
	TickedPoll: ($) => $.run(refresh("overview")),
	ClickedRetryIngestKeys: ($) => $.run(refresh("keys")),
	ClickedRetryMappings: ($) => $.run(refresh("mappings")),
	ClickedRetryRules: ($) => $.run(refresh("allRules")),
	ToggledKeyReveal: ($, { kind }) =>
		$.evolve({
			revealedKeys: $.model.revealedKeys.includes(kind)
				? Arr.filter($.model.revealedKeys, (entry) => entry !== kind)
				: [...$.model.revealedKeys, kind],
		}),
	ClickedRegenerateKey: ($, { kind }) =>
		$.model.isRolling || !canRollKeys($.props) ? $.model : $.evolve({ rollType: kind, isRollOpen: true }),
	ClosedRoll: ($) => ($.model.isRolling ? $.model : $.evolve({ isRollOpen: false })),
	ClickedConfirmRoll: ($) =>
		$.model.isRolling
			? $.model
			: $.evolve({ isRolling: true }).run(RollIngestKey.make({ kind: $.model.rollType })),
	// The dialog closes either way, after the toast.
	RolledKey: ($, { kind }) =>
		$.evolve({ isRolling: false, isRollOpen: false }).run(
			refresh("keys"),
			toast(
				"success",
				`${kind === "public" ? "Public" : "Private"} key regenerated. Previous key was revoked immediately.`,
			),
		),
	FailedRoll: ($, { error }) =>
		$.evolve({ isRolling: false, isRollOpen: false }).run(
			toast("error", "Couldn't regenerate the key", error),
		),
	ClickedShowSetup: ($) => $.evolve({ isSetupExpanded: true }),
	// The install tab stays; a new framework re-renders the snippets.
	ClickedFramework: ($, { framework }) =>
		$.evolve({ framework }).run(
			SaveQuickStartFramework.make({ storageKey: quickStartKeyOf($.props.orgKey), framework }),
		),
	SavedFramework: ($) => $.model,
	PickedSetupTab: ($, { value }) => $.evolve({ setupTab: value }),
	PickedPackageTab: ($, { value }) => $.evolve({ packageTab: value }),
	ClickedSendTestTrace: ($, { apiKey }) =>
		$.model.testTrace._tag === "Sending"
			? $.model
			: $.evolve({ testTrace: { _tag: "Sending" } }).run(SendIngestionTestTrace.make({ apiKey })),
	SucceededSendTestTrace: ($) =>
		$.evolve({ testTrace: { _tag: "Sent" } }).run(
			toast("success", "Test trace sent", "It appears in Traces within a few minutes."),
		),
	FailedSendTestTrace: ($, { message }) => $.evolve({ testTrace: { _tag: "Failed", message } }),
	ClickedResetOverviewChecklist: ($) =>
		$.evolve({ isChecklistReset: true }).run(
			ResetOverviewChecklist.make({ storageKey: quickStartKeyOf($.props.orgKey) }),
		),
	ResetOverviewChecklist: ($) =>
		$.run(toast("success", "Overview setup guide restored", "Open Overview to see it again.")),
	ClickedRecommendationTab: ($, { tab }) => $.evolve({ recommendationTab: tab }),
	ClickedApplyRecommendation: ($, { id }) =>
		Option.match(
			Arr.findFirst(listOf($.queries.recommendations), (issue) => issue.id === id),
			{
				onNone: () => $.model,
				onSome: (issue) =>
					issue.kind !== "rename" ||
					issue.canonical_key === null ||
					$.model.pendingRecommendations.includes(id)
						? $.model
						: $.evolve({ pendingRecommendations: [...$.model.pendingRecommendations, id] }).run(
								ApplyRecommendation.make({
									id,
									sourceKey: issue.source_key,
									canonicalKey: issue.canonical_key,
								}),
							),
			},
		),
	ClickedDismissRecommendation: ($, { id }) => triage($, id, "dismiss"),
	ClickedReopenRecommendation: ($, { id }) => triage($, id, "reopen"),
	CompletedRecommendationAction: ($, { id, action, label }) => {
		const settled = $.evolve({ pendingRecommendations: without($.model.pendingRecommendations, id) })
		return action === "apply"
			? settled.run(
					refresh("recommendations", "mappings"),
					toast("success", `Mapping created: ${label}`),
				)
			: settled.run(refresh("recommendations"))
	},
	FailedRecommendationAction: ($, { id, action, error }) =>
		$.evolve({ pendingRecommendations: without($.model.pendingRecommendations, id) }).run(
			toast("error", FAILED_ACTION[action], error),
		),
	ClickedAddMapping: ($) =>
		canManageMappings($.props)
			? $.evolve({
					mappingDialog: {
						opening: Num.increment($.model.mappingDialog?.opening ?? 0),
						editing: null,
					},
					isMappingOpen: true,
				})
			: $.model,
	PickedMappingAction: ($, { id, value }) =>
		Option.match(
			Arr.findFirst(listOf($.queries.mappings), (mapping) => mapping.id === id),
			{
				onNone: () => $.model,
				onSome: (mapping) =>
					!canManageMappings($.props)
						? $.model
						: value === "delete"
							? $.evolve({ deletingMapping: mapping, isMappingDeleteOpen: true })
							: $.evolve({
									mappingDialog: {
										opening: Num.increment($.model.mappingDialog?.opening ?? 0),
										editing: mapping,
									},
									isMappingOpen: true,
								}),
			},
		),
	ToggledMapping: ($, { id }) =>
		Option.match(
			Arr.findFirst(listOf($.queries.mappings), (mapping) => mapping.id === id),
			{
				onNone: () => $.model,
				onSome: (mapping) =>
					$.model.pendingMappings.includes(id) || !canManageMappings($.props)
						? $.model
						: $.evolve({ pendingMappings: [...$.model.pendingMappings, id] }).run(
								ToggleMapping.make({ id, isEnabled: !mapping.enabled }),
							),
			},
		),
	ToggledMappingDone: ($, { id }) =>
		$.evolve({ pendingMappings: without($.model.pendingMappings, id) }).run(refresh("mappings")),
	FailedToggleMapping: ($, { id, error }) =>
		$.evolve({ pendingMappings: without($.model.pendingMappings, id) }).run(
			toast("error", "Couldn't update attribute mapping", error),
		),
	SavedMapping: ($, { isCreate }) =>
		$.evolve({ isMappingOpen: false }).run(
			refresh("mappings", "recommendations"),
			toast("success", isCreate ? "Attribute mapping created" : "Attribute mapping updated"),
		),
	ClosedMappingDialog: ($) => $.evolve({ isMappingOpen: false }),
	ClosedMappingDelete: ($) =>
		$.model.isDeletingMapping ? $.model : $.evolve({ isMappingDeleteOpen: false }),
	ClickedConfirmMappingDelete: ($) =>
		$.model.deletingMapping === null || $.model.isDeletingMapping
			? $.model
			: $.evolve({ isDeletingMapping: true }).run(
					DeleteMapping.make({ id: $.model.deletingMapping.id }),
				),
	DeletedMapping: ($) =>
		$.evolve({ isDeletingMapping: false, isMappingDeleteOpen: false }).run(
			refresh("mappings", "recommendations"),
			toast("success", "Attribute mapping deleted"),
		),
	FailedDeleteMapping: ($, { error }) =>
		$.evolve({ isDeletingMapping: false }).run(
			toast("error", "Couldn't delete attribute mapping", error),
		),
	ToggledRule: ($, { id }) =>
		Option.match(
			Arr.findFirst(listOf($.queries.rules), (rule) => rule.id === id),
			{
				onNone: () => $.model,
				onSome: (rule) =>
					$.model.pendingRules.includes(id) || !canManageRules($.props)
						? $.model
						: $.evolve({ pendingRules: [...$.model.pendingRules, id] }).run(
								ToggleIngestRule.make({ id, isEnabled: !rule.enabled }),
							),
			},
		),
	ToggledRuleDone: ($, { id }) =>
		$.evolve({ pendingRules: without($.model.pendingRules, id) }).run(refresh("rules")),
	FailedToggleRule: ($, { id, error }) =>
		$.evolve({ pendingRules: without($.model.pendingRules, id) }).run(
			toast("error", "Couldn't update ingest rule", error),
		),
	PickedRuleAction: ($, { id, value }) => {
		const rules = listOf($.queries.rules)
		return Option.match(
			Arr.findFirst(rules, (rule) => rule.id === id),
			{
				onNone: () => $.model,
				onSome: (rule) => {
					if (!canManageRules($.props)) return $.model
					if (value === "edit")
						return $.run(Navigate.make({ url: ruleHref(rule.id), isReplace: false }))
					if (value === "delete") return $.evolve({ deletingRule: rule, isRuleDeleteOpen: true })
					const ids = $.model.isMovingRules ? [] : moved(rules, rule.id, value === "up" ? -1 : 1)
					return ids.length === 0
						? $.model
						: $.evolve({ isMovingRules: true }).run(MoveIngestRules.make({ ids }))
				},
			},
		)
	},
	MovedRules: ($) => $.evolve({ isMovingRules: false }).run(refresh("rules")),
	FailedMoveRules: ($, { error }) =>
		$.evolve({ isMovingRules: false }).run(
			refresh("rules"),
			toast("error", "Couldn't reorder ingest rules", error),
		),
	ClosedRuleDelete: ($) => ($.model.isDeletingRule ? $.model : $.evolve({ isRuleDeleteOpen: false })),
	ClickedConfirmRuleDelete: ($) =>
		$.model.deletingRule === null || $.model.isDeletingRule
			? $.model
			: $.evolve({ isDeletingRule: true }).run(DeleteIngestRule.make({ id: $.model.deletingRule.id })),
	DeletedRule: ($) =>
		$.evolve({ isDeletingRule: false, isRuleDeleteOpen: false }).run(
			refresh("rules"),
			toast("success", "Ingest rule deleted"),
		),
	FailedDeleteRule: ($, { error }) =>
		$.evolve({ isDeletingRule: false }).run(toast("error", "Couldn't delete ingest rule", error)),
}

/** What the overview poll serves: catching the first own service, or the banner's live rate after it. */
export type IngestPollPhase = "waiting" | "receiving"

/** Ten minutes of 15 s polls while waiting, then one a minute. */
const WAITING_FAST_POLLS = 40

const ingestPollPhaseOf = (queries: Pick<IngestionCtx["queries"], "overview">): IngestPollPhase =>
	ownServiceRows(queries.overview).length > 0 ? "receiving" : "waiting"

/** Waiting: every 15 s, slowing to a minute. Receiving: every 5 minutes, enough for a rate over the last hour. */
export const ingestPollTicks = (phase: IngestPollPhase, presence?: Presence): Stream.Stream<void> =>
	phase === "waiting"
		? backoffPollTicks("15 seconds", WAITING_FAST_POLLS, "1 minute", presence)
		: pollTicks("5 minutes", presence)

const subscriptions: Impl["subscriptions"] = ($) => [
	Subscription.make("ingestPoll", ingestPollPhaseOf($.queries), (phase) =>
		ingestPollTicks(phase).pipe(Stream.map(() => Msg.TickedPoll())),
	),
]

const view: Impl["view"] = (h, model) => {
	const ctx: IngestionCtx = { model, props: h.props, queries: h.queries }
	return ingestionTabView(h, ctx)
}

const INITIAL_SETUP_TABS: ReadonlySet<string> = new Set(["install", "instrument", "agent"])

export const seededIngestionTab = (seed: Partial<IngestionTabModel> = {}) =>
	IngestionTabDef.make({
		init: ({ props }) => {
			const base: IngestionTabModel = { ...INGESTION_TAB_ENTRY, ...seed }
			const initialFramework =
				props.initialFramework != null && isFrameworkId(props.initialFramework)
					? props.initialFramework
					: null
			const initialSetupTab =
				props.initialSetupTab != null && INITIAL_SETUP_TABS.has(props.initialSetupTab)
					? props.initialSetupTab
					: null
			const hasInitialTarget = initialFramework !== null || initialSetupTab !== null
			return {
				...base,
				framework: initialFramework ?? base.framework,
				setupTab: initialSetupTab ?? base.setupTab,
				isSetupExpanded: hasInitialTarget ? true : base.isSetupExpanded,
			}
		},
		update,
		subscriptions,
		view,
	})

export const IngestionTab = seededIngestionTab()

export const ingestionTabLayers = [
	ReadIngestOverview.layer,
	ReadIngestKeys.layer,
	ListRecommendations.layer,
	ListAttributeMappings.layer,
	ListIngestRules.layer,
	ReadIngestRuleStats.layer,
	ReadIngestRuleSuggestions.layer,
	ReadMappingAttributeKeys.layer,
	ReadQuickStart.layer,
	RefreshIngestion.layer,
	ResetOverviewChecklist.layer,
	RollIngestKey.layer,
	SaveQuickStartFramework.layer,
	SendIngestionTestTrace.layer,
	ApplyRecommendation.layer,
	TriageRecommendation.layer,
	ToggleMapping.layer,
	DeleteMapping.layer,
	ToggleIngestRule.layer,
	MoveIngestRules.layer,
	DeleteIngestRule.layer,
	...mappingDialogLayers,
	...agentHandoffLayers,
] as const
