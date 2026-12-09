// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The coding-agent prompt's hand-off, ported from the Foldkit scene test `quick-start-agent-prompt`.
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { labHandoff } from "../../../lab/onboarding-agent-fixture"
import { agentSetupPrompt } from "../../../kit/onboard-skill"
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
import { atStep, entered, KEYS, PROPS, scene } from "./scene-fixtures"

const PROMPT = agentSetupPrompt(ingestUrl, "maple_pk_test")
const HANDOFF = labHandoff()
const PROMPT_WITH_CODE = agentSetupPrompt(ingestUrl, "maple_pk_test", {
	code: HANDOFF.handoff_code,
	apiUrl: apiPublicUrl,
})

const copyButton = HtmlLocator.role("button", { name: "Copy prompt" })

/** The prompt shown on the connect step: tracked, its arm read (`arm`), no run yet. */
const shown = (arm: "handoff" | "control" = "handoff") =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(AgentHandoff, {
			surface: "connect_step",
			publicKey: "maple_pk_test",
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

	it("a failed mint copies the prompt without a code and says progress tracking is unavailable", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown()
					s.click(copyButton)
						.resolve(MintHandoff, AgentMessage.FailedMint({ clipboard: "not_attempted" }))
						.expectHas(WritePrompt.make({ text: PROMPT, generation: 1 }))
						.expectHas(copyTracked(false))
						.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
						.resolve(WritePrompt, AgentMessage.SucceededWriteClipboard({ generation: 1 }))
						.resolve(WaitCopyStatus, AgentMessage.CompletedWaitCopyStatus({ generation: 1 }))
						.expect(
							Locator.text(
								"Copied without a handoff code, so progress tracking is unavailable. Your agent can still set up Maple.",
							),
						)
						.toExist()
						.expect(Locator.text("Agent progress"))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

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

	it("a refused clipboard offers the prompt to copy by hand", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown()
					s.click(copyButton)
						.resolve(
							MintHandoff,
							AgentMessage.SucceededMint({ handoff: HANDOFF, clipboard: "not_attempted" }),
						)
						.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
						.resolve(WritePrompt, AgentMessage.FailedWriteClipboard({ generation: 1 }))
						.resolve(WaitCopyStatus, AgentMessage.CompletedWaitCopyStatus({ generation: 1 }))
						.expect(HtmlLocator.role("textbox", { name: "Setup prompt" }))
						.toBeAbsent()
						.click(HtmlLocator.role("button", { name: "Show prompt" }))
						.expect(HtmlLocator.role("textbox", { name: "Setup prompt" }))
						.toHaveValue(PROMPT_WITH_CODE)
				}),
			),
		).resolves.toBeUndefined())

	it("a copy the click already wrote (Safari's path) shows as copied with no second write", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown()
					s.click(copyButton)
						.resolve(
							MintHandoff,
							AgentMessage.SucceededMint({ handoff: HANDOFF, clipboard: "written" }),
						)
						.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
						.expect(copyButton)
						.toHaveAttribute("data-copy-status", "copied")
						.resolve(WaitCopyStatus, AgentMessage.CompletedWaitCopyStatus({ generation: 1 }))
				}),
			),
		).resolves.toBeUndefined())

	it("a write the browser refused in the click offers the prompt to copy by hand", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown()
					s.click(copyButton)
						.resolve(
							MintHandoff,
							AgentMessage.SucceededMint({ handoff: HANDOFF, clipboard: "refused" }),
						)
						.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
						.resolve(WaitCopyStatus, AgentMessage.CompletedWaitCopyStatus({ generation: 1 }))
						.click(HtmlLocator.role("button", { name: "Show prompt" }))
						.expect(HtmlLocator.role("textbox", { name: "Setup prompt" }))
						.toHaveValue(PROMPT_WITH_CODE)
				}),
			),
		).resolves.toBeUndefined())
})

describe("the connect step's keys and phone note", () => {
	it("a member, who reads only the public key, is told whom to ask", () =>
		expect(
			scene(
				entered(PROPS, atStep("connect", { plan: true, stack: true }), (s) =>
					s
						.loaded("keys", { ...KEYS, privateKey: null })
						.expect(
							Locator.text(
								"This is your org's public key. It works from servers too. For production servers, an engineer or admin can give you the private key from Settings, Ingestion.",
							),
						)
						.toExist()
						// The test trace sends with the public key, which works from servers too.
						.expect(HtmlLocator.role("button", { name: "Send test trace" }))
						.toBeDisabled(false),
				),
			),
		).resolves.toBeUndefined())

	// Shown at phone width only (CSS): the step is about code that lives on another machine. Its Copy
	// link is the kit's CopyButton (a child, tested with the kit), holding the page's own address.
	it("the phone note offers the quick start's own address to copy", () =>
		expect(
			scene(
				entered(PROPS, atStep("connect", { plan: true, stack: true }), (s) =>
					s
						.loaded("keys", KEYS)
						.expect(
							Locator.text(
								"Adding Maple to your app takes the computer your code is on. Copy the link and open it there.",
							),
						)
						.toExist(),
				),
			),
		).resolves.toBeUndefined())
})
