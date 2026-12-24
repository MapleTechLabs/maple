/** The errors hub's lab states: what each one's reads answer and the Model it opens on. */
import type { V2ErrorIssue } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Effect, String as Str } from "effect"
import type { ErrorsSearch } from "../../route/search"
import type { HubAnswers, HubSeed } from "./hub-fixtures"
import {
	HUB_ENVIRONMENTS,
	HUB_INVESTIGATIONS,
	HUB_ISSUES,
	HUB_SERVICE_COUNTS,
	HUB_SUMMARY,
	hubIssue,
	hubSpark,
	hubVolume,
	ISSUE_IDS,
	issuePage,
} from "./hub-fixture-wire"

export const HUB_LAB_ITEMS = [
	"loaded",
	"sections",
	"loading",
	"failed",
	"empty",
	"no-traces",
	"filtered-empty",
	"search-empty",
	"load-more",
	"load-more-failed",
	"selected",
	"picker",
	"severity-confirm",
] as const
export type HubLabItem = (typeof HUB_LAB_ITEMS)[number]

export type HubLabData = "demo" | "worst"

export type HubLabState = Readonly<{
	search: typeof ErrorsSearch.Type
	answers: HubAnswers
	seed: HubSeed
}>

const LONG = Str.repeat(4)("x")

/** The worst case: long names and messages, unbroken tokens, huge counts. */
const worstIssues: ReadonlyArray<V2ErrorIssue> = Arr.map(Arr.range(0, 3), (index) =>
	hubIssue(index, {
		service_name: `payments-reconciliation-worker-eu-central-${index}-canary-${LONG}`,
		exception_type: "UnhandledPromiseRejectionWarningFromDeeplyNestedAsyncGenerator",
		exception_message: `${Str.repeat(3)("connection to upstream postgres://reconciliation-primary.internal:5432 refused ")}${Str.repeat(8)("0123456789abcdef")}`,
		occurrence_count: Num.sum(98_765_432, index),
		comment_count: 1_204,
		open_pull_request_count: 37,
	}),
)

/** One issue per part of the impact list: new, back after a fix, earlier, and an alert. */
const sectionIssues: ReadonlyArray<V2ErrorIssue> = [
	hubIssue(0, {
		first_seen_at: "2026-10-01T09:00:00.000Z",
		exception_type: "@acme/billing/CardDeclinedError",
		exception_message: "card declined by issuer",
	}),
	hubIssue(1, { workflow_state: "regressed", regression_count: 1 }),
	hubIssue(2, { exception_type: "@acme/http/PoolTimeoutError", exception_message: "" }),
	hubIssue(3, {
		kind: "alert",
		exception_type: "High error rate",
		exception_message: "error_rate gt 0.05",
	}),
]

const failure = (data: HubLabData) =>
	toLoadFailure(
		new Error(
			data === "worst"
				? "upstream connect error or disconnect/reset before headers. reset reason: connection termination, transport failure reason: delayed connect error: 111 (ECONNREFUSED) while reading /v2/error_issues?limit=50&sort=last_seen"
				: "The API is down",
		),
	)

const settled = (overrides: HubAnswers = {}): HubAnswers => ({
	presence: Effect.succeed({ traces: { status: "present", lastSeenMs: null } }),
	summary: Effect.succeed(HUB_SUMMARY),
	serviceCounts: Effect.succeed(HUB_SERVICE_COUNTS),
	environments: Effect.succeed(HUB_ENVIRONMENTS),
	investigations: Effect.succeed(HUB_INVESTIGATIONS),
	...overrides,
})

const loaded = (
	issues: ReadonlyArray<V2ErrorIssue>,
	nextCursor: string | null = null,
	later: HubAnswers["page"] = () => null,
): HubAnswers =>
	settled({
		page: (query) =>
			query.cursor === undefined ? Effect.succeed(issuePage(issues, nextCursor)) : later(query),
		volume: Effect.succeed(hubVolume(issues)),
		spark: Effect.succeed(hubSpark(issues)),
	})

const RAIL: HubSeed = { isFilterRailMounted: true }

export const hubLabState = (item: HubLabItem, data: HubLabData): HubLabState => {
	const issues = data === "worst" ? worstIssues : HUB_ISSUES
	const empty = settled({ page: () => Effect.succeed(issuePage([])) })
	switch (item) {
		case "loaded":
			return { search: {}, answers: loaded(issues), seed: RAIL }
		case "sections":
			return { search: {}, answers: loaded(sectionIssues), seed: RAIL }
		case "loading":
			return { search: {}, answers: {}, seed: {} }
		case "failed":
			return { search: {}, answers: settled({ page: () => Effect.fail(failure(data)) }), seed: RAIL }
		case "empty":
			return { search: {}, answers: empty, seed: RAIL }
		case "no-traces":
			return {
				search: {},
				answers: {
					...empty,
					presence: Effect.succeed({ traces: { status: "absent", lastSeenMs: null } }),
				},
				seed: RAIL,
			}
		case "filtered-empty":
			return { search: { service: "payment-svc" }, answers: empty, seed: RAIL }
		case "search-empty":
			return { search: { q: "timeout" }, answers: empty, seed: RAIL }
		case "load-more":
			return { search: {}, answers: loaded(issues, "cursor_2"), seed: RAIL }
		case "load-more-failed":
			return {
				search: {},
				answers: loaded(issues, "cursor_2", () => Effect.fail(failure(data))),
				seed: { ...RAIL, cursors: ["cursor_2"] },
			}
		case "selected":
			return {
				search: {},
				answers: loaded(issues),
				seed: { ...RAIL, selectedIds: [ISSUE_IDS[0], ISSUE_IDS[1]], selectionAnchor: ISSUE_IDS[1] },
			}
		case "picker":
			return {
				search: {},
				answers: loaded(issues),
				seed: { ...RAIL, focusedId: ISSUE_IDS[1], picker: { issueId: ISSUE_IDS[1], kind: "state" } },
			}
		case "severity-confirm":
			return {
				search: {},
				answers: loaded(issues),
				seed: {
					...RAIL,
					selectedIds: [ISSUE_IDS[0], ISSUE_IDS[1]],
					pendingSeverity: {
						severity: "critical",
						ids: [ISSUE_IDS[0], ISSUE_IDS[1]],
						isBulk: true,
						destinationIds: ["dest_oncall"],
					},
				},
			}
	}
}
