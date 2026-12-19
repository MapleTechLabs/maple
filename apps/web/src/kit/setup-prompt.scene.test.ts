// The empty state's setup prompt: the key it reads, what shows without one, and the compact copy
// (the agent prompt is its own component, as on the Connect panel).
import type { V2OnboardingAgentRun } from "@maple/domain/http/v2"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"

import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { labAgentRun } from "../lab/onboarding-agent-fixture"
import {
	AgentMessage,
	LoadAgentRun,
	ResolveArm,
	TrackAgentEvent,
} from "../pages/onboarding/quick-start/agent-messages"
import { AgentHandoff } from "../pages/onboarding/quick-start/AgentHandoff"

import { SETUP_PROMPT_HINT } from "./agent-handoff"
import { SetupPrompt } from "./SetupPrompt"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PUBLIC_KEY = "maple_pk_0123456789abcdef"

/** The compact prompt an empty state mounts, its first reads answered with `run` as the latest. */
const compactPrompt = (run: V2OnboardingAgentRun | null) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(AgentHandoff, {
			surface: "empty_state",
			publicKey: PUBLIC_KEY,
			showsProgress: true,
			isCompact: true,
		})
		s.expectHas(
			TrackAgentEvent.make({
				event: "onboarding_agent_prompt_shown",
				surface: "empty_state",
				hasHandoffCode: null,
			}),
		)
			.resolve(ResolveArm, AgentMessage.ResolvedArm({ arm: "handoff" }))
			.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
			.resolve(LoadAgentRun, AgentMessage.SucceededLoadRun({ run }))
		return s
	})

describe("setup prompt scene", () => {
	it("a role that may not read the key gets nothing: the setup link stands alone", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SetupPrompt, { orgId: "org_acme" })
					s.loaded("key", null).expect(Locator.text(SETUP_PROMPT_HINT)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a run left open from another page shows its progress", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* compactPrompt(labAgentRun("progress"))
					s.expect(Locator.text("Your agent is setting up Maple."))
						.toExist()
						.expect(Locator.text("Instrument app"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())
})
