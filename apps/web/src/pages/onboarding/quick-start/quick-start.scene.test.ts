// The steps' behaviour, ported from the Foldkit scene tests (`quick-start-region`, `-trail`, `-team`).
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"

import { DrawDitherField } from "@maple/views/kit/DitherField"
import { describe, expect, it } from "vitest"
import { DEFAULT_QUICK_START_STATE } from "../model/quick-start-state"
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
})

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
})

const atTeam = atStep("team", { plan: true, stack: true, connect: true, live: true })

describe("team and tools step", () => {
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
