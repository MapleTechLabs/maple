import { V2OnboardingAgentHandoff, V2OnboardingAgentRun } from "@maple/domain/http/v2"
import {
	ONBOARDING_HANDOFF_ROLLOUT_PERCENT,
	OnboardingHandoffArm,
	onboardingHandoffArm,
} from "@maple/domain/onboarding-agent-run"
import { Effect, Option, Schema } from "effect"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import * as CopyButton from "@maple/views/kit/copy-button.helpers"
import { ingestUrl } from "../platform/ingest-url"
import { apiPublicUrl } from "../platform/api-base-url"
import { isClerkAuthEnabled } from "../platform/auth-mode"
import { agentSetupPrompt } from "@maple/domain/agent-setup-prompt"

/**
 * The coding-agent prompt's handoff: Copy mints a single-use code into the prompt (a new run), and
 * the run's stages are read back while the connect step polls.
 */

export const AgentSurface = Schema.Literals([
	"connect_step",
	"connect_panel",
	"ingestion_settings",
	"overview_setup",
	"empty_state",
])

export type AgentSurface = typeof AgentSurface.Type

/** Where the copied prompt goes, under an empty state's Copy setup prompt. */
export const SETUP_PROMPT_HINT =
	"Paste it into Claude Code, Codex or Cursor. Your agent follows Maple's setup guide and checks that a real request arrives."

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

export const AgentEvent = Schema.Literals([
	"onboarding_agent_prompt_shown",
	"onboarding_agent_prompt_copied",
	"onboarding_agent_run_reported",
	"onboarding_agent_run_completed",
])
