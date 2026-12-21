// The connect drawer, ported from the Foldkit scene test `quick-start-drawer`: what opens it, which
// flow it mounts, what a second Set up does, what its close and the flow's events do (a made source,
// Done, a late result, a dismissed integration). The flow's own side (its form, token, Done button,
// toasts) is `sources/connect/drawer.scene.test.ts`.
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { DrawDitherField } from "@maple/views/kit/DitherField"
import { Effect } from "effect"
import { expect, it } from "vitest"
import type { StackPlatform } from "../model/onboarding-stack"
import { type QuickStartState, withStack } from "../model/quick-start-state"
import { ConnectDrawerFlow } from "../../sources/connect/ConnectPage"
import { ConnectEvents } from "../../sources/connect/def"
import {
	LoadConnected,
	LoadQuickStartState,
	PeekOAuthReturn,
	QuickStartMessage,
	SaveQuickStartState,
} from "./messages"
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

it("onboarding connect drawer", async () => {
	// a source made in the drawer reads Connected on its row once Done closes it
	await expect(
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
	).resolves.toBeUndefined()

	// an OAuth return waiting in the tab opens the drawer on its provider to finish it
	await expect(
		scene(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(QuickStartPage, PROPS)
				s.resolve(
					LoadQuickStartState,
					QuickStartMessage.LoadedQuickStartState({ state: atConnect([]) }),
				)
					.resolve(PeekOAuthReturn, QuickStartMessage.FoundOAuthReturn({ platform: "cloudflare" }))
					// It was not picked on the stack step: it is now, so its connection is read.
					.resolve(SaveQuickStartState, QuickStartMessage.Completed())
					.expectMount(DrawDitherField())
					.loaded("keys", KEYS)
					.expect(HtmlLocator.role("dialog"))
					.toExist()
			}),
		),
	).resolves.toBeUndefined()

	// setting up a suggested provider picks it, and its connection is read once the sheet closes
	await expect(
		scene(
			entered(PROPS, atConnect(["kubernetes"]), (s) =>
				s
					.loaded("keys", KEYS)
					.click(setUp("PlanetScale"))
					.expectExact(
						SaveQuickStartState.make({
							key: "maple-onboarding-v6-org_1",
							state: withStack(atConnect(["kubernetes"]), {
								languages: ["nodejs"],
								platforms: ["kubernetes", "planetscale"],
							}),
						}),
					)
					.resolve(SaveQuickStartState, QuickStartMessage.Completed())
					.childEmit(ConnectDrawerFlow, flowKey(1), ConnectEvents.Exited())
					.expectExact(reread(["kubernetes", "planetscale"]))
					.resolve(LoadConnected, QuickStartMessage.LoadedConnected({ connected: {} })),
			),
		),
	).resolves.toBeUndefined()

	// a push source made after its sheet was dismissed offers its token again on its row
	await expect(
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
	).resolves.toBeUndefined()

	// without the org's context the drawer stays shut
	await expect(
		scene(
			Effect.gen(function* () {
				const s = yield* story(atConnect(["railway"]), { ...PROPS, connectContext: null })
				s.send(QuickStartMessage.ClickedSetUp({ platform: "railway" }))
				expect(s.model.drawer).toBeNull()
			}),
		),
	).resolves.toBeUndefined()
})
