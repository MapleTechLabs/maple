// The steps' behaviour, ported from the Foldkit scene tests (`quick-start-region`, `-trail`, `-team`).
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"

import { DrawDitherField } from "@maple/views/kit/DitherField"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { DEFAULT_QUICK_START_STATE } from "../model/quick-start-state"
import { Navigate, RefreshCustomer } from "../../../app-requests"
import {
	ChooseRegion,
	FollowChosenRegion,
	QuickStartMessage,
	SaveQuickStartState,
	StartTrial,
	TrackStepCompleted,
	TrackStepViewed,
	WaitForTrial,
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
						.expectExact(
							TrackStepCompleted.make({ step: "region" }),
							FollowChosenRegion.make({ region: "eu" }),
						)
						.resolve(TrackStepCompleted, QuickStartMessage.Completed())
						.resolve(FollowChosenRegion, QuickStartMessage.Completed()),
				),
			),
		).resolves.toBeUndefined())
})

/** A new org past its region, with no plan yet. */
const PLANLESS = { ...PROPS, hasPlan: false, isPlanActive: false }

const settingUp = HtmlLocator.role("heading", { name: "Setting up Acme" })
const trialCards = HtmlLocator.role("heading", { name: "Start your 14-day free trial" })

describe("quick start trial", () => {
	it("a new org's trial starts without a click, then the customer is read again", () =>
		expect(
			scene(
				entered(PLANLESS, DEFAULT_QUICK_START_STATE, (s) =>
					s
						.expect(settingUp)
						.toExist()
						.expect(trialCards)
						.toBeAbsent()
						.subscription("trial:true", QuickStartMessage.RequestedTrial())
						.expectExact(StartTrial.make(), WaitForTrial.make({}))
						.resolve(StartTrial, QuickStartMessage.StartedTrial())
						.expectHas(
							RefreshCustomer.make({
								toast: {
									type: "success",
									title: "Your 14-day trial is on",
									description:
										"100 GB each of logs, traces and metrics. No credit card needed.",
								},
							}),
						)
						.resolve(RefreshCustomer, Component.noop)
						.resolve(WaitForTrial, QuickStartMessage.ElapsedTrialWait())
						// The plan never reached the customer read: the cards take over.
						.expect(trialCards)
						.toExist(),
				),
			),
		).resolves.toBeUndefined())

	it("the started trial reaching the customer read moves on to the stack, with no cards", () =>
		expect(
			scene(
				entered(PLANLESS, DEFAULT_QUICK_START_STATE, (s) =>
					s
						.subscription("trial:true", QuickStartMessage.RequestedTrial())
						.resolve(StartTrial, QuickStartMessage.StartedTrial())
						.resolve(RefreshCustomer, Component.noop)
						.props((current) => ({ ...current, hasPlan: true, isPlanActive: true }))
						.expectMount(DrawDitherField())
						.expect(HtmlLocator.role("heading", { name: "What are you running?" }))
						.toExist()
						.expect(settingUp)
						.toBeAbsent()
						.expect(trialCards)
						.toBeAbsent()
						// The wait running out later changes nothing.
						.resolve(WaitForTrial, QuickStartMessage.ElapsedTrialWait())
						.expect(trialCards)
						.toBeAbsent(),
				),
			),
		).resolves.toBeUndefined())

	it("a refused start leaves the choice to the cards, and only then counts as the plan step", () =>
		expect(
			scene(
				entered(PLANLESS, DEFAULT_QUICK_START_STATE, (s) =>
					s
						.subscription("trial:true", QuickStartMessage.RequestedTrial())
						.check((current) => expect(current.subscriptions()).toEqual(["trial:true"]))
						.resolve(StartTrial, QuickStartMessage.RefusedTrial())
						// It may have started with only its answer lost, so the customer is read again.
						.expectHas(RefreshCustomer.make({}))
						.resolve(RefreshCustomer, Component.noop)
						.resolve(WaitForTrial, QuickStartMessage.ElapsedTrialWait())
						.expect(trialCards)
						.toExist()
						.subscription('step-viewed:"plan"', QuickStartMessage.ViewedStep({ step: "plan" }))
						.expectExact(TrackStepViewed.make({ step: "plan" }))
						.resolve(TrackStepViewed, QuickStartMessage.Completed()),
				),
			),
		).resolves.toBeUndefined())

	it("a lapsed org, or one back from Stripe, is never put on a trial by itself", () =>
		expect(
			scene(
				Effect.all(
					Arr.map(
						[
							{ ...PLANLESS, offer: "Subscribe" as const },
							{ ...PLANLESS, isCheckoutReturn: true },
						],
						(props) =>
							entered(props, DEFAULT_QUICK_START_STATE, (s) =>
								s
									.expect(settingUp)
									.toBeAbsent()
									.check((current) =>
										expect(current.subscriptions()).toEqual(['step-viewed:"plan"']),
									),
							),
					),
					{ discard: true },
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
