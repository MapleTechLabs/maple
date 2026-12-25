/**
 * The coding-agent prompt (Effect UI), as `page/kit/agent-handoff-view`: the prompt with its hand-off
 * code masked, a Copy prompt that mints the code, and the agent's progress once a run exists. The
 * component owns its copy and the run it follows.
 */
import { Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import type { V2OnboardingAgentRun, V2OnboardingAgentStage } from "@maple/domain/http/v2"
import { CopyButtonView } from "@maple/views/kit/CopyButton"
import { VStack } from "@maple/views/kit/Stack"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, Schema, Stream } from "effect"
import { AgentSurface, handoffPrompt, SETUP_PROMPT_HINT } from "../../../kit/agent-handoff"
import { agentSetupPrompt, HANDOFF_LINE_LABEL } from "@maple/domain/agent-setup-prompt"
import { MASKED_HANDOFF_CODE } from "../../../kit/onboard-skill"
import { REPLAY_BLOCK_CLASS } from "../../../kit/replay-privacy"
import { agentRunPollTicks, connectPollTicks } from "../model/quick-start-connect"
import { ingestUrl } from "../../../platform/ingest-url"
import { AppRoute } from "../../../route/app-route"
import { hrefOf } from "../../../route/routers"
import { CodeBlock } from "../../../kit/CodeBlock"
import { type CheckState, LiveChecklist } from "../../../kit/LiveChecklist"
import {
	AgentMessage,
	AgentModel,
	initialAgent,
	isOlderRead,
	isRunOpen,
	LoadAgentRun,
	MintHandoff,
	ResolveArm,
	shouldReadRun,
	TrackAgentEvent,
	WaitCopyStatus,
	WritePrompt,
} from "./agent-messages"
import { PROMPT_TEXT_CLASS } from "../../../kit/OnboardingParts"

const STAGE_LABELS = {
	connect_agent: "Connect agent",
	analyze_project: "Analyze project",
	instrument_app: "Instrument app",
	send_verification: "Send verification trace",
	receive_verification: "Receive verification trace",
	prepare_production: "Prepare production",
} as const satisfies Record<V2OnboardingAgentStage["id"], string>

const STAGE_STATES = {
	pending: "pending",
	active: "active",
	waiting: "waiting",
	completed: "done",
	skipped: "skipped",
	failed: "failed",
} as const satisfies Record<V2OnboardingAgentStage["status"], CheckState>

const STATUS_LINES = {
	waiting_for_agent:
		"Waiting for your agent to sign in. If it can't run the Maple CLI, setup still works, but progress won't show here.",
	in_progress: "Your agent is setting up Maple.",
	completed: "Setup complete.",
	failed: "Your agent stopped before setup finished. Copy the prompt again to start over.",
	expired: "This run ran out of time before your agent finished. Copy the prompt again to start over.",
} as const satisfies Record<V2OnboardingAgentRun["status"], string>

/** An expired run with no report: no agent signed in, or one signed in and never reported. */
const UNCLAIMED_LINE =
	"Your agent never checked in, and this code has expired. Copy the prompt again for a new one."

const statusLine = (run: V2OnboardingAgentRun): string =>
	run.status === "expired" && Arr.every(run.stages, (stage) => stage.status === "pending")
		? UNCLAIMED_LINE
		: STATUS_LINES[run.status]

const CompletedSummary = <M>(h: Html.H<M>, run: V2OnboardingAgentRun) =>
	h.span.children(
		run.service_names.length === 0
			? STATUS_LINES.completed
			: `Setup complete for ${Arr.join(run.service_names, ", ")}.`,
		...(run.trace_id === null
			? []
			: [
					" ",
					TextLink(h, {
						href: hrefOf(AppRoute.Trace({ traceId: run.trace_id, search: {} })),
					}).children("Open the verification trace"),
				]),
	)

/** The run's stages, one row each, under a line on where the run stands. */
const AgentProgress = <M>(h: Html.H<M>, run: V2OnboardingAgentRun) =>
	LiveChecklist(h, {
		title: "Agent progress",
		summary: run.status === "completed" ? CompletedSummary(h, run) : statusLine(run),
		rows: Arr.map(run.stages, (stage) => ({
			state: STAGE_STATES[stage.status],
			title: STAGE_LABELS[stage.id],
			detail: stage.note,
		})),
	})

/** Why Copy prompt is off: a prompt without the key sends with a placeholder ingest drops. */
const MissingKeyNote = <M>(h: Html.H<M>) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
		"The prompt needs your ingest key, which has not loaded. Reload the page, or ask an admin for access to Ingestion settings.",
	)

export type AgentPromptOptions<M> = Readonly<{
	model: AgentModel
	surface: AgentSurface
	/** The org's public key, or "" while it is not loaded (Copy prompt waits for it). */
	publicKey: string
	isKeyPending: boolean
	toMessage: (message: AgentMessage) => M
	/** The connect step shows the run's stages; the Connect popover only copies. */
	showsProgress: boolean
	/** An empty state shows the button alone: the prompt's text stays off the page. */
	isCompact: boolean
}>

/** When the clipboard refused the write: the copied prompt, revealed on request, to copy by hand. */
const CopyFallback = <M>(h: Html.H<M>, options: AgentPromptOptions<M>) => {
	const { model } = options
	if (!model.isCopyFailed || model.copiedPrompt === null) return []
	return [
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"Your browser blocked the clipboard. ",
			TextLinkButton(h)
				.on("click", options.toMessage(AgentMessage.ClickedShowPrompt()))
				.children(model.isPromptShown ? "Hide prompt" : "Show prompt"),
		),
		...(model.isPromptShown
			? [
					Textarea(h, {
						id: `agent-prompt-${options.surface}`,
						className: REPLAY_BLOCK_CLASS,
						controlClassName: PROMPT_TEXT_CLASS,
					})
						.attrs({ readonly: "", rows: "5", "aria-label": "Setup prompt" })
						.value(model.copiedPrompt),
				]
			: []),
	]
}

/** The prompt block, its Copy prompt, the notes a copy leaves, and the run's progress. */
export const AgentPromptView = <M>(h: Html.H<M>, options: AgentPromptOptions<M>) => {
	const { model } = options
	const code = agentSetupPrompt(ingestUrl, options.publicKey)
	const copy = CopyButtonView(h, {
		status: model.copyStatus,
		// The accessible name is "Copy <label>": it follows the words on the button.
		label: options.isCompact ? "setup prompt" : "prompt",
		idleLabel: options.isCompact ? "Copy setup prompt" : "Copy prompt",
		copiedLabel: "Prompt copied",
		variant: "default",
		size: options.isCompact ? "sm" : "default",
		keepsFillInk: true,
		...(!options.isCompact && { className: "w-full" }),
	}).on("click", options.toMessage(AgentMessage.ClickedCopyPrompt()))
	return VStack(h, {
		gap: "2",
		...(options.isCompact && { align: "center", className: "w-full" }),
	}).children(
		// A `control` org's copy carries no code, so the page shows no code line either.
		...(options.isCompact
			? []
			: [
					CodeBlock(h, {
						code,
						isPlain: true,
						className: REPLAY_BLOCK_CLASS,
						...(model.arm !== "control" && {
							maskedLine: `${HANDOFF_LINE_LABEL} ${MASKED_HANDOFF_CODE}`,
						}),
					}),
				]),
		model.isMinting
			? copy.attr("aria-busy", "true").disabled(true)
			: options.publicKey === ""
				? copy.disabled(true)
				: copy,
		...(options.publicKey === "" && !options.isKeyPending ? [MissingKeyNote(h)] : []),
		...(model.isTrackingUnavailable
			? [
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"Copied without a handoff code, so progress tracking is unavailable. Your agent can still set up Maple.",
					),
				]
			: []),
		...CopyFallback(h, options),
		// An empty state says where the prompt goes until a run shows where it went.
		...(options.isCompact && model.run === null
			? [Typography(h, { size: "xs", tone: "muted", as: "p" }).children(SETUP_PROMPT_HINT)]
			: []),
		...(options.showsProgress && model.run !== null
			? [
					options.isCompact
						? h.div.class("w-full text-left").children(AgentProgress(h, model.run))
						: AgentProgress(h, model.run),
				]
			: []),
	)
}

export const AgentHandoffProps = Schema.Struct({
	surface: AgentSurface,
	publicKey: Schema.String,
	/** The key is still being read, so its absence is not a failure yet. */
	isKeyPending: Schema.optionalKey(Schema.Boolean),
	showsProgress: Schema.Boolean,
	isCompact: Schema.Boolean,
})

const AgentHandoffDef = Html.component({
	name: "AgentHandoff",
	props: AgentHandoffProps,
	model: AgentModel,
	message: AgentMessage,
})

type Impl = Parameters<typeof AgentHandoffDef.make>[0]
type Step = Parameters<Extract<Impl["update"], { readonly CompletedTrack: unknown }>["CompletedTrack"]>[0]

const track = ($: Step, event: "onboarding_agent_run_reported" | "onboarding_agent_run_completed") =>
	TrackAgentEvent.make({ event, surface: $.props.surface, hasHandoffCode: null })

/**
 * Puts `prompt` on the clipboard and tracks the copy: written here only when the click could not open
 * the write itself; otherwise the copy button shows how that write went.
 */
const copied = (
	$: Step,
	patch: Partial<AgentModel>,
	prompt: string,
	hasHandoffCode: boolean,
	clipboard: string,
) => {
	const generation = Num.increment($.model.generation)
	const tracked = TrackAgentEvent.make({
		event: "onboarding_agent_prompt_copied",
		surface: $.props.surface,
		hasHandoffCode,
	})
	const next = { ...patch, isMinting: false, copiedPrompt: prompt, generation }
	if (clipboard === "not_attempted")
		return $.evolve(next).run(WritePrompt.make({ text: prompt, generation }), tracked)
	return $.evolve({
		...next,
		copyStatus: clipboard === "written" ? "copied" : "error",
		isCopyFailed: clipboard !== "written" || $.model.isCopyFailed,
	}).run(WaitCopyStatus.make({ generation }), tracked)
}

/**
 * A read run replaces the shown one when it is the same run or a newer one; with none shown, only an
 * open run is picked up. The first report and completing are tracked once each.
 */
const loadedRun = ($: Step, run: V2OnboardingAgentRun | null) => {
	const previous = $.model.run
	if (run === null) return previous === null ? $.evolve({ isRunMissing: true }) : $.model
	if (previous === null) return isRunOpen(run) ? $.evolve({ run }) : $.evolve({ isRunMissing: true })
	if (run.created_at < previous.created_at) return $.model
	const isSameRun = run.created_at === previous.created_at
	if (isSameRun && isOlderRead(run, previous)) return $.model
	return $.evolve({ run }).run(
		...(isSameRun && previous.last_reported_at === null && run.last_reported_at !== null
			? [track($, "onboarding_agent_run_reported")]
			: []),
		...(isSameRun && previous.status !== "completed" && run.status === "completed"
			? [track($, "onboarding_agent_run_completed")]
			: []),
	)
}

/** The open run the poll follows (a newer run restarts it), or a poll for a run not seen yet. */
const pollKeyOf = (model: AgentModel): string | null =>
	model.run !== null
		? isRunOpen(model.run)
			? `run:${model.run.created_at}`
			: null
		: model.isRunMissing
			? null
			: "first-run"

/**
 * The agent tab's prompt and run. Mounting it is the prompt being shown: tracked, its arm read, and
 * the latest run read (one left open from an earlier visit shows).
 */
export const AgentHandoff = AgentHandoffDef.make({
	init: ($) =>
		$.set(initialAgent).run(
			ResolveArm.make(),
			TrackAgentEvent.make({
				event: "onboarding_agent_prompt_shown",
				surface: $.props.surface,
				hasHandoffCode: null,
			}),
			LoadAgentRun.make(),
		),
	update: {
		// Every copy mints a fresh code: a code is single use, and a new run replaces the old.
		ClickedCopyPrompt: ($) =>
			$.model.isMinting || $.props.publicKey === ""
				? $.model
				: $.evolve({ isMinting: true, isCopyFailed: false, isPromptShown: false }).run(
						MintHandoff.make({ publicKey: $.props.publicKey }),
					),
		SucceededMint: ($, { handoff, clipboard }) =>
			copied(
				$,
				{ run: handoff.run, isTrackingUnavailable: false },
				handoffPrompt($.props.publicKey, Option.some(handoff)),
				true,
				clipboard,
			),
		FailedMint: ($, { clipboard }) =>
			copied(
				$,
				{ isTrackingUnavailable: true },
				handoffPrompt($.props.publicKey, Option.none()),
				false,
				clipboard,
			),
		SkippedMint: ($, { clipboard }) =>
			copied($, { arm: "control" }, handoffPrompt($.props.publicKey, Option.none()), false, clipboard),
		ResolvedArm: ($, { arm }) => $.evolve({ arm }),
		SucceededWriteClipboard: ($, { generation }) =>
			generation === $.model.generation
				? $.evolve({ copyStatus: "copied" }).run(WaitCopyStatus.make({ generation }))
				: $.model,
		FailedWriteClipboard: ($, { generation }) =>
			generation === $.model.generation
				? $.evolve({ copyStatus: "error", isCopyFailed: true }).run(
						WaitCopyStatus.make({ generation }),
					)
				: $.model,
		CompletedWaitCopyStatus: ($, { generation }) =>
			generation === $.model.generation ? $.evolve({ copyStatus: "idle" }) : $.model,
		ClickedShowPrompt: ($) => $.evolve({ isPromptShown: !$.model.isPromptShown }),
		ElapsedPoll: ($) => (shouldReadRun($.model) ? $.run(LoadAgentRun.make()) : $.model),
		SucceededLoadRun: ($, { run }) => loadedRun($, run),
		FailedLoadRun: ($) => $.evolve({ isRunMissing: false }),
		CompletedTrack: ($) => $.model,
	},
	subscriptions: ($) => {
		const key = pollKeyOf($.model)
		return [
			// An open run is read from the copy that started it; with none yet, on the connect step's poll.
			key !== null &&
				Subscription.make("agent-run-poll", key, (polled) =>
					Stream.map(polled === "first-run" ? connectPollTicks() : agentRunPollTicks(), () =>
						AgentMessage.ElapsedPoll(),
					),
				),
		]
	},
	view: (h, model) =>
		AgentPromptView(h, {
			model,
			surface: h.props.surface,
			publicKey: h.props.publicKey,
			isKeyPending: h.props.isKeyPending ?? false,
			toMessage: (message) => message,
			showsProgress: h.props.showsProgress,
			isCompact: h.props.isCompact,
		}),
})

export const agentHandoffLayers = [
	ResolveArm.layer,
	MintHandoff.layer,
	LoadAgentRun.layer,
	TrackAgentEvent.layer,
] as const
