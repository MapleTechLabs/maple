import { expect, it } from "vitest"
import { datasources, pipes } from "../generated/tinybird-project-manifest"
import { Array as Arr, Option, String as Str } from "effect"

it("Tinybird Events API schema compatibility", () => {
	// never combines JSONPaths with aggregate-state column types
	for (const datasource of datasources) {
		if (!Str.includes("`json:$")(datasource.content)) continue

		expect.soft(datasource.content, datasource.name).not.toMatch(/\b(?:Simple)?AggregateFunction\s*\(/)
	}

	// Tinybird rejects a new trigger datasource on an existing materialized pipe, so the two views
	// that moved from traces to error_events have new names, and the old names must not come back.
	const retired = Arr.filter(pipes, ({ name }) =>
		Arr.contains(["error_events_by_time_mv", "error_fingerprint_lineage_mv"], name),
	)
	expect.soft(retired).toEqual([])

	// plans the fingerprint once per insert into traces: the other error views read its result
	for (const name of [
		"error_events_by_time_cascade_mv",
		"error_fingerprint_lineage_cascade_mv",
		"error_fingerprints_minutely_mv",
	]) {
		const pipe = Option.getOrUndefined(Arr.findFirst(pipes, (candidate) => candidate.name === name))
		expect.soft(pipe?.content, name).toContain("FROM error_events")
		expect.soft(pipe?.content, name).not.toContain("FROM traces")
	}
})
