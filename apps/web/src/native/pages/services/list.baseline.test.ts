// Baselines: the Foldkit /services page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/services/list/message"
import type { Model } from "../../../page/services/list/model"
import { init, update } from "../../../page/services/list/update"
import { view } from "../../../page/services/list/view"
import type { ServicesSearch } from "../../../route/search"
import type { HealthIncident } from "../../../page/kit/service-health"
import type { V2AnomalyServiceCount } from "@maple/domain/http/v2"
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
	SERVICES_WINDOW,
	sparklinesFor,
} from "./list-fixture-data"
import type { ServiceRow, ServicesFacets } from "./list-data"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const CONTEXT: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const FAILURE = toLoadFailure(new Error("The warehouse is unreachable"))

type Search = typeof ServicesSearch.Type

const step = (context: PageContext) => (model: Model, message: Message) =>
	update(model, message, context).model

const html = (model: Model, context: PageContext) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "page",
			model,
			view,
			viewInputs: { context },
			toParentMessage: (m) => m,
		}),
	)

const windowed = (search: Search, context: PageContext): Model =>
	step(context)(
		init({ search }, context).model,
		Message.CompletedResolveWindow({ window: SERVICES_WINDOW, nowMs: SERVICES_NOW, mode: "Load" }),
	)

type Answers = Readonly<{
	overview?: ReadonlyArray<ServiceRow> | "failed"
	facets?: ServicesFacets | "failed"
	incidents?: ReadonlyArray<HealthIncident> | "failed"
	anomalies?: ReadonlyArray<V2AnomalyServiceCount>
	withBaseline?: boolean
	withCommits?: boolean
	presence?: "present" | "absent"
}>

const answered = (search: Search, answers: Answers, context: PageContext = CONTEXT): Model => {
	const base = windowed(search, context)
	const rows = answers.overview === "failed" ? [] : (answers.overview ?? [])
	const messages: ReadonlyArray<Message> = [
		...(answers.overview === undefined
			? []
			: [
					Message.CompletedFetchOverview({
						key: base.overview.key ?? "",
						result:
							answers.overview === "failed"
								? Result.fail(FAILURE)
								: Result.succeed(answers.overview),
					}),
					Message.CompletedFetchSparklines({
						key: base.sparklines.key ?? "",
						result: Result.succeed(sparklinesFor(rows)),
					}),
					Message.CompletedFetchAnomalies({
						key: base.anomalies.key ?? "",
						result: Result.succeed(answers.anomalies ?? []),
					}),
				]),
		...(answers.facets === undefined
			? []
			: [
					Message.CompletedFetchFacets({
						key: base.facets.key ?? "",
						result:
							answers.facets === "failed"
								? Result.fail(FAILURE)
								: Result.succeed(answers.facets),
					}),
				]),
		...(answers.incidents === undefined
			? []
			: [
					answers.incidents === "failed"
						? Message.FailedLoadIncidents({ orgId })
						: Message.UpdatedIncidents({ orgId, incidents: answers.incidents }),
				]),
		...(answers.withBaseline === true
			? [
					Message.CompletedFetchBaseline({
						key: base.baseline.key ?? "",
						result: Result.succeed(BASELINES),
					}),
				]
			: []),
		...(answers.presence === undefined
			? []
			: [
					Message.CompletedLoadSignalPresence({
						result: Result.succeed({
							traces:
								answers.presence === "absent"
									? { status: "absent" as const, lastSeenMs: null }
									: { status: "present" as const, lastSeenMs: SERVICES_NOW - 60_000 },
						}),
					}),
				]),
		Message.CompletedLoadChartRuntime(),
		Message.ResolvedThemeColors({ colors: {} }),
		Message.PaintedTable(),
	]
	const settled = Arr.reduce(messages, base, step(context))
	return answers.withCommits === true
		? step(context)(
				settled,
				Message.CompletedFetchCommitSummaries({
					key: settled.commitSummaries.key ?? "",
					result: Result.succeed(COMMIT_SUMMARIES),
				}),
			)
		: settled
}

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

/** Each state: its name, URL search, reads answered and whether the org pins `shop`. */
export const LIST_STATES: ReadonlyArray<readonly [string, Search, Answers, boolean]> = [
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

describe("services list baselines", () => {
	it.each(LIST_STATES)("%s", async (state, search, answers, isPinned) => {
		const context = isPinned ? { ...CONTEXT, pinnedNamespace: "shop" } : CONTEXT
		await expect(await html(answered(search, answers, context), context)).toMatchFileSnapshot(
			`./__parity__/list-${state}.html`,
		)
	})
})
