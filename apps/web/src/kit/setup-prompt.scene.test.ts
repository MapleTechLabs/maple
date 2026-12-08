// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The empty state's setup prompt: the key it reads, what shows without one, and the compact copy
// (the agent prompt is its own component, as on the Connect panel).
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { labAgentRun, labHandoff } from "../lab/onboarding-agent-fixture"
import {
	AgentMessage,
	LoadAgentRun,
	MintHandoff,
	ResolveArm,
	TrackAgentEvent,
	WaitCopyStatus,
	WritePrompt,
} from "../pages/onboarding/quick-start/agent-messages"
import { AgentHandoff } from "../pages/onboarding/quick-start/AgentHandoff"
import { apiPublicUrl } from "../platform/api-base-url"
import { ingestUrl } from "../platform/ingest-url"
import { agentSetupPrompt } from "./onboard-skill"
import { SETUP_PROMPT_HINT } from "./agent-handoff"
import { FetchSetupPromptKey, SetupPrompt, SetupPromptMessage } from "./SetupPrompt"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PUBLIC_KEY = "maple_pk_0123456789abcdef"

/** The compact prompt an empty state mounts, its first reads answered with `run` as the latest. */
const compactPrompt = (run: Parameters<typeof AgentMessage.SucceededLoadRun>[0]["run"]) =>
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
	it("reads the public key, holding the hint's place until the prompt takes over", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SetupPrompt, {})
					s.expectHas(FetchSetupPromptKey.make())
						.expect(Locator.text(SETUP_PROMPT_HINT))
						.toExist()
						.resolve(FetchSetupPromptKey, SetupPromptMessage.LoadedKey({ publicKey: PUBLIC_KEY }))
						// The prompt (its own component) draws the hint from here on.
						.expect(Locator.text(SETUP_PROMPT_HINT))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("without a key it draws nothing: the setup link stands alone", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SetupPrompt, {})
					s.resolve(FetchSetupPromptKey, SetupPromptMessage.LoadedKey({ publicKey: null }))
						.expect(Locator.text(SETUP_PROMPT_HINT))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the compact prompt keeps its text off the page and copies it with a handoff code", () => {
		const handoff = labHandoff()
		const prompt = agentSetupPrompt(ingestUrl, PUBLIC_KEY, {
			code: handoff.handoff_code,
			apiUrl: apiPublicUrl,
		})
		return expect(
			scene(
				Effect.gen(function* () {
					const s = yield* compactPrompt(null)
					s.expect(Locator.text("Handoff code (single use, 1 hour): ••••••••••"))
						.toBeAbsent()
						.expect(Locator.text(SETUP_PROMPT_HINT))
						.toExist()
						.expect(HtmlLocator.role("region", { name: "Agent progress" }))
						.toBeAbsent()
						.click(HtmlLocator.role("button", { name: "Copy setup prompt" }))
						.expectExact(MintHandoff.make({ publicKey: PUBLIC_KEY }))
						.resolve(
							MintHandoff,
							AgentMessage.SucceededMint({ handoff, clipboard: "not_attempted" }),
						)
						.expectHas(WritePrompt.make({ text: prompt, generation: 1 }))
						.expectHas(
							TrackAgentEvent.make({
								event: "onboarding_agent_prompt_copied",
								surface: "empty_state",
								hasHandoffCode: true,
							}),
						)
						.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
						.resolve(WritePrompt, AgentMessage.SucceededWriteClipboard({ generation: 1 }))
						.resolve(WaitCopyStatus, AgentMessage.CompletedWaitCopyStatus({ generation: 1 }))
						// The copy started a run: its stages take the hint's place.
						.expect(HtmlLocator.role("region", { name: "Agent progress" }))
						.toExist()
						.expect(Locator.text(SETUP_PROMPT_HINT))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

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
