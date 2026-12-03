// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The palette's picks, ported from `shell/palette/palette.test.ts`: a pick (Enter, or the list's pick) of a
// link navigates and of an action runs it; a click on a link only closes (the link navigates); the services
// are read for the open org. The ranking itself is shared (`shownFor`) and stays tested there.
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { CommandPaletteNoDeps, PaletteEvents, PaletteMessage } from "./CommandPalette"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PROPS = {
	orgId: "org_1",
	dashboards: [{ id: "dsh_1", name: "Checkout health", updated_at: "2026-10-01" }],
	favorites: [],
	theme: "dark" as const,
	visibleFlagged: ["/security"],
	audience: "operator" as const,
}

const opened = Effect.gen(function* () {
	const s = yield* Story.make(CommandPaletteNoDeps, PROPS)
	s.loaded("services", { data: [{ name: "storefront", count: 3 }] })
	return s
})

describe("command palette", () => {
	it("reads the services of the open org", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(CommandPaletteNoDeps, PROPS)
				assert.deepStrictEqual(
					Arr.map(s.queryInfo, (query) => query.args),
					[{ orgId: "org_1" }],
				)
				s.loaded("services", { data: [] })
			}),
		))

	it("a picked link navigates and a picked action runs", () =>
		story(
			Effect.gen(function* () {
				const s = yield* opened
				s.send(PaletteMessage.ChangedQuery({ value: "logs" }))
				assert.strictEqual(s.model.query, "logs")
				s.send(PaletteMessage.PickedEntry({ id: "nav:/settings" })).emitted(
					PaletteEvents.Navigated({ href: "/settings" }),
				)
				s.send(PaletteMessage.PickedEntry({ id: "service:storefront" })).emitted(
					PaletteEvents.Navigated({ href: "/services/storefront" }),
				)
				s.send(PaletteMessage.PickedEntry({ id: "action:toggle-theme" })).emitted(
					PaletteEvents.RanAction({ action: "ToggleTheme" }),
				)
			}),
		))

	it("clicking a link only closes (the link navigates); an action runs; an unknown pick does nothing", () =>
		story(
			Effect.gen(function* () {
				const s = yield* opened
				s.send(PaletteMessage.ClickedEntry({ id: "nav:Overview" })).emitted(PaletteEvents.Closed())
				s.send(PaletteMessage.ClickedEntry({ id: "action:toggle-theme" })).emitted(
					PaletteEvents.RanAction({ action: "ToggleTheme" }),
				)
				s.send(PaletteMessage.PickedEntry({ id: "nav:Nowhere" }))
				assert.deepStrictEqual(s.current.emitted, [])
			}),
		))

	it("Escape, the backdrop or the dismiss button closes it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* opened
				s.send(PaletteMessage.RequestedClose()).emitted(PaletteEvents.Closed())
				assert.strictEqual(s.model.query, "")
			}),
		))
})
