// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2OnboardingAgentRun } from "@maple/domain/http/v2"
import { Effect, Layer } from "effect"
import {
	AgentMessage,
	LoadAgentRun,
	MintHandoff,
	ResolveArm,
	TrackAgentEvent,
} from "../pages/onboarding/quick-start/agent-messages"
import { FetchSetupPromptKey, SetupPromptMessage } from "./SetupPrompt"

/** `SetupPrompt` over fake reads, for a page's fixture Layer: a sample key, and `run` as the agent's latest. */
export const setupPromptFixture = (run: V2OnboardingAgentRun | null = null) =>
	Layer.mergeAll(
		FetchSetupPromptKey.toLayer(() =>
			Effect.succeed(SetupPromptMessage.LoadedKey({ publicKey: "maple_pk_0123456789abcdef" })),
		),
		ResolveArm.toLayer(() => Effect.succeed(AgentMessage.ResolvedArm({ arm: "handoff" }))),
		MintHandoff.toLayer(() => Effect.never),
		LoadAgentRun.toLayer(() => Effect.succeed(AgentMessage.SucceededLoadRun({ run }))),
		TrackAgentEvent.toLayer(() => Effect.succeed(AgentMessage.CompletedTrack())),
	)
