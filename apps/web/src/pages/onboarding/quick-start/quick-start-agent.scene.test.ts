// The coding-agent prompt's hand-off, ported from the Foldkit scene test `quick-start-agent-prompt`.
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { labHandoff } from "../../../lab/onboarding-agent-fixture"
import { agentSetupPrompt } from "@maple/domain/agent-setup-prompt"
import { apiPublicUrl } from "../../../platform/api-base-url"
import { ingestUrl } from "../../../platform/ingest-url"
import {
	AgentMessage,
	LoadAgentRun,
	MintHandoff,
	ResolveArm,
	TrackAgentEvent,
	WaitCopyStatus,
	WritePrompt,
} from "./agent-messages"
import { AgentHandoff } from "./AgentHandoff"
import { scene } from "./scene-fixtures"

const PROMPT = agentSetupPrompt(ingestUrl, "maple_pk_test")
const HANDOFF = labHandoff()
const PROMPT_WITH_CODE = agentSetupPrompt(ingestUrl, "maple_pk_test", {
	code: HANDOFF.handoff_code,
	apiUrl: apiPublicUrl,
})

const copyButton = HtmlLocator.role("button", { name: "Copy prompt" })

/** The prompt shown on the connect step: tracked, its arm read (`arm`), no run yet. */
const shown = (
	arm: "handoff" | "control" = "handoff",
	key: { publicKey: string; isKeyPending?: boolean } = { publicKey: "maple_pk_test" },
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(AgentHandoff, {
			surface: "connect_step",
			...key,
			showsProgress: true,
			isCompact: false,
		})
		s.expectHas(
			TrackAgentEvent.make({
				event: "onboarding_agent_prompt_shown",
				surface: "connect_step",
				hasHandoffCode: null,
			}),
		)
			.resolve(ResolveArm, AgentMessage.ResolvedArm({ arm }))
			.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
			.resolve(LoadAgentRun, AgentMessage.SucceededLoadRun({ run: null }))
		return s
	})

/** Every copy is tracked with whether it carried a hand-off code. */
const copyTracked = (hasHandoffCode: boolean) =>
	TrackAgentEvent.make({ event: "onboarding_agent_prompt_copied", surface: "connect_step", hasHandoffCode })

describe("use my coding agent", () => {
	it("the prompt shows the hand-off line masked until Copy prompt asks for a code", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown()
					s.expect(Locator.text("Handoff code (single use, 1 hour): ••••••••••"))
						.toExist()
						.expect(Locator.text(PROMPT_WITH_CODE))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("asks for a reload only once the key failed to load, not while it is on its way", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const note = Locator.text("which has not loaded", { exact: false })
					const pending = yield* shown("handoff", { publicKey: "", isKeyPending: true })
					pending.expect(note).toBeAbsent().expect(copyButton).toBeDisabled()
					const failed = yield* shown("handoff", { publicKey: "", isKeyPending: false })
					failed.expect(note).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("Copy prompt mints a hand-off, then copies the prompt with its code and never the private key", () => {
		expect(PROMPT_WITH_CODE).toContain("Handoff code (single use, 1 hour): maple_ho_")
		expect(PROMPT_WITH_CODE).not.toContain("maple_sk_")
		return expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown()
					s.click(copyButton)
						.expectExact(MintHandoff.make({ publicKey: "maple_pk_test" }))
						.resolve(
							MintHandoff,
							AgentMessage.SucceededMint({ handoff: HANDOFF, clipboard: "not_attempted" }),
						)
						.expectHas(WritePrompt.make({ text: PROMPT_WITH_CODE, generation: 1 }))
						.expectHas(copyTracked(true))
						.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
						.resolve(WritePrompt, AgentMessage.SucceededWriteClipboard({ generation: 1 }))
						.expect(copyButton)
						.toHaveAttribute("data-copy-status", "copied")
						// The copy started a run: its progress shows under the prompt.
						.expect(Locator.text("Agent progress"))
						.toExist()
						// The page keeps the code masked; it lives only on the clipboard.
						.expect(Locator.text(HANDOFF.handoff_code))
						.toBeAbsent()
						.resolve(WaitCopyStatus, AgentMessage.CompletedWaitCopyStatus({ generation: 1 }))
						.expect(copyButton)
						.toHaveAttribute("data-copy-status", "idle")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org in the control arm copies the prompt without a code, with no masked line or note", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown("control")
					s.expect(Locator.text("Handoff code (single use, 1 hour): ••••••••••"))
						.toBeAbsent()
						.click(copyButton)
						.resolve(MintHandoff, AgentMessage.SkippedMint({ clipboard: "not_attempted" }))
						.expectHas(WritePrompt.make({ text: PROMPT, generation: 1 }))
						.expectHas(copyTracked(false))
						.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
						.resolve(WritePrompt, AgentMessage.SucceededWriteClipboard({ generation: 1 }))
						.resolve(WaitCopyStatus, AgentMessage.CompletedWaitCopyStatus({ generation: 1 }))
						.expect(Locator.text("Agent progress"))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
