// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The connect step's test trace and the live screen, ported from the Foldkit scene tests
// (`quick-start-test-trace`, `quick-start-live`).
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresence } from "@maple/views/data/signal-presence"
import { CopyButton, CopyButtonEvents } from "@maple/views/kit/CopyButton"
import { Tabs, TabsEvents } from "@maple/views/kit/Tabs"
import { Array as Arr, Record as Rec, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { QuickStartState } from "../../../model/onboarding/quick-start-state"
import {
	LoadConnected,
	LoadConnectPresence,
	LoadLiveFindings,
	QuickStartMessage,
	SaveQuickStartState,
	SendTestTrace,
	TrackConnectEvent,
} from "./messages"
import { atStep, entered, KEYS, PROPS, scene, type Steps } from "./scene-fixtures"

const atConnect: QuickStartState = {
	...atStep("connect", { plan: true, stack: true }),
	stack: { languages: ["nodejs"], platforms: [] },
}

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

	it("a rejected key shows what ingest said, which names the other region", () => {
		const message =
			"Invalid ingest key. Keys are region-specific: if your Maple org is in the EU, send to https://ingest.eu.maple.dev."
		return expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					s
						.loaded("keys", KEYS)
						.click(HtmlLocator.role("button", { name: "Send test trace" }))
						.resolve(SendTestTrace, QuickStartMessage.FailedSendTestTrace({ message }))
						.expect(HtmlLocator.role("alert"))
						.toHaveText(message)
						.expect(HtmlLocator.role("button", { name: "Send test trace" }))
						.toBeDisabled(false),
				),
			),
		).resolves.toBeUndefined()
	})

	it("without a key the button waits for it", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					s
						.loaded("keys", { _tag: "Failed" })
						.expect(HtmlLocator.role("button", { name: "Send test trace" }))
						.toBeDisabled()
						.expect(
							Locator.text(
								"Couldn't read your ingest key. Try again in a minute, or ask an engineer or admin to copy it from Settings, Ingestion.",
							),
						)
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
	it("with nothing arriving Continue is closed, and I'll do this later goes on to the team step", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					connectPolled(s, {})
						.expect(CONTINUE)
						.toBeDisabled()
						.click(LATER)
						.expectHas(
							TrackConnectEvent.make({
								event: "onboarding_step_deferred",
								props: { step: "connect", sent_test_trace: false, setup_tab: "agent" },
							}),
						)
						.resolve(TrackConnectEvent, QuickStartMessage.Completed())
						.resolve(SaveQuickStartState, QuickStartMessage.Completed())
						.expect(HtmlLocator.role("heading", { name: "Bring in your team and tools" }))
						.toExist(),
				),
			),
		).resolves.toBeUndefined())

	it("until the first read is back there is no way around the step yet", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					s.loaded("keys", KEYS).expect(LATER).toBeAbsent().expect(CONTINUE).toBeDisabled(),
				),
			),
		).resolves.toBeUndefined())

	it("a signal arriving opens Continue and takes the way around it away", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					connectPolled(s, { logs: PRESENT })
						.expect(LATER)
						.toBeAbsent()
						.expect(CONTINUE)
						.toBeDisabled(false),
				),
			),
		).resolves.toBeUndefined())

	it("a connected provider opens Continue with no telemetry yet", () =>
		expect(
			scene(
				entered(
					PROPS,
					{ ...atConnect, stack: { languages: ["nodejs"], platforms: ["cloudflare"] } },
					(s) =>
						s
							.loaded("keys", KEYS)
							.subscription('connect-poll:"cloudflare"', QuickStartMessage.ElapsedConnectPoll())
							.resolve(
								LoadConnectPresence,
								QuickStartMessage.LoadedPresence({ result: Result.succeed({}) }),
							)
							.resolve(
								LoadConnected,
								QuickStartMessage.LoadedConnected({ connected: { cloudflare: true } }),
							)
							.expect(CONTINUE)
							.toBeDisabled(false)
							// The footer does not call a connection data.
							.expect(Locator.text("Your provider is connected."))
							.toExist()
							.expect(Locator.text("Data is arriving."))
							.toBeAbsent(),
				),
			),
		).resolves.toBeUndefined())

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

	it("traces from onboarding's test trace alone do not open Continue", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					tracing(s, 0).expect(CONTINUE).toBeDisabled().expect(LATER).toExist(),
				),
			),
		).resolves.toBeUndefined())

	it("traces from a service of the org's own open Continue", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					tracing(s, 1).expect(CONTINUE).toBeDisabled(false).expect(LATER).toBeAbsent(),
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

	it("an older services read that comes back late does not close Continue again", () => {
		const findings = (ownServiceCount: number) =>
			QuickStartMessage.LoadedLiveFindings({
				result: Result.succeed({ serviceCount: 1, ownServiceCount, slowest: null, mostErrors: null }),
			})
		// The first read is still out through five more polls; the sixth starts a second one.
		const poll = (s: Steps) =>
			s
				.keepPending(LoadLiveFindings)
				.subscription('connect-poll:""', QuickStartMessage.ElapsedConnectPoll())
				.resolve(
					LoadConnectPresence,
					QuickStartMessage.LoadedPresence({ result: Result.succeed({ traces: PRESENT }) }),
				)
		return expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					poll(poll(poll(poll(poll(connectPolled(s, { traces: PRESENT }))))))
						.resolve(LoadLiveFindings, findings(1))
						.resolve(LoadLiveFindings, findings(0))
						.expect(CONTINUE)
						.toBeDisabled(false),
				),
			),
		).resolves.toBeUndefined()
	})

	it("a services read that fails is not retried on every poll", () => {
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
					poll(
						connectPolled(s, { traces: PRESENT }).resolve(
							LoadLiveFindings,
							QuickStartMessage.LoadedLiveFindings({
								result: Result.fail(toLoadFailure("warehouse down")),
							}),
						),
					).expectNone(),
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

	it("deferring again after coming back to the step is not counted twice", () =>
		expect(
			scene(
				entered(
					PROPS,
					{ ...atConnect, completedSteps: { plan: true, stack: true, connect: true, live: true } },
					(s) =>
						connectPolled(s, {})
							.click(LATER)
							.expectExact(SaveQuickStartState)
							.resolve(SaveQuickStartState, QuickStartMessage.Completed())
							.expect(HtmlLocator.role("heading", { name: "Bring in your team and tools" }))
							.toExist(),
				),
			),
		).resolves.toBeUndefined())

	it("a first read that never comes back stops holding the way around after a few polls", () => {
		const poll = (s: Steps) =>
			s
				.subscription('connect-poll:""', QuickStartMessage.ElapsedConnectPoll())
				.keepPending(LoadConnectPresence)
		// The scene ends with nothing in flight: the late reads come back empty.
		const settled = (s: Steps) =>
			s.resolve(LoadConnectPresence, QuickStartMessage.LoadedPresence({ result: Result.succeed({}) }))
		return expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					settled(
						settled(
							settled(
								poll(poll(poll(s.loaded("keys", KEYS)).expect(LATER).toBeAbsent()))
									.expect(LATER)
									.toExist(),
							),
						),
					),
				),
			),
		).resolves.toBeUndefined()
	})

	it("opening another setup tab and copying a snippet are each tracked", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					connectPolled(s, {})
						.childEmit(Tabs, "setup-tabs", TabsEvents.Selected({ value: "install" }))
						.expectHas(
							TrackConnectEvent.make({
								event: "onboarding_setup_tab_picked",
								props: { tab: "install" },
							}),
						)
						.resolve(TrackConnectEvent, QuickStartMessage.Completed())
						.childEmit(CopyButton, "install:npm", CopyButtonEvents.Copied())
						.expectHas(
							TrackConnectEvent.make({
								event: "onboarding_snippet_copied",
								props: { snippet: "install" },
							}),
						)
						.resolve(TrackConnectEvent, QuickStartMessage.Completed()),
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
	it("with nothing arriving it waits for the first data and lists what is left to connect", () =>
		expect(
			scene(
				entered(PROPS, atLive, (s) =>
					polled(s, [], {})
						.expect(HtmlLocator.role("heading", { name: "Waiting for first data from Acme" }))
						.toExist()
						.expect(Locator.text("Connect Cloudflare"))
						.toExist()
						.expect(Locator.text("Your first request, log or metric"))
						.toExist(),
				),
			),
		).resolves.toBeUndefined())

	it("a connected provider is not data yet, and every picked platform not connected yet still waits", () =>
		expect(
			scene(
				entered(PROPS, atLive, (s) =>
					polled(s, [], { cloudflare: true })
						.expect(HtmlLocator.role("heading", { name: "Waiting for first data from Acme" }))
						.toExist()
						.expect(Locator.text("Connect Cloudflare"))
						.toBeAbsent()
						.expect(Locator.text("Connect AWS"))
						.toExist(),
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

	it("with data arriving and no provider left to connect, there is no empty waiting list", () =>
		expect(
			scene(
				entered(PROPS, { ...atLive, stack: { languages: ["nodejs"], platforms: [] } }, (s) =>
					s
						.loaded("keys", KEYS)
						.subscription('connect-poll:""', QuickStartMessage.ElapsedConnectPoll())
						.resolve(
							LoadConnectPresence,
							QuickStartMessage.LoadedPresence({
								result: Result.succeed({ traces: PRESENT, logs: PRESENT, metrics: PRESENT }),
							}),
						)
						.subscription("live-findings:3", QuickStartMessage.RequestedLiveFindings())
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
						.expect(HtmlLocator.role("heading", { name: "Acme is live" }))
						.toExist()
						// The section stays mounted to fold shut, so it is the hidden, inert one.
						.expect(Locator.attr("inert"))
						.toHaveAttribute("aria-hidden", "true")
						.expect(Locator.inside(Locator.attr("inert"), Locator.text("Still waiting on")))
						.toExist(),
				),
			),
		).resolves.toBeUndefined())
})
