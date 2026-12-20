import { AsyncResult } from "effect/reactivity"
import { declutterGraph } from "@maple/views/service-map/map/graph"
import { edgeRate } from "@maple/views/service-map/graph/service-map-utils"
import { Array as Arr } from "effect"
import { assert, expect, it } from "vitest"
import { fleetDeployment } from "../../lab/deployments-fixture"
import { MAP_RUNTIMES_BUNDLE } from "../../lab/service-map-runtimes-fixture"
import { MapBundleBox } from "./data"
import { currentWiring } from "./DeclaredBindings"
import { serviceMapFixtureProps } from "./fixtures"
import { MAP_FACETS_WINDOW, MAP_NOW, MAP_WINDOW } from "./states"
import { NO_INPUTS, scopedRows, sourceGraphOf } from "./derive"
import { deploymentHref } from "../../kit/deployment-links"
import { indexWiring, withWiring } from "./wiring"

const fleet = fleetDeployment(MAP_NOW)

it("attributes both ends of each wiring comparison to explicitly mapped services", () => {
	const { services } = indexWiring([fleet], MAP_RUNTIMES_BUNDLE)
	expect(services.get("fleet-web")).toEqual({
		deployment: fleet,
		confirmed: 1,
		declaredOnly: 0,
		observedOnly: 1,
	})
	expect(services.get("fleet-gateway")).toEqual({
		deployment: fleet,
		confirmed: 1,
		declaredOnly: 1,
		observedOnly: 0,
	})
	expect(services.get("fleet-api")).toEqual({
		deployment: fleet,
		confirmed: 0,
		declaredOnly: 0,
		observedOnly: 2,
	})
	expect(services.has("example-site")).toBe(false)
	expect(indexWiring([{ ...fleet, snapshot: null }], MAP_RUNTIMES_BUNDLE).services.size).toBe(0)
})

it("keeps the newest recorded snapshot even if a failed deployment only partially applied", () => {
	const partial = { ...fleet, stack: "new-stack", outcome: "failed" as const, release: null }
	const { services } = indexWiring([partial, fleet], MAP_RUNTIMES_BUNDLE)
	expect(services.get("fleet-web")?.deployment).toBe(partial)
})

it("reuses the card action while panning and drops it when the retained traffic no longer matches", () => {
	const fixture = serviceMapFixtureProps("org_acme", {})
	const props = { ...fixture, context: { ...fixture.context, canReadDeployments: true } }
	const queries = {
		topology: AsyncResult.success([fleet]),
		bundle: AsyncResult.success(
			new MapBundleBox(MAP_RUNTIMES_BUNDLE, { ...MAP_WINDOW, deploymentEnv: "production" }),
		),
		windows: AsyncResult.success({ window: MAP_WINDOW, facetsWindow: MAP_FACETS_WINDOW, nowMs: MAP_NOW }),
		facets: AsyncResult.success(["production", "staging"]),
	}
	const current = currentWiring(props, queries)
	expect(current).not.toBeNull()
	expect(currentWiring(fixture, queries)).toBeNull()
	expect(
		currentWiring({ ...props, context: { ...props.context, pinnedNamespace: "fleet" } }, queries),
	).toBeNull()
	expect(currentWiring(props, queries)?.serviceAction).toBe(current?.serviceAction)
	expect(currentWiring({ ...props, search: { environment: "staging" } }, queries)).toBeNull()
	expect(
		currentWiring(props, {
			...queries,
			windows: AsyncResult.success({
				window: MAP_FACETS_WINDOW,
				facetsWindow: MAP_FACETS_WINDOW,
				nowMs: MAP_NOW,
			}),
		}),
	).toBeNull()
	expect(currentWiring(props, { ...queries, topology: AsyncResult.success([]) })).toBeNull()
})

const fleetMap = () => {
	const rows = scopedRows(MAP_RUNTIMES_BUNDLE, null)
	assert.isNotNull(rows)
	return sourceGraphOf({ ...NO_INPUTS, bundle: MAP_RUNTIMES_BUNDLE }, rows, MAP_WINDOW)
}

it("keeps measured rates and links only the snapshot declaring that direction of the call", () => {
	assert.isDefined(fleet.snapshot)
	assert.isNotNull(fleet.snapshot)
	const newer = { ...fleet, stack: "new-stack", snapshot: { ...fleet.snapshot, edges: [] } }
	const graph = fleetMap()
	const wired = withWiring(graph, indexWiring([newer, fleet], MAP_RUNTIMES_BUNDLE))
	const calls = Arr.map(wired.flowEdges, (edge) => edge.data?.wiring)
	expect(calls).toMatchObject([
		{
			status: "confirmed",
			declaration: {
				binding: "GATEWAY",
				deployment: "fleet/prd · 9b2f0d1",
				href: deploymentHref(fleet.id),
			},
		},
		{ status: "observedOnly" },
		{ status: "observedOnly" },
		undefined,
		{ status: "declaredOnly", declaration: { binding: "SEARCH", href: deploymentHref(fleet.id) } },
	])
	expect(calls[1]?.declaration).toBeUndefined()
	expect(Arr.map(wired.flowEdges, (e) => edgeRate(e.data))).toEqual([
		...Arr.map(graph.flowEdges, (e) => edgeRate(e.data)),
		0,
	])
	expect(wired.rawNodes.at(-1)?.data).toMatchObject({ label: "fleet-search", declaredOnly: true })
	expect(graph.services).not.toContain("fleet-search")
})

it("keeps idle links out of traffic filters and avoids binding links on collapsed namespaces", () => {
	const graph = withWiring(fleetMap(), indexWiring([fleet], MAP_RUNTIMES_BUNDLE))
	const filtered = declutterGraph(
		graph,
		{ minTrafficPct: 1, focus: null, collapsedNamespaces: [] },
		new Set(),
	)
	expect(Arr.some(filtered.nodes, (n) => n.id === "fleet-search")).toBe(false)
	const collapsed = declutterGraph(
		graph,
		{ minTrafficPct: 0, focus: null, collapsedNamespaces: ["fleet"] },
		new Set(),
	)
	expect(Arr.findFirst(collapsed.edges, (e) => e.target === "fleet-search")).toMatchObject({
		value: { data: { wiring: { status: "declaredOnly" } } },
	})
	expect(Arr.some(collapsed.edges, (e) => e.data?.wiring?.declaration !== undefined)).toBe(false)
})
