import { Array as Arr, Option, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { migration_0080_metric_catalog_key_rollups } from "../clickhouse/migrations/0080_metric_catalog_key_rollups"
import { latestSnapshotStatements } from "../generated/clickhouse-schema"
import { pipes } from "../generated/tinybird-project-manifest"

const VIEWS = [
	"metric_resources_sum_mv",
	"metric_resources_gauge_mv",
	"metric_resources_histogram_mv",
	"metric_resources_exp_histogram_mv",
]

const deploysByAlter = (view: string): boolean =>
	Option.exists(
		Arr.findFirst(pipes, (pipe) => pipe.name === view),
		(pipe) => Str.includes("DEPLOYMENT_METHOD alter")(pipe.content),
	)

/** The view as migration 0080 froze it: what its first warehouse deploy creates. */
const asFirstDeployed = (view: string): string =>
	Option.getOrElse(
		Arr.findFirst(migration_0080_metric_catalog_key_rollups.statements, (stmt) =>
			Str.startsWith(`CREATE MATERIALIZED VIEW IF NOT EXISTS ${view} TO `)(stmt),
		),
		() => `no frozen statement for ${view}`,
	)

const FOLLOW_UP = Arr.join(
	[
		'The four metric_resources_*_mv views deploy without `deploymentMethod: "alter"`, because the',
		"managed warehouse refuses it on a view's first deploy. Once that first deploy is promoted, a",
		'follow-up must set `deploymentMethod: "alter"` on all four in materializations.ts.',
		"Do not edit one of these views before that: without alter a changed view is rebuilt, which",
		"replays every raw metric table. Set alter first (it then makes this test pass), then edit.",
	],
	" ",
)

// Today only this test stands between an edit of these views and a replay of the metric tables.
describe("metric_resources views before they deploy by alter", () => {
	it("are each unchanged since their first deploy, or deploy by alter", () => {
		const unsafe = Arr.filter(
			VIEWS,
			(view) => !deploysByAlter(view) && !Arr.contains(latestSnapshotStatements, asFirstDeployed(view)),
		)
		expect(unsafe, FOLLOW_UP).toEqual([])
	})

	it("switch to alter together, not one at a time", () => {
		const byAlter = Arr.filter(VIEWS, deploysByAlter)
		expect([[], VIEWS], FOLLOW_UP).toContainEqual(byAlter)
	})
})
