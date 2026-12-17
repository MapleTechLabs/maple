import { Array as Arr, Option, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { pipes } from "../generated/tinybird-project-manifest"

// A view on a raw table that loses `alter` is rebuilt on its next change, which replays that table.
const VIEWS = [
	"metric_resources_sum_mv",
	"metric_resources_gauge_mv",
	"metric_resources_histogram_mv",
	"metric_resources_exp_histogram_mv",
	"span_links_mv",
]

const deploysByAlter = (view: string): boolean =>
	Option.exists(
		Arr.findFirst(pipes, (pipe) => pipe.name === view),
		(pipe) => Str.includes("DEPLOYMENT_METHOD alter")(pipe.content),
	)

describe("views that fill forward from a raw table", () => {
	it("deploy by alter", () => {
		expect(Arr.filter(VIEWS, (view) => !deploysByAlter(view))).toEqual([])
	})
})
