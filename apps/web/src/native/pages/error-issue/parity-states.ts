// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The error issue page's parity states: each one's HTML is held to the baseline the Foldkit error issue page drew before it was
// removed (`__parity__/<state>.html`, commit 910a67f2ca). States the Foldkit page reached through
// messages are seeded into the Model here, or answered by the fixture reads.
import { ErrorIssueNotFoundError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Option } from "effect"
import { errorIssueDetailFromV2 } from "../../../data/error-issues"
import {
	emptyGrouping,
	emptySimilar,
	longGrouping,
	populatedGrouping,
	populatedSimilar,
} from "../../../lab/error-grouping-fixture"
import type { ErrorIssueSearch } from "../../../route/search"
import {
	AFFECTED_USERS,
	ALERT_KIND,
	ANOMALIES,
	DONE,
	ESCALATIONS,
	EVENTS,
	GITHUB_CONNECTED,
	GITHUB_DISCONNECTED,
	HELD,
	IN_PROGRESS,
	INVESTIGATIONS,
	ISSUE_ID,
	ISSUE_NOW,
	issueDetail,
	MERGED,
	NO_CONTEXT,
	NO_ESCALATIONS,
	NO_EVENTS,
	NO_PULL_REQUESTS,
	NO_VERIFICATIONS,
	PULL_REQUESTS,
	QUIET,
	stackOf,
	UNATTRIBUTED_USERS,
	VCS_PULL_REQUESTS,
	VERIFICATIONS,
} from "./fixture-wire"
import {
	type IssueAnswers,
	issueFixtureLayer,
	issueFixtureProps,
	type IssueSeed,
	seededIssuePage,
} from "./fixtures"
import { stackIdentityOf } from "./view-overview"

const ORG = "org_parity"

/** The colours the occurrences chart reads off the theme. */
export const ISSUE_COLORS = {
	"--severity-fatal": "#d6409f",
	"--severity-error": "#e5484d",
	"--severity-warn": "#f5a524",
	"--severity-debug": "#0090ff",
	"--primary": "#3e63dd",
	"--muted-foreground": "#8b8d98",
}

const FAILURE = toLoadFailure(new Error("The API is down"))
const NOT_FOUND = toLoadFailure(
	new ErrorIssueNotFoundError({ message: "Error issue not found", issueId: ISSUE_ID }),
)
const ANALYST = Policy.grantsOf(["org:analyst"])

type Search = typeof ErrorIssueSearch.Type
type Detail = Readonly<Record<string, unknown>>

type State = Readonly<{
	search?: Search
	answers: IssueAnswers
	seed?: IssueSeed
	analyst?: boolean
	aiCardGate?: "trial"
}>

const ok = Effect.succeed

/** The issue in, and nothing else answered: the rail and timeline still loading. */
const withDetail = (detail: Detail = {}, extra: IssueAnswers = {}): IssueAnswers => ({
	detail: ok(issueDetail(detail)),
	...extra,
})

/** Every read the page shows answered, the chart's runtime and colours in. */
const loaded = (detail: Detail = {}, extra: IssueAnswers = {}): IssueAnswers => ({
	detail: ok(issueDetail(detail)),
	affectedUsers: ok(AFFECTED_USERS),
	events: ok(NO_EVENTS),
	escalations: ok(NO_ESCALATIONS),
	pullRequests: ok(NO_PULL_REQUESTS),
	verifications: ok(NO_VERIFICATIONS),
	investigations: ok([]),
	anomalies: ok([]),
	githubStatus: ok(GITHUB_CONNECTED),
	chartRuntime: true,
	colors: ISSUE_COLORS,
	...extra,
})

/** The rail has mounted, so the attach dialog's GitHub read went out. */
const RAIL: IssueSeed = { isRightRailMounted: true }

/** The toggles the Foldkit page kept for the stack `detail` shows. */
const stackSeed = (detail: Detail, seed: IssueSeed): IssueSeed => {
	const { latestStacktrace, latestStack } = errorIssueDetailFromV2(issueDetail(detail))
	return { ...RAIL, stackIdentity: stackIdentityOf(latestStacktrace, latestStack), ...seed }
}

const skippedHash = Option.match(
	Arr.findFirst(populatedGrouping.fingerprints, (f) => f.skippedFrames.length > 0),
	{ onNone: () => [], onSome: (f) => [f.fingerprintHash] },
)

const GROUPING: Search = { tab: "grouping" }
const ACTIVITY: Search = { tab: "activity" }
const OCCURRENCES: Search = { tab: "occurrences" }

/** Each state: its name, the URL's search, the reads' answers, the seeded Model and the viewer. */
export const ISSUE_STATES: ReadonlyArray<readonly [string, State]> = [
	["loading", { answers: {} }],
	["loading-windowed", { answers: {} }],
	["loading-activity", { search: ACTIVITY, answers: {} }],
	["failed", { answers: { detail: Effect.fail(FAILURE) } }],
	["not-found", { answers: { detail: Effect.fail(NOT_FOUND) } }],
	["loaded", { answers: loaded(), seed: RAIL }],
	["loaded-analyst", { answers: { ...loaded(), grants: ANALYST }, seed: RAIL, analyst: true }],
	["ai-card-trial", { answers: loaded(), seed: RAIL, aiCardGate: "trial" }],
	// Before the chart's runtime and the theme's colours, the chart is its frame.
	[
		"chart-loading",
		{ answers: { ...loaded(), chartRuntime: false, colors: undefined, githubStatus: null } },
	],
	["rail-loading", { answers: withDetail() }],
	["rail-failed", { answers: withDetail({}, { affectedUsers: Effect.fail(FAILURE) }) }],
	["users-unattributed", { answers: withDetail({}, { affectedUsers: ok(UNATTRIBUTED_USERS) }) }],
	["quiet", { answers: loaded(QUIET), seed: RAIL }],
	["no-context", { answers: loaded(NO_CONTEXT), seed: RAIL }],
	["stack-resolved", { answers: loaded(stackOf("resolved")), seed: RAIL }],
	[
		"stack-resolved-raw",
		{
			answers: loaded(stackOf("resolved")),
			seed: stackSeed(stackOf("resolved"), { isShowingRawStack: true }),
		},
	],
	[
		"stack-row-toggled",
		{
			answers: loaded(stackOf("resolved")),
			seed: stackSeed(stackOf("resolved"), { stackToggles: ["frame-1"] }),
		},
	],
	["stack-partial", { answers: loaded(stackOf("partial")), seed: RAIL }],
	["stack-missing-map", { answers: loaded(stackOf("missing_map")), seed: RAIL }],
	["alert-kind", { answers: loaded(ALERT_KIND), seed: RAIL }],
	["merged", { answers: loaded(MERGED), seed: RAIL }],
	["merged-analyst", { answers: { ...loaded(MERGED), grants: ANALYST }, seed: RAIL, analyst: true }],
	["held", { answers: loaded(HELD), seed: RAIL }],
	["held-analyst", { answers: { ...loaded(HELD), grants: ANALYST }, seed: RAIL, analyst: true }],
	["held-expired", { answers: loaded(HELD), seed: { ...RAIL, leaseNowMs: ISSUE_NOW + 600_000 } }],
	["done", { answers: loaded(DONE), seed: RAIL }],
	["awaiting-fix", { answers: loaded(IN_PROGRESS), seed: RAIL }],
	["pull-request", { answers: loaded(IN_PROGRESS, { pullRequests: ok(PULL_REQUESTS) }), seed: RAIL }],
	[
		"pull-request-analyst",
		{
			answers: { ...loaded(IN_PROGRESS, { pullRequests: ok(PULL_REQUESTS) }), grants: ANALYST },
			seed: RAIL,
			analyst: true,
		},
	],
	[
		"verification",
		{
			answers: loaded(IN_PROGRESS, {
				pullRequests: ok(PULL_REQUESTS),
				verifications: ok(VERIFICATIONS),
			}),
			seed: RAIL,
		},
	],
	["investigation", { answers: loaded({}, { investigations: ok(INVESTIGATIONS) }), seed: RAIL }],
	[
		"investigation-analyst",
		{
			answers: { ...loaded({}, { investigations: ok(INVESTIGATIONS) }), grants: ANALYST },
			seed: RAIL,
			analyst: true,
		},
	],
	["investigating", { answers: loaded(), seed: { ...RAIL, isStartingInvestigation: true } }],
	["anomalies", { answers: loaded({}, { anomalies: ok(ANOMALIES) }), seed: RAIL }],
	["reloading", { answers: loaded(), seed: { ...RAIL, refreshVersion: 1, isReloading: true } }],
	["claiming", { answers: loaded(), seed: { ...RAIL, busy: ["claim"] } }],
	["occurrences", { search: OCCURRENCES, answers: loaded(), seed: RAIL }],
	["occurrences-no-context", { search: OCCURRENCES, answers: loaded(NO_CONTEXT), seed: RAIL }],
	["occurrences-empty", { search: OCCURRENCES, answers: loaded(QUIET), seed: RAIL }],
	[
		"activity",
		{
			search: ACTIVITY,
			answers: loaded({}, { events: ok(EVENTS), escalations: ok(ESCALATIONS) }),
			seed: RAIL,
		},
	],
	[
		"activity-analyst",
		{
			search: ACTIVITY,
			answers: { ...loaded({}, { events: ok(EVENTS) }), grants: ANALYST },
			seed: RAIL,
			analyst: true,
		},
	],
	["activity-empty", { search: ACTIVITY, answers: loaded(), seed: RAIL }],
	[
		"activity-loading",
		{ search: ACTIVITY, answers: withDetail({}, { affectedUsers: ok(AFFECTED_USERS) }) },
	],
	[
		"activity-failed",
		{
			search: ACTIVITY,
			answers: withDetail({}, { affectedUsers: ok(AFFECTED_USERS), events: Effect.fail(FAILURE) }),
		},
	],
	[
		"activity-draft",
		{ search: ACTIVITY, answers: loaded(), seed: { ...RAIL, commentDraft: "Looking into it" } },
	],
	[
		"grouping",
		{
			search: GROUPING,
			answers: loaded({}, { grouping: ok(populatedGrouping), similar: ok(populatedSimilar) }),
			seed: RAIL,
		},
	],
	[
		"grouping-analyst",
		{
			search: GROUPING,
			answers: {
				...loaded({}, { grouping: ok(populatedGrouping), similar: ok(populatedSimilar) }),
				grants: ANALYST,
			},
			seed: RAIL,
			analyst: true,
		},
	],
	[
		"grouping-long",
		{
			search: GROUPING,
			answers: loaded({}, { grouping: ok(longGrouping), similar: ok(emptySimilar) }),
			seed: RAIL,
		},
	],
	[
		"grouping-empty",
		{
			search: GROUPING,
			answers: loaded({}, { grouping: ok(emptyGrouping), similar: ok(emptySimilar) }),
			seed: RAIL,
		},
	],
	["grouping-loading", { search: GROUPING, answers: loaded(), seed: RAIL }],
	[
		"grouping-failed",
		{
			search: GROUPING,
			answers: loaded({}, { grouping: Effect.fail(FAILURE), similar: Effect.fail(FAILURE) }),
			seed: RAIL,
		},
	],
	[
		"grouping-skipped-open",
		{
			search: GROUPING,
			answers: loaded({}, { grouping: ok(populatedGrouping), similar: ok(populatedSimilar) }),
			seed: { ...RAIL, openSkippedFrames: skippedHash },
		},
	],
	["grouping-alert", { search: GROUPING, answers: loaded(ALERT_KIND), seed: RAIL }],
	[
		"severity-confirm",
		{
			answers: loaded(),
			seed: {
				...RAIL,
				severityPick: 1,
				pendingSeverity: { severity: "critical", destinationNames: ["#oncall"] },
			},
		},
	],
	[
		"attach-dialog",
		{
			answers: loaded(IN_PROGRESS, { vcsPullRequests: ok(VCS_PULL_REQUESTS) }),
			seed: { ...RAIL, isAttachOpen: true, attachOpening: 1 },
		},
	],
	[
		"attach-dialog-typed",
		{
			answers: loaded(IN_PROGRESS, { vcsPullRequests: ok(VCS_PULL_REQUESTS) }),
			seed: { ...RAIL, isAttachOpen: true, attachOpening: 1, attachDraft: "#412" },
		},
	],
	[
		"attach-dialog-disconnected",
		{
			answers: loaded(IN_PROGRESS, { githubStatus: ok(GITHUB_DISCONNECTED) }),
			seed: { ...RAIL, isAttachOpen: true, attachOpening: 1 },
		},
	],
	[
		"window-custom",
		{
			search: { startTime: "2026-11-01 06:00:00", endTime: "2026-11-01 10:00:00" },
			answers: loaded(),
			seed: RAIL,
		},
	],
]

export const issueStateHtml = (state: State) =>
	componentHtml(
		seededIssuePage(state.seed ?? {}),
		issueFixtureProps(ORG, ISSUE_ID, state.search ?? {}, {
			requiresSession: state.analyst ?? false,
			aiCardGate: state.aiCardGate,
		}),
		issueFixtureLayer(state.answers),
	)
