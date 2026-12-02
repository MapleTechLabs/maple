// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The 3D viewport's fixtures, for its model and scene tests: two services, their world records. */
import { IsoDateTimeString, serviceBuildingId, WorldDocument, WorldEntityRecord } from "@maple/domain/http"
import * as ToggleGroup from "@maple/views/ui/toggle-group.helpers"
import { Array as Arr, Option, Result, Schema } from "effect"
import { MoveBuilding } from "../../../page/service-map/factory/edits"
import * as Scene3d from "../../../page/service-map/scene3d"
import { NO_INPUTS, type Search, scopedRows, sourceGraphOf } from "./derive"
import { FIXTURE_STORED } from "./fixtures"
import { ServiceMapMessage as Msg } from "./messages"
import { type Bundle, MAP_WINDOW } from "./states"
import { init, searchHref, type ServiceMapModel, type StepContext, update } from "./update"

export const ORG = "org_acme"

const overview = (serviceName: string): Bundle["overview"][number] => ({
	serviceName,
	serviceNamespace: "",
	environment: "production",
	commits: [],
	p50LatencyMs: 10,
	p95LatencyMs: 20,
	p99LatencyMs: 30,
	errorRate: 0,
	throughput: 1,
	tracedThroughput: 1,
	hasSampling: false,
	samplingWeight: 1,
	spanCount: 100,
})

export const TWO_SERVICES: Bundle = {
	edges: [
		{
			sourceService: "checkout",
			targetService: "payments",
			callCount: 120,
			estimatedCallCount: 120,
			errorCount: 0,
			errorRate: 0,
			avgDurationMs: 12,
			maxDurationMs: 40,
			hasSampling: false,
			samplingWeight: 1,
		},
	],
	dbEdges: [],
	dbEdgesTimedOut: false,
	overview: [overview("checkout"), overview("payments")],
	platforms: [],
	workloads: [],
	runtimes: [],
}

export const contextOf = (search: Search): StepContext => ({ orgId: ORG, search })

export const run = (model: ServiceMapModel, messages: ReadonlyArray<Msg>, search: Search = { view: "3d" }) =>
	Arr.reduce(messages, model, (current, message) => update(current, message, contextOf(search)).model)

/** `/service-map?view=3d` with the map built from two services. */
export const loaded3d = (): ServiceMapModel => {
	const rows = Option.getOrThrow(Option.fromNullishOr(scopedRows(TWO_SERVICES, null)))
	return run(init({ view: "3d" }), [
		Msg.ReadSource({
			source: sourceGraphOf({ ...NO_INPUTS, bundle: TWO_SERVICES }, rows, MAP_WINDOW),
			stored: FIXTURE_STORED,
		}),
	])
}

/** A search change, as the route Subscription reports it. */
export const routeTo = (model: ServiceMapModel, search: Search) =>
	run(model, [Msg.ReadRoute({ href: searchHref(search) })], search)

export const scene3d = (message: Scene3d.Message) => Msg.GotScene3dMessage({ message })
export const selectedOf = (model: ServiceMapModel) => Option.flatMap(model.map, (map) => map.selectedId)
export const clickPerspective = (value: string, index: number) =>
	scene3d(
		Scene3d.Message.GotPerspectiveMessage({ message: ToggleGroup.Message.ClickedItem({ value, index }) }),
	)

export const world = (entities: ReadonlyArray<WorldEntityRecord>) =>
	new WorldDocument({ schemaVersion: 1, entities })

export const AT = Schema.decodeSync(IsoDateTimeString)("2026-11-07T12:00:00.000Z")

export const paymentsRecord = (building: "tank" | null, revision: number) =>
	new WorldEntityRecord({
		id: serviceBuildingId("payments"),
		entity: { _tag: "ServiceBuilding", nodeId: "payments", cell: { x: 6, z: 0 }, rotation: 0, building },
		revision,
		updatedAt: AT,
		updatedBy: null,
	})

export const checkoutAt = (x: number, revision: number, building: "shed" | null = null) =>
	new WorldEntityRecord({
		id: serviceBuildingId("checkout"),
		entity: {
			_tag: "ServiceBuilding",
			nodeId: "checkout",
			cell: { x, z: x === 30 ? 0 : 9 },
			rotation: 0,
			building,
		},
		revision,
		updatedAt: AT,
		updatedBy: null,
	})

export const moveCheckout = (x: number) =>
	scene3d(
		Scene3d.Message.EditedWorld({
			command: MoveBuilding.make({ nodeId: "checkout", cell: { x, z: 9 } }),
		}),
	)

/** Theme resolved, the stored world answered, Customize pressed. */
export const customizing = (entities: ReadonlyArray<WorldEntityRecord>) =>
	run(loaded3d(), [
		scene3d(Scene3d.Message.ResolvedTheme({ isDark: false })),
		Msg.CompletedLoadWorld({ orgId: ORG, result: Result.succeed(world(entities)) }),
		scene3d(Scene3d.Message.ClickedCustomize()),
	])
