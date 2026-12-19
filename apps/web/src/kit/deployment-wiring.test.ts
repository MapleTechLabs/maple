import { Array as Arr, Option, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import type { DeploymentEdge, DeploymentResource } from "@maple/domain/deployments"
import { fitLabel, LABEL_GAP, labelChars, wiringLabel, wiringLayout } from "./deployment-wiring"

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

it("wiringLayout", () => {
	{
		// puts binders on the left, bound resources on the right with externals last, and skips deploy ordering
		const layout = wiringLayout(resources, edges)
		expect.soft(Arr.map(layout.sources, (n) => n.id)).toEqual(["api", "orders", "web"])
		expect.soft(Arr.map(layout.targets, (n) => n.label)).toEqual(["images", "Hyperdrive ad4c48"])
		expect.soft(layout.paths).toHaveLength(5)
		expect.soft(layout.sources[0]?.service).toBe("shop-api")
		expect.soft(layout.sources[0]?.kind).toBe("Cloudflare Worker")
		expect.soft(Arr.map(layout.targets, (n) => n.kind)).toEqual(["R2 bucket", null])
		expect.soft(layout.tones).toEqual(["service", "queue", "storage", "database"])
	}
	{
		// draws an edge between two binders as an arc that returns to the left column
		const layout = wiringLayout(resources, edges)
		const arc = Option.getOrUndefined(
			Arr.findFirst(layout.paths, (p) => Str.startsWith("web → api")(p.title)),
		)
		expect
			.soft(arc?.d)
			.toMatch(new RegExp(`^M${layout.leftX + 4} .* ${layout.leftX + 4} \\d+(\\.\\d+)?$`))
	}

	// keeps a minimum height for an empty graph
	expect.soft(wiringLayout([], []).height).toBeGreaterThan(0)

	{
		// names an external source without its prefix, as it names an external target
		const layout = wiringLayout(resources, [
			{ from: "external:queue/abc123", to: "api", kind: "queue_consumer" },
		])
		expect.soft(Arr.map(layout.paths, (p) => p.title)).toEqual(["queue/abc123 → api (Consumes)"])
	}
})

describe("label budgets", () => {
	it("gives each column only the characters its side of the view holds", () => {
		const layout = wiringLayout([], [])
		const left = labelChars(layout.leftX, "end")
		const right = labelChars(layout.rightX, "start")
		// At a 6.5-unit glyph advance a full-length label stays inside the view on both sides.
		expect(left * 6.5).toBeLessThanOrEqual(layout.leftX - LABEL_GAP)
		expect(right * 6.5).toBeLessThanOrEqual(layout.width - layout.rightX - LABEL_GAP)
		expect(left).toBeLessThan(right)
		expect(fitLabel("orders-consumer · shop-emails", left)).toHaveLength(left)
		expect(fitLabel("api", left)).toBe("api")
	})
})

describe("wiringLabel", () => {
	it("names externals without the prefix", () => {
		expect(wiringLabel("external:workers-ai")).toBe("workers-ai")
		expect(wiringLabel("api#ChatSession")).toBe("api#ChatSession")
	})
})
