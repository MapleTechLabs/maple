// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The connect drawer, ported from the Foldkit scene test `quick-start-drawer`: what opens it, which
// flow it mounts, what a second Set up does, what its close and the flow's events do (a made source,
// Done, a late result, a dismissed integration). The flow's own side (its form, token, Done button,
// toasts) is `sources/connect/drawer.scene.test.ts`.
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { DrawDitherField } from "@maple/views/kit/DitherField"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { StackPlatform } from "../../../../page/onboarding/onboarding-stack"
import type { QuickStartState } from "../../../../page/onboarding/quick-start-state"
import { ConnectDrawerFlow } from "../../sources/connect/ConnectPage"
import { ConnectEvents } from "../../sources/connect/def"
import { LoadConnected, LoadQuickStartState, PeekOAuthReturn, QuickStartMessage } from "./messages"
import type { QuickStartProps } from "./model"
import { QuickStartPage } from "./QuickStartPage"
import { atStep, entered, KEYS, PROPS, scene } from "./scene-fixtures"

const atConnect = (platforms: ReadonlyArray<StackPlatform>): QuickStartState => ({
	...atStep("connect", { plan: true, stack: true }),
	stack: { languages: ["nodejs"], platforms },
})

const setUp = (label: string) => HtmlLocator.role("button", { name: `Set up ${label}` })
const flowKey = (instance: number) => `connect-flow-${instance}`

/** The page entered on `state` as a Story: what it holds and sends, past its entry reads. */
const story = (state: QuickStartState, props: QuickStartProps = PROPS) =>
	Effect.map(Story.make(QuickStartPage, props), (s) =>
		s
			.resolve(LoadQuickStartState, QuickStartMessage.LoadedQuickStartState({ state }))
			.resolve(PeekOAuthReturn, QuickStartMessage.Completed())
			.loaded("keys", KEYS),
	)

/** The picked providers read again, answered with nothing connected. */
const reread = (platforms: ReadonlyArray<StackPlatform>) => LoadConnected.make({ orgId: "org_1", platforms })

describe("onboarding connect drawer", () => {
	it("Set up opens the platform's connect flow over the step, without leaving onboarding", () =>
		expect(
			scene(
				entered(PROPS, atConnect(["railway"]), (s) =>
					s
						.loaded("keys", KEYS)
						.click(setUp("Railway"))
						.expect(HtmlLocator.role("dialog"))
						.toExist()
						.expect(HtmlLocator.role("heading", { name: "Connect your stack" }))
						.toExist(),
				),
			),
		).resolves.toBeUndefined())

	it("an integration opens its flow; Kubernetes and Docker open the push flow", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* story(atConnect(["railway", "kubernetes"]))
					s.send(QuickStartMessage.ClickedSetUp({ platform: "railway" }))
					expect(s.model.drawer).toEqual({
						platform: "railway",
						isOpen: true,
						instance: 1,
						isExited: false,
						hasCreated: false,
					})
					s.send(QuickStartMessage.ClosedConnectDrawer())
						.expectExact(reread(["railway", "kubernetes"]))
						.resolve(LoadConnected, QuickStartMessage.LoadedConnected({ connected: {} }))
						.send(QuickStartMessage.ClickedSetUp({ platform: "kubernetes" }))
					expect(s.model.drawer?.platform).toBe("kubernetes")
					expect(s.model.drawer?.instance).toBe(2)
				}),
			),
		).resolves.toBeUndefined())

	it("a second Set up waits for the open sheet", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* story(atConnect(["railway", "aws"]))
					s.send(QuickStartMessage.ClickedSetUp({ platform: "railway" }))
					s.send(QuickStartMessage.ClickedSetUp({ platform: "aws" }))
					expect(s.model.drawer?.platform).toBe("railway")
				}),
			),
		).resolves.toBeUndefined())

	it("Back on the flow's first step closes the drawer and re-reads the providers", () =>
		expect(
			scene(
				entered(PROPS, atConnect(["railway"]), (s) =>
					s
						.loaded("keys", KEYS)
						.click(setUp("Railway"))
						.childEmit(ConnectDrawerFlow, flowKey(1), ConnectEvents.Exited())
						.expectExact(reread(["railway"]))
						.resolve(LoadConnected, QuickStartMessage.LoadedConnected({ connected: {} }))
						// A provider not yet connected stays unticked.
						.expect(setUp("Railway"))
						.toExist(),
				),
			),
		).resolves.toBeUndefined())

	it("a source made in the drawer reads Connected on its row once Done closes it", () =>
		expect(
			scene(
				entered(PROPS, atConnect(["kubernetes"]), (s) =>
					s
						.loaded("keys", KEYS)
						.click(setUp("Kubernetes"))
						.childEmit(ConnectDrawerFlow, flowKey(1), ConnectEvents.Created())
						.childEmit(ConnectDrawerFlow, flowKey(1), ConnectEvents.Exited())
						.expectExact(reread(["kubernetes"]))
						// A sources read that started before the create cannot untick it.
						.resolve(
							LoadConnected,
							QuickStartMessage.LoadedConnected({ connected: { kubernetes: false } }),
						)
						.expect(setUp("Kubernetes"))
						.toBeAbsent()
						.expect(Locator.text("Connected"))
						.toExist(),
				),
			),
		).resolves.toBeUndefined())

	it("an OAuth return waiting in the tab opens the drawer on its provider to finish it", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(QuickStartPage, PROPS)
					s.resolve(
						LoadQuickStartState,
						QuickStartMessage.LoadedQuickStartState({ state: atConnect([]) }),
					)
						.resolve(
							PeekOAuthReturn,
							QuickStartMessage.FoundOAuthReturn({ platform: "cloudflare" }),
						)
						.expectMount(DrawDitherField())
						.loaded("keys", KEYS)
						.expect(HtmlLocator.role("dialog"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())
	it("a create that answers after the sheet closed still lands, and reopening resumes the flow", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* story(atConnect(["kubernetes"]))
					s.send(QuickStartMessage.ClickedSetUp({ platform: "kubernetes" }))
						.send(QuickStartMessage.ClosedConnectDrawer())
						.expectExact(reread(["kubernetes"]))
						.resolve(LoadConnected, QuickStartMessage.LoadedConnected({ connected: {} }))
						// The dismissed flow is kept alive, so its create's answer still reaches the page.
						.send(QuickStartMessage.CreatedInConnectFlow({ instance: 1 }))
					expect(s.model.connect.connected).toEqual({ kubernetes: true })
					// Resuming starts no new flow, so nothing is read or created again.
					s.send(QuickStartMessage.ClickedSetUp({ platform: "kubernetes" })).expectNone()
					expect(s.model.drawer).toMatchObject({ instance: 1, isOpen: true, hasCreated: true })
				}),
			),
		).resolves.toBeUndefined())

	it("a push source made after its sheet was dismissed offers its token again on its row", () =>
		expect(
			scene(
				entered(PROPS, atConnect(["kubernetes"]), (s) =>
					s
						.loaded("keys", KEYS)
						.given((model) => ({
							...model,
							connect: { ...model.connect, connected: { kubernetes: true } },
							drawer: {
								platform: "kubernetes",
								isOpen: false,
								instance: 1,
								isExited: false,
								hasCreated: true,
							},
						}))
						.expectMount(DrawDitherField())
						.click(HtmlLocator.role("button", { name: "Show the Kubernetes token" }))
						.expect(HtmlLocator.role("dialog"))
						.toExist(),
				),
			),
		).resolves.toBeUndefined())

	it("a closed flow's late result does not land in the next platform's sheet", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* story(atConnect(["kubernetes", "docker"]))
					s.send(QuickStartMessage.ClickedSetUp({ platform: "kubernetes" }))
						.send(QuickStartMessage.ClosedConnectDrawer())
						.expectExact(reread(["kubernetes", "docker"]))
						.resolve(LoadConnected, QuickStartMessage.LoadedConnected({ connected: {} }))
						.send(QuickStartMessage.ClickedSetUp({ platform: "docker" }))
						.send(QuickStartMessage.CreatedInConnectFlow({ instance: 1 }))
					expect(s.model.drawer?.hasCreated).toBe(false)
					expect(s.model.connect.connected).toEqual({})
					// The open sheet's own flow still reaches it.
					s.send(QuickStartMessage.CreatedInConnectFlow({ instance: 2 }))
					expect(s.model.connect.connected).toEqual({ docker: true })
				}),
			),
		).resolves.toBeUndefined())

	it("Done ends a push source's flow: the next Set up starts another source", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* story(atConnect(["kubernetes"]))
					s.send(QuickStartMessage.ClickedSetUp({ platform: "kubernetes" }))
						.send(QuickStartMessage.CreatedInConnectFlow({ instance: 1 }))
						.send(QuickStartMessage.ExitedConnectFlow({ instance: 1 }))
						.expectExact(reread(["kubernetes"]))
						.resolve(LoadConnected, QuickStartMessage.LoadedConnected({ connected: {} }))
					expect(s.model.drawer?.isExited).toBe(true)
					s.send(QuickStartMessage.ClickedSetUp({ platform: "kubernetes" }))
					expect(s.model.drawer).toMatchObject({ instance: 2, hasCreated: false, isOpen: true })
				}),
			),
		).resolves.toBeUndefined())

	it("a dismissed integration keeps listening for its popup, and reopening reads it afresh", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* story(atConnect(["railway"]))
					s.send(QuickStartMessage.ClickedSetUp({ platform: "railway" }))
						.send(QuickStartMessage.ClosedConnectDrawer())
						.expectExact(reread(["railway"]))
						.resolve(LoadConnected, QuickStartMessage.LoadedConnected({ connected: {} }))
					expect(s.model.drawer).toMatchObject({ isOpen: false, isExited: false })
					// Its connect, answered while dismissed, still lands.
					s.send(QuickStartMessage.ConnectedInConnectFlow({ instance: 1 }))
					expect(s.model.connect.connected).toEqual({ railway: true })
					s.send(QuickStartMessage.ClickedSetUp({ platform: "railway" }))
					expect(s.model.drawer?.instance).toBe(2)
				}),
			),
		).resolves.toBeUndefined())

	it("without the org's context the drawer stays shut", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* story(atConnect(["railway"]), { ...PROPS, connectContext: null })
					s.send(QuickStartMessage.ClickedSetUp({ platform: "railway" }))
					expect(s.model.drawer).toBeNull()
				}),
			),
		).resolves.toBeUndefined())
})
