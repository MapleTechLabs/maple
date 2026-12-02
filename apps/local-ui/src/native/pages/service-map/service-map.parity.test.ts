// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each Local `/service-map` state's HTML is held to the baseline the Foldkit page drew before it
// was removed (`__parity__/<state>.html`): the map built from the rows, laid out and measured.
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { componentHtml } from "@maple/views/parity/render"
import type * as ServiceMap from "@maple/views/service-map/map/service-map"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import type { LocalServiceMapData } from "./data"
import { builtMap, localServiceMapFixtureLayer, type MapAnswer, mapModel, mapProps } from "./fixtures"
import { localServiceMapProbe } from "./LocalServiceMapPage"
import { FIXTURE_EDGELESS, FIXTURE_EMPTY, FIXTURE_MAP } from "./map-data"
import { firstDbNodeId, pickedMap, revealedMap } from "./map-reveal"

type State = Readonly<{
	name: string
	data: MapAnswer
	isRevealed?: boolean
	selected?: "service" | "db"
	tracesPresence?: PresenceState
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", data: "never" },
	{ name: "failed", data: { fail: toLoadFailure(new Error("chDB is not running")) } },
	{ name: "empty", data: { value: FIXTURE_EMPTY } },
	{
		name: "empty-absent",
		data: { value: FIXTURE_EMPTY },
		tracesPresence: { status: "absent", lastSeenMs: null },
	},
	{ name: "laying-out", data: { value: FIXTURE_MAP } },
	{ name: "revealed", data: { value: FIXTURE_MAP }, isRevealed: true },
	{ name: "edgeless", data: { value: FIXTURE_EDGELESS }, isRevealed: true },
	{ name: "selected-service", data: { value: FIXTURE_MAP }, isRevealed: true, selected: "service" },
	{ name: "selected-db", data: { value: FIXTURE_MAP }, isRevealed: true, selected: "db" },
]

const mapOf = (state: State, data: LocalServiceMapData): ServiceMap.Model => {
	const built = builtMap(data)
	const laid = state.isRevealed === true ? revealedMap(built) : built
	return state.selected === "service"
		? pickedMap(laid, "checkout-api")
		: state.selected === "db"
			? pickedMap(laid, firstDbNodeId(laid))
			: laid
}

describe("local service map parity", () => {
	it.each(STATES)("$name", async (state) => {
		const map =
			typeof state.data === "object" && "value" in state.data
				? Option.some(mapOf(state, state.data.value))
				: Option.none()
		const html = await componentHtml(
			localServiceMapProbe(mapModel(map)),
			mapProps("", state.tracesPresence),
			localServiceMapFixtureLayer(state.data),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
