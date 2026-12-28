/** The investigation page's view: loading, missing, stalled, or the investigation and its tabs. */
import type { AiCardGate } from "@maple/domain/billing"
import type { V2Investigation } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Tooltip, TooltipPortal } from "@maple/views/kit/Tooltip"
import { VStack } from "@maple/views/kit/Stack"
import type { HandoffInput } from "@maple/web-data/investigations/agent-handoff"
import type { InvestigationSearch } from "../../../route/search"
import { AiCardNotice } from "../../../kit/AiCardGate"
import { DashboardPage, PageScrollArea } from "../../../kit/DashboardPage"
import { DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import type { ChatModel } from "../conversation/chat-model"
import { ChatView, EmptyNotice } from "../conversation/chat-view"
import { findDiagnosisMessageId } from "../conversation/transcript-rows"
import { handoffInputOf, type OverviewRow, type Tab, tabOf, traceTips } from "./derive"
import { investigationNoun } from "./investigation-context"
import { InvestigationMessage as Msg } from "./messages"
import type { Escalation, LogBucket } from "./queries"
import {
	contextOf,
	type InvestigationModel,
	namedActionOf,
	openActionOf,
	type PageSync,
	placeholderOf,
	suggestionsOf,
} from "./state"
import { ProvenanceCanvas, ProvenanceLoading } from "./view-canvas"
import { EvidenceTab, FollowUpButton, InvestigationMeta, type TipTrigger } from "./view-evidence"
import { FocusedHandoffLink, HeaderActions, Tabs, TitleContent } from "./view-header"
import { DiagnosisReportCard, reportOfDiagnosis } from "./view-report"
import { ACTION_SHEET_ID, ActionSheet } from "./view-sheets"
import { ImpactStrip, type Read, SignalsCard } from "./view-signals"
import { VerdictCard } from "./view-verdict"

type H = Html.H<Msg>

export type PageInputs = Readonly<{
	model: InvestigationModel
	sync: PageSync
	search: typeof InvestigationSearch.Type
	timeZone: string
	/** False for a viewer without `investigations:run`: no status actions, no composer. */
	canDrive: boolean
	grants: ReadonlyArray<Policy.Permission>
	aiCardGate: AiCardGate | null
	logs: Read<ReadonlyArray<LogBucket>>
	traces: Read<ReadonlyArray<OverviewRow>>
	escalation: Read<Escalation | null>
	repo: string | null
	knownServices: ReadonlyArray<string>
	theme: ThemeColors | null
	isChartRuntimeReady: boolean
}>

type Ready = PageInputs & Readonly<{ investigation: V2Investigation; trigger: TipTrigger }>

const handoffInput = (inputs: Ready, focus: string | null = null): HandoffInput =>
	handoffInputOf({ origin: inputs.model.handoff.origin, repo: inputs.repo }, inputs.investigation, focus)

const focusedHandoff = (h: H, inputs: Ready) => (actionText: string) =>
	inputs.investigation.report === null
		? null
		: FocusedHandoffLink(h, inputs.model.handoff.target, handoffInput(inputs, actionText))

const DocumentTab = (h: H, inputs: Ready, tab: Tab): ReadonlyArray<View.Content<Msg> | null> => {
	const { investigation, model, timeZone } = inputs
	const sections =
		tab === "evidence"
			? [EvidenceTab(h, investigation, inputs.trigger)]
			: [
					VerdictCard(h, investigation, model.nowMs),
					ProvenanceCanvas(h, {
						investigation,
						canvas: model.canvas,
						nowMs: model.nowMs,
						timeZone,
					}),
					ImpactStrip(h, investigation, timeZone),
					SignalsCard(h, investigation, { logs: inputs.logs, traces: inputs.traces }),
				]
	return [
		PageScrollArea(h).children(
			VStack(h, { className: "gap-7" }).children(
				sections,
				InvestigationMeta(h, investigation, {
					escalation: inputs.escalation,
					onRetryEscalation: Msg.ClickedRetryEscalation(),
				}),
			),
		),
		investigation.status === "resolved" || !inputs.canDrive
			? null
			: h.div
					.class("shrink-0 px-4 pb-4")
					.children(
						inputs.aiCardGate === null
							? FollowUpButton(h, Msg.ClickedFollowUp())
							: AiCardNotice(h, inputs.aiCardGate, { size: "sm" }),
					),
	]
}

/**
 * What a thread with no turns says, read off the subject's own status. `canAsk` false (Maple AI
 * waits on a card) drops the offers to ask or retry: the card notice below says what unlocks them.
 */
const InvestigationLead = (h: H, investigation: V2Investigation, canAsk: boolean) =>
	investigation.status === "investigating"
		? EmptyNotice(
				h,
				"Investigating",
				`Maple is gathering evidence. The Transcript tab shows what it is doing as it goes.${canAsk ? " You can ask a question here without waiting for it to finish." : ""}`,
			)
		: investigation.status === "failed"
			? EmptyNotice(
					h,
					"Autonomous pass failed",
					`Maple couldn't complete the investigation.${canAsk ? " Retry it from the header, or ask a question to continue by hand." : ""}`,
				)
			: EmptyNotice(
					h,
					"Ready to investigate",
					`This ${investigationNoun(contextOf(investigation).kind)} is attached to every message in the thread.${canAsk ? " Start with a suggestion or ask your own question." : ""}`,
				)

/** The thread, led by the report until its own turn lands. */
const ConversationTab = (h: H, inputs: Ready, chat: ChatModel) => {
	const { investigation, model } = inputs
	const card = (report: NonNullable<V2Investigation["report"]>) =>
		DiagnosisReportCard(h, report, {
			openIndex: model.reportActionIndex,
			isSheetOpen: model.isReportSheetOpen,
			onAction: (index) => Msg.ClickedReportAction({ index }),
			onCloseSheet: Msg.ClosedReportSheet(),
			handoffFor: focusedHandoff(h, inputs),
			trigger: inputs.trigger,
		})
	const report = investigation.report
	const hasDiagnosisTurn = findDiagnosisMessageId(chat.messages) !== undefined
	const gate = inputs.aiCardGate
	return ChatView(h, chat, {
		onChat: (message) => Msg.GotChatMessage({ message }),
		timeZone: inputs.timeZone,
		textareaId: `investigation-chat-${investigation.id}`,
		placeholder: placeholderOf(investigation),
		emptyState: () => InvestigationLead(h, investigation, gate === null),
		knownServices: new Set(inputs.knownServices),
		nowMs: model.nowMs,
		theme: inputs.theme,
		isChartRuntimeReady: inputs.isChartRuntimeReady,
		canReply: inputs.canDrive,
		grants: inputs.grants,
		...(gate === null ? undefined : { aiCardGate: gate }),
		...(report !== null && !hasDiagnosisTurn ? { fallback: card(report) } : undefined),
		diagnosisCard: (diagnosis) => card(reportOfDiagnosis(diagnosis)),
		suggestions: suggestionsOf(investigation),
	})
}

const ReadyPage = (h: H, inputs: PageInputs, investigation: V2Investigation) => {
	const tab = tabOf(inputs.search)
	const isConversation = tab === "chat" || tab === "transcript"
	const tips = traceTips(investigation)
	const action = namedActionOf(inputs.search, investigation, inputs.timeZone)
	return Tooltip(h, {
		key: "investigation-trace-tooltip",
		props: { id: "investigation-trace-tooltip" },
		view: (tooltip) => {
			const ready: Ready = {
				...inputs,
				investigation,
				trigger: (builder, id) => tooltip.trigger(builder, id),
			}
			const portal = tips.has(tooltip.triggerId)
				? (TooltipPortal(h, tooltip, { className: "font-mono" })?.children(
						tips.get(tooltip.triggerId) ?? "",
					) ?? null)
				: null
			return DashboardPage(
				h,
				{
					titleContent: TitleContent(h, investigation),
					actions: inputs.canDrive
						? HeaderActions(h, investigation, {
								isBusy: inputs.model.busy !== null,
								aiCardGate: inputs.aiCardGate,
								handoff:
									investigation.report === null
										? null
										: {
												target: inputs.model.handoff.target,
												input: handoffInput(ready),
												onPick: (value) => Msg.PickedHandoff({ value }),
											},
								onPrimary: Msg.ClickedPrimary(),
								onPick: (value) => Msg.PickedAction({ value }),
							})
						: undefined,
					tabs: Tabs(h, investigation, tab),
					fill: true,
					width: "wide",
				},
				[
					...(isConversation
						? inputs.model.chat === null
							? []
							: [ConversationTab(h, ready, inputs.model.chat)]
						: DocumentTab(h, ready, tab)),
					ActionSheet(h, {
						id: ACTION_SHEET_ID,
						isOpen: openActionOf(inputs.search, investigation, inputs.timeZone) !== null,
						onClose: Msg.ClosedActionSheet(),
						isTitledWhenEmpty: true,
						content:
							action === null
								? null
								: {
										dialogId: ACTION_SHEET_ID,
										action,
										report: investigation.report,
										handoff: focusedHandoff(h, ready)(action.text),
										trigger: ready.trigger,
									},
					}),
					portal,
				],
			)
		},
	})
}

export const InvestigationPageView = (h: H, inputs: PageInputs) => {
	switch (inputs.sync._tag) {
		case "Ready":
			return ReadyPage(h, inputs, inputs.sync.investigation)
		case "Missing":
			return DashboardPage(h, {}, [
				ResourceNotFound(h, {
					title: "This investigation is unavailable",
					description: "It may have been removed, or it belongs to a different organization.",
					back: { href: "/investigations", label: "View investigations" },
				}),
			])
		case "Failed":
			return DashboardPage(h, {}, [
				ErrorState(h, {
					failure: toLoadFailure({ message: "The live connection to this investigation was lost" }),
					title: "Couldn't load this investigation",
					onRetry: Msg.ClickedRetrySync(),
				}),
			])
		case "Loading":
			return DashboardPage(h, { titleContent: DetailTitleSkeleton(h) }, [ProvenanceLoading(h)])
	}
}
