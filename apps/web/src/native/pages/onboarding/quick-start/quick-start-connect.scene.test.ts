// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The connect step's test trace and the live screen, ported from the Foldkit scene tests
// (`quick-start-test-trace`, `quick-start-live`).
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import type { SignalPresence } from "@maple/views/data/signal-presence"
import { Array as Arr, Record as Rec, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { QuickStartState } from "../../../../page/onboarding/quick-start-state"
import {
	LoadConnected,
	LoadConnectPresence,
	LoadLiveFindings,
	QuickStartMessage,
	SendTestTrace,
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
						.expect(
							Locator.text(
								"Sent as maple-test. It takes a few minutes to show in Traces, and the next screen shows it arrive.",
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
				result: Result.succeed({ serviceCount: 0, slowest: null, mostErrors: null }),
			}),
		)

describe("you're live step", () => {
	it("with nothing arriving it waits for the first data and lists what is left to connect", () =>
		expect(
			scene(
				entered(PROPS, atLive, (s) =>
					polled(s, [], {})
						.expect(HtmlLocator.role("heading", { name: "Acme is ready for its first data" }))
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
						.expect(HtmlLocator.role("heading", { name: "Acme is ready for its first data" }))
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
								result: Result.succeed({ serviceCount: 0, slowest: null, mostErrors: null }),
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
