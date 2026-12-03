// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { CompleteUserReloadSpin, UserDetailMessage } from "./detail-messages"
import { userDetailFixtureProps, usersListFixtureProps } from "./fixtures"
import { CompleteUsersReloadSpin, DebounceUsersQuery, RefreshUsers, UsersListMessage } from "./list-messages"
import type { Search } from "./list-search"
import { UserDetailPageNoDeps } from "./UserDetailPage"
import { UsersListPageNoDeps } from "./UsersListPage"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The directory entered on `search`, its remembered rail sections read. */
const directory = (search: Search, pin: string | null = null) =>
	Effect.gen(function* () {
		const s = yield* Story.make(UsersListPageNoDeps, usersListFixtureProps("org_story", search, pin))
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		// The reads are the queries' business; these steps drive what the user does.
		s.keepPending("window").keepPending("presence").keepPending("highlighter")
		return s
	})

/** The search params of the navigation the step started; the Navigate is resolved. */
/** The pending navigation's URL. */
const navigationUrl = (
	pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }>,
) => {
	const args = Option.getOrUndefined(Arr.findFirst(pending, (run) => run.command.name === Navigate.key))
		?.command.args
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
}

const navigated = (s: Story.Steps<typeof UsersListPageNoDeps>): URLSearchParams => {
	const url = navigationUrl(s.pending)
	s.resolve(Navigate, Component.noop)
	return new URL(url, "https://app.test").searchParams
}

describe("users directory search", () => {
	it("commits text typed within the debounce when a rail toggle navigates", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({})
					s.send(UsersListMessage.ChangedQuery({ value: " ada " })).expectExact(DebounceUsersQuery)
					s.keepPending(DebounceUsersQuery)
						.send(UsersListMessage.ToggledErrors())
						.expectExact(DebounceUsersQuery, Navigate)
					s.keepPending(DebounceUsersQuery)
					const params = navigated(s)
					assert.strictEqual(params.get("q"), "ada")
					assert.strictEqual(params.get("hasErrors"), "true")
					// The URL's `q` arriving keeps what was typed.
					s.send(UsersListMessage.ReadUrlQuery({ q: "ada" }))
					assert.strictEqual(s.model.query, " ada ")
					// A late debounce from an earlier keystroke commits nothing new.
					s.resolve(DebounceUsersQuery, UsersListMessage.CompletedQueryDebounce({ generation: 0 }))
				}),
			),
		).resolves.toBeUndefined())

	it("follows a `q` the URL changed under it", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({ q: "ada" })
					assert.strictEqual(s.model.query, "ada")
					s.send(UsersListMessage.ReadUrlQuery({ q: "grace" }))
					assert.strictEqual(s.model.query, "grace")
				}),
			),
		).resolves.toBeUndefined())

	it("navigates once the debounce settles, and not for a stale run", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({})
					s.send(UsersListMessage.ChangedQuery({ value: "ad" })).keepPending(DebounceUsersQuery)
					s.send(UsersListMessage.ChangedQuery({ value: "ada" })).keepPending(DebounceUsersQuery)
					s.resolve(DebounceUsersQuery, UsersListMessage.CompletedQueryDebounce({ generation: 1 }))
					s.resolve(
						DebounceUsersQuery,
						UsersListMessage.CompletedQueryDebounce({ generation: 2 }),
					).expectExact(Navigate)
					assert.strictEqual(navigated(s).get("q"), "ada")
				}),
			),
		).resolves.toBeUndefined())

	it("clears the search, the draft and the rail from the empty state", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({ q: "zzz", hasErrors: true, groups: ["grp_acme"] })
					s.send(UsersListMessage.ClickedClearSearchAndFilters()).expectExact(Navigate)
					assert.strictEqual(s.model.query, "")
					const params = navigated(s)
					assert.isFalse(params.has("q"))
					assert.isFalse(params.has("hasErrors"))
					assert.isFalse(params.has("groups"))
				}),
			),
		).resolves.toBeUndefined())

	it("keeps the search when only the rail is cleared", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({ q: "ada", hasReplay: true })
					s.send(UsersListMessage.ClickedClearFilters()).expectExact(Navigate)
					const params = navigated(s)
					assert.strictEqual(params.get("q"), "ada")
					assert.isFalse(params.has("hasReplay"))
				}),
			),
		).resolves.toBeUndefined())
})

describe("users directory window and view", () => {
	it("widens a quiet window to the last month and drops a custom range", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({
						startTime: "2026-06-24 04:00:00",
						endTime: "2026-06-25 04:00:00",
						q: "ada",
					})
					s.send(UsersListMessage.ClickedWidenRange()).expectExact(Navigate)
					const params = navigated(s)
					assert.strictEqual(params.get("timePreset"), "1mo")
					assert.isFalse(params.has("startTime"))
					assert.strictEqual(params.get("q"), "ada")
				}),
			),
		).resolves.toBeUndefined())

	it("keeps the filters when switching between users and groups", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({ q: "ada", hasErrors: true })
					s.send(UsersListMessage.ClickedGroupBy({ groupBy: "group" })).expectExact(Navigate)
					const grouped = navigated(s)
					assert.strictEqual(grouped.get("groupBy"), "group")
					assert.strictEqual(grouped.get("q"), "ada")
					assert.strictEqual(grouped.get("hasErrors"), "true")
					const back = yield* directory({ groupBy: "group" })
					back.send(UsersListMessage.ClickedGroupBy({ groupBy: null })).expectExact(Navigate)
					assert.isFalse(navigated(back).has("groupBy"))
				}),
			),
		).resolves.toBeUndefined())

	it("writes a picked range to the URL and toasts one wider than the page reads", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({ timePreset: "24h" })
					s.send(
						UsersListMessage.PickedTimeRange({
							patch: {
								startTime: "2026-11-01 00:00:00",
								endTime: "2026-11-02 00:00:00",
								timePreset: undefined,
							},
						}),
					).expectExact(Navigate)
					const params = navigated(s)
					assert.strictEqual(params.get("startTime"), "2026-11-01 00:00:00")
					assert.isFalse(params.has("timePreset"))
					s.send(UsersListMessage.RejectedTimeRange({ maxRangeSeconds: 30 * 86400 })).expectExact(
						ShowToast,
					)
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						type: "error",
						title: "This page supports a maximum range of 30 days",
						description: "",
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("reloads every read and spins until the latest reload's hold ends", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({})
					s.send(UsersListMessage.ClickedReload()).expectExact(
						RefreshUsers,
						CompleteUsersReloadSpin,
					)
					assert.deepStrictEqual([s.model.isReloading, s.model.refreshVersion], [true, 1])
					// The window reads up to now again, so every read under it follows.
					s.resolve(RefreshUsers, Component.noop).keepPending("window")
					s.keepPending(CompleteUsersReloadSpin).send(UsersListMessage.ClickedReload())
					s.resolve(RefreshUsers, Component.noop).keepPending("window")
					s.resolve(CompleteUsersReloadSpin, UsersListMessage.CompletedReloadSpin({ version: 1 }))
					assert.isTrue(s.model.isReloading)
					s.resolve(CompleteUsersReloadSpin, UsersListMessage.CompletedReloadSpin({ version: 2 }))
					assert.isFalse(s.model.isReloading)
				}),
			),
		).resolves.toBeUndefined())

	it("clears the org pin from the rail", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({}, "storefront")
					s.send(UsersListMessage.ClickedClearNamespacePin()).expectExact(PinNamespace)
					assert.deepStrictEqual(s.pending[0]?.command.args, { maybeNamespace: Option.none() })
					s.resolve(PinNamespace, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("asks the shell to close the filter sheet below lg", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({})
					s.send(UsersListMessage.ClosedRailSheet()).expectExact(CloseRailSheet)
					s.resolve(CloseRailSheet, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})

const USER = "user/42 ada"

const userPage = (search: Parameters<typeof userDetailFixtureProps>[2], pin: string | null = null) =>
	Effect.map(
		Story.make(UserDetailPageNoDeps, userDetailFixtureProps("org_story", USER, search, pin)),
		(s) => s.keepPending("window"),
	)

const navigatedUrl = (s: Story.Steps<typeof UserDetailPageNoDeps>): string => {
	const url = navigationUrl(s.pending)
	s.resolve(Navigate, Component.noop)
	return url
}

describe("the user page's tabs and namespaces", () => {
	it("puts a clicked tab in the URL, keeping the window and namespace", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* userPage({ timePreset: "24h", namespace: "storefront" })
					s.send(UserDetailMessage.ClickedTab({ tab: "sessions" })).expectExact(Navigate)
					assert.strictEqual(
						navigatedUrl(s),
						"/users/user/42%20ada?tab=sessions&namespace=storefront&timePreset=24h",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("puts a picked namespace in the URL, and drops it to show every namespace", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* userPage({ tab: "events" })
					s.send(UserDetailMessage.ClickedNamespace({ namespace: "checkout" })).expectExact(
						Navigate,
					)
					assert.strictEqual(navigatedUrl(s), "/users/user/42%20ada?tab=events&namespace=checkout")
					const scoped = yield* userPage({ namespace: "checkout" })
					scoped.send(UserDetailMessage.ClickedNamespace({ namespace: null })).expectExact(Navigate)
					assert.strictEqual(navigatedUrl(scoped), "/users/user/42%20ada")
				}),
			),
		).resolves.toBeUndefined())

	it("ignores a namespace pick while the org pin is on, and clears the pin on request", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* userPage({}, "storefront")
					s.send(UserDetailMessage.ClickedNamespace({ namespace: "checkout" })).expectExact()
					s.send(UserDetailMessage.ClickedClearNamespacePin()).expectExact(PinNamespace)
					s.resolve(PinNamespace, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("resets a custom range to the default week", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* userPage({
						startTime: "2026-11-01 00:00:00",
						endTime: "2026-11-02 00:00:00",
						tab: "logs",
					})
					s.send(UserDetailMessage.ClickedResetTimeRange()).expectExact(Navigate)
					assert.strictEqual(navigatedUrl(s), "/users/user/42%20ada?tab=logs&timePreset=1w")
				}),
			),
		).resolves.toBeUndefined())

	it("reloads the user's reads and spins until the hold ends", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* userPage({})
					s.send(UserDetailMessage.ClickedReload()).expectExact(
						RefreshUsers,
						CompleteUserReloadSpin,
					)
					s.resolve(RefreshUsers, Component.noop).keepPending("window")
					s.resolve(CompleteUserReloadSpin, UserDetailMessage.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
				}),
			),
		).resolves.toBeUndefined())
})
