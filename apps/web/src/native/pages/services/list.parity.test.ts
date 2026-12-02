// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit /services page drew
// (`__parity__/list-<state>.html`, from `list.baseline.test.ts`).
import type { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { HealthIncident } from "../../../page/kit/service-health"
import type { ServicesSearch } from "../../../route/search"
import type { ServiceRow, ServicesFacets } from "./list-data"
import {
	ANOMALIES,
	BASELINES,
	COMMIT_SUMMARIES,
	INCIDENTS,
	PLAIN_FACETS,
	PLAIN_ROWS,
	RICH_FACETS,
	RICH_ROWS,
	SERVICES_NOW,
	sparklinesFor,
} from "./list-fixture-data"
import { servicesListFixtureLayer, servicesListFixtureProps } from "./list-fixtures"
import { ServicesListPageNoDeps } from "./ServicesListPage"

const failure: LoadFailure = toLoadFailure(new Error("The warehouse is unreachable"))

type Search = typeof ServicesSearch.Type

/** As `list.baseline.test.ts` answered the Foldkit page; a missing read is still out. */
type Answers = Readonly<{
	overview?: ReadonlyArray<ServiceRow> | "failed"
	facets?: ServicesFacets | "failed"
	incidents?: ReadonlyArray<HealthIncident> | "failed"
	anomalies?: ReadonlyArray<V2AnomalyServiceCount>
	withBaseline?: boolean
	withCommits?: boolean
	presence?: "present" | "absent"
}>

const out = Effect.never

const nativeHtml = (search: Search, answers: Answers, isPinned: boolean) => {
	const rows =
		answers.overview === undefined ? undefined : answers.overview === "failed" ? [] : answers.overview
	return componentHtml(
		ServicesListPageNoDeps,
		servicesListFixtureProps("org_parity", search, isPinned ? "shop" : null),
		servicesListFixtureLayer({
			overview: () =>
				answers.overview === undefined
					? out
					: answers.overview === "failed"
						? Effect.fail(failure)
						: Effect.succeed(answers.overview),
			sparklines: () => (rows === undefined ? out : Effect.succeed(sparklinesFor(rows))),
			facets: () =>
				answers.facets === undefined
					? out
					: answers.facets === "failed"
						? Effect.fail(failure)
						: Effect.succeed(answers.facets),
			baseline: () => (answers.withBaseline === true ? Effect.succeed(BASELINES) : out),
			// The Foldkit baselines answered the anomalies with the overview.
			anomalies: () => (rows === undefined ? out : Effect.succeed(answers.anomalies ?? [])),
			incidents: answers.incidents ?? null,
			commits: () => (answers.withCommits === true ? Effect.succeed(COMMIT_SUMMARIES) : out),
			presence: () =>
				answers.presence === undefined
					? out
					: Effect.succeed({
							traces:
								answers.presence === "absent"
									? { status: "absent", lastSeenMs: null }
									: { status: "present", lastSeenMs: SERVICES_NOW - 60_000 },
						}),
		}),
	)
}

/** The Foldkit page's HTML per state, as `list.baseline.test.ts` wrote it. */
const BASELINES_HTML: Readonly<Record<string, string>> = import.meta.glob("./__parity__/list-*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

const baseline = (state: string) => BASELINES_HTML[`./__parity__/list-${state}.html`] ?? ""

const PLAIN: Answers = { overview: PLAIN_ROWS, facets: PLAIN_FACETS, incidents: [], presence: "present" }
const RICH: Answers = {
	overview: RICH_ROWS,
	facets: RICH_FACETS,
	incidents: INCIDENTS,
	anomalies: ANOMALIES,
	withBaseline: true,
	withCommits: true,
	presence: "present",
}

/** The states `list.baseline.test.ts` drew, with the same search and answers. */
const STATES: ReadonlyArray<readonly [string, Search, Answers, boolean]> = [
	["loading", {}, {}, false],
	["failed", {}, { overview: "failed", facets: PLAIN_FACETS, incidents: [] }, false],
	["facets-failed", {}, { ...PLAIN, facets: "failed" }, false],
	["loaded-plain", {}, PLAIN, false],
	["loaded-rich", {}, RICH, false],
	["grouped-environment", { groupBy: "environment" }, RICH, false],
	["health-filter", { health: "unhealthy" }, RICH, false],
	[
		"filter-chips",
		{
			excludedEnvironments: ["development"],
			commitShas: [RICH_FACETS.commitShas[2]?.name ?? ""],
			namespaces: ["shop"],
		},
		RICH,
		false,
	],
	["health-gap", {}, { ...PLAIN, incidents: "failed" }, false],
	["empty-unknown-presence", {}, { overview: [], facets: PLAIN_FACETS, incidents: [] }, false],
	["never-received", {}, { overview: [], facets: PLAIN_FACETS, incidents: [], presence: "absent" }, false],
	["empty-filtered", { environments: ["qa"] }, { ...PLAIN, overview: [] }, false],
	[
		"empty-facets",
		{},
		{ ...PLAIN, overview: [], facets: { environments: [], namespaces: [], commitShas: [] } },
		false,
	],
	["pinned", {}, RICH, true],
	["custom-range", { startTime: "2026-09-29 00:00:00", endTime: "2026-09-30 00:00:00" }, PLAIN, false],
]

describe("services list parity", () => {
	it.each(STATES)("%s matches the Foldkit page", async (state, search, answers, isPinned) => {
		const got = await nativeHtml(search, answers, isPinned)
		expect(firstDifference(baseline(state), got)).toBeNull()
	})
})
