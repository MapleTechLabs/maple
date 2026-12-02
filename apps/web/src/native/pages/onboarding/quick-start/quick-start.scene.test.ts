// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The steps' behaviour, ported from the Foldkit scene tests (`quick-start-region`, `-trail`, `-team`).
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { DrawDitherField } from "@maple/views/kit/DitherField"
import { describe, expect, it } from "vitest"
import {
	DEFAULT_QUICK_START_STATE,
	type QuickStartState,
} from "../../../../page/onboarding/quick-start-state"
import { Navigate } from "../../../app-requests"
import {
	ChooseRegion,
	FollowChosenRegion,
	QuickStartMessage,
	SaveQuickStartState,
	TrackStepCompleted,
} from "./messages"
import { atStep, entered, KEYS, PROPS, scene } from "./scene-fixtures"

describe("quick start region step", () => {
	it("an org without a region picks one first; Continue saves it and follows the answer", () =>
		expect(
			scene(
				entered({ ...PROPS, needsRegion: true, hasPlan: false }, DEFAULT_QUICK_START_STATE, (s) =>
					s
						.expect(HtmlLocator.role("heading", { name: "Where should your data live?" }))
						.toExist()
						.click(HtmlLocator.role("radio", { name: "European Union" }))
						.click(HtmlLocator.role("button", { name: /^Continue/ }))
						.expectExact(ChooseRegion.make({ region: "eu" }))
						.resolve(ChooseRegion, QuickStartMessage.SucceededChooseRegion({ region: "eu" }))
						.expectExact(FollowChosenRegion.make({ region: "eu" }))
						.resolve(FollowChosenRegion, QuickStartMessage.Completed()),
				),
			),
		).resolves.toBeUndefined())

	it("a refused save shows the API's message and frees the button", () =>
		expect(
			scene(
				entered({ ...PROPS, needsRegion: true, hasPlan: false }, DEFAULT_QUICK_START_STATE, (s) =>
					s
						.click(HtmlLocator.role("button", { name: /^Continue/ }))
						.expect(HtmlLocator.role("button", { name: /^Continue/ }))
						.toBeDisabled()
						.resolve(
							ChooseRegion,
							QuickStartMessage.FailedChooseRegion({ message: "Region is locked" }),
						)
						.expect(Locator.text("Region is locked"))
						.toExist()
						.expect(HtmlLocator.role("button", { name: /^Continue/ }))
						.toBeDisabled(false),
				),
			),
		).resolves.toBeUndefined())

	it("once the region is set the wizard moves on to the plan", () =>
		expect(
			scene(
				entered({ ...PROPS, hasPlan: false }, DEFAULT_QUICK_START_STATE, (s) =>
					s
						.expect(HtmlLocator.role("heading", { name: "Where should your data live?" }))
						.toBeAbsent()
						.expect(HtmlLocator.role("heading", { name: /free trial/ }))
						.toExist(),
				),
			),
		).resolves.toBeUndefined())
})

const atStack: QuickStartState = atStep("stack", { plan: true })

describe("quick start progress trail", () => {
	it("a done step's answer reopens it; steps not done yet and the held plan stay text", () =>
		expect(
			scene(
				entered(
					PROPS,
					{
						...atStep("live", { plan: true, stack: true, connect: true }),
						stack: { languages: ["nodejs", "python"], platforms: [] },
					},
					(s) =>
						s
							.loaded("keys", KEYS)
							.expect(HtmlLocator.role("button", { name: "Go to Team" }))
							.toBeAbsent()
							.expect(HtmlLocator.role("button", { name: /go to Plan/ }))
							.toBeAbsent()
							.click(HtmlLocator.role("button", { name: "2 picked, go to Stack" }))
							.resolve(SaveQuickStartState, QuickStartMessage.Completed())
							// The backdrop moves behind the preview the stack step has.
							.expectMount(DrawDitherField())
							.expect(HtmlLocator.role("heading", { name: "What are you running?" }))
							.toExist(),
				),
			),
		).resolves.toBeUndefined())

	it("Continue on the stack step tracks it and saves the step after", () =>
		expect(
			scene(
				entered(PROPS, atStack, (s) =>
					s
						.click(HtmlLocator.role("button", { name: /Skip for now/ }))
						.expectHas(TrackStepCompleted.make({ step: "stack" }))
						.resolve(TrackStepCompleted, QuickStartMessage.Completed())
						.resolve(SaveQuickStartState, QuickStartMessage.Completed())
						.loaded("keys", KEYS)
						.expect(HtmlLocator.role("heading", { name: "Connect your stack" }))
						.toExist(),
				),
			),
		).resolves.toBeUndefined())
})

const atTeam = atStep("team", { plan: true, stack: true, connect: true, live: true })

describe("team and tools step", () => {
	it("each tool opens its own setup page in a new tab", () =>
		expect(
			scene(
				entered(PROPS, atTeam, (s) =>
					s
						.expect(HtmlLocator.role("link", { name: "Connect: GitHub (opens a new tab)" }))
						.toHaveAttribute("target", "_blank")
						.expect(HtmlLocator.role("link", { name: "Add to Slack: Slack (opens a new tab)" }))
						.toHaveAttribute("href", "/integrations?integration=chat-slack")
						.expect(
							HtmlLocator.role("link", {
								name: "Set up: Maple in your editor (opens a new tab)",
							}),
						)
						.toHaveAttribute("href", "/mcp"),
				),
			),
		).resolves.toBeUndefined())

	it("it is the last step: its button leaves for the org", () =>
		expect(
			scene(
				entered({ ...PROPS, redirectUrl: "/services" }, atTeam, (s) =>
					s
						.click(HtmlLocator.role("button", { name: "Go to Acme" }))
						.expectHas(Navigate.make({ url: "/services", isReplace: true }))
						.resolve(TrackStepCompleted, QuickStartMessage.Completed())
						.resolve(SaveQuickStartState, QuickStartMessage.Completed())
						.resolve(Navigate, Component.noop),
				),
			),
		).resolves.toBeUndefined())
})
