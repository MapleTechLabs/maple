// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { ErrorIssueTransitionError } from "@maple/domain/http"
import type { V2ErrorIssue } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { failureSentence } from "@maple/views/kit/ErrorState"
import { componentHtml } from "@maple/views/parity/render"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { ErrorsSearch } from "../../../route/search"
import { Navigate, ShowToast } from "../../app-requests"
import { listQueryOf } from "./hub-data"
import {
	HUB_INVESTIGATIONS,
	HUB_NOW,
	HUB_ORG,
	HUB_SERVICE_COUNTS,
	HUB_SUMMARY,
	HUB_WINDOW,
	hubIssue,
	hubVolume,
	issuePage,
} from "./hub-fixture-wire"
import {
	type HubAnswers,
	hubFixtureLayer,
	hubFixtureProps,
	type HubSeed,
	seededHubPage,
} from "./hub-fixtures"
import {
	CompleteErrorsReloadSpin,
	CopyRowText,
	DebounceErrorsSearch,
	HubMessage,
	OpenInNewTab,
	RefreshErrorIssues,
	RetryErrorsRanking,
	RunHubWrite,
} from "./hub-messages"
import { canMergeSelection } from "./hub-view"
import { ErrorsHubPageNoDeps } from "./HubPage"

type Search = typeof ErrorsSearch.Type

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const { role } = HtmlLocator

const RANKING_FAILURE = { ...toLoadFailure(new Error("boom")), message: "The ranking store timed out." }
const MEMBER = Policy.grantsOf(["org:member"])
const ANALYST = Policy.grantsOf(["org:analyst"])
const ROWS: ReadonlyArray<V2ErrorIssue> = [hubIssue(0), hubIssue(1), hubIssue(2)]
const [FIRST, SECOND, THIRD] = Arr.map(ROWS, (issue) => issue.id)

/** The hub entered on `search`, its window resolved and its rail mounted. */
const entered = (search: Search = {}, grants?: ReadonlyArray<Policy.Permission>) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			ErrorsHubPageNoDeps,
			hubFixtureProps(HUB_ORG, search, { requiresSession: grants !== undefined }),
		)
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		if (grants !== undefined) s.loaded("grants", grants)
		s.loaded("window", { window: HUB_WINDOW, nowMs: HUB_NOW })
			.loaded("presence", { traces: { status: "present", lastSeenMs: null } })
			.loaded("summary", HUB_SUMMARY)
			.loaded("investigations", HUB_INVESTIGATIONS)
		s.keepPending(search.sort === "volume" ? "ranking" : "pages")
		s.send(HubMessage.MountedFilterRail())
		s.loaded("serviceCounts", HUB_SERVICE_COUNTS).loaded("environments", ["production"])
		return s
	})

type Scene = Effect.Success<ReturnType<typeof entered>>

const listArgs = (search: Search, ranked: ReadonlyArray<string> | null = null) => ({
	orgId: HUB_ORG,
	query: listQueryOf(search, ranked),
})

/** The first page answered with `rows`; their volume and trend stay out unless a test answers them. */
const withRows = (s: Scene, rows: ReadonlyArray<V2ErrorIssue> = ROWS, search: Search = {}) => {
	s.loaded("pages", listArgs(search), issuePage(rows))
	s.keepPending("volume").keepPending("spark")
	return s
}

const argsOf = (s: Scene, name: string) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args

const navigated = (s: Scene) => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return args
}

const toasted = (s: Scene) => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === ShowToast.key),
	)?.command.args
	s.resolve(ShowToast, Component.noop)
	return args
}

/** The hub's server render on fixtures: what a viewer sees for these reads and this Model. */
const htmlOf = (
	answers: HubAnswers,
	options: Readonly<{ seed?: HubSeed; search?: Search; grants?: ReadonlyArray<Policy.Permission> }> = {},
) =>
	componentHtml(
		seededHubPage({ isFilterRailMounted: true, ...options.seed }),
		hubFixtureProps(HUB_ORG, options.search ?? {}, { requiresSession: options.grants !== undefined }),
		hubFixtureLayer({ ...answers, grants: options.grants }),
	)

const rowsAnswers = (rows: ReadonlyArray<V2ErrorIssue> = ROWS): HubAnswers => ({
	presence: Effect.succeed({ traces: { status: "present", lastSeenMs: null } }),
	summary: Effect.succeed(HUB_SUMMARY),
	serviceCounts: Effect.succeed(HUB_SERVICE_COUNTS),
	environments: Effect.succeed(["production"]),
	investigations: Effect.succeed([]),
	page: () => Effect.succeed(issuePage(rows)),
})

/** Every write still out answers that it changed nothing; its toast is read. */
const settleWrites = (s: Scene) =>
	Arr.forEach(
		Arr.filter(s.pending, (pending) => pending.command.name === RunHubWrite.key),
		() => {
			s.resolve(
				RunHubWrite,
				HubMessage.CompletedHubWrite({
					ids: [],
					write: { _tag: "Claim" },
					isBulk: false,
					outcome: { succeeded: 0, failed: 0, firstFailure: null },
				}),
			)
			toasted(s)
		},
	)

const press = (s: Scene, key: string, isShift = false) => s.send(HubMessage.PressedListKey({ key, isShift }))

describe("errors hub", () => {
	it("entry resolves the day window, then reads the totals, page one, investigations and the rail", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				expect(argsOf(s, "summary")).toMatchObject({ startTime: HUB_WINDOW.startTime })
				expect(argsOf(s, "environments")).toMatchObject({ startTime: HUB_WINDOW.startTime })
				expect(argsOf(s, "pages")).toEqual([listArgs({})])
				withRows(s)
			}),
		))

	it("loaded rows ask volume and trend for exactly their fingerprints", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				expect(argsOf(s, "volume")).toMatchObject({
					fingerprintHashes: Arr.map(ROWS, (issue) => issue.fingerprint_hash),
				})
				expect(argsOf(s, "spark")).toMatchObject({ bucketSeconds: 2700 })
				s.loaded("volume", hubVolume(ROWS))
			}),
		))

	it("a new search starts the list over at page one, dropping later pages, selection and focus", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loaded("pages", listArgs({}), issuePage(ROWS, "cursor_2"))
					.keepPending("volume")
					.keepPending("spark")
				s.send(HubMessage.ClickedLoadMore({ cursor: "cursor_2" })).keepPending("pages")
				s.send(HubMessage.ToggledRow({ id: FIRST ?? "" })).send(
					HubMessage.HoveredRow({ id: FIRST ?? "" }),
				)
				expect(s.model.cursors).toEqual(["cursor_2"])
				s.props(hubFixtureProps(HUB_ORG, { service: "payment-svc" }))
				s.keepPending("pages").keepPending("summary")
				// The route subscription reports the new search.
				s.send(HubMessage.ReadRoute({ href: "/errors?service=payment-svc", q: "" }))
				expect(s.model.cursors).toEqual([])
				expect(s.model.selectedIds).toEqual([])
				expect(s.model.focusedId).toBeNull()
				expect(argsOf(s, "pages")).toEqual([listArgs({ service: "payment-svc" })])
			}),
		))

	it("the volume sort waits for the warehouse ranking before asking for issues", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ sort: "volume" })
				expect(argsOf(s, "pages")).toEqual([])
				const hashes = Arr.map(ROWS, (issue) => issue.fingerprint_hash)
				s.loaded("ranking", hashes)
				expect(argsOf(s, "pages")).toEqual([listArgs({ sort: "volume" }, hashes)])
				s.keepPending("pages")
			}),
		))

	it("a failed volume ranking shows the list's failure", async () => {
		const html = await htmlOf(
			{ ...rowsAnswers(), ranking: Effect.fail(RANKING_FAILURE) },
			{ search: { sort: "volume" } },
		)
		expect(html).toContain("Couldn't load errors")
		expect(html).toContain(failureSentence(RANKING_FAILURE))
	})

	it("a failed volume ranking's Try again asks the ranking again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ sort: "volume" })
				s.loadFailed("ranking", {
					...toLoadFailure(new Error("boom")),
					message: "The ranking store timed out.",
				})
				s.send(HubMessage.ClickedRetry()).expectExact(RetryErrorsRanking)
				expect(s.pending[0]?.command.args).toMatchObject({
					limit: 100,
					startTime: HUB_WINDOW.startTime,
				})
				s.resolve(RetryErrorsRanking, Component.noop)
			}),
		))

	it("a filter change under the volume sort waits for the new ranking, not the retained one", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ sort: "volume" })
				s.loaded("ranking", ["1"]).loaded(
					"pages",
					listArgs({ sort: "volume" }, ["1"]),
					issuePage(ROWS),
				)
				s.keepPending("volume").keepPending("spark")
				s.props(hubFixtureProps(HUB_ORG, { sort: "volume", service: "payment-svc" }))
				expect(argsOf(s, "pages")).toEqual([])
				s.keepPending("ranking").keepPending("summary")
			}),
		))

	it("a Reload under the volume sort keeps the ranked rows on screen while the ranking re-reads", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ sort: "volume" })
				s.loaded("ranking", ["1"]).loaded(
					"pages",
					listArgs({ sort: "volume" }, ["1"]),
					issuePage(ROWS),
				)
				s.keepPending("volume").keepPending("spark")
				s.send(HubMessage.ClickedReload()).expectExact(CompleteErrorsReloadSpin)
				s.loaded("window", {
					window: { ...HUB_WINDOW, endTime: "2026-10-01 12:03:00" },
					nowMs: HUB_NOW,
				})
				expect(argsOf(s, "pages")).toEqual([listArgs({ sort: "volume" }, ["1"])])
				s.resolve(CompleteErrorsReloadSpin, HubMessage.CompletedReloadSpin({ version: 1 }))
				assert.isFalse(s.model.isReloading)
				s.keepPending("ranking").keepPending("summary").keepPending("environments")
				s.keepPending("volume").keepPending("spark")
			}),
		))

	it("rows render as links to the issue, with a count", async () => {
		const html = await htmlOf(rowsAnswers([hubIssue(0)]))
		expect(html).toContain(`href="/errors/issues/${FIRST}"`)
		expect(html).toMatch(/>1 issue</)
	})

	it("a row's comment and PR counts read as words, not bare numbers", async () => {
		const html = await htmlOf(
			rowsAnswers([
				hubIssue(0, { comment_count: 3, open_pull_request_count: 2, merged_pull_request_count: 0 }),
			]),
		)
		expect(html).toContain(">3 comments<")
		expect(html).toContain(">2 open pull requests<")
	})

	it("hovering moves the focus mark between rows", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered(), [hubIssue(0), hubIssue(1)])
				s.send(HubMessage.HoveredRow({ id: SECOND ?? "" }))
				expect(s.model.focusedId).toBe(SECOND)
				s.send(HubMessage.HoveredRow({ id: FIRST ?? "" }))
				expect(s.model.focusedId).toBe(FIRST)
			}),
		))

	it("the focused row, and only it, carries the focus mark", async () => {
		const html = await htmlOf(rowsAnswers([hubIssue(0), hubIssue(1)]), {
			seed: { focusedId: SECOND ?? null },
		})
		expect(html).toMatch(new RegExp(`data-focused="true" data-issue-id="${SECOND}"`))
		expect(html).not.toMatch(new RegExp(`data-focused="true" data-issue-id="${FIRST}"`))
	})

	it("ticking a service and removing its chip write the URL search", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				s.send(HubMessage.ToggledFilterOption({ param: "service", name: "payment-svc" }))
				expect(navigated(s)).toEqual({ url: "/errors?service=payment-svc", isReplace: false })
				s.props(hubFixtureProps(HUB_ORG, { service: "payment-svc" }))
				s.keepPending("pages").keepPending("summary")
				s.send(HubMessage.ToggledFilterOption({ param: "service", name: "payment-svc" }))
				expect(navigated(s)).toEqual({ url: "/errors", isReplace: false })
				s.send(HubMessage.RemovedFilterChip({ param: "service" }))
				expect(navigated(s)).toEqual({ url: "/errors", isReplace: false })
			}),
		))

	it("selecting rows toggles one at a time, and the header takes all or none", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered(), [hubIssue(0)])
				s.send(HubMessage.ToggledRow({ id: FIRST ?? "" }))
				expect(s.model.selectedIds).toEqual([FIRST])
				s.send(HubMessage.ToggledAllRows())
				expect(s.model.selectedIds).toEqual([])
			}),
		))

	it("an empty org shows a skeleton until presence is known, never an all-clear", async () => {
		const loading = await htmlOf({ ...rowsAnswers([]), presence: null })
		expect(loading).not.toContain("Nothing open")
		expect(loading).toContain('aria-label="Loading"')
		const absent = await htmlOf({
			...rowsAnswers([]),
			presence: Effect.succeed({ traces: { status: "absent", lastSeenMs: null } }),
		})
		expect(absent).toContain("No errors yet")
	})

	it("the search box navigates once its debounce elapses, with the trimmed term", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				s.send(HubMessage.ChangedSearchDraft({ value: " pool " })).expectExact(DebounceErrorsSearch)
				s.resolve(DebounceErrorsSearch, HubMessage.ElapsedSearchDebounce({ generation: 0 }))
				s.expectNone()
				s.send(HubMessage.ElapsedSearchDebounce({ generation: s.model.searchGeneration }))
				expect(navigated(s)).toEqual({ url: "/errors?q=pool", isReplace: false })
			}),
		))
})

describe("errors hub selection and writes", () => {
	it("Shift extends from the anchor to the clicked row", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				s.send(HubMessage.ClickedRowSelect({ id: FIRST ?? "", isShift: false }))
				s.send(HubMessage.ClickedRowSelect({ id: THIRD ?? "", isShift: true }))
				expect([...s.model.selectedIds].sort()).toEqual([FIRST, SECOND, THIRD].sort())
				assert.strictEqual(s.model.selectionAnchor, FIRST)
			}),
		))

	it("j moves the focus down, x selects it, Escape clears the selection first", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				press(s, "j")
				const focused = s.model.focusedId
				expect(focused).not.toBeNull()
				press(s, "x")
				expect(s.model.selectedIds).toEqual([focused])
				press(s, "Escape")
				expect(s.model.selectedIds).toEqual([])
				expect(s.model.focusedId).toBe(focused)
				press(s, "Escape")
				expect(s.model.focusedId).toBeNull()
			}),
		))

	it("Enter on a focused row navigates to the issue", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				press(s, "j")
				const focused = s.model.focusedId
				press(s, "Enter")
				expect(navigated(s)).toEqual({ url: `/errors/issues/${focused}`, isReplace: false })
			}),
		))

	it("bulk Claim writes the selection once and clears it; the outcome re-reads the list", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				press(s, "j")
				press(s, "x")
				s.send(HubMessage.ClickedBulkClaim()).expectExact(RunHubWrite)
				expect(s.model.selectedIds).toEqual([])
				const ids = s.model.writingIds
				s.resolve(
					RunHubWrite,
					HubMessage.CompletedHubWrite({
						ids,
						write: { _tag: "Claim" },
						isBulk: true,
						outcome: { succeeded: 1, failed: 0, firstFailure: null },
					}),
				)
				s.expectExact(ShowToast, RefreshErrorIssues)
				expect(toasted(s)).toMatchObject({ type: "success", title: "Claimed 1 issue" })
				s.resolve(RefreshErrorIssues, Component.noop)
				expect(s.model.writingIds).toEqual([])
			}),
		))

	it("a write carries each row's shown state; a 409 toasts the server's message and re-reads", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				press(s, "j")
				const focused = s.model.focusedId ?? ""
				press(s, "x")
				s.send(HubMessage.ClickedBulkClaim()).expectExact(RunHubWrite)
				const shown = Arr.findFirst(ROWS, (issue) => issue.id === focused).pipe(
					Option.map((issue) => issue.workflow_state),
					Option.getOrUndefined,
				)
				expect(s.pending[0]?.command.args).toMatchObject({ expectedStates: { [focused]: shown } })
				s.keepPending(RunHubWrite)
				// A second write on a row whose first is still out expects nothing: its state may be moving.
				press(s, "x")
				s.send(HubMessage.ClickedBulkClaim())
				expect(s.pending[1]?.command.args).toMatchObject({ expectedStates: {} })
				s.keepPending(RunHubWrite)
				const message =
					"This issue is now 'done', not 'triage'. Another change landed first; refresh and retry."
				const conflict = Schema.decodeSync(ErrorIssueTransitionError)({
					_tag: "@maple/http/errors/ErrorIssueTransitionError",
					message,
					issueId: focused,
					fromState: "done",
					toState: "in_progress",
				})
				s.send(
					HubMessage.CompletedHubWrite({
						ids: [focused],
						write: { _tag: "Transition", toState: "in_progress" },
						isBulk: false,
						outcome: { succeeded: 0, failed: 1, firstFailure: toLoadFailure(conflict) },
					}),
				)
				expect(toasted(s)).toMatchObject({
					type: "error",
					title: "State change failed",
					description: message,
				})
				s.resolve(RefreshErrorIssues, Component.noop)
				settleWrites(s)
			}),
		))

	it("a row still being written is written again: the newest pick is sent, not dropped", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				press(s, "j")
				const focused = s.model.focusedId ?? ""
				press(s, "x")
				s.send(HubMessage.ClickedBulkClaim()).keepPending(RunHubWrite)
				press(s, "x")
				s.send(HubMessage.ClickedBulkClaim())
				expect(Arr.filter(s.pending, (p) => p.command.name === RunHubWrite.key)).toHaveLength(2)
				s.keepPending(RunHubWrite)
				s.send(
					HubMessage.CompletedHubWrite({
						ids: [focused],
						write: { _tag: "Claim" },
						isBulk: true,
						outcome: { succeeded: 1, failed: 0, firstFailure: null },
					}),
				)
				expect(s.model.writingIds).toEqual([focused])
				toasted(s)
				s.resolve(RefreshErrorIssues, Component.noop)
				settleWrites(s)
			}),
		))

	it("a single row's write keeps the selection: only the bulk bar clears it", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				press(s, "j")
				press(s, "x")
				press(s, "j")
				press(s, "x")
				expect(s.model.selectedIds).toHaveLength(2)
				const selected = s.model.selectedIds
				s.send(
					HubMessage.CompletedHubWrite({
						ids: [THIRD ?? ""],
						write: { _tag: "Claim" },
						isBulk: false,
						outcome: { succeeded: 1, failed: 0, firstFailure: null },
					}),
				)
				s.expectExact(ShowToast, RefreshErrorIssues)
				expect(s.model.selectedIds).toEqual(selected)
				toasted(s)
				s.resolve(RefreshErrorIssues, Component.noop)
			}),
		))

	it("picking a severity in a row's picker writes that row and closes the picker; the same value writes nothing", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				s.send(HubMessage.ClickedPickerTrigger({ id: FIRST ?? "", kind: "severity" }))
				expect(s.model.picker).toEqual({ issueId: FIRST, kind: "severity" })
				s.send(HubMessage.PickedPickerValue({ value: "critical" }))
				expect(s.model.picker).toBeNull()
				s.expectNone()
				s.send(HubMessage.ClickedPickerTrigger({ id: FIRST ?? "", kind: "severity" }))
				s.send(HubMessage.PickedPickerValue({ value: "low" })).expectExact(RunHubWrite)
				expect(s.pending[0]?.command.args).toMatchObject({
					ids: [FIRST],
					write: { _tag: "SetSeverity", severity: "low" },
					isBulk: false,
				})
				settleWrites(s)
			}),
		))

	it("the row menu copies a link, opens a new tab and transitions through its submenu", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				// A member's entries: Change status, Claim, separator, Open, Copy link, Copy ID, Copy agent prompt.
				s.send(
					HubMessage.GotRowMenuEvent({
						id: FIRST ?? "",
						event: { _tag: "SelectedItem", index: 4 },
					}),
				)
				s.expectExact(CopyRowText)
				expect(s.pending[0]?.command.args).toEqual({
					label: "Link",
					text: `/errors/issues/${FIRST}`,
					isPath: true,
				})
				s.resolve(CopyRowText, HubMessage.CompletedCopy({ label: "Link", isOk: true }))
				expect(toasted(s)).toMatchObject({ type: "success", title: "Link copied" })
				s.send(
					HubMessage.GotRowMenuEvent({
						id: FIRST ?? "",
						event: { _tag: "SelectedItem", index: 3 },
					}),
				)
				s.expectExact(OpenInNewTab).resolve(OpenInNewTab, HubMessage.CompletedOpenInNewTab())
				s.send(
					HubMessage.GotRowMenuEvent({
						id: FIRST ?? "",
						event: { _tag: "SelectedSubItem", submenu: 0, index: 1 },
					}),
				)
				s.expectExact(RunHubWrite)
				expect(s.pending[0]?.command.args).toMatchObject({ write: { _tag: "Transition" } })
				settleWrites(s)
			}),
		))
})

describe("errors hub for an analyst", () => {
	it("a row reads its severity and status with no checkbox or picker", async () => {
		const html = await htmlOf(rowsAnswers([hubIssue(0)]), { grants: ANALYST })
		expect(html).toContain(`href="/errors/issues/${FIRST}"`)
		expect(html).toContain('aria-label="Critical"')
		expect(html).not.toContain("Select this error")
		expect(html).not.toContain("Select all errors")
		expect(html).not.toContain("Change severity")
	})

	it("a member gets the checkboxes and both pickers", async () => {
		const html = await htmlOf(rowsAnswers([hubIssue(0)]), { grants: MEMBER })
		expect(html).toContain('aria-label="Select all errors"')
		expect(html).toContain('aria-label="Select this error"')
		expect(html).toContain("Change severity")
		expect(html).toContain('data-picker="state"')
	})

	it("a selection brings a member the bulk bar and an analyst nothing", async () => {
		const seed = { selectedIds: [FIRST ?? ""] }
		const member = await htmlOf(rowsAnswers([hubIssue(0)]), { grants: MEMBER, seed })
		expect(member).toContain('aria-label="Bulk actions"')
		expect(member).toContain(">Claim<")
		const analyst = await htmlOf(rowsAnswers([hubIssue(0)]), { grants: ANALYST, seed })
		expect(analyst).not.toContain('aria-label="Bulk actions"')
	})

	it("x, s and p do nothing; j still moves the focus and Enter opens the issue", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered({}, ANALYST), [hubIssue(0)])
				press(s, "j")
				expect(s.model.focusedId).toBe(FIRST)
				press(s, "x")
				press(s, "s")
				press(s, "p")
				expect(s.model.selectedIds).toEqual([])
				expect(s.model.picker).toBeNull()
				press(s, "Enter")
				expect(navigated(s)).toEqual({ url: `/errors/issues/${FIRST}`, isReplace: false })
			}),
		))

	it("for a member x selects and s and p open the row's pickers", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered({}, MEMBER), [hubIssue(0)])
				press(s, "j")
				press(s, "x")
				expect(s.model.selectedIds).toEqual([FIRST])
				press(s, "s")
				expect(s.model.picker).toEqual({ issueId: FIRST, kind: "state" })
				press(s, "p")
				expect(s.model.picker).toEqual({ issueId: FIRST, kind: "severity" })
			}),
		))

	it("the row menu starts at Open in new tab and writes nothing; a member's claims", () =>
		run(
			Effect.gen(function* () {
				const analyst = withRows(yield* entered({}, ANALYST), [hubIssue(0)])
				analyst.send(
					HubMessage.GotRowMenuEvent({
						id: FIRST ?? "",
						event: { _tag: "SelectedItem", index: 0 },
					}),
				)
				analyst.expectExact(OpenInNewTab).resolve(OpenInNewTab, HubMessage.CompletedOpenInNewTab())
				analyst.send(
					HubMessage.GotRowMenuEvent({
						id: FIRST ?? "",
						event: { _tag: "SelectedItem", index: 1 },
					}),
				)
				analyst
					.expectExact(CopyRowText)
					.resolve(CopyRowText, HubMessage.CompletedCopy({ label: "Link", isOk: true }))
				toasted(analyst)
				const member = withRows(yield* entered({}, MEMBER), [hubIssue(0)])
				member.send(
					HubMessage.GotRowMenuEvent({
						id: FIRST ?? "",
						event: { _tag: "SelectedItem", index: 1 },
					}),
				)
				member.expectExact(RunHubWrite)
				expect(member.pending[0]?.command.args).toMatchObject({ write: { _tag: "Claim" } })
				settleWrites(member)
			}),
		))
})

describe("bulk merge", () => {
	const signal = (kind: "error" | "alert" | "integration", archivedAt: string | null = null) => ({
		issue: { kind, archivedAt },
	})

	it("offers a merge only for 2+ error issues one request can carry", () => {
		expect(canMergeSelection([signal("error")])).toBe(false)
		expect(canMergeSelection([signal("error"), signal("error")])).toBe(true)
		expect(canMergeSelection(Arr.makeBy(52, () => signal("error")))).toBe(false)
	})

	it("never merges an alert or integration issue, or an archived one", () => {
		expect(canMergeSelection([signal("error"), signal("alert")])).toBe(false)
		expect(canMergeSelection([signal("error"), signal("integration")])).toBe(false)
		expect(canMergeSelection([signal("error"), signal("error", "2026-01-01T00:00:00.000Z")])).toBe(false)
	})
})
