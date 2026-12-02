// Baselines: the Foldkit error issue page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { ErrorIssueNotFoundError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import {
	emptyGrouping,
	emptySimilar,
	longGrouping,
	populatedGrouping,
	populatedSimilar,
} from "../../../lab/error-grouping-fixture"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/errors/issue/message"
import type { Model } from "../../../page/errors/issue/model"
import { init, update } from "../../../page/errors/issue/update"
import { view } from "../../../page/errors/issue/view"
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
	ISSUE_WINDOW,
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

const ORG = "org_parity"
const contextOf = (aiCardGate?: "trial"): PageContext => ({
	orgId: Schema.decodeSync(OrgId)(ORG),
	pinnedNamespace: null,
	timeZone: "UTC",
	...(aiCardGate === undefined ? {} : { aiCardGate }),
})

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
type Step = (model: Model) => Message | null
type Detail = Readonly<Record<string, unknown>>

const ok = Result.succeed
const s = {
	grants:
		(grants: ReadonlyArray<Policy.Permission>): Step =>
		() =>
			Message.CompletedFetchSession({ orgId: ORG, grants }),
	window: (): Step => () =>
		Message.CompletedResolveWindow({ window: ISSUE_WINDOW, nowMs: ISSUE_NOW, mode: "Load" }),
	detail:
		(overrides: Detail = {}): Step =>
		(model) =>
			Message.CompletedFetchDetail({ key: model.detail.key ?? "", result: ok(issueDetail(overrides)) }),
	detailFailed:
		(failure = FAILURE): Step =>
		(model) =>
			Message.CompletedFetchDetail({ key: model.detail.key ?? "", result: Result.fail(failure) }),
	users:
		(response = AFFECTED_USERS): Step =>
		(model) =>
			Message.CompletedFetchAffectedUsers({ key: model.affectedUsers.key ?? "", result: ok(response) }),
	usersFailed: (): Step => (model) =>
		Message.CompletedFetchAffectedUsers({
			key: model.affectedUsers.key ?? "",
			result: Result.fail(FAILURE),
		}),
	events:
		(response = NO_EVENTS): Step =>
		(model) =>
			Message.CompletedFetchEvents({ key: model.events.key ?? "", result: ok(response) }),
	eventsFailed: (): Step => (model) =>
		Message.CompletedFetchEvents({ key: model.events.key ?? "", result: Result.fail(FAILURE) }),
	escalations:
		(response = NO_ESCALATIONS): Step =>
		(model) =>
			Message.CompletedFetchEscalations({ key: model.escalations.key ?? "", result: ok(response) }),
	pullRequests:
		(response = NO_PULL_REQUESTS): Step =>
		(model) =>
			Message.CompletedFetchPullRequests({ key: model.pullRequests.key ?? "", result: ok(response) }),
	verifications:
		(response = NO_VERIFICATIONS): Step =>
		(model) =>
			Message.CompletedFetchVerifications({
				key: model.verifications.key ?? "",
				result: ok(response),
			}),
	investigations:
		(response = INVESTIGATIONS): Step =>
		(model) =>
			Message.CompletedFetchInvestigations({
				key: model.investigations.key ?? "",
				result: ok(response),
			}),
	anomalies:
		(response = ANOMALIES): Step =>
		(model) =>
			Message.CompletedFetchAnomalies({ key: model.anomalies.key ?? "", result: ok(response) }),
	rail: (): Step => () => Message.MountedRightRail(),
	github:
		(response = GITHUB_CONNECTED): Step =>
		(model) =>
			Message.CompletedFetchGithubStatus({ key: model.githubStatus.key ?? "", result: ok(response) }),
	vcs: (): Step => (model) =>
		Message.CompletedFetchVcsPullRequests({
			key: model.vcsPullRequests.key ?? "",
			result: ok(VCS_PULL_REQUESTS),
		}),
	grouping:
		(response = populatedGrouping): Step =>
		(model) =>
			Message.CompletedFetchGrouping({ key: model.grouping.key ?? "", result: ok(response) }),
	groupingFailed: (): Step => (model) =>
		Message.CompletedFetchGrouping({ key: model.grouping.key ?? "", result: Result.fail(FAILURE) }),
	similar:
		(response = populatedSimilar): Step =>
		(model) =>
			Message.CompletedFetchSimilar({ key: model.similar.key ?? "", result: ok(response) }),
	similarFailed: (): Step => (model) =>
		Message.CompletedFetchSimilar({ key: model.similar.key ?? "", result: Result.fail(FAILURE) }),
	chartEnv: (): ReadonlyArray<Step> => [
		() => Message.CompletedLoadChartRuntime(),
		() => Message.ResolvedThemeColors({ colors: ISSUE_COLORS }),
	],
	send:
		(message: Message): Step =>
		() =>
			message,
}

/** Windowed and every read the page shows answered, the chart's runtime and colours in. */
const loaded = (detail: Detail = {}, extra: ReadonlyArray<Step> = []): ReadonlyArray<Step> => [
	s.window(),
	s.detail(detail),
	s.users(),
	s.events(),
	s.escalations(),
	s.pullRequests(),
	s.verifications(),
	s.investigations([]),
	s.anomalies([]),
	s.rail(),
	s.github(),
	...s.chartEnv(),
	...extra,
]

const severityRaise: ReadonlyArray<Step> = [
	s.send(
		Message.UpdatedDestinations({
			orgId: ORG,
			destinations: [{ id: "0199a00b-0000-7000-8000-000000000001", name: "#oncall" }],
		}),
	),
	(model) =>
		Message.CompletedEvaluateEscalation({
			severity: "critical",
			pick: model.severityPick,
			result: ok({ outcome: "route", destinationIds: ["0199a00b-0000-7000-8000-000000000001"] }),
		}),
]

type State = Readonly<{
	search?: Search
	steps: ReadonlyArray<Step>
	analyst?: boolean
	aiCardGate?: "trial"
}>

/** Each state: its name, the URL's search, the steps from entry, the viewer and the AI card gate. */
export const ISSUE_STATES: ReadonlyArray<readonly [string, State]> = [
	["loading", { steps: [] }],
	["loading-windowed", { steps: [s.window()] }],
	["loading-activity", { search: { tab: "activity" }, steps: [s.window()] }],
	["failed", { steps: [s.window(), s.detailFailed()] }],
	["not-found", { steps: [s.window(), s.detailFailed(NOT_FOUND)] }],
	["loaded", { steps: loaded() }],
	["loaded-analyst", { steps: loaded(), analyst: true }],
	["ai-card-trial", { steps: loaded(), aiCardGate: "trial" }],
	// Before the chart's runtime and the theme's colours, the chart is its frame.
	["chart-loading", { steps: Arr.take(loaded(), 10) }],
	["rail-loading", { steps: [s.window(), s.detail()] }],
	["rail-failed", { steps: [s.window(), s.detail(), s.usersFailed()] }],
	["users-unattributed", { steps: [s.window(), s.detail(), s.users(UNATTRIBUTED_USERS)] }],
	["quiet", { steps: loaded(QUIET) }],
	["no-context", { steps: loaded(NO_CONTEXT) }],
	["stack-resolved", { steps: loaded(stackOf("resolved")) }],
	["stack-resolved-raw", { steps: loaded(stackOf("resolved"), [s.send(Message.ToggledRawStack())]) }],
	[
		"stack-row-toggled",
		{ steps: loaded(stackOf("resolved"), [s.send(Message.ToggledStackRow({ key: "frame-1" }))]) },
	],
	["stack-partial", { steps: loaded(stackOf("partial")) }],
	["stack-missing-map", { steps: loaded(stackOf("missing_map")) }],
	["alert-kind", { steps: loaded(ALERT_KIND) }],
	["merged", { steps: loaded(MERGED) }],
	["merged-analyst", { steps: loaded(MERGED), analyst: true }],
	["held", { steps: loaded(HELD) }],
	["held-analyst", { steps: loaded(HELD), analyst: true }],
	[
		"held-expired",
		{ steps: loaded(HELD, [s.send(Message.TickedLeaseClock({ nowMs: ISSUE_NOW + 600_000 }))]) },
	],
	["done", { steps: loaded(DONE) }],
	["awaiting-fix", { steps: loaded(IN_PROGRESS) }],
	["pull-request", { steps: loaded(IN_PROGRESS, [s.pullRequests(PULL_REQUESTS)]) }],
	["pull-request-analyst", { steps: loaded(IN_PROGRESS, [s.pullRequests(PULL_REQUESTS)]), analyst: true }],
	[
		"verification",
		{ steps: loaded(IN_PROGRESS, [s.pullRequests(PULL_REQUESTS), s.verifications(VERIFICATIONS)]) },
	],
	["investigation", { steps: loaded({}, [s.investigations()]) }],
	["investigation-analyst", { steps: loaded({}, [s.investigations()]), analyst: true }],
	["investigating", { steps: loaded({}, [s.send(Message.ClickedInvestigate())]) }],
	["anomalies", { steps: loaded({}, [s.anomalies()]) }],
	["reloading", { steps: loaded({}, [s.send(Message.ClickedReload())]) }],
	["claiming", { steps: loaded({}, [s.send(Message.ClickedClaim())]) }],
	["occurrences", { search: { tab: "occurrences" }, steps: loaded() }],
	["occurrences-no-context", { search: { tab: "occurrences" }, steps: loaded(NO_CONTEXT) }],
	["occurrences-empty", { search: { tab: "occurrences" }, steps: loaded(QUIET) }],
	[
		"activity",
		{ search: { tab: "activity" }, steps: loaded({}, [s.events(EVENTS), s.escalations(ESCALATIONS)]) },
	],
	[
		"activity-analyst",
		{ search: { tab: "activity" }, steps: loaded({}, [s.events(EVENTS)]), analyst: true },
	],
	["activity-empty", { search: { tab: "activity" }, steps: loaded() }],
	["activity-loading", { search: { tab: "activity" }, steps: [s.window(), s.detail(), s.users()] }],
	[
		"activity-failed",
		{ search: { tab: "activity" }, steps: [s.window(), s.detail(), s.users(), s.eventsFailed()] },
	],
	[
		"activity-draft",
		{
			search: { tab: "activity" },
			steps: loaded({}, [s.send(Message.ChangedCommentDraft({ value: "Looking into it" }))]),
		},
	],
	["grouping", { search: { tab: "grouping" }, steps: loaded({}, [s.grouping(), s.similar()]) }],
	[
		"grouping-analyst",
		{ search: { tab: "grouping" }, steps: loaded({}, [s.grouping(), s.similar()]), analyst: true },
	],
	[
		"grouping-long",
		{
			search: { tab: "grouping" },
			steps: loaded({}, [s.grouping(longGrouping), s.similar(emptySimilar)]),
		},
	],
	[
		"grouping-empty",
		{
			search: { tab: "grouping" },
			steps: loaded({}, [s.grouping(emptyGrouping), s.similar(emptySimilar)]),
		},
	],
	["grouping-loading", { search: { tab: "grouping" }, steps: loaded() }],
	[
		"grouping-failed",
		{ search: { tab: "grouping" }, steps: loaded({}, [s.groupingFailed(), s.similarFailed()]) },
	],
	[
		"grouping-skipped-open",
		{
			search: { tab: "grouping" },
			steps: loaded({}, [
				s.grouping(),
				s.similar(),
				(model) => {
					const hash = Arr.findFirst(
						populatedGrouping.fingerprints,
						(f) => f.skippedFrames.length > 0,
					)
					return hash._tag === "Some"
						? Message.ToggledSkippedFrames({ fingerprintHash: hash.value.fingerprintHash })
						: null
				},
			]),
		},
	],
	["grouping-alert", { search: { tab: "grouping" }, steps: loaded(ALERT_KIND) }],
	["severity-confirm", { steps: loaded({}, severityRaise) }],
	["attach-dialog", { steps: loaded(IN_PROGRESS, [s.vcs(), s.send(Message.ClickedAttach())]) }],
	[
		"attach-dialog-typed",
		{
			steps: loaded(IN_PROGRESS, [
				s.vcs(),
				s.send(Message.ClickedAttach()),
				s.send(Message.ChangedAttachDraft({ value: "#412" })),
			]),
		},
	],
	[
		"attach-dialog-disconnected",
		{ steps: loaded(IN_PROGRESS, [s.github(GITHUB_DISCONNECTED), s.send(Message.ClickedAttach())]) },
	],
	[
		"window-custom",
		{ search: { startTime: "2026-11-01 06:00:00", endTime: "2026-11-01 10:00:00" }, steps: loaded() },
	],
]

const modelOf = (state: State): Model => {
	const context = contextOf(state.aiCardGate)
	const entered = init({ issueId: ISSUE_ID, search: state.search ?? {} }, context).model
	const granted = update(
		entered,
		Message.CompletedFetchSession({
			orgId: ORG,
			grants: state.analyst === true ? ANALYST : Policy.allPermissions,
		}),
		context,
	).model
	return Arr.reduce(state.steps, granted, (model, step) => {
		const message = step(model)
		return message === null ? model : update(model, message, context).model
	})
}

const html = (state: State) => {
	const context = contextOf(state.aiCardGate)
	return foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "page",
			model: modelOf(state),
			view,
			viewInputs: { context },
			toParentMessage: (m) => m,
		}),
	)
}

describe("error issue page parity", () => {
	it.each(ISSUE_STATES)("draws %s", async (name, state) => {
		await expect(await html(state)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
