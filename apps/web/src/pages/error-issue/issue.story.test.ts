// The error issue page's behaviour, as the Foldkit page's scene tests held it: its reads, its
// window and tabs, the chart's zoom, and the rail's writes with their toasts and re-reads.
import { Component, Query } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { Story } from "effect/ui/testing"

import { Array as Arr, Effect, Option, type Scope } from "effect"
import { populatedGrouping, populatedSimilar } from "../../lab/error-grouping-fixture"
import { AppRoute, hrefOf } from "../../route"
import { describe, expect, it } from "vitest"
import type { ErrorIssueSearch } from "../../route/search"
import { Navigate, ShowToast } from "../../app-requests"
import { ListIssueAnomalies, ListIssueInvestigations } from "../../queries/error-issue"
import {
	CommentOnIssue,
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
	EVENTS,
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

import { ErrorIssuePageNoDeps } from "./issue-impl"
import { transitionOf } from "./issue-writes"
import { IssueMessage } from "./messages"

type Search = typeof ErrorIssueSearch.Type
const ORG = "org_story"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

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

it("error issue writes", async () => {
	// Claim writes once while in flight, then toasts and re-reads what it invalidated
	await run(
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
	)

	// moving to In review with nothing attached opens the attach dialog
	await run(
		Effect.gen(function* () {
			const s = yield* entered({}, IN_PROGRESS)
			const write = { _tag: "Transition", fromState: "in_progress", toState: "in_review" } as const
			s.send(IssueMessage.PickedState({ value: "in_review" }))
			s.resolve(RunIssueWrite, IssueMessage.SucceededIssueWrite({ write, severity: null }))
			expect(toasted(s)).toMatchObject({ title: "Moved to In review" })
			s.resolve(RefreshErrorIssue, Component.noop)
			expect(s.model.isAttachOpen).toBe(true)
		}),
	)

	// a snooze is a "Won't fix" with an end, offered wherever that state is
	await run(
		Effect.gen(function* () {
			const s = yield* entered({}, IN_PROGRESS)
			s.send(IssueMessage.PickedState({ value: "snooze:7" }))
			const write = {
				_tag: "Transition",
				fromState: "in_progress",
				toState: "wontfix",
				snoozeDays: 7,
			} as const
			expect(commandArgs(s, RunIssueWrite.key)).toMatchObject({ write })
			s.resolve(RunIssueWrite, IssueMessage.SucceededIssueWrite({ write, severity: null }))
			expect(toasted(s)).toMatchObject({ title: "Snoozed for 7 days" })
			s.resolve(RefreshErrorIssue, Component.noop)
			expect(transitionOf("wontfix", "snooze:7")).toMatchObject({ toState: "wontfix", snoozeDays: 7 })
		}),
	)

	// a routed severity raise waits on the confirmation, then writes
	await run(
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
	)
})

describe("issue grouping", () => {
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
})

it("attach and comment", async () => {
	// the first repository is picked until another is chosen, which asks its pull requests and clears the search
	await run(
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
	)

	// a typed #number attaches that pull request of the picked repository
	await run(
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
	)

	// posting a markdown comment trims the body, clears the draft on success, toasts, and refreshes
	await run(
		Effect.gen(function* () {
			const s = yield* entered({ tab: "activity" })
			s.loaded("events", EVENTS)
			// Only message events on the Activity tab schedule markdown parses (deduped).
			expect(argsOf(s, "markdown")).toEqual([
				{ text: "The plan lookup misses trial accounts. Looking at **resolvePlan**." },
				{ text: "Trial accounts have no active subscription." },
				{ text: "Thanks, a fix is on the way." },
			])
			s.keepPending("markdown")
			// Whitespace-only drafts are ignored, while leading code indentation is preserved verbatim.
			s.send(IssueMessage.ChangedCommentDraft({ value: "   \n\t  " }))
			s.send(IssueMessage.ClickedComment()).expectNone()
			const indented = "    const a = 1\n    const b = 2"
			s.send(IssueMessage.ChangedCommentDraft({ value: indented }))
			s.send(IssueMessage.ClickedComment()).expectExact(CommentOnIssue)
			expect(commandArgs(s, CommentOnIssue.key)).toEqual({
				issueId: ISSUE_ID,
				body: indented,
			})
			expect(s.model.isCommenting).toBe(true)
			s.resolve(CommentOnIssue, IssueMessage.SucceededComment())
			expect(s.model.isCommenting).toBe(false)
			expect(s.model.commentDraft).toBe("")
			expect(toasted(s)).toMatchObject({ type: "success", title: "Comment added" })
			s.resolve(RefreshErrorIssue, Component.noop)
		}),
	)

	// markdown parsing stays idle off the Activity tab
	await run(
		Effect.gen(function* () {
			const s = yield* entered()
			s.loaded("events", EVENTS)
			expect(argsOf(s, "markdown")).toEqual([])
		}),
	)
})

it("Reload reads the investigations and anomalies again, not only the issue", () => {
	const args = { orgId: "org_view", issueId: issueDetail().id }
	expect(Query.invalidatesEntry(RefreshErrorIssue.make({}), ListIssueInvestigations, args)).toBe(true)
	expect(Query.invalidatesEntry(RefreshErrorIssue.make({}), ListIssueAnomalies, args)).toBe(true)
})
