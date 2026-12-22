/** The rule editor's init, update and subscriptions. */
import { Subscription } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { buildRuleCreateParamsV2, buildRuleTestParamsV2 } from "@maple/web-data/alerts/form-utils"
import { Array as Arr, Option, Result, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { returns } from "../../../data/poll"
import { isProtectedDefault } from "./derive"
import * as F from "./form-steps"
import * as ChatConnect from "../model/shared/chat-connect"
import * as ChatConnectStream from "../model/shared/chat-connect-stream"
import { alertsHref } from "../../../kit/alert-links"
import { applyQueryChange } from "../../../kit/query-builder/change"
import { pickedMetric } from "../../../kit/query-builder/metric-options"
import { LeavePage, Navigate, ShowToast, toast } from "../../../app-requests"
import { onIslandEvents, reportBlocking, reportBreadcrumbs } from "../../../chrome"
import { RefreshChatConnectors } from "../../../kit/destination-dialog/data"
import { sentenceCardHeadingId, sentenceCardSummaryId } from "../../../kit/SentenceCard"
import { inputsOf, type RuleEditorDef, timingOf } from "./def"
import { RefreshAlertFlows } from "../../../queries/alert-flows"
import {
	FocusById,
	FocusSqlCaret,
	GenerateDraftId,
	InsertSqlToken,
	ReadClock,
	RefreshEditorChains,
	ReloadPage,
	RuleEditorMessage as Msg,
	RunRuleTest,
	SaveRule,
	TrackRuleCreated,
} from "./messages"
import { ENTRY_MODEL } from "./model"
import { isHoldingEdits, editForm, followRows, touched, withMissingCardsOpen, switchKind } from "./state"
import {
	changeChips,
	commitTagDraft,
	connectorsAnswered,
	destinationCreated,
	expandCard,
	isCurrentTest,
	jumpToIssue,
	pickDestinationEntry,
	pickSelect,
	pickSeverity,
	pickSignal,
	pickTemplate,
	pressSave,
	pressTagKey,
	removeDestination,
	startTest,
	suggestName,
} from "./steps"
import { breadcrumbsOf } from "./view"
import { SQL_TEXTAREA_ID } from "./view-sql"

type Impl = Parameters<typeof RuleEditorDef.make>[0]
type Handlers = Extract<Impl["update"], { readonly ReadClock: unknown }>
type Step = Parameters<Handlers["ReadClock"]>[0]

const timing = ($: Step) => timingOf($.queries)
const edit = (
	$: Step,
	change: (form: NonNullable<Step["model"]["form"]>) => NonNullable<Step["model"]["form"]>,
) => $.set(editForm($.model, timing($), change))

const focus = (id: string) => FocusById.make({ id })

const runTest = ($: Step, isSending: boolean) =>
	Option.match(startTest($.model, isSending), {
		onNone: () =>
			$.model.form === null || $.model.test !== null
				? $.model
				: $.run(toast("error", "Complete the rule name, query, and threshold before testing")),
		onSome: ({ model, key, form }) =>
			$.set(model).run(RunRuleTest.make({ key, payload: buildRuleTestParamsV2(form, isSending) })),
	})

export const ruleEditorInit: Impl["init"] = ($) =>
	$.set(ENTRY_MODEL).run(GenerateDraftId.make({}), ReadClock.make({}))

export const ruleEditorUpdate: Handlers = {
	GeneratedDraftId: ($, { id }) => $.set(followRows({ ...$.model, draftId: id }, inputsOf($))),
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
	AnsweredReads: ($) => $.set(followRows($.model, inputsOf($))),
	// A timing that lands as too slow opens "Alert when", where the interval is picked.
	AnsweredPreview: ($) => $.set(withMissingCardsOpen($.model, timing($))),
	ClickedReloadPage: ($) => $.run(ReloadPage.make({})),
	BlockedNavigation: ($, { url }) => $.evolve({ isLeaveOpen: true, pendingLeaveUrl: url }),
	RequestedCloseLeaveDialog: ($) => $.evolve({ isLeaveOpen: false, pendingLeaveUrl: null }),
	ClickedDiscard: ($) =>
		$.evolve({ isLeaveOpen: false }).run(
			LeavePage.make({ url: $.model.pendingLeaveUrl ?? alertsHref({}, "rules"), isReplace: false }),
		),
	// The clock read resolves the new preset into the preview window.
	PickedPreviewPreset: ($, { preset }) => $.evolve({ previewPreset: preset }).run(ReadClock.make({})),
	ClickedSignalKind: ($, { kind }) => $.set(switchKind($.model, timing($), kind)),
	PickedSignal: ($, { value }) =>
		$.set(pickSignal($.model, timing($), value)).run(focus(`rule-signal-${value}`)),
	PickedSeverity: ($, { value }) =>
		$.set(pickSeverity($.model, timing($), value)).run(focus(`rule-severity-${value}`)),
	ClickedOpenInBuilder: ($) => {
		const form = $.model.form
		if (form === null) return $.model
		const moved = F.switchKind(form, "builder_query")
		return $.set(editForm({ ...$.model, kindNotice: moved.notice }, timing($), () => moved.form))
	},
	ToggledAnomalySignal: ($, { signal }) =>
		isProtectedDefault($.model) ? $.model : edit($, (form) => F.toggleAnomalySignal(form, signal)),
	ChangedQuery: ($, { change }) =>
		edit($, (form) => ({ ...form, queryBuilderDraft: applyQueryChange(form.queryBuilderDraft, change) })),
	PickedMetric: ($, { value }) => {
		const options = AsyncResult.isSuccess($.queries.metricOptions)
			? $.queries.metricOptions.value.options
			: []
		const change = pickedMetric(value, options)
		return change === null
			? $.model
			: edit($, (form) => ({
					...form,
					queryBuilderDraft: applyQueryChange(form.queryBuilderDraft, change),
				}))
	},
	ChangedMetricSearch: ($, { search }) => $.evolve({ metricSearch: search }),
	PickedSelect: ($, { id, value }) => $.set(pickSelect($.model, timing($), id, value)),
	ChangedChips: ($, { id, selected }) => $.set(changeChips($.model, timing($), id, selected)),
	ChangedField: ($, { field, value }) => edit($, (form) => F.setText(form, field, value)),
	ChangedEscalationField: ($, { field, value }) =>
		edit($, (form) => F.setEscalationField(form, field, value)),
	ClickedAddCriticalTier: ($) => edit($, F.addCriticalTier),
	ClickedRemoveCriticalTier: ($) => edit($, (form) => ({ ...form, escalation: null })),
	ToggledAlertOnNoData: ($) => edit($, (form) => ({ ...form, alertOnNoData: !form.alertOnNoData })),
	ClickedUseInterval: ($, { minutes }) =>
		edit($, (form) => ({ ...form, evaluationIntervalMinutes: minutes })),
	ClickedDryRun: ($) => runTest($, false),
	ClickedSendTest: ($) => runTest($, true),
	CompletedTest: ($, { isSending, key, result }) => {
		if (!isCurrentTest($.model, key, isSending)) return $.model
		const settled = { ...$.model, test: null }
		return Result.match(result, {
			onSuccess: (dryRun) =>
				$.set({ ...settled, dryRun }).run(
					toast(
						"success",
						isSending ? "Preview ran and sent a test notification" : "Preview updated",
					),
				),
			// A failed Send test is a delivery failure, not a preview one: say which.
			onFailure: (error) =>
				$.set(settled).run(
					toast(
						"error",
						isSending ? "Couldn't send test notification" : "Couldn't preview rule",
						error.message,
					),
				),
		})
	},
	ClickedSave: ($) => {
		const step = pressSave($.model, timing($))
		switch (step._tag) {
			case "Ignored":
				return $.model
			case "Blocked":
				return $.set(step.model).run(focus(step.focusId))
			case "Saving":
				return $.set(step.model).run(
					SaveRule.make({
						ruleId: step.model.editingRuleId,
						payload: buildRuleCreateParamsV2(step.form),
					}),
				)
		}
	},
	// A saved page stays saving until it is gone, so its leave guard stays down on the way out.
	CompletedSave: ($, { result }) => {
		const isNew = $.model.editingRuleId === null
		return Result.match(result, {
			onSuccess: () =>
				$.run(
					...(isNew && $.model.form !== null
						? [TrackRuleCreated.make({ signal: $.model.form.signalType })]
						: []),
					Navigate.make({
						url: alertsHref({}, "rules"),
						isReplace: false,
						toast: {
							type: "success",
							title: isNew ? "Rule created" : "Rule updated",
							description: "",
						},
					}),
				),
			onFailure: (error) =>
				$.evolve({ isSaving: false }).run(toast("error", "Couldn't save rule", error.message)),
		})
	},
	ClickedShowTemplates: ($) => $.evolve({ isTemplatesOpen: true }),
	ClosedTemplates: ($) => $.evolve({ isTemplatesOpen: false }),
	ClickedStartBlank: ($) => $.evolve({ isTemplatesOpen: false }),
	ClickedTemplate: ($, { id }) => $.set(pickTemplate($.model, timing($), id)),
	ClickedSuggestName: ($) => $.set(suggestName($.model, timing($))),
	ChangedTagDraft: ($, { value }) => $.evolve({ tagDraft: value }),
	PressedTagKey: ($, { key }) => $.set(pressTagKey($.model, timing($), key)),
	BlurredTagInput: ($) => $.set(commitTagDraft($.model, timing($))),
	ClickedRemoveTag: ($, { tag }) => edit($, (form) => F.removeTag(form, tag)),
	ClickedAddNotes: ($) => $.evolve({ isNotesOpen: true }),
	ClickedExpandCard: ($, { card }) =>
		$.set(expandCard($.model, card)).run(focus(sentenceCardHeadingId(card))),
	ClickedCollapseCard: ($, { card }) =>
		$.evolve({ expandedCards: Arr.filter($.model.expandedCards, (open) => open !== card) }).run(
			focus(sentenceCardSummaryId(card)),
		),
	BlurredField: ($, { id }) => $.set(touched($.model, id)),
	ClickedIssue: ($, { issue }) => {
		const jumped = jumpToIssue($.model, issue)
		return $.set(jumped.model).run(focus(jumped.focusId))
	},
	ToggledSqlCollapsed: ($) => $.evolve({ isSqlCollapsed: !$.model.isSqlCollapsed }),
	ClickedSqlToken: ($, { token }) =>
		$.model.form === null
			? $.model
			: $.run(InsertSqlToken.make({ id: SQL_TEXTAREA_ID, sql: $.model.form.rawQuerySql, token })),
	CompletedInsertSqlToken: ($, { sql, caret }) =>
		edit($, (form) => ({ ...form, rawQuerySql: sql })).run(
			FocusSqlCaret.make({ id: SQL_TEXTAREA_ID, caret }),
		),
	ToggledMessageTemplate: ($) => $.evolve({ isMessageTemplateOpen: !$.model.isMessageTemplateOpen }),
	ClickedTemplateVariable: ($, { key }) => edit($, (form) => F.appendVariable(form, key)),
	PickedDestinationEntry: ($, { tier, value }) =>
		$.set(
			pickDestinationEntry(
				$.model,
				tier,
				value,
				AsyncResult.isSuccess($.queries.connectors) ? $.queries.connectors.value : [],
			),
		),
	ClickedRemoveDestination: ($, { tier, id }) => $.set(removeDestination($.model, tier, id)),
	ClosedDestinationDialog: ($) => $.evolve({ destinationDialog: null }),
	CreatedDestination: ($, { id }) =>
		$.set(destinationCreated($.model, id)).run(toast("success", "Destination created")),
	DestinationToast: ($, { type, title, description }) =>
		$.run(ShowToast.make({ type, title, description })),
	GotChatConnect: ($, { message }) => {
		const step = ChatConnect.update($.model.chatConnect, message)
		const next = $.evolve({ chatConnect: step.model })
		const refetched = step.isRefetching ? next.run(RefreshChatConnectors.make({})) : next
		return Option.match(step.toast, {
			onNone: () => refetched,
			onSome: ({ title, description }) => refetched.run(toast("error", title, description)),
		})
	},
	AnsweredConnectors: ($, { connectors }) => $.set(connectorsAnswered($.model, connectors)),
	ReturnedToTab: ($) => $.run(RefreshEditorChains.make({})),
	ClickedRetryChains: ($) => $.run(RefreshEditorChains.make({})),
	ClickedRetryRoutingFlows: ($) => $.run(RefreshAlertFlows.make({})),
	FailedLoadProviderLogo: ($, { type }) =>
		$.model.brokenLogos.includes(type)
			? $.model
			: $.evolve({ brokenLogos: [...$.model.brokenLogos, type] }),
	GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
}

type ChatConnectDeps = readonly [
	attempt: number | null,
	connector: string | null,
	name: string,
	phase: string,
]

const chatConnectDeps = (model: ChatConnect.Model): ChatConnectDeps => {
	const deps = ChatConnectStream.dependenciesOf(model)
	return [deps.attempt, deps.connector, deps.name, deps.phase]
}

const fromDeps = ([attempt, connector, name, phase]: ChatConnectDeps): ChatConnectStream.Dependencies =>
	Schema.decodeUnknownSync(ChatConnectStream.Dependencies)({ attempt, connector, name, phase })

/** Chains are read again on each return to the tab, so one made from "Create a chain" shows up. */
const tabReturns = Subscription.make("rule-editor-returns", true, () =>
	Stream.map(returns(), () => Msg.ReturnedToTab()),
)

export const ruleEditorSubscriptions: Impl["subscriptions"] = ($) => [
	reportBreadcrumbs(
		breadcrumbsOf(
			$.model.form === null ? $.props.search.ruleId !== undefined : $.model.editingRuleId !== null,
		),
	),
	// The Add destination menu's workspace connect, outside the menu so closing it keeps watching.
	Subscription.make("rule-editor-chat-connect", chatConnectDeps($.model.chatConnect), (deps) =>
		Stream.map(ChatConnectStream.streamOf(fromDeps(deps)), (message) => Msg.GotChatConnect({ message })),
	),
	tabReturns,
	reportBlocking(isHoldingEdits($.model)),
	onIslandEvents<Msg>({ blockedNavigation: (url) => Msg.BlockedNavigation({ url }) }),
]
