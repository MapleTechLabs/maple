// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The error issue page's behaviour, as the Foldkit page's scene tests held it: its reads, its
// window and tabs, the chart's zoom, and the rail's writes with their toasts and re-reads.
import { Component } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { populatedGrouping, populatedSimilar } from "../../lab/error-grouping-fixture"
import { AppRoute, hrefOf } from "../../route"
import { describe, expect, it } from "vitest"
import type { ErrorIssueSearch } from "../../route/search"
import { Navigate, ShowToast } from "../../app-requests"
import {
	CommentOnIssue,
	CompleteIssueReloadSpin,
	EvaluateEscalation,
	LinkPullRequest,
	MergeSimilarIssue,
	RefreshErrorIssue,
	RefreshIssueGrouping,
	RunIssueWrite,
	SplitOutFingerprint,
} from "./commands"
import {
	AFFECTED_USERS,
	GITHUB_CONNECTED,
	IN_PROGRESS,
	VCS_PULL_REQUESTS,
	ISSUE_ID,
	ISSUE_NOW,
	ISSUE_WINDOW,
	issueDetail,
	NO_ESCALATIONS,
	NO_EVENTS,
	NO_PULL_REQUESTS,
	NO_VERIFICATIONS,
} from "./fixture-wire"
import { issueFixtureProps } from "./fixtures"
import { detailQueryOf } from "./issue-data"
import { ErrorIssuePageNoDeps } from "./issue-impl"
import { IssueMessage } from "./messages"
import { issueLogsHref } from "./view-header"

type Search = typeof ErrorIssueSearch.Type
const ORG = "org_story"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const issueArgs = { orgId: ORG, issueId: ISSUE_ID }

/** The page entered on `search`: its window resolved, the page-level reads answered, the issue as given. */
const entered = (search: Search = {}, detail: Readonly<Record<string, unknown>> = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ErrorIssuePageNoDeps, issueFixtureProps(ORG, ISSUE_ID, search))
		s.loaded("window", { window: ISSUE_WINDOW, nowMs: ISSUE_NOW })
			.loaded("events", NO_EVENTS)
			.loaded("investigations", [])
			.loaded("pullRequests", NO_PULL_REQUESTS)
			.loaded("verifications", NO_VERIFICATIONS)
			.loaded("escalations", NO_ESCALATIONS)
			.loaded("destinations", [])
			.loaded("chartRuntime", {})
			.loaded("themeColors", {})
			.loaded("affectedUsers", AFFECTED_USERS)
			.loaded("detail", issueDetail(detail))
			.loaded("anomalies", [])
		return s
	})

type Steps = Effect.Success<ReturnType<typeof entered>>

const argsOf = (s: Steps, name: string) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args

const commandArgs = (s: Steps, key: string) =>
	Option.getOrUndefined(Arr.findFirst(s.pending, (pending) => pending.command.name === key))?.command.args

const toasted = (s: Steps) => {
	const args = commandArgs(s, ShowToast.key)
	s.resolve(ShowToast, Component.noop)
	return args
}

const navigated = (s: Steps) => {
	const args = commandArgs(s, Navigate.key)
	s.resolve(Navigate, Component.noop)
	return args
}

describe("error issue page", () => {
	it("the resolved window asks the detail with 48 buckets in ISO, and the affected users", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				expect(argsOf(s, "detail")).toEqual({ ...issueArgs, query: detailQueryOf(ISSUE_WINDOW) })
				expect(detailQueryOf(ISSUE_WINDOW)).toMatchObject({ bucket_seconds: 900, sample_limit: 50 })
				expect(argsOf(s, "affectedUsers")).toEqual({ ...issueArgs, ...ISSUE_WINDOW })
			}),
		))

	it("a failed detail fails the page and Try again reads the issue again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(ErrorIssuePageNoDeps, issueFixtureProps(ORG, ISSUE_ID, {}))
				s.loaded("window", { window: ISSUE_WINDOW, nowMs: ISSUE_NOW })
					.keepPending("events")
					.keepPending("investigations")
					.keepPending("pullRequests")
					.keepPending("verifications")
					.keepPending("escalations")
					.keepPending("destinations")
					.keepPending("chartRuntime")
					.keepPending("themeColors")
					.keepPending("affectedUsers")
					.loadFailed("detail", toLoadFailure(new Error("down")))
				s.send(IssueMessage.ClickedRetry()).expectExact(RefreshErrorIssue)
				expect(Arr.map(s.pending, (pending) => pending.command.name)).toEqual([RefreshErrorIssue.key])
				s.resolve(RefreshErrorIssue, Component.noop)
			}),
		))

	it("a preset pick and Reset navigate; Reload reads the window up to now and spins", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ tab: "activity" })
				s.send(
					IssueMessage.PickedTimeRange({
						patch: { startTime: undefined, endTime: undefined, timePreset: "24h" },
					}),
				)
				expect(navigated(s)).toEqual({
					url: hrefOf(
						AppRoute.ErrorIssue({
							issueId: ISSUE_ID,
							search: { tab: "activity", timePreset: "24h" },
						}),
					),
					isReplace: false,
				})
				s.send(IssueMessage.ClickedResetTimeRange())
				expect(navigated(s)).toMatchObject({
					url: hrefOf(
						AppRoute.ErrorIssue({
							issueId: ISSUE_ID,
							search: { tab: "activity", timePreset: "12h" },
						}),
					),
				})
				s.send(IssueMessage.ClickedReload())
				expect(s.model.isReloading).toBe(true)
				expect(argsOf(s, "window")).toMatchObject({ refreshVersion: 1, preset: "12h" })
				s.resolve(RefreshIssueGrouping, Component.noop)
				s.resolve(CompleteIssueReloadSpin, IssueMessage.CompletedReloadSpin({ version: 1 }))
				expect(s.model.isReloading).toBe(false)
				// The same window again: the issue's reads keep their answers.
				s.loaded("window", { window: ISSUE_WINDOW, nowMs: ISSUE_NOW })
			}),
		))

	it("a click on a hovered bar zooms the page into that bar's bucket, short of the next one; with none hovered it stays", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(IssueMessage.ClickedOccurrenceBar())
				expect(s.pending).toEqual([])
				s.send(
					IssueMessage.GotChartMessage({
						message: Chart.Message.ChangedChartFocus({
							maybeKey: Option.some("2026-10-01T10:00:00.000Z"),
						}),
					}),
				)
				s.send(IssueMessage.ClickedOccurrenceBar())
				expect(navigated(s)).toEqual({
					url: hrefOf(
						AppRoute.ErrorIssue({
							issueId: ISSUE_ID,
							search: { startTime: "2026-10-01 10:00:00", endTime: "2026-10-01 10:14:59" },
						}),
					),
					isReplace: false,
				})
			}),
		))
})

describe("error issue writes", () => {
	it("Claim writes once while in flight, then toasts and re-reads what it invalidated", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(IssueMessage.ClickedClaim()).keepPending(RunIssueWrite)
				s.send(IssueMessage.ClickedClaim()).expectExact(RunIssueWrite)
				expect(commandArgs(s, RunIssueWrite.key)).toEqual({
					issueId: ISSUE_ID,
					write: { _tag: "Claim" },
				})
				expect(s.model.busy).toEqual(["claim"])
				s.resolve(
					RunIssueWrite,
					IssueMessage.SucceededIssueWrite({ write: { _tag: "Claim" }, severity: null }),
				)
				expect(toasted(s)).toMatchObject({ type: "success", title: "Claimed" })
				s.resolve(RefreshErrorIssue, Component.noop)
				expect(s.model.busy).toEqual([])
			}),
		))

	it("writes of different kinds run side by side", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(IssueMessage.ClickedClaim()).keepPending(RunIssueWrite)
				s.send(IssueMessage.PickedState({ value: "in_progress" }))
				expect(Arr.map(s.pending, (pending) => pending.command.args)).toEqual([
					{ issueId: ISSUE_ID, write: { _tag: "Claim" } },
					{
						issueId: ISSUE_ID,
						write: { _tag: "Transition", fromState: "triage", toState: "in_progress" },
					},
				])
				s.resolve(RunIssueWrite, IssueMessage.Ignored()).resolve(
					RunIssueWrite,
					IssueMessage.Ignored(),
				)
			}),
		))

	it("a pick of the current state or an unreachable one writes nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(IssueMessage.PickedState({ value: "triage" })).send(
					IssueMessage.PickedState({ value: "nope" }),
				)
				expect(s.pending).toEqual([])
			}),
		))

	it("a failed write toasts the error and re-reads nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(IssueMessage.ClickedClaim())
				s.resolve(
					RunIssueWrite,
					IssueMessage.FailedIssueWrite({
						write: { _tag: "Claim" },
						failure: { ...toLoadFailure(new Error("x")), message: "Already claimed" },
					}),
				)
				expect(toasted(s)).toMatchObject({
					type: "error",
					title: "Couldn't claim issue",
					description: "Already claimed",
				})
				expect(s.pending).toEqual([])
			}),
		))

	it("a 409 from a stale tab toasts the server's message and re-reads the issue", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				const write = { _tag: "Transition", fromState: "triage", toState: "in_progress" } as const
				s.send(IssueMessage.PickedState({ value: "in_progress" }))
				s.resolve(
					RunIssueWrite,
					IssueMessage.FailedIssueWrite({
						write,
						failure: {
							...toLoadFailure(new Error("x")),
							type: "conflict_error",
							message: "It moved on",
						},
					}),
				)
				expect(toasted(s)).toMatchObject({
					title: "Couldn't change state",
					description: "It moved on",
				})
				s.expectExact(RefreshErrorIssue).resolve(RefreshErrorIssue, Component.noop)
			}),
		))

	it("moving to In review with nothing attached opens the attach dialog", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({}, IN_PROGRESS)
				const write = { _tag: "Transition", fromState: "in_progress", toState: "in_review" } as const
				s.send(IssueMessage.PickedState({ value: "in_review" }))
				s.resolve(RunIssueWrite, IssueMessage.SucceededIssueWrite({ write, severity: null }))
				expect(toasted(s)).toMatchObject({ title: "Moved to In review" })
				s.resolve(RefreshErrorIssue, Component.noop)
				expect(s.model.isAttachOpen).toBe(true)
			}),
		))

	it("a routed severity raise waits on the confirmation, then writes", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loaded("destinations", [{ id: "d1", name: "#oncall" }])
				s.send(IssueMessage.PickedSeverity({ value: "critical" })).expectExact(EvaluateEscalation)
				s.resolve(
					EvaluateEscalation,
					IssueMessage.EvaluatedEscalation({
						severity: "critical",
						pick: 1,
						outcome: "route",
						destinationIds: ["d1", "d9"],
					}),
				)
				expect(s.model.pendingSeverity).toEqual({
					severity: "critical",
					destinationNames: ["#oncall", "d9"],
				})
				expect(s.pending).toEqual([])
				s.send(IssueMessage.ClickedConfirmSeverity())
				expect(s.model.pendingSeverity).toBeNull()
				expect(commandArgs(s, RunIssueWrite.key)).toMatchObject({
					write: { _tag: "SetSeverity", severity: "critical" },
				})
				s.resolve(RunIssueWrite, IssueMessage.Ignored())
			}),
		))

	it("an unrouted raise writes at once; a failed preview changes nothing; clearing writes at once", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(IssueMessage.PickedSeverity({ value: "low" }))
				s.resolve(
					EvaluateEscalation,
					IssueMessage.EvaluatedEscalation({
						severity: "low",
						pick: 1,
						outcome: "skip",
						destinationIds: [],
					}),
				)
				expect(commandArgs(s, RunIssueWrite.key)).toMatchObject({ write: { severity: "low" } })
				s.resolve(RunIssueWrite, IssueMessage.Ignored())
				s.send(IssueMessage.PickedSeverity({ value: "medium" }))
				s.resolve(EvaluateEscalation, IssueMessage.FailedEvaluateEscalation({ pick: 2 }))
				expect(toasted(s)).toMatchObject({
					type: "error",
					title: "Could not evaluate the escalation policy. Severity was not changed.",
				})
				s.send(IssueMessage.PickedSeverity({ value: "none" }))
				expect(commandArgs(s, RunIssueWrite.key)).toMatchObject({
					write: { _tag: "SetSeverity", severity: null },
				})
				s.resolve(RunIssueWrite, IssueMessage.Ignored())
			}),
		))

	it("two quick picks write the last one; the first pick's preview is dropped", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(IssueMessage.PickedSeverity({ value: "high" })).keepPending(EvaluateEscalation)
				s.send(IssueMessage.PickedSeverity({ value: "low" }))
				s.resolve(
					EvaluateEscalation,
					IssueMessage.EvaluatedEscalation({
						severity: "high",
						pick: 1,
						outcome: "skip",
						destinationIds: [],
					}),
				)
				expect(
					Arr.filter(s.pending, (pending) => pending.command.name === RunIssueWrite.key),
				).toEqual([])
				s.resolve(
					EvaluateEscalation,
					IssueMessage.EvaluatedEscalation({
						severity: "low",
						pick: 2,
						outcome: "skip",
						destinationIds: [],
					}),
				)
				expect(commandArgs(s, RunIssueWrite.key)).toMatchObject({ write: { severity: "low" } })
				s.resolve(RunIssueWrite, IssueMessage.Ignored())
			}),
		))
})

describe("issue grouping", () => {
	it("the Overview tab never reads grouping; opening the Grouping tab does", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				expect(argsOf(s, "grouping")).toBeUndefined()
				s.props(issueFixtureProps(ORG, ISSUE_ID, { tab: "grouping" }))
				expect(argsOf(s, "grouping")).toEqual(issueArgs)
				expect(argsOf(s, "similar")).toEqual(issueArgs)
				s.loaded("grouping", populatedGrouping).loaded("similar", populatedSimilar)
			}),
		))

	it("a refused split keeps the server's message for its fingerprint; a merge reads the issue and the tab again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ tab: "grouping" })
				s.loaded("grouping", populatedGrouping).loaded("similar", populatedSimilar)
				s.send(IssueMessage.ClickedSplitOut({ fingerprintHash: "fp1" })).keepPending(
					SplitOutFingerprint,
				)
				s.send(IssueMessage.ClickedSplitOut({ fingerprintHash: "fp2" })).expectExact(
					SplitOutFingerprint,
				)
				s.resolve(
					SplitOutFingerprint,
					IssueMessage.FailedGroupingWrite({ target: "fp1", message: "Pinned" }),
				)
				expect(s.model.groupingError).toEqual({ target: "fp1", message: "Pinned" })
				s.send(IssueMessage.ClickedMergeSimilar({ sourceIssueId: ISSUE_ID }))
				expect(s.model.groupingError).toBeNull()
				s.resolve(
					MergeSimilarIssue,
					IssueMessage.SucceededGroupingWrite({ success: "Merged into this issue" }),
				)
				expect(toasted(s)).toMatchObject({ title: "Merged into this issue" })
				s.resolve(RefreshErrorIssue, Component.noop).resolve(RefreshIssueGrouping, Component.noop)
			}),
		))

	it("skipped frames stay folded until asked for", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(IssueMessage.ToggledSkippedFrames({ fingerprintHash: "fp1" }))
				expect(s.model.openSkippedFrames).toEqual(["fp1"])
				s.send(IssueMessage.ToggledSkippedFrames({ fingerprintHash: "fp1" }))
				expect(s.model.openSkippedFrames).toEqual([])
			}),
		))
})

describe("attach and comment", () => {
	it("the first repository is picked until another is chosen, which asks its pull requests and clears the search", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({}, IN_PROGRESS)
				s.send(IssueMessage.MountedRightRail()).loaded("githubStatus", GITHUB_CONNECTED)
				const first = GITHUB_CONNECTED.repositories[0]?.fullName
				expect(argsOf(s, "vcsPullRequests")).toEqual({ orgId: ORG, repository: first })
				s.loaded("vcsPullRequests", VCS_PULL_REQUESTS)
				s.send(IssueMessage.ClickedAttach()).send(IssueMessage.ChangedAttachDraft({ value: "fix" }))
				s.send(IssueMessage.PickedRepository({ value: "acme/other" }))
				expect(s.model.attachDraft).toBe("")
				expect(argsOf(s, "vcsPullRequests")).toEqual({ orgId: ORG, repository: "acme/other" })
				s.keepPending("vcsPullRequests")
				s.send(IssueMessage.ClosedAttachDialog())
				expect(s.model.attachRepository).toBeNull()
			}),
		))

	it("a typed #number attaches that pull request of the picked repository", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({}, IN_PROGRESS)
				s.send(IssueMessage.MountedRightRail()).loaded("githubStatus", GITHUB_CONNECTED)
				s.loaded("vcsPullRequests", VCS_PULL_REQUESTS)
				const repository = GITHUB_CONNECTED.repositories[0]?.fullName ?? ""
				s.send(IssueMessage.ClickedAttach()).send(IssueMessage.ChangedAttachDraft({ value: "#412" }))
				s.send(IssueMessage.SubmittedAttach()).expectExact(LinkPullRequest)
				expect(commandArgs(s, LinkPullRequest.key)).toEqual({
					issueId: ISSUE_ID,
					url: `https://github.com/${repository}/pull/412`,
				})
				s.resolve(LinkPullRequest, IssueMessage.SucceededLinkPullRequest())
				expect(toasted(s)).toMatchObject({ title: "Pull request attached" })
				s.resolve(RefreshErrorIssue, Component.noop)
				expect(s.model.isAttachOpen).toBe(false)
			}),
		))

	it("Comment posts the trimmed draft once, then clears it, toasts and re-reads", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ tab: "activity" })
				s.send(IssueMessage.ClickedComment())
				expect(s.pending).toEqual([])
				s.send(IssueMessage.ChangedCommentDraft({ value: "  On it  " }))
				s.send(IssueMessage.ClickedComment()).keepPending(CommentOnIssue)
				s.send(IssueMessage.ClickedComment()).expectExact(CommentOnIssue)
				expect(commandArgs(s, CommentOnIssue.key)).toEqual({ issueId: ISSUE_ID, body: "On it" })
				s.resolve(CommentOnIssue, IssueMessage.SucceededComment())
				expect(toasted(s)).toMatchObject({ title: "Comment added" })
				s.resolve(RefreshErrorIssue, Component.noop)
				expect(s.model.commentDraft).toBe("")
			}),
		))
	it("View logs opens the issue's service on /logs at ERROR and above, over the page's window", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ timePreset: "24h" })
				s.send(IssueMessage.PickedOverflowItem({ value: "logs" })).expectExact(Navigate)
				expect(navigated(s)).toEqual({
					url: hrefOf(
						AppRoute.Logs({
							search: { services: ["subscriptions-api"], minSeverity: 17, timePreset: "24h" },
						}),
					),
					isReplace: false,
				})
				// With no preset in the URL the link names the page's default, not the logs page's own.
				expect(issueLogsHref("api", {})).toBe(
					hrefOf(
						AppRoute.Logs({ search: { services: ["api"], minSeverity: 17, timePreset: "12h" } }),
					),
				)
				expect(
					issueLogsHref("api", {
						startTime: "2026-10-01 00:00:00",
						endTime: "2026-10-01 06:00:00",
					}),
				).toBe(
					hrefOf(
						AppRoute.Logs({
							search: {
								services: ["api"],
								minSeverity: 17,
								startTime: "2026-10-01 00:00:00",
								endTime: "2026-10-01 06:00:00",
							},
						}),
					),
				)
			}),
		))
})
