import { Array as Arr, Option, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import type { DeploymentEdge, DeploymentResource } from "@maple/domain/deployments"
import { wiringLabel, wiringLayout } from "./deployment-wiring"

const resources: ReadonlyArray<DeploymentResource> = [
	{ fqn: "api", type: "Cloudflare.Worker", status: "updated", service: "shop-api", ids: {} },
	{ fqn: "web", type: "Cloudflare.Worker", status: "updated", ids: {} },
	{ fqn: "orders", type: "Cloudflare.Queues.Queue", status: "created", ids: {} },
	{ fqn: "images", type: "Cloudflare.R2.Bucket", status: "created", ids: {} },
]
const edges: ReadonlyArray<DeploymentEdge> = [
	{ from: "web", to: "api", kind: "depends_on" },
	{ from: "web", to: "api", kind: "service", via: "API" },
	{ from: "api", to: "orders", kind: "queue", via: "ORDERS" },
	{ from: "orders", to: "api", kind: "queue_consumer" },
	{ from: "api", to: "images", kind: "r2_bucket", via: "IMAGES" },
	{ from: "api", to: "external:hyperdrive/ad4c487838594b89", kind: "hyperdrive", via: "DB" },
]

describe("wiringLayout", () => {
	it("puts binders on the left, bound resources on the right with externals last, and skips deploy ordering", () => {
		const layout = wiringLayout(resources, edges)
		expect(Arr.map(layout.sources, (n) => n.id)).toEqual(["api", "orders", "web"])
		expect(Arr.map(layout.targets, (n) => n.label)).toEqual(["images", "Hyperdrive ad4c48"])
		expect(layout.paths).toHaveLength(5)
		expect(layout.sources[0]?.service).toBe("shop-api")
		expect(layout.tones).toEqual(["service", "queue", "storage", "database"])
	})

	it("draws an edge between two binders as an arc that returns to the left column", () => {
		const layout = wiringLayout(resources, edges)
		const arc = Option.getOrUndefined(
			Arr.findFirst(layout.paths, (p) => Str.startsWith("web → api")(p.title)),
		)
		expect(arc?.d).toMatch(new RegExp(`^M${layout.leftX + 4} .* ${layout.leftX + 4} \\d+(\\.\\d+)?$`))
	})

	it("keeps a minimum height for an empty graph", () => {
		expect(wiringLayout([], []).height).toBeGreaterThan(0)
	})

	it("names an external source without its prefix, as it names an external target", () => {
		const layout = wiringLayout(resources, [
			{ from: "external:queue/abc123", to: "api", kind: "queue_consumer" },
		])
		expect(Arr.map(layout.paths, (p) => p.title)).toEqual(["queue/abc123 → api (Consumes)"])
	})
})

describe("wiringLabel", () => {
	it("names externals without the prefix", () => {
		expect(wiringLabel("external:workers-ai")).toBe("workers-ai")
		expect(wiringLabel("api#ChatSession")).toBe("api#ChatSession")
	})
})
