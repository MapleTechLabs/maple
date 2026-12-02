import * as ServiceMap from "@maple/views/service-map/map/service-map"
import { Option, Array as Arr } from "effect"
import { expect as expectView, given, scene, text, withViewInputs } from "foldkit/scene"
import { describe, expect, test } from "vitest"
import { type PageContext, PageOutMessage } from "../contract"
import type { PageViewInputs } from "../kit/inputs"
import { FetchServiceMap, ReadClock, ReadStored, SaveViewPrefs } from "./command"
import type { LocalServiceMapData } from "../../native/pages/service-map/data"
import { Message } from "./message"
import type { Model } from "./model"
import { init, update } from "./update"
import { view as pageView } from "./view"

const NOW = Date.parse("2026-10-01T12:00:30Z")

const context: PageContext = {
	env: { apiBase: "", port: "4318", otlpEndpoint: "http://127.0.0.1:4318", isHosted: false },
	location: { path: "/service-map", search: "" },
	rememberedRange: "1h",
	timeFormat: { locale: "en-US", timeZone: "UTC" },
	canGoBack: false,
}
const inputs: PageViewInputs = {
	context,
	presenceOf: () => ({ status: "absent", lastSeenMs: null }),
	presenceNowMs: NOW,
	clockMs: 0,
	hasNewDataSince: () => false,
}
const view = withViewInputs(pageView, inputs)()
const pageUpdate = (model: Model, message: Message) => update(model, message, context)

const edge = (sourceService: string, targetService: string) => ({
	sourceService,
	targetService,
	callCount: 30,
	estimatedCallCount: 30,
	errorCount: 0,
	errorRate: 0,
	avgDurationMs: 12,
	maxDurationMs: 40,
	hasSampling: false,
	samplingWeight: 1,
})

const mapData = (edges: LocalServiceMapData["edges"]): LocalServiceMapData => ({
	edges,
	dbEdges: [],
	overviews: [],
	platforms: new Map(),
	identities: new Map(),
	runtimes: new Map(),
})
const twoServices = mapData([edge("storefront", "checkout-api")])
const noServices = mapData([])

/** Entered, anchored and the stored state read: the map request in flight. */
const requested = (): Model => {
	const anchored = pageUpdate(init(context).model, Message.CompletedReadClock({ nowMs: NOW })).model
	return pageUpdate(
		anchored,
		Message.CompletedReadStored({
			stored: { prefs: { minTrafficPct: 0, collapsedNamespaces: [] }, snapshots: [] },
		}),
	).model
}

const answered = (data: LocalServiceMapData) => {
	const base = requested()
	return pageUpdate(
		base,
		Message.SucceededFetchServiceMap({ key: base.data.key ?? "", data, fetchedAtMs: NOW }),
	)
}

const mapOf = (model: Model) => Option.getOrThrow(model.maybeMap)

describe("local service map", () => {
	test("entry reads the clock and the stored layout, then asks the map once", () => {
		expect(Arr.map(init(context).commands, ({ name }) => name)).toEqual(
			expect.arrayContaining([ReadClock.name, ReadStored.name]),
		)
		const anchored = pageUpdate(init(context).model, Message.CompletedReadClock({ nowMs: NOW }))
		expect(Arr.map(anchored.commands ?? [], ({ name }) => name)).toEqual([FetchServiceMap.name])
	})

	test("an answer for a superseded key is dropped and builds no map", () => {
		const base = requested()
		const stale = pageUpdate(
			base,
			Message.SucceededFetchServiceMap({ key: "stale", data: twoServices, fetchedAtMs: NOW }),
		)
		expect(stale.model.data).toEqual(base.data)
		expect(Option.isNone(stale.model.maybeMap)).toBe(true)
	})

	test("a new window reads the result cache first; an older window stands in while it refetches", () => {
		const base = requested()
		const anchored = pageUpdate(init(context).model, Message.CompletedReadClock({ nowMs: NOW }))
		expect(Arr.map(anchored.commands ?? [], ({ args }) => args)).toMatchObject([{ readsCache: true }])
		const cached = { data: twoServices, updatedAtMs: NOW - 3_600_000, isStandIn: true, isFresh: false }
		const found = pageUpdate(base, Message.FoundCachedServiceMap({ key: base.data.key ?? "", cached }))
		expect(mapOf(found.model).source.services).toEqual(["checkout-api", "storefront"])
		expect(found.model.data.isStandIn).toBe(true)
		const refetches = Arr.filter(found.commands ?? [], ({ name }) => name === FetchServiceMap.name)
		expect(Arr.map(refetches, ({ args }) => args)).toMatchObject([
			{ key: base.data.key, readsCache: false },
		])
	})

	test("a fresh cached window is shown without a fetch", () => {
		const base = requested()
		const cached = { data: twoServices, updatedAtMs: NOW, isStandIn: false, isFresh: true }
		const found = pageUpdate(base, Message.FoundCachedServiceMap({ key: base.data.key ?? "", cached }))
		expect(Arr.map(found.commands ?? [], ({ name }) => name)).not.toContain(FetchServiceMap.name)
		expect(found.model.data.updatedAtMs).toBe(NOW)
	})

	test("rows build the graph: two services, one connection, no databases", () => {
		const map = mapOf(answered(twoServices).model)
		expect(map.source.services).toEqual(["checkout-api", "storefront"])
		expect(map.source.rawNodes.length).toBe(2)
	})

	test("an empty map asks for signal presence and renders the on-ramp", () => {
		const result = answered(noServices)
		expect(result.outMessage).toEqual(PageOutMessage.RequestedSignalPresence())
		scene(
			{ update: pageUpdate, view },
			given(result.model),
			expectView(text("No services yet")).toExist(),
		)
	})

	test("focusing a selected service keeps the prefs; showing all traffic is saved", () => {
		const loaded = answered(twoServices).model
		const selected = pageUpdate(
			loaded,
			Message.GotMapMessage({ message: ServiceMap.Message.ClickedNode({ nodeId: "storefront" }) }),
		)
		const focused = pageUpdate(
			selected.model,
			Message.GotMapMessage({ message: ServiceMap.Message.ClickedFocusSelected() }),
		)
		expect(Option.map(mapOf(focused.model).focus, (focus) => focus.serviceId)).toEqual(
			Option.some("storefront"),
		)
		expect(Arr.map(focused.commands ?? [], ({ name }) => name)).not.toContain(SaveViewPrefs.name)
		const filtered = {
			...focused.model,
			maybeMap: Option.some({ ...mapOf(focused.model), minTrafficPct: 5 }),
		}
		const reset = pageUpdate(
			filtered,
			Message.GotMapMessage({ message: ServiceMap.Message.ClickedShowAllTraffic() }),
		)
		expect(mapOf(reset.model).minTrafficPct).toBe(0)
		expect(Arr.map(reset.commands ?? [], ({ name }) => name)).toContain(SaveViewPrefs.name)
	})
})
