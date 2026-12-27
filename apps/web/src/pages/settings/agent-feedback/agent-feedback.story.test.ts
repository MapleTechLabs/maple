import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import type { AgentFeedbackListResponse } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import type { SettingsSearch } from "../../../route/search"
import {
	AgentFeedbackTab,
	CopyFeedbackId,
	DebounceFeedbackSearch,
	RefreshAgentFeedback,
	SetAgentFeedbackStatus,
} from "./AgentFeedbackTab"
import { FEEDBACK_DONE_PAGE, FEEDBACK_NOW, FEEDBACK_PAGE, FEEDBACK_REPORTS } from "./fixture-agent-feedback"
import { AgentFeedbackTabMessage as Msg, filtersOf } from "./model"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const button = (name: string) => HtmlLocator.role("button", { name })

type Search = typeof SettingsSearch.Type
type Pending = { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }
const argsOf = (s: Pending) => s.pending[0]?.command.args

const props = (search: Search = {}) => ({
	orgId: "org_maple",
	search: { tab: "agent-feedback" as const, ...search },
	nowMs: FEEDBACK_NOW,
	timeZone: "UTC",
})

const story = (search: Search = {}, page: AgentFeedbackListResponse = FEEDBACK_PAGE) =>
	Effect.gen(function* () {
		const s = yield* Story.make(AgentFeedbackTab, props(search))
		s.loaded("reports", [page])
		return s
	})

const scene = (search: Search = {}, page: AgentFeedbackListResponse = FEEDBACK_PAGE) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(AgentFeedbackTab, props(search))
		s.loaded("reports", [page])
		return s
	})

const [FIRST] = FEEDBACK_REPORTS
const id = FIRST!.id

describe("Agent feedback tab", () => {
	it("reads its filters from the URL, open reports by default, and drops values it does not know", () => {
		expect(filtersOf({})).toEqual({ status: "open" })
		expect(filtersOf({ status: "all" })).toEqual({})
		expect(
			filtersOf({
				status: "done",
				kind: "bug",
				impact: "minor",
				q: " run_sql ",
				organization: "org_a",
			}),
		).toEqual({
			status: "done",
			kind: "bug",
			impact: "minor",
			search: "run_sql",
			organizationId: "org_a",
		})
		// The audit log's `kind`, and a hand-edited URL.
		expect(filtersOf({ status: "nope", kind: "access", impact: "huge", q: " " })).toEqual({
			status: "open",
		})
	})

	it("writes a filter to the URL and takes its default back out", () =>
		run(
			Effect.gen(function* () {
				const s = yield* story({ kind: "bug" })
				s.send(Msg.SelectedView({ value: "done" })).expectExact(Navigate)
				expect(argsOf(s)).toEqual({
					url: "/settings/agent-feedback?kind=bug&status=done",
					isReplace: true,
				})
				s.resolve(Navigate, Component.noop)
				s.send(Msg.PickedKind({ value: "all" })).expectExact(Navigate)
				expect(argsOf(s)).toMatchObject({ url: "/settings/agent-feedback" })
				s.resolve(Navigate, Component.noop)
				s.send(Msg.PickedAction({ id, action: "filter-organization" })).expectExact(Navigate)
				expect(argsOf(s)).toMatchObject({
					url: "/settings/agent-feedback?kind=bug&organization=org_fernway",
				})
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("searches once typing pauses, and only for the last keystroke", () =>
		run(
			Effect.gen(function* () {
				const s = yield* story()
				s.send(Msg.ChangedSearchDraft({ value: "run" })).keepPending(DebounceFeedbackSearch)
				s.send(Msg.ChangedSearchDraft({ value: "run_sql " })).keepPending(DebounceFeedbackSearch)
				s.resolve(DebounceFeedbackSearch, Msg.ElapsedSearchDebounce({ generation: 1 }))
				s.resolve(DebounceFeedbackSearch, Msg.ElapsedSearchDebounce({ generation: 2 }))
				s.expectExact(Navigate)
				expect(argsOf(s)).toMatchObject({ url: "/settings/agent-feedback?q=run_sql" })
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("keeps what is typed while its own search reaches the URL, and follows a search it did not send", () =>
		run(
			Effect.gen(function* () {
				const s = yield* story()
				s.send(Msg.ChangedSearchDraft({ value: "run" }))
				s.resolve(DebounceFeedbackSearch, Msg.ElapsedSearchDebounce({ generation: 1 }))
				s.resolve(Navigate, Component.noop)
				s.send(Msg.ChangedSearchDraft({ value: "run_sql" })).keepPending(DebounceFeedbackSearch)
				s.send(Msg.ReadUrlSearch({ q: "run" }))
				expect(s.model.searchDraft).toBe("run_sql")
				s.send(Msg.ReadUrlSearch({ q: "" }))
				expect(s.model.searchDraft).toBe("")
				s.resolve(DebounceFeedbackSearch, Msg.ElapsedSearchDebounce({ generation: 2 }))
			}),
		))

	it("does not search once another tab is open", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(AgentFeedbackTab, props({ tab: "billing" }))
				s.send(Msg.ChangedSearchDraft({ value: "run" }))
				s.resolve(DebounceFeedbackSearch, Msg.ElapsedSearchDebounce({ generation: 1 }))
				expect(s.pending).toHaveLength(0)
				expect(s.model.searchDraft).toBe("")
			}),
		))

	it("marks a report done once however often it is clicked, and says so when it failed", () =>
		run(
			Effect.gen(function* () {
				const s = yield* story()
				s.send(Msg.ClickedStatus({ id, status: "done" })).expectExact(SetAgentFeedbackStatus)
				expect(argsOf(s)).toEqual({ id, status: "done" })
				s.keepPending(SetAgentFeedbackStatus)
				s.send(Msg.ClickedStatus({ id, status: "done" }))
				expect(s.pending).toHaveLength(1)
				s.fail(SetAgentFeedbackStatus, toLoadFailure(new Error("down"))).expectExact(
					ShowToast,
					RefreshAgentFeedback,
				)
				expect(argsOf(s)).toMatchObject({ type: "error", title: "Couldn't update the report" })
				s.resolve(ShowToast, Component.noop).resolve(RefreshAgentFeedback, Component.noop)
				expect(s.model.saving).toEqual([])
			}),
		))

	it("copies the public report ID", () =>
		run(
			Effect.gen(function* () {
				const s = yield* story()
				s.send(Msg.PickedAction({ id, action: "copy-report" })).expectExact(CopyFeedbackId)
				expect(argsOf(s)).toMatchObject({ value: expect.stringMatching(/^afb_/) })
				s.resolve(CopyFeedbackId, Msg.CompletedCopy({ label: "Report ID", isOk: true })).resolve(
					ShowToast,
					Component.noop,
				)
			}),
		))

	it("opens a report in place with what the agent wrote and Mark as done", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene()
					s.expect(Locator.text(FIRST!.reason)).toBeAbsent()
					s.click(button(`Show report: ${FIRST!.summary}`))
					s.expect(Locator.text(FIRST!.reason)).toExist()
					s.expect(button("Mark as done")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("names who marked a report done and offers to reopen it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: "done" }, FEEDBACK_DONE_PAGE)
					s.click(button(`Show report: ${FEEDBACK_DONE_PAGE.reports[0]?.summary}`))
					s.expect(button("Reopen")).toExist()
					s.expect(Locator.text("by Ada Lovelace", { exact: false })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("tells an empty inbox from filters that match nothing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const none = { reports: [], nextCursor: null }
					const empty = yield* scene({}, none)
					empty.expect(Locator.text("No open feedback")).toExist()
					empty.expect(button("Clear filters")).toBeAbsent()
					const filtered = yield* scene({ impact: "blocking" }, none)
					filtered.expect(Locator.text("No reports match these filters")).toExist()
					filtered.expect(button("Clear filters")).toExist()
				}),
			),
		).resolves.toBeUndefined())
})
