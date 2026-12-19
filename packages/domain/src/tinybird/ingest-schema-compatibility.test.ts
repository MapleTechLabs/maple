import { expect, it } from "vitest"
import { datasources, pipes } from "../generated/tinybird-project-manifest"
import { Array as Arr, Option, String as Str } from "effect"

it("Tinybird Events API schema compatibility", () => {
	// never combines JSONPaths with aggregate-state column types
	for (const datasource of datasources) {
		if (!Str.includes("`json:$")(datasource.content)) continue

		expect.soft(datasource.content, datasource.name).not.toMatch(/\b(?:Simple)?AggregateFunction\s*\(/)
	}

	// keeps deployed materialized-pipe triggers stable
	const timeOrderedErrors = Option.getOrUndefined(
		Arr.findFirst(pipes, ({ name }) => name === "error_events_by_time_mv"),
	)
	const minutelyErrors = Option.getOrUndefined(
		Arr.findFirst(pipes, ({ name }) => name === "error_fingerprints_minutely_mv"),
	)

	// Tinybird rejects changing the trigger datasource of an existing
	// materialized pipe. This long-lived pipe was deployed from traces.
	expect.soft(timeOrderedErrors?.content).toContain("FROM traces")
	expect.soft(timeOrderedErrors?.content).not.toContain("FROM error_events")

	// New rollups may cascade from an existing projection without mutating the
	// trigger of that projection's established sibling pipe.
	expect.soft(minutelyErrors?.content).toContain("FROM error_events")
	expect.soft(minutelyErrors?.content).toContain("DATASOURCE error_fingerprints_minutely")
})
