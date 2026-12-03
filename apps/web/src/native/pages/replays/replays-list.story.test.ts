// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/replays` asks for and where it goes, ported from the Foldkit page's scene tests.
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { ReplaysPage } from "../../queries/replays-list"
import { CloseRailSheet, Navigate } from "../../app-requests"
import { nextReplaysCursor } from "../../queries/replays-list"
import { LIST_NOW, LIST_WINDOW, sessionRow } from "./fixture-data"
import { FIXTURE_FAILURE, replaysListFixtureProps } from "./fixtures"
import {
	CompleteReplaysReloadSpin,
	DebounceReplaysQuery,
	RefreshReplays,
	ReplaysListMessage as Msg,
} from "./list-messages"
import type { Search } from "./list-search"
import { ReplaysListPageNoDeps } from "./ReplaysListPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const page = (ids: ReadonlyArray<string>, cursor: string | null = null): ReplaysPage => ({
	rows: Arr.map(ids, (id) => sessionRow(id)),
	hasMore: cursor !== null,
	nextCursor: cursor,
})

/** The page entered on `search`, its window resolved; the list and facets stay out unless a test answers them. */
const entered = (search: Search) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ReplaysListPageNoDeps, replaysListFixtureProps(search))
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		s.keepPending("presence").loaded("window", { window: LIST_WINDOW, nowMs: LIST_NOW })
		s.keepPending("facets").keepPending("list")
		return s
	})

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))
const argsOf = (
	s: { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> },
	name: string,
) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

/** The pending navigation's URL; the Navigate is resolved. */
const navigated = (s: Story.Steps<typeof ReplaysListPageNoDeps>): string => {
	const run = Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key)
	const args = Option.getOrUndefined(run)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
}

describe("replays list reads", () => {
	it("the resolved window asks for the first page and the facets under the search", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ groupId: "org_acme_1" })
					assert.deepInclude(argsOf(s, "list"), { orgId: "org_parity", window: LIST_WINDOW })
					assert.deepStrictEqual(argsOf(s, "list")?.["search"], { groupId: "org_acme_1" })
					assert.deepStrictEqual(argsOf(s, "facets")?.["search"], { groupId: "org_acme_1" })
					s.loaded("list", [page(["a"])])
				}),
			),
		).resolves.toBeUndefined())

	it("reaching the end asks for the next page, once; a last page has none", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.loaded("list", [page(["a"], "cursor-1")])
					s.send(Msg.ReachedListEnd())
					assert.deepStrictEqual(s.loadingMore, ["list"])
					// One load at a time: the sentinel seen again asks for nothing more.
					s.keepPending("list").send(Msg.ReachedListEnd())
					assert.deepStrictEqual(s.loadingMore, ["list"])
					s.loadedMore("list", page(["b"]))
					assert.deepStrictEqual(s.loadingMore, [])
					s.send(Msg.ReachedListEnd())
					assert.deepStrictEqual(s.loadingMore, [])
				}),
			),
		).resolves.toBeUndefined())

	it("a new search waits for its own first page before page 2", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.loaded("list", [page(["a"], "cursor-1")])
					s.props(replaysListFixtureProps({ browser: "Safari" }))
						.keepPending("list")
						.keepPending("facets")
					// The window keeps: a filter reads under it.
					assert.deepInclude(argsOf(s, "window"), { refreshVersion: 0 })
					s.send(Msg.ReachedListEnd())
					assert.deepStrictEqual(s.loadingMore, [])
					s.loaded("list", [page(["b"], "cursor-2")])
					s.send(Msg.ReachedListEnd())
					assert.deepStrictEqual(s.loadingMore, ["list"])
					s.loadedMore("list", page([]))
				}),
			),
		).resolves.toBeUndefined())

	it("while a refetch is out the sentinel asks for nothing; once it settles, page 2 follows", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.loaded("list", [page(["a"], "cursor-1")], { waiting: true })
					s.send(Msg.ReachedListEnd())
					assert.deepStrictEqual(s.loadingMore, [])
					s.loaded("list", [page(["a"], "cursor-1")])
					s.send(Msg.ReachedListEnd())
					assert.deepStrictEqual(s.loadingMore, ["list"])
					s.loadedMore("list", page([]))
				}),
			),
		).resolves.toBeUndefined())

	it("a failed next page waits for Load more; the sentinel does not ask again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.loaded("list", [page(["a"], "cursor-1")])
					s.send(Msg.ReachedListEnd())
					s.loadMoreFailed("list", FIXTURE_FAILURE)
					s.send(Msg.ReachedListEnd())
					assert.deepStrictEqual(s.loadingMore, [])
					s.send(Msg.ClickedLoadMore())
					assert.deepStrictEqual(s.loadingMore, ["list"])
					s.loadedMore("list", page(["b"]))
				}),
			),
		).resolves.toBeUndefined())

	it("Reload refetches every read and re-reads the window up to now", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.send(Msg.ClickedReload()).expectExact(RefreshReplays, CompleteReplaysReloadSpin)
					s.resolve(RefreshReplays, Component.noop).keepPending("window")
					assert.deepInclude(argsOf(s, "window"), { refreshVersion: 1 })
					s.resolve(CompleteReplaysReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
				}),
			),
		).resolves.toBeUndefined())

	it("Try again refetches the list's reads", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.send(Msg.ClickedRetryList()).expectExact(RefreshReplays)
					s.resolve(RefreshReplays, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})

describe("replays list navigation", () => {
	it("the errors chip and a rail option navigate with the new search; ticking it again clears it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.send(Msg.ToggledErrorsOnly())
					assert.strictEqual(navigated(s), "/replays?hasErrors=true")
					s.send(Msg.ToggledFacetOption({ facet: "browser", name: "Safari" }))
					assert.strictEqual(navigated(s), "/replays?browser=Safari")
					s.props(replaysListFixtureProps({ browser: "Safari" }))
						.keepPending("list")
						.keepPending("facets")
					s.send(Msg.ToggledFacetOption({ facet: "browser", name: "Safari" }))
					assert.strictEqual(navigated(s), "/replays")
				}),
			),
		).resolves.toBeUndefined())

	it("the group banner's clear drops the group", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ groupId: "org_acme_1" })
					s.send(Msg.ClickedClearGroupId())
					assert.strictEqual(navigated(s), "/replays")
				}),
			),
		).resolves.toBeUndefined())

	it("a row opens its replay with the start time hint", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.send(Msg.ClickedSession({ sessionId: "srep_1", startTime: "2026-10-01 11:00:00" }))
					assert.strictEqual(navigated(s), "/replays/srep_1?t=2026-10-01+11%3A00%3A00")
				}),
			),
		).resolves.toBeUndefined())

	it("typed search commits after the pause; a new URL resyncs what was typed only when it changed", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.send(Msg.ChangedQuery({ value: " cart " })).expectExact(DebounceReplaysQuery)
					s.resolve(DebounceReplaysQuery, Msg.CompletedQueryDebounce({ generation: 1 }))
					assert.strictEqual(navigated(s), "/replays?q=cart")
					s.send(Msg.ReadRoute({ search: { q: "cart" } }))
					assert.strictEqual(s.model.query, " cart ")
					s.send(Msg.ReadRoute({ search: { q: "checkout", user: "ada" } }))
					assert.deepStrictEqual([s.model.query, s.model.userText], ["checkout", "ada"])
				}),
			),
		).resolves.toBeUndefined())

	it("asks the shell to close the filter sheet below lg", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.send(Msg.ClosedRailSheet()).expectExact(CloseRailSheet)
					s.resolve(CloseRailSheet, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})

describe("replays list paging", () => {
	it("a server repeating an earlier cursor stops paging after that page", () => {
		const first = page(["a"], "cursor-1")
		const repeated = page(["b"], "cursor-1")
		assert.isTrue(Option.isSome(nextReplaysCursor(first, [first])))
		assert.isTrue(Option.isNone(nextReplaysCursor(repeated, [first, repeated])))
	})

	it("paging stops at the rows the list keeps", () => {
		const pages = (count: number) =>
			Arr.makeBy(count, (n) =>
				page(
					Arr.makeBy(50, (i) => `s${n}-${i}`),
					`cursor-${n}`,
				),
			)
		const lastOf = (all: ReadonlyArray<ReplaysPage>) => all[all.length - 1] ?? page([])
		assert.isTrue(Option.isNone(nextReplaysCursor(lastOf(pages(10)), pages(10))))
		assert.isTrue(Option.isSome(nextReplaysCursor(lastOf(pages(9)), pages(9))))
	})
})
