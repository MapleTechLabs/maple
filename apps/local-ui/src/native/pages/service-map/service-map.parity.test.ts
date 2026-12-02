// Baselines: the Foldkit Local service map's HTML per state, written while it still renders.
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import type * as ServiceMap from "@maple/views/service-map/map/service-map"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import type { LocalServiceMapData } from "../../../page/service-map/data"
import { Message } from "../../../page/service-map/message"
import type { Model } from "../../../page/service-map/model"
import { init, update } from "../../../page/service-map/update"
import { view } from "../../../page/service-map/view"
import { foldkitPageHtml, pageContext, TEST_NOW_MS, testContext } from "../../testing/context"
import { FIXTURE_EDGELESS, FIXTURE_EMPTY, FIXTURE_MAP } from "./map-data"
import { firstDbNodeId, pickedMap, revealedMap } from "./map-reveal"

const STORED = { prefs: { minTrafficPct: 0, collapsedNamespaces: [] }, snapshots: [] }

type State = Readonly<{
	name: string
	data: "pending" | "failed" | Readonly<{ value: LocalServiceMapData }>
	isRevealed?: boolean
	selected?: "service" | "db"
	tracesPresence?: PresenceState
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", data: "pending" },
	{ name: "failed", data: "failed" },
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

/** The map as a state leaves it: laid out, then a node picked. */
export const mapOf = (state: State) => (map: Option.Option<ServiceMap.Model>) =>
	Option.map(map, (built) => {
		const laid = state.isRevealed === true ? revealedMap(built) : built
		return state.selected === "service"
			? pickedMap(laid, "checkout-api")
			: state.selected === "db"
				? pickedMap(laid, firstDbNodeId(laid))
				: laid
	})

const settled = (state: State) => {
	const context = testContext(
		"/service-map",
		"",
		state.tracesPresence === undefined ? {} : { presence: { traces: state.tracesPresence } },
	)
	const page = pageContext(context)
	const step = (model: Model, message: Message) => update(model, message, page).model
	const clocked = step(init(page).model, Message.CompletedReadClock({ nowMs: TEST_NOW_MS }))
	const stored = step(clocked, Message.CompletedReadStored({ stored: STORED }))
	const key = stored.data.key ?? ""
	const answered =
		state.data === "pending"
			? stored
			: state.data === "failed"
				? step(
						stored,
						Message.FailedFetchServiceMap({
							key,
							failure: toLoadFailure(new Error("chDB is not running")),
						}),
					)
				: step(
						stored,
						Message.SucceededFetchServiceMap({
							key,
							data: state.data.value,
							fetchedAtMs: TEST_NOW_MS,
						}),
					)
	return { model: { ...answered, maybeMap: mapOf(state)(answered.maybeMap) }, context }
}

describe("local service map baselines", () => {
	it.each(STATES)("$name", async (state) => {
		const { model, context } = settled(state)
		await expect(await foldkitPageHtml(view, model, context)).toMatchFileSnapshot(
			`__parity__/${state.name}.html`,
		)
	})
})
