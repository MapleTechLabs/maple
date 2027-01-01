// What `/replays` asks for and where it goes, ported from the Foldkit page's scene tests.
import { Component } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { ReplaysPage } from "../../queries/replays-list"
import { Navigate } from "../../app-requests"

import { LIST_NOW, LIST_WINDOW, sessionRow } from "./fixture-data"
import { FIXTURE_FAILURE, replaysListFixtureProps } from "./fixtures"
import { DebounceReplaysQuery, ReplaysListMessage as Msg } from "./list-messages"
import type { Search } from "./list-search"
import { ReplaysListPageNoDeps } from "./ReplaysListPage"
import { VirtualizeSessions } from "./SessionsList"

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

it("replays list reads", async () => {
	// the resolved window asks for the first page and the facets under the search
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered({ groupId: "org_acme_1" })
				assert.deepInclude(argsOf(s, "list"), { orgId: "org_parity", window: LIST_WINDOW })
				assert.deepStrictEqual(argsOf(s, "list")?.["search"], { groupId: "org_acme_1" })
				assert.deepStrictEqual(argsOf(s, "facets")?.["search"], { groupId: "org_acme_1" })
				s.loaded("list", [page(["a"])])
			}),
		),
	).resolves.toBeUndefined()

	// a failed next page waits for Load more; the sentinel does not ask again
	await expect(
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
	).resolves.toBeUndefined()
})

describe("replays list navigation", () => {
	it("typed search commits after the pause; a new URL resyncs what was typed only when it changed", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.send(Msg.ChangedQuery({ value: " cart " })).expectExact(DebounceReplaysQuery)
					s.resolve(DebounceReplaysQuery, Msg.CompletedQueryDebounce({ generation: 1 }))
					// Typing replaces: Back leaves the list instead of stepping through what was typed.
					s.expectExact(Navigate.make({ url: "/replays?q=cart", isReplace: true }))
					assert.strictEqual(navigated(s), "/replays?q=cart")
					s.send(Msg.ReadRoute({ search: { q: "cart" } }))
					assert.strictEqual(s.model.query, " cart ")
					s.send(Msg.ReadRoute({ search: { q: "checkout", user: "ada" } }))
					assert.deepStrictEqual([s.model.query, s.model.userText], ["checkout", "ada"])
				}),
			),
		).resolves.toBeUndefined())
})

it("a session's row is a link to its replay, at the time it started", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ReplaysListPageNoDeps, replaysListFixtureProps({}))
				s.resolve(ReadRememberedFilterSections, {})
				s.keepPending("presence").loaded("window", { window: LIST_WINDOW, nowMs: LIST_NOW })
				s.keepPending("facets").loaded("list", [page(["a"])])
				s.mounted(VirtualizeSessions, {
					rows: [{ index: 0, start: 0, end: 60 }],
					totalSize: 60,
					scrollMargin: 0,
				})
				s.expect(Locator.attr("aria-label", /^Open session from/)).toHaveAttribute(
					"href",
					"/replays/a?t=2026-10-01+11%3A00%3A00",
				)
			}),
		),
	).resolves.toBeUndefined())

it("clearing the user boxes also drops text that was never submitted", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered({})
				s.send(Msg.ChangedUserText({ value: "ada" })).send(Msg.ChangedUserIdText({ value: "u_1" }))
				s.send(Msg.ClickedClearUser())
				navigated(s)
				s.send(Msg.ClickedClearUserId())
				navigated(s)
				assert.strictEqual(s.model.userText, "")
				assert.strictEqual(s.model.userIdText, "")
			}),
		),
	).resolves.toBeUndefined())

it("the user banner counts no sessions until the list is read", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					ReplaysListPageNoDeps,
					replaysListFixtureProps({ userId: "ada" }),
				)
				s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
				s.keepPending("presence").loaded("window", { window: LIST_WINDOW, nowMs: LIST_NOW })
				s.keepPending("facets").keepPending("list")
				s.expect(Locator.text("Sessions from", { exact: false })).toExist()
				s.expect(Locator.text("0 sessions loaded")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined())
