import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate, PinNamespace } from "../../app-requests"
import { UserDetailMessage } from "./detail-messages"
import { userDetailFixtureProps, usersListFixtureProps } from "./fixtures"
import { DebounceUsersQuery, UsersListMessage } from "./list-messages"
import {
	isOverview,
	type Search,
	userHref,
	pageSearch,
	peopleFacetsInputs,
	peopleFoundHref,
	viewHref,
	viewOf,
} from "./list-search"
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
		if (isOverview(search)) s.keepPending("chartRuntime").keepPending("themeColors")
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
					const s = yield* directory({ view: "people" })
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
})

describe("users directory window and view", () => {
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
})

describe("users tabs", () => {
	it("opens the overview, and an older link on the list it was made on", () => {
		const opened: ReadonlyArray<readonly [Search, string]> = [
			[{}, "overview"],
			[{ namespaces: ["storefront"] }, "overview"],
			[{ view: "analytics", groups: ["grp_1"] }, "overview"],
			[{ q: "ada" }, "people"],
			[{ hasErrors: true }, "people"],
			[{ groups: ["grp_1"], timePreset: "24h" }, "people"],
			[{ groupBy: "group" }, "groups"],
			// Hours are a range only the lists offer; the overview counts whole days.
			[{ timePreset: "24h" }, "people"],
			[{ timePreset: "5m" }, "people"],
			[{ timePreset: "3h" }, "people"],
			[{ timePreset: "14d" }, "overview"],
			[{ timePreset: "1mo" }, "overview"],
		]
		expect(Arr.map(opened, ([search]) => viewOf(search))).toEqual(Arr.map(opened, ([, view]) => view))
	})

	it("keeps every pick between tabs, and a range only where both tabs offer it", () => {
		expect(viewHref("overview", { view: "people", timePreset: "30d" })).toBe("/users?timePreset=30d")
		expect(viewHref("people", { timePreset: "6mo" })).toBe("/users?view=people")
		expect(viewHref("groups", { view: "people", timePreset: "24h" })).toBe(
			"/users?view=groups&timePreset=24h",
		)
		// The lists' own filters ride along, so the overview has to be named to stay the overview.
		const back = viewHref("overview", { view: "people", hasErrors: true })
		expect(new URL(back, "https://app.test").searchParams.get("view")).toBe("overview")
	})

	it("reads a month as the same 30 days on every tab", () => {
		expect(pageSearch({ timePreset: "1mo" }).timePreset).toBe("30d")
		expect(pageSearch({ view: "people", timePreset: "1mo" }).timePreset).toBe("30d")
		expect(viewHref("people", { timePreset: "30d" })).toBe("/users?view=people&timePreset=30d")
		expect(pageSearch({ timePreset: "12mo" }).timePreset).toBe("12mo")
	})

	it("an empty overview looks a month back, and links to exactly that list", () => {
		expect(peopleFacetsInputs(Date.UTC(2026, 11, 28, 12), "UTC", "storefront")).toMatchObject({
			startTime: "2026-11-29 00:00:00",
			namespaces: ["storefront"],
		})
		expect(peopleFoundHref({ q: "missing", hasErrors: true, groups: ["g"], timePreset: "3mo" })).toBe(
			"/users?view=people&timePreset=30d",
		)
		expect(viewHref("people", { timePreset: "14d" })).toBe("/users?view=people&timePreset=14d")
	})

	it("turning the last list filter off stays on the list", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({ hasErrors: true })
					s.send(UsersListMessage.ToggledErrors()).expectExact(Navigate)
					const params = navigated(s)
					assert.strictEqual(params.get("view"), "people")
					assert.isNull(params.get("hasErrors"))
				}),
			),
		).resolves.toBeUndefined())

	it("the charted stat is kept in the URL, the default left out", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({ metric: "new" })
					s.send(UsersListMessage.PickedMetric({ metric: "new" })).expectNone()
					s.send(UsersListMessage.PickedMetric({ metric: "retained" })).expectExact(Navigate)
					assert.strictEqual(navigated(s).get("metric"), "retained")
					s.send(UsersListMessage.PickedMetric({ metric: "active" })).expectExact(Navigate)
					assert.isFalse(navigated(s).has("metric"))
				}),
			),
		).resolves.toBeUndefined())

	it("one interval drives the overview and leaves the URL at its default", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* directory({})
					s.send(UsersListMessage.PickedInterval({ interval: "month" })).expectExact(Navigate)
					assert.strictEqual(navigated(s).toString(), "interval=month")
					s.send(UsersListMessage.PickedInterval({ interval: "day" })).expectExact(Navigate)
					assert.strictEqual(navigated(s).toString(), "")
				}),
			),
		).resolves.toBeUndefined())
})

const USER = "user/42 ada"

it("a directory row opens the user in the namespace picked in the rail", () => {
	expect(userHref({ namespaces: ["storefront"], timePreset: "24h" })(USER)).toBe(
		"/users/user/42%20ada?namespace=storefront&timePreset=24h",
	)
	expect(userHref({ namespaces: ["storefront", "checkout"] })(USER)).toBe("/users/user/42%20ada")
})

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

it("the user page's tabs and namespaces", async () => {
	// puts a clicked tab in the URL, keeping the window and namespace
	await expect(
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
	).resolves.toBeUndefined()

	// puts a picked namespace in the URL, and drops it to show every namespace
	await expect(
		story(
			Effect.gen(function* () {
				const s = yield* userPage({ tab: "events" })
				s.send(UserDetailMessage.ClickedNamespace({ namespace: "checkout" })).expectExact(Navigate)
				assert.strictEqual(navigatedUrl(s), "/users/user/42%20ada?tab=events&namespace=checkout")
				const scoped = yield* userPage({ namespace: "checkout" })
				scoped.send(UserDetailMessage.ClickedNamespace({ namespace: null })).expectExact(Navigate)
				assert.strictEqual(navigatedUrl(scoped), "/users/user/42%20ada")
			}),
		),
	).resolves.toBeUndefined()

	// ignores a namespace pick while the org pin is on, and clears the pin on request
	await expect(
		story(
			Effect.gen(function* () {
				const s = yield* userPage({}, "storefront")
				s.send(UserDetailMessage.ClickedNamespace({ namespace: "checkout" })).expectExact()
				s.send(UserDetailMessage.ClickedClearNamespacePin()).expectExact(PinNamespace)
				s.resolve(PinNamespace, Component.noop)
			}),
		),
	).resolves.toBeUndefined()
})
