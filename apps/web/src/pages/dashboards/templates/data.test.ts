import { describe, expect, it } from "vitest"
import { V2DashboardTemplate } from "@maple/domain/http/v2"
import { Array as Arr, Schema } from "effect"
import { computeReadiness } from "./data"

const decodeTemplate = Schema.decodeUnknownSync(Schema.toType(V2DashboardTemplate))

const template = (fields: Record<string, unknown>) =>
	decodeTemplate({
		object: "dashboard_template",
		name: "Template",
		description: "",
		category: "application",
		tags: [],
		requirements: [],
		requirement: null,
		requiredMetricPrefixes: [],
		parameters: [],
		preview: [],
		...fields,
	})

const seen = (...names: ReadonlyArray<string>) =>
	Arr.map(names, (metricName, index) => ({ metricName, lastSeen: `2026-12-17T10:0${index}:00.000Z` }))

const NODE = template({
	id: "nodejs-runtime",
	anyOfMetricPrefixes: ["nodejs.", "v8js.", "process.runtime.nodejs."],
})

describe("computeReadiness with a renamed metric family", () => {
	it("is ready when the org sends the current names only", () => {
		const readiness = computeReadiness([NODE], seen("nodejs.eventloop.delay.max", "v8js.gc.duration"))
		expect(readiness.get("nodejs-runtime")).toMatchObject({
			ready: true,
			missingLabel: null,
			metricCount: 2,
		})
	})

	it("is ready when the org sends an older name only", () => {
		const readiness = computeReadiness([NODE], seen("process.runtime.nodejs.memory.heap.used"))
		expect(readiness.get("nodejs-runtime")).toMatchObject({
			ready: true,
			metricCount: 1,
			lastSeen: "2026-12-17T10:00:00.000Z",
		})
	})

	it("names the current prefix when the org sends none of them", () => {
		const readiness = computeReadiness([NODE], seen("http.server.duration"))
		expect(readiness.get("nodejs-runtime")).toMatchObject({
			ready: false,
			missingLabel: "no nodejs.*",
			prefixLabel: "nodejs.*",
		})
	})

	it("names the family member that arrives, not the current name the org does not send", () => {
		const readiness = computeReadiness([NODE], seen("process.runtime.nodejs.memory.heap.used"))
		expect(readiness.get("nodejs-runtime")?.prefixLabel).toBe("process.runtime.nodejs.*")
	})

	// The runtime templates list the names their widgets read: a metric of the family that no
	// widget charts leaves the template without data, so it is not ready.
	it("is not ready on a metric of the family that the template's names leave out", () => {
		const byName = template({
			id: "nodejs-runtime",
			anyOfMetricPrefixes: ["nodejs.eventloop.delay.max", "process.runtime.nodejs.memory.heap.used"],
		})
		expect(
			computeReadiness([byName], seen("process.runtime.nodejs.eventloop.lag")).get("nodejs-runtime"),
		).toMatchObject({ ready: false, metricCount: 0 })
		expect(
			computeReadiness([byName], seen("process.runtime.nodejs.memory.heap.used")).get("nodejs-runtime"),
		).toMatchObject({ ready: true, prefixLabel: "process.runtime.nodejs.memory.heap.used*" })
	})

	it("still needs every required prefix beside one of the family", () => {
		const both = template({
			id: "both",
			requiredMetricPrefixes: ["http.server."],
			anyOfMetricPrefixes: ["go.", "process.runtime.go."],
		})
		expect(computeReadiness([both], seen("go.goroutine.count")).get("both")?.ready).toBe(false)
		expect(computeReadiness([both], seen("http.server.duration")).get("both")?.ready).toBe(false)
		expect(
			computeReadiness([both], seen("http.server.duration", "process.runtime.go.goroutines")).get(
				"both",
			)?.ready,
		).toBe(true)
	})

	it("reads a template from an API older than the field as before", () => {
		const postgres = template({ id: "postgres", requiredMetricPrefixes: ["postgresql."] })
		expect(postgres.anyOfMetricPrefixes).toBeUndefined()
		expect(computeReadiness([postgres], seen("postgresql.backends")).get("postgres")?.ready).toBe(true)
		expect(computeReadiness([postgres], seen("go.goroutine.count")).get("postgres")?.ready).toBe(false)
	})
})
