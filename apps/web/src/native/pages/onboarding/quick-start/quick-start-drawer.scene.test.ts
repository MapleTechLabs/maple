// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The connect drawer's frame, ported from the Foldkit scene test `quick-start-drawer`: what opens it,
// what a second Set up does, and what its close re-reads. The flow inside it (`/sources/new`: the push
// flow, a create, its token, Done, a late result, an integration's popup) is the native connect page's
// (eui/p-sources-4); those tests move here when that page is mounted in the drawer's slots.
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Story } from "@effect/ui/testing"
import { DrawDitherField } from "@maple/views/kit/DitherField"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { QuickStartState } from "../../../../page/onboarding/quick-start-state"
import {
	LoadConnected,
	LoadQuickStartState,
	PeekOAuthReturn,
	QuickStartEvents,
	QuickStartMessage,
} from "./messages"
import { QuickStartPage } from "./QuickStartPage"
import { atStep, entered, KEYS, PROPS, scene } from "./scene-fixtures"

const atConnect: QuickStartState = {
	...atStep("connect", { plan: true, stack: true }),
	stack: { languages: ["nodejs"], platforms: ["cloudflare", "kubernetes"] },
}

const setUp = (label: string) => HtmlLocator.role("button", { name: `Set up ${label}` })

describe("onboarding connect drawer", () => {
	it("Set up opens the platform's connect flow over the step, without leaving onboarding", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					s
						.loaded("keys", KEYS)
						.click(setUp("Cloudflare"))
						.emitted(QuickStartEvents.OpenedConnectDrawer({ platform: "cloudflare" }))
						.expect(HtmlLocator.role("heading", { name: "Connect your stack" }))
						.toExist(),
				),
			),
		).resolves.toBeUndefined())

	it("a second Set up waits for the open sheet", () =>
		expect(
			scene(
				entered(PROPS, atConnect, (s) =>
					s
						.loaded("keys", KEYS)
						.click(setUp("Cloudflare"))
						.emitted(QuickStartEvents.OpenedConnectDrawer({ platform: "cloudflare" }))
						.click(setUp("Kubernetes"))
						.check((current) => expect(current.emitted).toEqual([])),
				),
			),
		).resolves.toBeUndefined())

	it("its close re-reads the providers, and the next Set up opens another platform", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* Story.make(QuickStartPage, PROPS)
					s.resolve(
						LoadQuickStartState,
						QuickStartMessage.LoadedQuickStartState({ state: atConnect }),
					)
						.resolve(PeekOAuthReturn, QuickStartMessage.Completed())
						.loaded("keys", KEYS)
						.send(QuickStartMessage.ClickedSetUp({ platform: "cloudflare" }))
						.emitted(QuickStartEvents.OpenedConnectDrawer({ platform: "cloudflare" }))
						// The sheet's close (button, Escape, backdrop) reaches the page as this.
						.send(QuickStartMessage.ClosedConnectDrawer())
						.expectExact(
							LoadConnected.make({ orgId: "org_1", platforms: ["cloudflare", "kubernetes"] }),
						)
						.emitted(QuickStartEvents.ClosedConnectDrawer())
						.resolve(
							LoadConnected,
							QuickStartMessage.LoadedConnected({ connected: { cloudflare: true } }),
						)
						.send(QuickStartMessage.ClickedSetUp({ platform: "kubernetes" }))
						.emitted(QuickStartEvents.OpenedConnectDrawer({ platform: "kubernetes" }))
					expect(s.model.connect.connected).toEqual({ cloudflare: true })
				}),
			),
		).resolves.toBeUndefined())

	it("an OAuth return waiting in the tab opens the drawer on its provider to finish it", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(QuickStartPage, PROPS)
					s.resolve(
						LoadQuickStartState,
						QuickStartMessage.LoadedQuickStartState({ state: atConnect }),
					)
						.resolve(
							PeekOAuthReturn,
							QuickStartMessage.FoundOAuthReturn({ platform: "cloudflare" }),
						)
						.emitted(QuickStartEvents.OpenedConnectDrawer({ platform: "cloudflare" }))
						.expectMount(DrawDitherField())
						.loaded("keys", KEYS)
				}),
			),
		).resolves.toBeUndefined())
})
