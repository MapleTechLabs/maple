// The connect step's test trace and the live screen, ported from the Foldkit scene tests
// (`quick-start-test-trace`, `quick-start-live`).
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { CopyButton, CopyButtonEvents } from "@maple/views/kit/CopyButton"
import { Tabs, TabsEvents } from "@maple/views/kit/Tabs"

import type { SignalPresence } from "@maple/views/data/signal-presence"

import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Record as Rec, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { QuickStartState } from "../model/quick-start-state"
import { Navigate, RefreshCustomer, ShowToast } from "../../../app-requests"
import { OpenCheckout, TrackCheckout } from "../pricing/messages"
import {
	LoadConnected,
	LoadConnectPresence,
	LoadLiveFindings,
	QuickStartMessage,
	RefreshSetupKeys,
	SaveQuickStartState,
	SendSetupEmail,
	SendTestTrace,
	StartCardCheckout,
	TrackConnectEvent,
} from "./messages"
import { atStep, entered, KEYS, PROPS, scene, type Steps } from "./scene-fixtures"

const atConnect: QuickStartState = {
	...atStep("connect", { plan: true, stack: true }),
	stack: { languages: ["nodejs"], platforms: [] },
}

const atTeamStep = atStep("team", { plan: true, stack: true, connect: true, live: true })

it("an ingest key that failed to load reads again on Try again", () =>
	expect(
		scene(
			entered(PROPS, atConnect, (s) =>
				s
					.loaded("keys", {
						_tag: "Failed",
						failure: toLoadFailure(new globalThis.Error("network")),
					})
					.expect(Locator.text("Couldn't read your ingest key"))
					.toExist()
					.click(HtmlLocator.role("button", { name: "Try again" }))
					.resolve(RefreshSetupKeys, Component.noop)
					.loaded("keys", KEYS)
					.expect(Locator.text("Couldn't read your ingest key"))
					.toBeAbsent(),
			),
		),
	).resolves.toBeUndefined())

describe("send test trace", () => {
	it("sends one span with the org's key, then says where it will show up", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					s
						.loaded("keys", KEYS)
						.click(HtmlLocator.role("button", { name: "Send test trace" }))
						.expectHas(SendTestTrace.make({ apiKey: "maple_sk_test" }))
						.resolve(SendTestTrace, QuickStartMessage.SucceededSendTestTrace())
						.expectHas(TrackConnectEvent.make({ event: "onboarding_test_trace_sent", props: {} }))
						.resolve(TrackConnectEvent, QuickStartMessage.Completed())
						.expect(
							Locator.text(
								"Sent as maple-test. It takes a few minutes to show in Traces. Continue opens once your own app sends data.",
							),
						)
						.toExist()
						.expect(HtmlLocator.role("button", { name: "Send another" }))
						.toExist(),
				),
			),
		).resolves.toBeUndefined())
})

const PRESENT: SignalPresence = { status: "present", lastSeenMs: 1 }

const CONTINUE = HtmlLocator.role("button", { name: /^Continue/ })
const LATER = HtmlLocator.role("button", { name: "I'll do this later" })

/** The connect step after one presence read, for a stack with no provider picked. */
const connectPolled = (s: Steps, presences: Readonly<Record<string, SignalPresence>>) =>
	s
		.loaded("keys", KEYS)
		.subscription('connect-poll:""', QuickStartMessage.ElapsedConnectPoll())
		.resolve(LoadConnectPresence, QuickStartMessage.LoadedPresence({ result: Result.succeed(presences) }))

describe("connect step holds until data arrives", () => {
	/** Traces arriving, and the services behind them read as `ownServiceCount` of the org's own. */
	const tracing = (s: Steps, ownServiceCount: number) =>
		connectPolled(s, { traces: PRESENT })
			.expectHas(LoadLiveFindings.make({ timeZone: "UTC" }))
			.resolve(
				LoadLiveFindings,
				QuickStartMessage.LoadedLiveFindings({
					result: Result.succeed({
						serviceCount: 1,
						ownServiceCount,
						slowest: null,
						mostErrors: null,
					}),
				}),
			)

	it("traces from onboarding's test trace alone do not open Continue", async () => {
		await expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					tracing(s, 0).expect(CONTINUE).toBeDisabled().expect(LATER).toExist(),
				),
			),
		).resolves.toBeUndefined()

		// traces from a service of the org's own open Continue
		await expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					tracing(s, 1).expect(CONTINUE).toBeDisabled(false).expect(LATER).toBeAbsent(),
				),
			),
		).resolves.toBeUndefined()
	})

	it("a failed check does not say it is waiting for data", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					s
						.loaded("keys", KEYS)
						.subscription('connect-poll:""', QuickStartMessage.ElapsedConnectPoll())
						.resolve(
							LoadConnectPresence,
							QuickStartMessage.LoadedPresence({
								result: Result.fail(toLoadFailure(new globalThis.Error("network"))),
							}),
						)
						.expect(Locator.text("Couldn't check for your data"))
						.toExist()
						.expect(Locator.text("Couldn't check, trying again"))
						.toExist()
						.expect(Locator.text("Waiting for your first data"))
						.toBeAbsent(),
				),
			),
		).resolves.toBeUndefined())

	it("with only the test trace arriving the services are read again every sixth poll, not every poll", () => {
		const poll = (s: Steps) =>
			s
				.subscription('connect-poll:""', QuickStartMessage.ElapsedConnectPoll())
				.resolve(
					LoadConnectPresence,
					QuickStartMessage.LoadedPresence({ result: Result.succeed({ traces: PRESENT }) }),
				)
		return expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					// Poll 1 read them and found none of the org's own; polls 2 to 5 leave the warehouse alone.
					poll(
						poll(
							poll(poll(poll(tracing(s, 0)).expectNone()).expectNone()).expectNone(),
						).expectNone(),
					)
						.expectHas(LoadLiveFindings.make({ timeZone: "UTC" }))
						.resolve(
							LoadLiveFindings,
							QuickStartMessage.LoadedLiveFindings({
								result: Result.succeed({
									serviceCount: 2,
									ownServiceCount: 1,
									slowest: null,
									mostErrors: null,
								}),
							}),
						)
						.expect(CONTINUE)
						.toBeDisabled(false),
				),
			),
		).resolves.toBeUndefined()
	})

	it("a deferral says whether the test trace was tried", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					connectPolled(s, {})
						.click(HtmlLocator.role("button", { name: "Send test trace" }))
						.resolve(SendTestTrace, QuickStartMessage.SucceededSendTestTrace())
						.resolve(TrackConnectEvent, QuickStartMessage.Completed())
						.click(LATER)
						.expectHas(
							TrackConnectEvent.make({
								event: "onboarding_step_deferred",
								props: { step: "connect", sent_test_trace: true, setup_tab: "agent" },
							}),
						)
						.resolve(TrackConnectEvent, QuickStartMessage.Completed())
						.resolve(SaveQuickStartState, QuickStartMessage.Completed()),
				),
			),
		).resolves.toBeUndefined())
})

const track = (
	event: "onboarding_setup_tab_picked" | "onboarding_snippet_copied",
	props: Record<string, string>,
) => TrackConnectEvent.make({ event, props })

describe("setting up by hand", () => {
	it("stays folded under the agent prompt; opening it and copying from it are tracked", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					s
						.loaded("keys", KEYS)
						.expect(HtmlLocator.role("tab", { name: "Install" }))
						.toBeAbsent()
						.click(HtmlLocator.role("button", { name: "Add it by hand instead" }))
						.expectExact(track("onboarding_setup_tab_picked", { tab: "install" }))
						.resolve(TrackConnectEvent, QuickStartMessage.Completed())
						.expect(HtmlLocator.role("tab", { name: "Install" }))
						.toExist()
						.childEmit(CopyButton, "install:npm", CopyButtonEvents.Copied())
						.expectExact(track("onboarding_snippet_copied", { snippet: "install" }))
						.resolve(TrackConnectEvent, QuickStartMessage.Completed())
						// Folding is not a pick, and the picked tab is still there when it opens again.
						.childEmit(Tabs, "setup-tabs", TabsEvents.Selected({ value: "instrument" }))
						.expectExact(track("onboarding_setup_tab_picked", { tab: "instrument" }))
						.resolve(TrackConnectEvent, QuickStartMessage.Completed())
						.click(HtmlLocator.role("button", { name: "Add it by hand instead" }))
						.expectExact()
						.click(HtmlLocator.role("button", { name: "Add it by hand instead" }))
						.expectExact(track("onboarding_setup_tab_picked", { tab: "instrument" }))
						.resolve(TrackConnectEvent, QuickStartMessage.Completed())
						.expect(HtmlLocator.role("tab", { name: "Instrument" }))
						.toHaveAttribute("aria-selected", "true"),
				),
			),
		).resolves.toBeUndefined())
})

describe("email me the setup", () => {
	const EMAIL = HtmlLocator.role("button", { name: "Email me the setup" })

	it("putting the connect step off offers it, says why it failed, and then that it was sent", () =>
		expect(
			scene(
				entered(PROPS, { ...atTeamStep, connectDeferred: true }, (s) =>
					s
						.click(EMAIL)
						.expectExact(SendSetupEmail.make({ surface: "team_step" }))
						.resolve(
							SendSetupEmail,
							QuickStartMessage.FailedEmailSetup({ message: "No address." }),
						)
						.expect(Locator.text("No address."))
						.toExist()
						.click(EMAIL)
						.resolve(
							SendSetupEmail,
							QuickStartMessage.SucceededEmailSetup({ surface: "team_step" }),
						)
						.expectExact(
							TrackConnectEvent.make({
								event: "onboarding_setup_emailed",
								props: { surface: "team_step" },
							}),
						)
						.resolve(TrackConnectEvent, QuickStartMessage.Completed())
						.expect(EMAIL)
						.toBeAbsent(),
				),
			),
		).resolves.toBeUndefined())

	it("the link it says to copy when it fails is beside it", () =>
		expect(
			scene(
				entered(PROPS, { ...atTeamStep, connectDeferred: true }, (s) =>
					s
						.childEmit(CopyButton, "setup-link", CopyButtonEvents.Copied())
						.expectExact(
							TrackConnectEvent.make({ event: "onboarding_setup_link_copied", props: {} }),
						)
						.resolve(TrackConnectEvent, QuickStartMessage.Completed()),
				),
			),
		).resolves.toBeUndefined())

	it("an account it cannot be sent to is not offered it", () =>
		expect(
			scene(
				entered({ ...PROPS, canEmailSetup: false }, { ...atTeamStep, connectDeferred: true }, (s) =>
					s.expect(EMAIL).toBeAbsent(),
				),
			),
		).resolves.toBeUndefined())

	it("the phone note offers only the link where the email cannot be sent", () =>
		expect(
			scene(
				entered({ ...PROPS, canEmailSetup: false }, atConnect, (s) =>
					s
						.loaded("keys", KEYS)
						.expect(EMAIL)
						.toBeAbsent()
						.expect(
							Locator.text(
								"Adding Maple to your app takes the computer your code is on. Open this link there.",
							),
						)
						.toExist(),
				),
			),
		).resolves.toBeUndefined())

	it("someone whose data arrived is not offered it", () =>
		expect(
			scene(entered(PROPS, atTeamStep, (s) => s.expect(EMAIL).toBeAbsent())),
		).resolves.toBeUndefined())
})

const atLive: QuickStartState = {
	...atStep("live", { plan: true, stack: true, connect: true }),
	stack: { languages: ["nodejs"], platforms: ["cloudflare", "aws"] },
}

/** The live screen after one poll: `present` signals arriving, `connected` providers read. */
const polled = (
	s: Steps,
	present: ReadonlyArray<string>,
	connected: Readonly<Record<string, boolean>>,
	services = { serviceCount: 0, ownServiceCount: 0 },
) =>
	s
		.loaded("keys", KEYS)
		.subscription('connect-poll:"cloudflare,aws"', QuickStartMessage.ElapsedConnectPoll())
		.resolve(
			LoadConnectPresence,
			QuickStartMessage.LoadedPresence({
				result: Result.succeed(Rec.fromEntries(Arr.map(present, (signal) => [signal, PRESENT]))),
			}),
		)
		.resolve(LoadConnected, QuickStartMessage.LoadedConnected({ connected }))
		// Keyed by how many signals arrive: a new one reads the findings again.
		.subscription(`live-findings:${present.length}`, QuickStartMessage.RequestedLiveFindings())
		.resolve(
			LoadLiveFindings,
			QuickStartMessage.LoadedLiveFindings({
				result: Result.succeed({
					...services,
					slowest: null,
					mostErrors: null,
				}),
			}),
		)

describe("you're live step", () => {
	it("counts the org's own services, not the test trace's", () =>
		expect(
			scene(
				entered(PROPS, atLive, (s) =>
					polled(s, ["traces"], {}, { serviceCount: 2, ownServiceCount: 1 })
						.expect(Locator.text("1 service reporting so far."))
						.toExist()
						.expect(Locator.text("2 services reporting so far."))
						.toBeAbsent(),
				),
			),
		).resolves.toBeUndefined())

	const ON_TRIAL = { ...PROPS, trialEndsAt: Date.UTC(2027, 0, 5, 12) }
	const ADD_CARD = HtmlLocator.role("button", { name: "Add a card" })

	it("a trial org is offered the card once its data arrives, and it opens the checkout", () =>
		expect(
			scene(
				entered(ON_TRIAL, atLive, (s) =>
					polled(s.expect(ADD_CARD).toBeAbsent(), ["traces", "logs"], {})
						.click(ADD_CARD)
						.expectExact(StartCardCheckout.make())
						.resolve(
							StartCardCheckout,
							QuickStartMessage.SucceededCardCheckout({ url: "https://checkout.test" }),
						)
						.expectExact(
							TrackCheckout.make({
								event: "plan_checkout_started",
								props: { plan_id: "startup", surface: "live_step" },
							}),
							OpenCheckout.make({ url: "https://checkout.test" }),
						)
						.resolve(TrackCheckout, Component.noop)
						.resolve(OpenCheckout, Component.noop),
				),
			),
		).resolves.toBeUndefined())

	it("back from the checkout the offer waits on the sync, and says so when it takes too long", () =>
		expect(
			scene(
				entered({ ...ON_TRIAL, isCheckoutReturn: true }, atLive, (s) =>
					polled(s, ["traces", "logs"], {})
						.expect(ADD_CARD)
						.toHaveAttribute("aria-busy", "true")
						.subscription("card-return:true", QuickStartMessage.ElapsedCardPoll())
						.expectExact(RefreshCustomer.make({}))
						.resolve(RefreshCustomer, Component.noop)
						.subscription("card-return:true", QuickStartMessage.ElapsedCardWait())
						.expectHas(
							TrackCheckout.make({
								event: "plan_checkout_returned",
								props: { confirmed: false },
							}),
						)
						.resolve(TrackCheckout, Component.noop)
						.resolve(Navigate, Component.noop)
						.resolve(ShowToast, Component.noop)
						.click(ADD_CARD)
						.expectExact(StartCardCheckout.make())
						.resolve(
							StartCardCheckout,
							QuickStartMessage.FailedCardCheckout({ message: "Declined" }),
						)
						.resolve(ShowToast, Component.noop),
				),
			),
		).resolves.toBeUndefined())

	it("a trial that ends while the page is open takes its $0 offer with it", () =>
		expect(
			scene(
				entered(ON_TRIAL, atLive, (s) =>
					polled(s, ["traces", "logs"], {})
						.expect(ADD_CARD)
						.toExist()
						.subscription(
							`trial-end:${ON_TRIAL.trialEndsAt}`,
							QuickStartMessage.EndedTrial({ endsAt: ON_TRIAL.trialEndsAt }),
						)
						.expectExact(RefreshCustomer.make({}))
						.resolve(RefreshCustomer, Component.noop)
						.expect(ADD_CARD)
						.toBeAbsent(),
				),
			),
		).resolves.toBeUndefined())

	it("a member who cannot manage billing is not asked for a card", () =>
		expect(
			scene(
				entered({ ...ON_TRIAL, canManageBilling: false }, atLive, (s) =>
					polled(s, ["traces", "logs"], {}).expect(ADD_CARD).toBeAbsent(),
				),
			),
		).resolves.toBeUndefined())

	it("an org with a card on file is not asked for one", () =>
		expect(
			scene(
				entered(PROPS, atLive, (s) =>
					polled(s, ["traces", "logs"], {}).expect(ADD_CARD).toBeAbsent(),
				),
			),
		).resolves.toBeUndefined())

	it("once a signal arrives the org is live and the wait for a first signal is gone", () =>
		expect(
			scene(
				entered(PROPS, atLive, (s) =>
					polled(s, ["traces"], {})
						.expect(HtmlLocator.role("heading", { name: "Acme is live" }))
						.toExist()
						.expect(Locator.text("Your first request, log or metric"))
						.toBeAbsent(),
				),
			),
		).resolves.toBeUndefined())
})
