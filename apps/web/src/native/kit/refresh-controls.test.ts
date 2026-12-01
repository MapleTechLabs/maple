// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { componentHtml, firstDifference, foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitMenu from "@maple/views/ui/menu"
import { Effect, Layer, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { refreshControls } from "../../page/kit/refresh-controls"
import { RefreshControls } from "./RefreshControls"

const Case = Schema.Struct({
	seconds: Schema.Number,
	savedDefault: Schema.UndefinedOr(Schema.Number),
	isReloading: Schema.Boolean,
	isOpen: Schema.Boolean,
})
type Case = typeof Case.Type

const HostMessage = UiSchema.TaggedEnum({
	ClickedReload: {},
	PickedInterval: { seconds: Schema.Number },
})

/** A page header placing the controls; it keeps the cadence the menu picks. */
const Host = Html.component({
	name: "RefreshControlsHost",
	props: Case,
	model: Schema.Struct({ seconds: Schema.Number, reloads: Schema.Number }),
	message: HostMessage,
}).make({
	init: ($) => ({ seconds: $.props.seconds, reloads: 0 }),
	update: {
		ClickedReload: ($) => $.evolve({ reloads: (n) => n + 1 }),
		PickedInterval: ($, { seconds }) => $.evolve({ seconds }),
	},
	view: (h, model) =>
		h.main.children(
			RefreshControls(h, {
				id: "refresh",
				seconds: model.seconds,
				savedDefault: h.props.savedDefault,
				isReloading: h.props.isReloading,
				onReload: HostMessage.ClickedReload(),
				onPickedInterval: (seconds) => HostMessage.PickedInterval({ seconds }),
				initialOpen: h.props.isOpen,
			}),
			h.p.children(`reloads ${model.reloads}`),
		),
})

const OFF: Case = { seconds: 0, savedDefault: undefined, isReloading: false, isOpen: false }

const CASES: ReadonlyArray<Case> = [
	OFF,
	{ seconds: 30, savedDefault: 30, isReloading: true, isOpen: false },
	{ seconds: 300, savedDefault: 60, isReloading: false, isOpen: true },
	{ seconds: 0, savedDefault: 0, isReloading: false, isOpen: true },
]

describe("refresh controls parity", () => {
	it("off and on, reloading, with and without a saved default, closed and open", async () => {
		for (const state of CASES) {
			const want = await foldkitHtml((h) =>
				h.main(
					[],
					[
						refreshControls(h, {
							seconds: state.seconds,
							savedDefault: state.savedDefault,
							isReloading: state.isReloading,
							onReload: "reload",
							menu: FoldkitMenu.init("refresh", { isOpen: state.isOpen }),
							toMenuMessage: (message) => message,
						}),
						h.p([], ["reloads 0"]),
					],
				),
			)
			const got = await componentHtml(Host, state, Layer.empty)
			expect(firstDifference(want, got)).toBeNull()
		}
	})
})

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator

describe("refresh controls scene", () => {
	it("a picked cadence reaches the page and the trigger shows it; Reload reports the click", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Host, OFF)
				s.expect(role("button", { name: "Auto-refresh off" }))
					.toHaveText("Off")
					.childEmit(Menu, MenuEvents.SelectedRadio({ value: "60" }))
					.expect(role("button", { name: "Auto-refresh every 1m" }))
					.toHaveAttribute("title", "Reloading every 1m")
					.click(role("button", { name: "Reload" }))
					.expect(Locator.text("reloads 1"))
					.toExist()
			}),
		))

	it("an item that is not a cadence is ignored", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Host, { ...OFF, seconds: 30 })
				s.childEmit(Menu, MenuEvents.SelectedItem({ value: "60" }))
					.expect(role("button", { name: "Auto-refresh every 30s" }))
					.toExist()
			}),
		))
})
