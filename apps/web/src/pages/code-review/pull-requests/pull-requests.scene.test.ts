// The Foldkit Pull requests tab's scene and update tests, on the native page.
import { CodeReviewListResponse } from "@maple/domain/http"
import { NetworkAutoRetry } from "@maple/views/kit/ErrorState"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { ANALYTICS, GITHUB, NOW, ORG, PAYMENTS, WINDOW } from "../fixture-data"
import { ReviewSheetEvents } from "../sheet/def"
import { REVIEW } from "../sheet/fixture-data"
import { ReviewSheet } from "../sheet/ReviewSheet"
import {
	entryModel,
	PullRequestsMessage as Msg,
	RefreshPullRequests,
	type Search,
	WaitPullRequestsSearchDebounce,
} from "./def"
import { pullRequestsFixtureProps } from "./fixtures"
import { PullRequestsPageNoDeps } from "./PullRequestsPage"
import { MORE_REVIEWS, REVIEWS, SETTLED } from "./states"
import { failure } from "../analytics/states"

/** One row (octocat on acme-shop/payments), so its author and repository are one button each. */
const ONE_ROW = new CodeReviewListResponse({ reviews: Arr.take(REVIEWS.reviews, 1), nextCursor: null })

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value, { exact: false })
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })

type Info = { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> }
const argsOf = (s: Info, name: string) =>
	Arr.findFirst(s.queryInfo, (info) => info.name === name).pipe(
		Option.map((found) => found.args),
		Option.getOrUndefined,
	)

/** The URL the page's one Navigate asked for. */
const navigatedTo = (s: {
	readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }>
}) => {
	const args = s.pending[0]?.command.args
	return typeof args === "object" && args !== null && "url" in args ? args.url : undefined
}

const SEARCH_BOX = HtmlLocator.role("textbox", { name: "Search pull requests…" })
const boxValue = (s: { get: (locator: Locator.Locator) => Locator.Node }) =>
	s.get(SEARCH_BOX).props?.["value"]

type Given = Readonly<{
	search?: Search
	/** `null` keeps the list pending. */
	reviews?: CodeReviewListResponse | null
	aiCardGate?: "trial" | "no_plan"
	canReadDeployments?: boolean
}>

const loadedScene = (given: Given = {}) =>
	Effect.gen(function* () {
		const search = given.search ?? {}
		const props = pullRequestsFixtureProps(ORG, { search, aiCardGate: given.aiCardGate })
		const s = yield* HtmlScene.make(PullRequestsPageNoDeps, {
			...props,
			context: { ...props.context, canReadDeployments: given.canReadDeployments === true },
		})
		s.given(entryModel(search), {})
		s.loaded("window", { window: WINDOW, nowMs: NOW })
		s.loaded("github", GITHUB)
		s.loaded("authors", ANALYTICS)
		const reviews = given.reviews === undefined ? SETTLED : given.reviews
		if (reviews === null) s.keepPending("reviews")
		else s.loaded("reviews", reviews)
		return s
	})

const story = (search: Search = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(PullRequestsPageNoDeps, pullRequestsFixtureProps(ORG, { search }))
		s.given(entryModel(search), {})
		s.loaded("window", { window: WINDOW, nowMs: NOW })
		s.loaded("github", GITHUB)
		s.loaded("authors", ANALYTICS)
		s.loaded("reviews", SETTLED)
		return s
	})

const navigates = (s: Parameters<typeof navigatedTo>[0], url: string) =>
	assert.strictEqual(navigatedTo(s), url)

describe("code review pull requests", () => {
	it("a row's title opens its review; the list keeps its rows asked for", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene()
					const before = argsOf(s, "reviews")
					s.click(button(/Retry card captures/)).expectExact(Navigate)
					navigates(s, `/code-review/pull-requests?review=${REVIEW}`)
					s.resolve(Navigate, Component.noop)
					s.props((current) => ({ ...current, search: { review: REVIEW } }))
					// Opening a review is not a filter: the list is not read again.
					assert.deepStrictEqual(argsOf(s, "reviews"), before)
				}),
			),
		).resolves.toBeUndefined()

		// a row's author and repository filter the list without opening the review
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene({ reviews: ONE_ROW })
					s.click(HtmlLocator.role("button", { name: /octocat/ })).expectExact(Navigate)
					navigates(s, "/code-review/pull-requests?author=octocat")
					s.resolve(Navigate, Component.noop)
					s.click(HtmlLocator.role("button", { name: "acme-shop/payments" })).expectExact(Navigate)
					navigates(s, `/code-review/pull-requests?repo=${PAYMENTS}`)
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// narrowing from a row keeps the search and closes an open review
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ q: "auth", review: REVIEW })
					s.send(Msg.ClickedAuthor({ author: "octocat" })).expectExact(Navigate)
					navigates(s, "/code-review/pull-requests?author=octocat&q=auth")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// closing the sheet drops `review` from the URL
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene({ search: { review: REVIEW } })
					s.childEmit(
						ReviewSheet,
						"code-review-pull-requests-review",
						ReviewSheetEvents.Dismissed(),
					)
					s.expectExact(Navigate)
					navigates(s, "/code-review/pull-requests")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// a header click sorts by that column descending, a second flips it, newest first leaves the URL
		await expect(
			run(
				Effect.gen(function* () {
					const first = yield* story()
					first.send(Msg.ClickedSort({ key: "issues" })).expectExact(Navigate)
					navigates(first, "/code-review/pull-requests?sortBy=issues&sortDir=desc")
					first.resolve(Navigate, Component.noop)
					const flipped = yield* story({ sortBy: "issues", sortDir: "desc" })
					flipped.send(Msg.ClickedSort({ key: "issues" })).expectExact(Navigate)
					navigates(flipped, "/code-review/pull-requests?sortBy=issues&sortDir=asc")
					flipped.resolve(Navigate, Component.noop)
					const reset = yield* story({ sortBy: "reviewed", sortDir: "asc" })
					reset.send(Msg.ClickedSort({ key: "reviewed" })).expectExact(Navigate)
					navigates(reset, "/code-review/pull-requests")
					reset.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// polls the list while a review is queued or running, and only then
		await expect(
			run(
				Effect.gen(function* () {
					const settled = yield* loadedScene()
					assert.isFalse(
						Arr.some(settled.subscriptions, (key) => key === "pull-requests-poll:true"),
					)
					const active = yield* loadedScene({ reviews: REVIEWS })
					assert.isTrue(Arr.some(active.subscriptions, (key) => key === "pull-requests-poll:true"))
					active
						.subscription("pull-requests-poll:true", Msg.TickedPoll())
						.expectExact(RefreshPullRequests)
					active.resolve(RefreshPullRequests, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the Deployments tab shows only for a reader in the deployments rollout", async () => {
		const deploymentsTab = HtmlLocator.role("link", { name: "Deployments" })
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene({ canReadDeployments: true })
					s.expect(deploymentsTab).toHaveAttribute("href", "/code-review/deployments")
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene({ canReadDeployments: false })
					s.expect(HtmlLocator.role("link", { name: "CI" })).toExist()
					s.expect(deploymentsTab).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed list offers Try again, which reads only the list again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene({ reviews: null })
					s.loadFailed("reviews", failure)
					s.expect(text("Couldn't load pull requests")).toExist()
					s.expect(button("Reload")).toBeAbsent()
					s.expectMount(NetworkAutoRetry({ retryKey: JSON.stringify(Msg.ClickedRetry()) }))
					s.click(button("Try again")).expectExact(RefreshPullRequests)
					s.resolve(RefreshPullRequests, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// Load more asks for another page and keeps the rows up, busy, until it lands
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene({ reviews: MORE_REVIEWS })
					s.click(button("Load more"))
					s.keepPending("reviews")
					assert.deepInclude(Object(argsOf(s, "reviews")).query, { limit: 100 })
					s.expect(text("Retry card captures")).toExist()
					s.expect(button("Load more")).toHaveAttribute("aria-busy", "true")
				}),
			),
		).resolves.toBeUndefined()

		// the AI card notice leads the tab while Maple AI waits on a card
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene({ aiCardGate: "trial" })
					s.expect(HtmlLocator.role("status")).toExist()
					const plain = yield* loadedScene()
					plain.expect(HtmlLocator.role("status")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// the search box puts the trimmed term in the URL once its debounce elapses
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ChangedSearchDraft({ value: "  auth bug " })).expectExact(
						WaitPullRequestsSearchDebounce,
					)
					s.resolve(
						WaitPullRequestsSearchDebounce,
						Msg.ElapsedSearchDebounce({ generation: 0 }),
					).expectNone()
					s.send(Msg.ElapsedSearchDebounce({ generation: s.model.searchGeneration })).expectExact(
						Navigate,
					)
					navigates(s, "/code-review/pull-requests?q=auth+bug")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// picking or resetting the time range resets the list limit back to one page
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ClickedLoadMore())
					s.loaded("reviews", SETTLED)
					assert.strictEqual(s.model.limit, 100)
					s.send(
						Msg.PickedTimeRange({
							patch: { startTime: undefined, endTime: undefined, timePreset: "7d" },
						}),
					).expectExact(Navigate)
					assert.strictEqual(s.model.limit, 50)
					s.resolve(Navigate, Component.noop)
					s.loaded("reviews", SETTLED)
					s.send(Msg.ClickedLoadMore())
					s.loaded("reviews", SETTLED)
					assert.strictEqual(s.model.limit, 100)
					s.send(Msg.ClickedResetTimeRange()).expectExact(Navigate)
					assert.strictEqual(s.model.limit, 50)
					s.resolve(Navigate, Component.noop)
					s.loaded("reviews", SETTLED)
				}),
			),
		).resolves.toBeUndefined()

		// a new search keeps what was typed; clearing it elsewhere empties the box
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene()
					s.fire(SEARCH_BOX, "input", { value: "auth " })
					s.resolve(WaitPullRequestsSearchDebounce, Msg.ElapsedSearchDebounce({ generation: 0 }))
					s.props((current) => ({ ...current, search: { q: "auth" } }))
					s.keepPending("reviews")
					s.subscription(`pull-requests-url-q:"auth"`, Msg.ChangedUrlQuery({ q: "auth" }))
					assert.strictEqual(boxValue(s), "auth ")
					s.props((current) => ({ ...current, search: {} }))
					s.subscription(`pull-requests-url-q:""`, Msg.ChangedUrlQuery({ q: "" }))
					assert.strictEqual(boxValue(s), "")
				}),
			),
		).resolves.toBeUndefined()
	})
})
