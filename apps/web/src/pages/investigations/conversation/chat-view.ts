/** The chat drawn from its Model: the transcript, its cards, the notices and the composer. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { AiCardGate } from "@maple/domain/billing"
import type { AiTriageResult } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { AiCardNotice } from "../../../kit/AiCardGate"
import { ChatMessage, type ChatModel, isLoading } from "./chat-model"
import { parseDiagnosisMarker } from "./diagnosis-marker"
import { findDiagnosisMessageId } from "./transcript-rows"
import { ApprovalCard } from "./view-cards"
import { ChatComposer } from "./ChatComposer"
import { FailureNotice } from "./view-composer"
import { InlineCard } from "./view-inline"
import { ChatMarkdownOverrides } from "./view-markdown"
import { TaskCard } from "./view-task"
import { Transcript, type TranscriptHost } from "./view-transcript"

export type ChatViewOptions<M> = Readonly<{
	onChat: (message: ChatMessage) => M
	timeZone: string
	textareaId: string
	placeholder: string
	/** The host's empty state for a fresh conversation. */
	emptyState: () => View.Content<M>
	/** The org's service names: table cells that name one link to it. */
	knownServices: ReadonlySet<string>
	/** The clock a chart's in-flight bucket is judged against. */
	nowMs: number
	/** The chart colours once read, and whether the plotting runtime has loaded. */
	theme: ThemeColors | null
	isChartRuntimeReady: boolean
	/** A `?m=` permalink the scroller opens on. */
	focusMessageId?: string | null
	/** An investigation thread's report card, drawn ahead of its turns. */
	fallback?: View.Content<M>
	/** The subject's starter prompts above the composer of an empty thread. */
	suggestions?: ReadonlyArray<string>
	/** The report card for a `submit_diagnosis` turn; without it the turn draws nothing. */
	diagnosisCard?: (report: AiTriageResult) => View.Content<M>
	/** False for a viewer who follows the thread without driving it: the composer is left out. */
	canReply?: boolean
	/** The viewer's permissions, which lock the approvals they may not decide. */
	grants: ReadonlyArray<Policy.Permission>
	/** Maple AI waits on a card: the composer gives way to the notice that asks for one. */
	aiCardGate?: AiCardGate
}>

/** Approvals, sub-agent rows, inline cards and the chat's tables and charts. */
const cardsOf = <M>(
	h: Html.H<M>,
	model: ChatModel,
	options: ChatViewOptions<M>,
): Pick<TranscriptHost<M>, "inlineCard" | "ownCard" | "taskCard" | "markdownOverrides"> => {
	const on = options.onChat
	return {
		inlineCard: (segment) => InlineCard(h, segment, options.timeZone, options.nowMs),
		taskCard: (part, draw) =>
			TaskCard(
				h,
				{
					isOpen: (toolCallId) => model.openTask === toolCallId,
					onOpen: (toolCallId) => on(ChatMessage.RequestedOpenTask({ toolCallId })),
					onClose: (toolCallId) => on(ChatMessage.RequestedCloseTask({ toolCallId })),
					richText: draw.richText,
					tool: draw.tool,
					hasClock: true,
				},
				part,
			),
		ownCard: (part) => {
			const diagnosis = part.state === "output-available" ? parseDiagnosisMarker(part.output) : null
			if (diagnosis !== null) return options.diagnosisCard?.(diagnosis.report) ?? null
			return part.state !== "proposed"
				? null
				: ApprovalCard(h, {
						grants: options.grants,
						toolName: part.toolName,
						input: part.input,
						timeZone: options.timeZone,
						resolved: model.resolvedApprovals[part.toolCallId],
						isRawOpen: model.openPanels.includes(`raw:${part.toolCallId}`),
						isDeciding: model.decidingApprovals.includes(part.toolCallId),
						onToggleRaw: on(ChatMessage.ToggledPanel({ id: `raw:${part.toolCallId}` })),
						onApprove: on(
							ChatMessage.ClickedApprove({ toolCallId: part.toolCallId, tool: part.toolName }),
						),
						onDeny: on(ChatMessage.ClickedDeny({ toolCallId: part.toolCallId })),
					})
		},
		markdownOverrides: ChatMarkdownOverrides(
			h,
			options.knownServices,
			{
				charts: model.charts,
				theme: options.theme,
				isRuntimeReady: options.isChartRuntimeReady,
				nowMs: options.nowMs,
				timeZone: options.timeZone,
				onChart: (id, message) => on(ChatMessage.GotChartMessage({ id, message })),
			},
			{
				highlights: model.highlights,
				onCopy: (code) => on(ChatMessage.ClickedCopyCode({ code })),
				onDownload: (code, language) => on(ChatMessage.ClickedDownloadCode({ code, language })),
			},
		),
	}
}

const LoadingSkeleton = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "3", className: "py-6" })
		.attr("aria-hidden", "true")
		.children(
			Skeleton(h, { className: "h-3 w-1/2" }),
			Skeleton(h, { className: "h-3 w-2/3" }),
			Skeleton(h, { className: "h-3 w-1/3" }),
		)

/** A fresh or closed thread's notice: what it is, and what to do. */
export const EmptyNotice = <M>(h: Html.H<M>, title: string, body: string) =>
	VStack(h, { gap: "2", align: "center", justify: "center", className: "text-center" }).children(
		Eyebrow(h, { as: "p", variant: "label", tone: "subtle", className: "flex items-center gap-1.5" }, [
			h.span(title),
		]),
		h.p.class("max-w-sm text-sm text-muted-foreground").children(body),
	)

/** The history read failed: the thread is unknown, so it offers a retry instead of the empty state. */
const HISTORY_FAILURE: LoadFailure = {
	_tag: "@maple/web/chat/HistoryLoadFailed",
	type: "api_error",
	code: "chat_history_unavailable",
	title: "Couldn't load this conversation",
	message: "The conversation is saved. Try again to load it.",
	retryable: false,
	recovery: "retry",
}

const emptyStateOf = <M>(h: Html.H<M>, model: ChatModel, options: ChatViewOptions<M>): View.Content<M> => {
	if (model.historyError !== null)
		return ErrorState(h, {
			failure: HISTORY_FAILURE,
			onRetry: options.onChat(ChatMessage.ClickedRetryHistory()),
			// The 3xl column less its padding, centred in the empty thread like the other empty states.
			className: "h-auto w-full max-w-[46rem]",
		})
	if (!model.historyReady) return LoadingSkeleton(h)
	switch (model.readOnly) {
		case "resolved":
			return EmptyNotice(
				h,
				"Resolved",
				"This investigation was resolved before anything was recorded. Reopen it to pick the thread back up.",
			)
		case "transcript":
			return EmptyNotice(
				h,
				"Nothing recorded yet",
				"The agents' reasoning log appears here as the pass runs: every tool call and what it returned.",
			)
		case null:
			return options.emptyState()
	}
}

const transcriptHostOf = <M>(
	h: Html.H<M>,
	model: ChatModel,
	options: ChatViewOptions<M>,
): TranscriptHost<M> => {
	const jumpMessageId = findDiagnosisMessageId(model.messages)
	return {
		isOpen: (id) => model.openPanels.includes(id),
		onToggle: (id) => options.onChat(ChatMessage.ToggledPanel({ id })),
		hasClock: true,
		markdown: model.markdown,
		timeZone: options.timeZone,
		nowMs: options.nowMs,
		isLoading: isLoading(model),
		readOnly: model.readOnly,
		focusMessageId: options.focusMessageId ?? null,
		minimap: model.minimap,
		onMinimap: (event) => options.onChat(ChatMessage.ReportedMinimap({ event })),
		...Option.match(Option.fromUndefinedOr(options.fallback), {
			onNone: () => undefined,
			onSome: (fallback) => ({ fallback }),
		}),
		...Option.match(Option.fromUndefinedOr(jumpMessageId), {
			onNone: () => undefined,
			onSome: (jumpMessageId) => ({ jumpMessageId }),
		}),
		...cardsOf(h, model, options),
	}
}

const notices = <M>(
	h: Html.H<M>,
	model: ChatModel,
	options: ChatViewOptions<M>,
	canReply: boolean,
): ReadonlyArray<View.Content<M>> => {
	const goOn = canReply
		? { label: "Continue", onClick: options.onChat(ChatMessage.ClickedContinue()) }
		: undefined
	if (model.failedSend !== null)
		return [
			FailureNotice(h, {
				text: ["Message not sent: ", model.failedSend.error],
				action: canReply
					? {
							label: "Try again",
							onClick: options.onChat(
								ChatMessage.ClickedRetrySend({ text: model.failedSend.message }),
							),
						}
					: undefined,
				truncateTitle: `Message not sent: ${model.failedSend.error}`,
			}),
		]
	if (model.isCutShort)
		return [
			FailureNotice(h, {
				text: [
					canReply
						? "Stopped at the step limit. Continue, or ask something narrower."
						: "Stopped at the step limit.",
				],
				action: goOn,
				tone: "warn",
			}),
		]
	return model.error === null
		? []
		: [
				FailureNotice(h, {
					text: ["Response failed: ", model.error],
					action: goOn,
				}),
			]
}

/** The suggestions as one-line outline pills. */
const SuggestionPills = <M>(
	h: Html.H<M>,
	items: ReadonlyArray<string>,
	onChat: (message: ChatMessage) => M,
) =>
	HStack(h, { gap: "2", wrap: true, className: "mb-3" }).children(
		Arr.map(items, (suggestion) =>
			Button(
				h,
				{
					variant: "outline",
					size: "sm",
					shape: "pill",
					className: "max-w-[min(100%,24rem)] cursor-pointer px-3.5",
				},
				[Typography(h, { truncate: true, className: "min-w-0" }).children(suggestion)],
			)
				.attr("title", suggestion)
				.on("click", onChat(ChatMessage.ClickedSuggestion({ text: suggestion }))),
		),
	)

const FOOTER_COLUMN = "mx-auto w-full max-w-3xl shrink-0 px-4"

/** The thread with its composer below it (left out when read-only or the viewer cannot reply). */
export const ChatView = <M>(h: Html.H<M>, model: ChatModel, options: ChatViewOptions<M>) => {
	const loading = isLoading(model)
	const gate = options.aiCardGate
	const canReply = model.readOnly === null && options.canReply !== false
	return VStack(h, { className: "h-full min-h-0" }).children(
		Transcript(h, transcriptHostOf(h, model, options), model.messages, () =>
			emptyStateOf(h, model, options),
		),
		model.historyError !== null && (model.messages.length > 0 || options.fallback !== undefined)
			? h.div.class(FOOTER_COLUMN).children(
					FailureNotice(h, {
						text: [
							canReply && gate === undefined
								? "Couldn't load the latest messages. Refresh this conversation to reply."
								: "Couldn't load the latest messages.",
						],
						action: {
							label: "Refresh",
							onClick: options.onChat(ChatMessage.ClickedRetryHistory()),
						},
					}),
				)
			: null,
		!canReply
			? h.div.class(FOOTER_COLUMN).children(notices(h, model, options, false))
			: h.div.class(`${FOOTER_COLUMN} pb-[max(1rem,env(safe-area-inset-bottom))]`).children(
					gate === undefined &&
						model.historyReady &&
						model.messages.length === 0 &&
						options.suggestions !== undefined
						? SuggestionPills(h, options.suggestions, options.onChat)
						: null,
					// Their retry and continue would send a turn; the gate notice says why not.
					gate === undefined ? notices(h, model, options, true) : [],
					gate !== undefined
						? AiCardNotice(h, gate, { size: "sm" })
						: ChatComposer(h, {
								key: `composer-${options.textareaId}`,
								props: {
									textareaId: options.textareaId,
									placeholder: options.placeholder,
									status: model.status,
									canStop: loading,
									canSend: model.historyReady,
								},
								onEmit: {
									Submitted: ({ text }) =>
										options.onChat(ChatMessage.SubmittedComposer({ text })),
									Stopped: () => options.onChat(ChatMessage.ClickedStop()),
								},
							}),
				),
	)
}
