// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The coding-agent prompt's hand-off (Effect UI), as `page/kit/agent-handoff`: Copy mints a single-use
 * code into the prompt (a new run), and the run's stages are read back on a poll while it is open.
 */
import { Command, UiSchema } from "@effect/ui"
import { V2OnboardingAgentHandoff, V2OnboardingAgentRun } from "@maple/domain/http/v2"
import { OnboardingHandoffArm } from "@maple/domain/onboarding-agent-run"
import { openPendingClipboardWrite, writeClipboard } from "@maple/ui/lib/clipboard"
import { afterCopyStatusHold, CopyStatus } from "@maple/views/ui/copy-button.helpers"
import { Effect, Option, Schema } from "effect"
import { trackProduct } from "../../../../data/analytics"
import {
	AgentEvent,
	AgentSurface,
	ClipboardOutcome,
	handoffPrompt,
	readArm,
} from "../../../../page/kit/agent-handoff"
import { MapleApiV2Client } from "../../../../platform/api-clients"

type Outcome = typeof ClipboardOutcome.Type

export const AgentModel = Schema.Struct({
	/** The copy button's status, and the copy it belongs to. */
	copyStatus: CopyStatus,
	generation: Schema.Finite,
	/** A copy is minting its code: the clipboard is written once the code is back. */
	isMinting: Schema.Boolean,
	/** The prompt the last copy wrote, kept for "Show prompt" when the clipboard refused it. */
	copiedPrompt: Schema.NullOr(Schema.String),
	isCopyFailed: Schema.Boolean,
	isPromptShown: Schema.Boolean,
	/** The mint failed (an API key session, the store down): the prompt went out without a code. */
	isTrackingUnavailable: Schema.Boolean,
	run: Schema.NullOr(V2OnboardingAgentRun),
	/** The last read found no open run: reads pause until a copy starts one. */
	isRunMissing: Schema.Boolean,
	/** The org's arm of the hand-off experiment, once read; `control` copies the prompt without a code. */
	arm: Schema.NullOr(OnboardingHandoffArm),
})
export type AgentModel = typeof AgentModel.Type

export const initialAgent: AgentModel = {
	copyStatus: "idle",
	generation: 0,
	isMinting: false,
	copiedPrompt: null,
	isCopyFailed: false,
	isPromptShown: false,
	isTrackingUnavailable: false,
	run: null,
	isRunMissing: false,
	arm: null,
}

export const AgentMessage = UiSchema.TaggedEnum({
	ClickedCopyPrompt: {},
	SucceededMint: { handoff: V2OnboardingAgentHandoff, clipboard: ClipboardOutcome },
	FailedMint: { clipboard: ClipboardOutcome },
	/** A `control` org's copy: the prompt went out without a code, by design. */
	SkippedMint: { clipboard: ClipboardOutcome },
	ResolvedArm: { arm: OnboardingHandoffArm },
	SucceededWriteClipboard: { generation: Schema.Finite },
	FailedWriteClipboard: { generation: Schema.Finite },
	CompletedWaitCopyStatus: { generation: Schema.Finite },
	ClickedShowPrompt: {},
	ElapsedPoll: {},
	/** `null`: the person has no run yet. */
	SucceededLoadRun: { run: Schema.NullOr(V2OnboardingAgentRun) },
	FailedLoadRun: {},
	CompletedTrack: {},
})
export type AgentMessage = typeof AgentMessage.Type

export class ResolveArm extends Command.Service<ResolveArm>()("onboarding/ResolveHandoffArm", {
	success: AgentMessage,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.map(readArm, (arm) => AgentMessage.ResolvedArm({ arm })),
	)
}

/**
 * `POST /v2/onboarding/agent_run` (never for a `control` org), then the prompt with its code on the
 * clipboard. The clipboard write opens first, synchronously in the click's task, because Safari
 * refuses one that starts after the request; the prompt fills it once the code is back.
 */
export class MintHandoff extends Command.Service<MintHandoff>()("onboarding/MintHandoff", {
	args: { publicKey: Schema.String },
	success: AgentMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ publicKey }) =>
				Effect.gen(function* () {
					const pending = yield* Effect.sync(openPendingClipboardWrite)
					const arm = yield* readArm
					const minted =
						arm === "control"
							? Option.none<V2OnboardingAgentHandoff>()
							: yield* Effect.option(client.onboardingAgentRun.start())
					yield* Effect.sync(() => pending.fill(handoffPrompt(publicKey, minted)))
					const clipboard = yield* Option.match(pending.written, {
						onNone: () => Effect.succeed<Outcome>("not_attempted"),
						onSome: (written) =>
							Effect.map(
								Effect.promise(() => written),
								(ok): Outcome => (ok ? "written" : "refused"),
							),
					})
					if (arm === "control") return AgentMessage.SkippedMint({ clipboard })
					return Option.match(minted, {
						onNone: () => AgentMessage.FailedMint({ clipboard }),
						onSome: (handoff) => AgentMessage.SucceededMint({ handoff, clipboard }),
					})
				})
		}),
	)
}

/** `GET /v2/onboarding/agent_run/latest`: the caller's latest run, `null` (a 200) before there is one. */
export class LoadAgentRun extends Command.Service<LoadAgentRun>()("onboarding/LoadAgentRun", {
	success: AgentMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () =>
				client.onboardingAgentRun.latest().pipe(
					Effect.map((lookup) => AgentMessage.SucceededLoadRun({ run: lookup.run })),
					Effect.orElseSucceed(() => AgentMessage.FailedLoadRun()),
				),
		),
	)
}

export class TrackAgentEvent extends Command.Service<TrackAgentEvent>()("onboarding/TrackAgentEvent", {
	args: { event: AgentEvent, surface: AgentSurface, hasHandoffCode: Schema.NullOr(Schema.Boolean) },
	success: AgentMessage,
}) {
	static readonly layer = this.toLayer(({ event, surface, hasHandoffCode }) =>
		Effect.flatMap(readArm, (arm) =>
			trackProduct(
				event,
				hasHandoffCode === null
					? { surface, arm }
					: { surface, arm, has_handoff_code: hasHandoffCode },
			),
		).pipe(Effect.as(AgentMessage.CompletedTrack())),
	)
}

/** Writes the prompt when the click could not open the write itself (no `ClipboardItem`). */
export const WritePrompt = Command.make(
	"onboarding/WriteAgentPrompt",
	{ args: { text: Schema.String, generation: Schema.Finite } },
	({ text, generation }) =>
		Effect.map(writeClipboard(text), (ok) =>
			ok
				? AgentMessage.SucceededWriteClipboard({ generation })
				: AgentMessage.FailedWriteClipboard({ generation }),
		),
)

/** Holds a finished copy's status for 2s. */
export const WaitCopyStatus = Command.make(
	"onboarding/WaitAgentCopyStatus",
	{ args: { generation: Schema.Finite } },
	({ generation }) => afterCopyStatusHold(AgentMessage.CompletedWaitCopyStatus({ generation })),
)

/** The run still takes reports: the page keeps reading it. */
export const isRunOpen = (run: V2OnboardingAgentRun): boolean =>
	run.status === "waiting_for_agent" || run.status === "in_progress"

/**
 * Whether a poll reads the run: an open one, or none known yet until a read says there is none (a
 * failed read retries; "no run yet" waits for a copy, so the page does not read every 5 seconds).
 */
export const shouldReadRun = (model: AgentModel): boolean =>
	model.run === null ? !model.isRunMissing : isRunOpen(model.run)

/** A read of the shown run from before its latest report, or from before it closed. */
export const isOlderRead = (run: V2OnboardingAgentRun, shown: V2OnboardingAgentRun): boolean =>
	(shown.last_reported_at !== null &&
		(run.last_reported_at === null || run.last_reported_at < shown.last_reported_at)) ||
	(!isRunOpen(shown) && isRunOpen(run))
