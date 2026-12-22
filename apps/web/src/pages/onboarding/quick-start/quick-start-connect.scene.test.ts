// The connect step's test trace and the live screen, ported from the Foldkit scene tests
// (`quick-start-test-trace`, `quick-start-live`).
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"

import type { SignalPresence } from "@maple/views/data/signal-presence"

import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Record as Rec, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { QuickStartState } from "../model/quick-start-state"
import {
	LoadConnected,
	LoadConnectPresence,
	LoadLiveFindings,
	QuickStartMessage,
	RefreshSetupKeys,
	SaveQuickStartState,
	SendTestTrace,
	TrackConnectEvent,
} from "./messages"
import { atStep, entered, KEYS, PROPS, scene, type Steps } from "./scene-fixtures"

const atConnect: QuickStartState = {
	...atStep("connect", { plan: true, stack: true }),
	stack: { languages: ["nodejs"], platforms: [] },
}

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

const atLive: QuickStartState = {
	...atStep("live", { plan: true, stack: true, connect: true }),
	stack: { languages: ["nodejs"], platforms: ["cloudflare", "aws"] },
}

/** The live screen after one poll: `present` signals arriving, `connected` providers read. */
const polled = (s: Steps, present: ReadonlyArray<string>, connected: Readonly<Record<string, boolean>>) =>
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
					serviceCount: 0,
					ownServiceCount: 0,
					slowest: null,
					mostErrors: null,
				}),
			}),
		)

describe("you're live step", () => {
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
