// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The 3D viewport drawn, as the Foldkit `scene3d` scene tests clicked it: its signs, the labels
// waiting for the saved world, the save status, the Customize panel and the analyst's lock.
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { ApplyWorldOpsResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { TrackResizeDrag } from "@maple/views/kit/Resizable"
import { effectUiHtml } from "@maple/views/testing/render"
import { Effect, Result, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { Applied } from "./model/factory/edits"
import * as Scene3d from "./model/scene3d"
import { CustomizeControls } from "./Customize"
import { CloudflareStatsBox, MapBundleBox, PlanetScaleStatsBox } from "./data"
import { FIXTURE_STORED, serviceMapFixtureProps } from "./fixtures"
import { LoadServiceMapWorld, SaveServiceMapWorld, ServiceMapMessage as Msg } from "./messages"
import { MountScene3d, WatchSceneTheme } from "./SceneMounts"
import {
	customizing,
	loaded3d,
	moveCheckout,
	ORG,
	paymentsRecord,
	run as runModel,
	scene3d,
	TWO_SERVICES,
	world,
} from "./scene3d-fixtures"
import { ServiceMapPageNoDeps } from "./ServiceMapPage"
import { MAP_FACETS_WINDOW, MAP_NOW, MAP_WINDOW } from "./states"
import type { ServiceMapModel } from "./update"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** `/service-map?view=3d` drawn at `model`, every read in (self-hosted: every permission). */
const drawn = (model: ServiceMapModel) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(ServiceMapPageNoDeps, serviceMapFixtureProps(ORG, { view: "3d" }))
		s.given(model)
		s.loaded("windows", { window: MAP_WINDOW, facetsWindow: MAP_FACETS_WINDOW, nowMs: MAP_NOW })
			.loaded("facets", ["production"])
			.loaded("bundle", new MapBundleBox(TWO_SERVICES, { ...MAP_WINDOW, deploymentEnv: "production" }))
			.loaded("cloudflare", new CloudflareStatsBox({ services: [] }))
			.loaded("planetscaleStats", new PlanetScaleStatsBox({ databases: [] }))
			.loaded("planetscaleInventory", [])
			.loaded("hyperdrives", [])
			.loaded("stored", FIXTURE_STORED)
			.loaded("presence", { traces: { status: "present", lastSeenMs: MAP_NOW } })
			.loaded("chartRuntime", {})
			.loaded("themeColors", {})
		s.expectMount(TrackResizeDrag({ orientation: "horizontal" }))
		return s
	})

type Drawn = Effect.Success<ReturnType<typeof drawn>>

/** The theme read and, when the world is already in, the scene started (answering a miss). */
const sceneUp = (s: Drawn, isWorldIn: boolean): Drawn => {
	s.mounted(WatchSceneTheme, Scene3d.Message.ResolvedTheme({ isDark: false }))
	if (isWorldIn) s.mounted(MountScene3d, Scene3d.Message.PickedNode({ nodeId: null }))
	return s
}

const sign = (name: string) => HtmlLocator.role("button", { name: `Select ${name}` })

const ready = () =>
	runModel(loaded3d(), [
		scene3d(Scene3d.Message.ResolvedTheme({ isDark: false })),
		Msg.CompletedLoadWorld({ orgId: ORG, result: Result.succeed(world([])) }),
	])

describe("service map 3D drawn", () => {
	it("labels wait for the saved world with the canvas, so they never jump to it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = sceneUp(yield* drawn(loaded3d()), false)
					s.expect(sign("payments")).toBeAbsent()
					s.resolve(
						LoadServiceMapWorld,
						Msg.CompletedLoadWorld({ orgId: ORG, result: Result.succeed(world([])) }),
					)
					s.mounted(MountScene3d, Scene3d.Message.PickedNode({ nodeId: null }))
					s.expect(sign("payments")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a sign toggles its node's selection; a selected node's belt tag picks the call's target", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = sceneUp(yield* drawn(ready()), true)
					s.expect(HtmlLocator.role("region", { name: "Atlas 3D service map" })).toExist()
					s.expect(sign("payments")).toHaveAttribute("aria-pressed", "false")
					s.click(sign("payments"))
					s.expect(sign("payments")).toHaveAttribute("aria-pressed", "true")
					s.expect(Locator.text("2 connected nodes · click the canvas to clear")).toExist()
					s.click(sign("payments"))
					s.expect(sign("payments")).toHaveAttribute("aria-pressed", "false")
					s.click(sign("checkout"))
					s.click(HtmlLocator.role("button", { name: /^Inspect connection to payments/ }))
					s.expect(sign("payments")).toHaveAttribute("aria-pressed", "true")
				}),
			),
		).resolves.toBeUndefined())

	it("the mail route has its own controls and returns to the selected service on exit", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = sceneUp(yield* drawn(ready()), true)
					const button = (name: string) => HtmlLocator.role("button", { name })
					s.click(sign("payments"))
					s.expect(button("Play Maple Air")).toBeAbsent()
					s.expect(button("Board the seaplane")).toExist()
					s.mounted(MountScene3d, Scene3d.Message.ChangedFlight({ phase: "ready" }))
					s.expect(sign("payments")).toBeAbsent()
					s.expect(button("Customize")).toBeAbsent()
					s.click(button("Sound off"))
					s.expect(button("Sound on")).toExist()
					s.click(button("Take off"))
					s.click(button("Pause flight"))
					s.expect(Locator.text("Flight paused")).toExist()
					s.click(button("Resume flight"))
					s.click(button("Exit"))
					s.expect(sign("payments")).toHaveAttribute("aria-pressed", "true")
					s.expect(button("Board the seaplane")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a save that fails after Done still says so and offers Retry", () =>
		expect(
			run(
				Effect.gen(function* () {
					const saving = runModel(customizing([]), [
						moveCheckout(12),
						scene3d(Scene3d.Message.ClickedDoneCustomizing()),
					])
					const s = sceneUp(yield* drawn(saving), true)
					s.expect(Locator.text("Saving…")).toExist()
					s.expect(HtmlLocator.role("button", { name: "Customize" })).toExist()
					const failed = runModel(saving, [
						Msg.CompletedSaveWorld({
							orgId: ORG,
							batch: 1,
							result: Result.fail(toLoadFailure("offline")),
						}),
					])
					const f = sceneUp(yield* drawn(failed), true)
					f.expect(Locator.text("Not saved")).toExist()
					f.expect(HtmlLocator.role("button", { name: "Try again" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the panel shows the stored building type and picking Automatic undoes the override", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = sceneUp(yield* drawn(customizing([paymentsRecord("tank", 3)])), true)
					s.expect(Locator.text("Drag a building to move it · drag the ground to pan")).toExist()
					s.expect(HtmlLocator.role("group", { name: /^Customize / })).toBeAbsent()
					s.click(sign("payments"))
					const tank = HtmlLocator.role("button", { name: "Storage tank" })
					const automatic = HtmlLocator.role("button", { name: "Automatic (Processor)" })
					s.expect(tank).toHaveAttribute("aria-pressed", "true")
					s.expect(HtmlLocator.role("button", { name: "Undo" })).toHaveAttribute("disabled")
					s.click(automatic)
					s.expect(automatic).toHaveAttribute("aria-pressed", "true")
					s.expect(Locator.text("Saving…")).toExist()
					s.resolve(
						SaveServiceMapWorld,
						Msg.CompletedSaveWorld({
							orgId: ORG,
							batch: 1,
							result: Result.succeed(
								Applied.make({
									response: new ApplyWorldOpsResponse({
										put: [paymentsRecord(null, 4)],
										removed: [],
									}),
								}),
							),
						}),
					)
					s.expect(Locator.text("Saved for your org")).toExist()
					s.click(HtmlLocator.role("button", { name: "Undo" }))
					s.expect(tank).toHaveAttribute("aria-pressed", "true")
					s.resolve(
						SaveServiceMapWorld,
						Msg.CompletedSaveWorld({
							orgId: ORG,
							batch: 2,
							result: Result.fail(toLoadFailure("x")),
						}),
					)
					s.expect(Locator.text("Not saved")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an analyst sees Customize locked with the reason", async () => {
		const html = await effectUiHtml((h) =>
			h.div(
				...CustomizeControls(
					h,
					ready().scene3d,
					Policy.grantsOf(["org:analyst"]),
					(message) => message,
				),
			),
		)
		expect(html).toMatch(/<button[^>]*disabled[^>]*>.*Customize/)
		expect(html).toContain(`aria-label="${Policy.denialFor("service_map:edit").message}"`)
	})
})
