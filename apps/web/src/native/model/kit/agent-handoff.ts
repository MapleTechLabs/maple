import { V2OnboardingAgentHandoff, V2OnboardingAgentRun } from "@maple/domain/http/v2"
import {
	ONBOARDING_HANDOFF_ROLLOUT_PERCENT,
	OnboardingHandoffArm,
	onboardingHandoffArm,
} from "@maple/domain/onboarding-agent-run"
import { Effect, Option, Schema } from "effect"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import * as CopyButton from "@maple/views/ui/copy-button.helpers"
import { openPendingClipboardWrite } from "@maple/ui/lib/clipboard"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { ingestUrl } from "../../../platform/ingest-url"
import { apiPublicUrl } from "../../../platform/api-base-url"
import { isClerkAuthEnabled } from "../../../platform/auth-mode"
import { agentSetupPrompt } from "./onboard-skill"

/**
 * The coding-agent prompt's handoff: Copy mints a single-use code into the prompt (a new run), and
 * the run's stages are read back while the connect step polls.
 */

export const AgentSurface = Schema.Literals(["connect_step", "connect_panel"])

export type AgentSurface = typeof AgentSurface.Type

/**
 * How the copy that started with the click went: `written` or `refused` when the browser took the
 * write in the gesture (a `ClipboardItem` holding the pending prompt), `not_attempted` where it has
 * no `ClipboardItem`, so the prompt is written once it exists.
 */
export const ClipboardOutcome = Schema.Literals(["written", "refused", "not_attempted"])

export type ClipboardOutcome = typeof ClipboardOutcome.Type

export const Message = defineMessageUnion({
	ClickedCopyPrompt: { publicKey: Schema.String },
	SucceededMint: {
		publicKey: Schema.String,
		handoff: V2OnboardingAgentHandoff,
		clipboard: ClipboardOutcome,
	},
	FailedMint: { publicKey: Schema.String, clipboard: ClipboardOutcome },
	/** A `control` org's copy: the prompt went out without a code, by design. */
	SkippedMint: { publicKey: Schema.String, clipboard: ClipboardOutcome },
	ResolvedArm: { arm: OnboardingHandoffArm },
	GotCopyMessage: { message: CopyButton.Message },
	ClickedShowPrompt: {},
	/** `null`: the person has no run yet. */
	SucceededLoadRun: { run: Schema.NullOr(V2OnboardingAgentRun) },
	FailedLoadRun: {},
	CompletedTrack: {},
})

export type Message = typeof Message.Type

/** The prompt a copy puts on the clipboard: the one builder, so the copy and "Show prompt" agree. */
export const handoffPrompt = (publicKey: string, handoff: Option.Option<V2OnboardingAgentHandoff>): string =>
	Option.match(handoff, {
		onNone: () => agentSetupPrompt(ingestUrl, publicKey),
		onSome: (minted) =>
			agentSetupPrompt(ingestUrl, publicKey, { code: minted.handoff_code, apiUrl: apiPublicUrl }),
	})

/**
 * The org's arm, read on every call (the page outlives an org switch). An org Clerk has not loaded yet
 * is `control`, so it never lands in the other arm; self-hosted follows the rollout as a whole.
 */
export const readArm: Effect.Effect<OnboardingHandoffArm> = Effect.sync(() => {
	if (!isClerkAuthEnabled) return ONBOARDING_HANDOFF_ROLLOUT_PERCENT > 0 ? "handoff" : "control"
	const orgId = window.Clerk?.organization?.id
	return orgId === undefined ? "control" : onboardingHandoffArm(orgId)
})

/**
 * `POST /v2/onboarding/agent_run` (never for a `control` org), then the prompt with its code on the
 * clipboard. The clipboard write opens first, synchronously in the click's task, because Safari
 * refuses one that starts after the request; the prompt fills it once the code is back.
 */
export const mintHandoff = (publicKey: string, armOf: Effect.Effect<OnboardingHandoffArm>) =>
	Effect.gen(function* () {
		const pending = yield* Effect.sync(openPendingClipboardWrite)
		const arm = yield* armOf
		const client = yield* MapleApiV2Client
		const minted =
			arm === "control"
				? Option.none<V2OnboardingAgentHandoff>()
				: yield* Effect.option(client.onboardingAgentRun.start())
		yield* Effect.sync(() => pending.fill(handoffPrompt(publicKey, minted)))
		const clipboard = yield* Option.match(pending.written, {
			onNone: () => Effect.succeed<ClipboardOutcome>("not_attempted"),
			onSome: (written) =>
				Effect.map(
					Effect.promise(() => written),
					(ok): ClipboardOutcome => (ok ? "written" : "refused"),
				),
		})
		if (arm === "control") return Message.SkippedMint({ publicKey, clipboard })
		return Option.match(minted, {
			onNone: () => Message.FailedMint({ publicKey, clipboard }),
			onSome: (handoff) => Message.SucceededMint({ publicKey, handoff, clipboard }),
		})
	})

/** `GET /v2/onboarding/agent_run/latest`: the caller's latest run, `null` (a 200) before there is one. */
export const loadAgentRun = Effect.gen(function* () {
	const client = yield* MapleApiV2Client
	return yield* client.onboardingAgentRun.latest()
}).pipe(
	Effect.map((lookup) => Message.SucceededLoadRun({ run: lookup.run })),
	Effect.orElseSucceed(() => Message.FailedLoadRun()),
)

export const AgentEvent = Schema.Literals([
	"onboarding_agent_prompt_shown",
	"onboarding_agent_prompt_copied",
	"onboarding_agent_run_reported",
	"onboarding_agent_run_completed",
])
