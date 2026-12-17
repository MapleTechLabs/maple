import { Array as Arr, Effect, Option, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { buildTinybirdProjectManifest } from "./project-manifest"
import { RETENTION_ROLLOUT_PENDING } from "./retention-rollout"

// Once the RetentionDays deploy is live in every workspace, set RETENTION_ROLLOUT_PENDING to
// false: these hold the one-shot config to it, so the flip reverts all of it at once.
describe("RetentionDays rollout config", () => {
	const manifest = Effect.runSync(buildTinybirdProjectManifest)
	const forwardQueryOf = (content: string) => Str.split(content, "FORWARD_QUERY >\n")[1] ?? ""
	const contentOf = (resources: typeof manifest.datasources, name: string) =>
		Option.map(
			Arr.findFirst(resources, (resource) => resource.name === name),
			(resource) => resource.content,
		)

	it("stamps existing rows in forward queries only while the rollout is pending", () => {
		const stamping = Arr.filter(manifest.datasources, (datasource) =>
			Str.includes("AS RetentionDays")(forwardQueryOf(datasource.content)),
		)
		expect(Arr.isArrayNonEmpty(stamping)).toBe(RETENTION_ROLLOUT_PENDING)
	})

	// `SELECT *, … AS RetentionDays` emits RetentionDays last, so it only fits a table that ends
	// with it. trace_index no longer does: turning the flag back on fails here until its forward
	// query lists the columns after RetentionDays.
	it("never stamps RetentionDays last onto a datasource with columns after it", () => {
		const schemaOf = (content: string) => Str.split(Str.split(content, "SCHEMA >\n")[1] ?? "", "\n\n")[0]
		const columnsAfterRetentionDays = (content: string) =>
			Arr.drop(
				Arr.dropWhile(
					Arr.flatMap(Str.split(schemaOf(content), "\n"), (line) =>
						Arr.fromNullishOr(/^\s+`?(\w+)`? /.exec(line)?.[1]),
					),
					(name) => name !== "RetentionDays",
				),
				1,
			)
		const trailing = (name: string) =>
			Option.getOrElse(
				Option.map(contentOf(manifest.datasources, name), columnsAfterRetentionDays),
				() => [],
			)
		expect(trailing("trace_index")).toEqual(["SpanCount", "HasRoot", "AllSpansCounted"])
		expect(trailing("trace_list_mv")).toEqual([])
		const misordered = Arr.filter(
			manifest.datasources,
			(datasource) =>
				Str.includes("AS RetentionDays")(forwardQueryOf(datasource.content)) &&
				columnsAfterRetentionDays(datasource.content).length > 0,
		)
		expect(Arr.map(misordered, (datasource) => datasource.name)).toEqual([])
	})

	it("fills the events period on copied spans and session events only while the rollout is pending", () => {
		const filling = Arr.filter(["traces", "session_events"], (name) =>
			Option.exists(contentOf(manifest.datasources, name), (text) =>
				Str.includes("AS EventsRetentionDays")(forwardQueryOf(text)),
			),
		)
		expect(filling).toEqual(RETENTION_ROLLOUT_PENDING ? ["traces", "session_events"] : [])
	})

	it("holds `alter` off the trace views only while the rollout is pending", () => {
		const views = ["service_overview_spans_mv", "ai_trace_index_mv", "scanner_requests_mv"]
		const withAlter = Arr.filter(views, (name) =>
			Option.exists(contentOf(manifest.pipes, name), Str.includes("DEPLOYMENT_METHOD alter")),
		)
		expect(withAlter).toEqual(RETENTION_ROLLOUT_PENDING ? [] : views)
	})

	it("always copies product_events forward, so a deploy never rebuilds it from its sources", () => {
		const content = contentOf(manifest.datasources, "product_events")
		expect(Option.exists(content, (text) => forwardQueryOf(text) !== "")).toBe(true)
	})
})
