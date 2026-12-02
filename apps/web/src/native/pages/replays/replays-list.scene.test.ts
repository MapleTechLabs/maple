// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/replays` draws as its reads answer, ported from the Foldkit page's scene tests.
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import type { SessionRow } from "./session-row"
import type { ReplaysPage } from "../../queries/replays-list"
import { FACETS, LIST_NOW, LIST_WINDOW, sessionRow } from "./fixture-data"
import { FIXTURE_FAILURE, replaysListFixtureProps } from "./fixtures"
import type { Search } from "./list-search"
import { ReplaysListPageNoDeps } from "./ReplaysListPage"
import { VirtualizeSessions, WatchListEnd } from "./SessionsList"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const text = (value: string) => Locator.text(value, { exact: true })
const bot = (id: string): SessionRow => ({ ...sessionRow(id), tags: ["bot"] })
const page = (rows: ReadonlyArray<SessionRow>, cursor: string | null = null): ReplaysPage => ({
	rows,
	hasMore: cursor !== null,
	nextCursor: cursor,
})

/** The window over the first `count` rows, as the virtualizer reports it. */
const windowOver = (count: number) => ({
	rows: Arr.makeBy(count, (index) => ({ index, start: index * 59, end: (index + 1) * 59 })),
	totalSize: count * 59,
	scrollMargin: 0,
})

/** The page drawn on `search` with its window, facets and presence answered. */
const drawn = (search: Search, presence: "present" | "absent" | "pending" = "present") =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(ReplaysListPageNoDeps, replaysListFixtureProps(search))
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		s.loaded("window", { window: LIST_WINDOW, nowMs: LIST_NOW })
		s.loaded("facets", FACETS)
		if (presence === "pending") s.keepPending("presence")
		else s.loaded("presence", { sessions: { status: presence, lastSeenMs: null } })
		return s
	})

/** The list answered with `pages`; the virtualizer reports `shown` rows. */
const listed = (s: Effect.Success<ReturnType<typeof drawn>>, pages: ReadonlyArray<ReplaysPage>, shown = 1) =>
	s.loaded("list", pages).mounted(VirtualizeSessions, windowOver(shown))

/** The sentinel came into view: it asks for the next page, and re-keys to watch the loading list. */
const reachEnd = (s: Effect.Success<ReturnType<typeof drawn>>) =>
	s.mounted(WatchListEnd, undefined).expectMount(WatchListEnd())

describe("replays list drawn", () => {
	it("loaded sessions render in the virtual window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({})
					listed(s, [page([sessionRow("a", "Maria Garcia")])])
					s.expect(text("Maria Garcia")).toExist()
					s.expect(text("2 pages · 3 clicks")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a group link's banner names the group and clears it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ groupId: "org_acme_1" })
					listed(s, [page([sessionRow("a")])])
					s.expect(text("Sessions from group")).toExist()
					s.expect(HtmlLocator.role("button", { name: "Clear group filter" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a page with more sessions mounts the end sentinel, which asks for the next page", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({})
					listed(s, [page([sessionRow("a", "Maria Garcia")], "cursor-1")])
					reachEnd(s)
					expect(s.loadingMore).toEqual(["list"])
					s.loadedMore("list", page([]))
					s.expect(text("Maria Garcia")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("folded low-signal pages keep auto-loading until two in a row show nothing new", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({})
					const loadMoreButton = HtmlLocator.role("button", { name: "Load more" })
					// A short first page that ends in a folded run still auto-loads.
					listed(s, [page([sessionRow("a"), bot("b"), bot("c")], "cursor-1")])
					s.expect(loadMoreButton).toBeAbsent()
					reachEnd(s).loadedMore("list", page([bot("d"), bot("e")], "cursor-2"))
					s.expect(loadMoreButton).toBeAbsent()
					// A page with a real session resets the count.
					reachEnd(s).loadedMore("list", page([sessionRow("f"), bot("g"), bot("h")], "cursor-3"))
					s.expect(loadMoreButton).toBeAbsent()
					reachEnd(s).loadedMore("list", page([bot("i")], "cursor-4"))
					reachEnd(s).loadedMore("list", page([bot("j")], "cursor-5"))
					s.expect(loadMoreButton).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a page that shows a real session is not stalled even when it folds an earlier lone bot", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({})
					listed(s, [page([sessionRow("a"), bot("b")], "cursor-1")])
					reachEnd(s).loadedMore("list", page([bot("c"), sessionRow("d")], "cursor-2"))
					reachEnd(s).loadedMore("list", page([bot("e"), bot("f")], "cursor-3"))
					s.expect(HtmlLocator.role("button", { name: "Load more" })).toBeAbsent()
					s.expectMount(WatchListEnd())
				}),
			),
		).resolves.toBeUndefined())

	it("an empty org shows a skeleton until presence is known, never the 'No sessions found' copy", () =>
		expect(
			run(
				Effect.gen(function* () {
					const pending = yield* drawn({}, "pending")
					pending.loaded("list", [page([])])
					pending.expect(text("No sessions found")).toBeAbsent()
					pending.expect(HtmlLocator.role("status", { name: "Loading" })).toExist()
					const absent = yield* drawn({}, "absent")
					absent.loaded("list", [page([])])
					absent.expect(text("No sessions yet")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a failed next page shows Try again in place of the end sentinel", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({})
					listed(s, [page([sessionRow("a", "Maria Garcia")], "cursor-1")])
					reachEnd(s).loadMoreFailed("list", FIXTURE_FAILURE)
					s.expect(text("Couldn't load more sessions")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" }))
					expect(s.loadingMore).toEqual(["list"])
					// The retry brings the sentinel back; the last page then takes it away.
					s.expectMount(WatchListEnd())
					s.loadedMore("list", page([sessionRow("b", "Li Wei")]))
					s.expect(text("Couldn't load more sessions")).toBeAbsent()
					s.expect(Locator.attr("data-replays-list-end")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
