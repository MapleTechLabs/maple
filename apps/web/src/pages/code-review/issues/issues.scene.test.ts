// The Foldkit Issues tab's scene and update tests, on the native page.
import type { CodeReviewFindingsResponse } from "@maple/domain/http"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { NetworkAutoRetry } from "@maple/views/kit/ErrorState"
import { Navigate } from "../../../app-requests"
import { failure } from "../analytics/states"
import { ANALYTICS, GITHUB, NOW, ORG, WINDOW } from "../fixture-data"
import { ReviewSheet } from "../sheet/ReviewSheet"
import { ReviewSheetEvents } from "../sheet/def"
import { REVIEW } from "../sheet/fixture-data"
import { entryModel, IssuesMessage as Msg, RefreshIssues, type Search, WaitIssuesSearchDebounce } from "./def"
import { issuesFixtureProps } from "./fixtures"
import { IssuesPageNoDeps } from "./IssuesPage"
import { FINDINGS, MORE_FINDINGS, NO_FINDINGS } from "./states"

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

const SEARCH_BOX = HtmlLocator.role("textbox", { name: "Search issues…" })
/** The search box's value property (an input's value is a property, not an attribute). */
const boxValue = (s: { get: (locator: Locator.Locator) => Locator.Node }) =>
	s.get(SEARCH_BOX).props?.["value"]

const props = (search: Search = {}) => issuesFixtureProps(ORG, { search })

/** The tab with its reads answered; `findings` absent keeps the list loading. */
const loadedScene = (search: Search = {}, findings: CodeReviewFindingsResponse | null = FINDINGS) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(IssuesPageNoDeps, props(search))
		s.given(entryModel(search), {})
		s.loaded("window", { window: WINDOW, nowMs: NOW })
		s.loaded("github", GITHUB)
		s.loaded("authors", ANALYTICS)
		if (findings === null) s.keepPending("findings")
		else s.loaded("findings", findings)
		return s
	})

const story = (search: Search = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(IssuesPageNoDeps, props(search))
		s.given(entryModel(search), {})
		s.loaded("window", { window: WINDOW, nowMs: NOW })
		s.loaded("github", GITHUB)
		s.loaded("authors", ANALYTICS)
		s.loaded("findings", FINDINGS)
		return s
	})

describe("code review issues", () => {
	it("entry reads the findings and the author list over the window", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene({}, null)
					const findings = argsOf(s, "findings")
					assert.deepInclude(findings, { orgId: ORG })
					assert.deepInclude(Object(findings).query, { limit: 50 })
					assert.deepInclude(Object(argsOf(s, "authors")).query, { author: undefined })
				}),
			),
		).resolves.toBeUndefined()

		// picking a severity puts it in the URL
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.PickedFilter({ filter: "severity", value: "critical" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/code-review/issues?severity=critical")
					s.resolve(Navigate, Component.noop)
					// "All" (or anything unlisted) clears it.
					s.send(Msg.PickedFilter({ filter: "state", value: "all" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/code-review/issues")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// the severity filter narrows the findings read; the author list stays
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					const authors = argsOf(s, "authors")
					s.props((current) => ({ ...current, search: { severity: "critical" } }))
					s.keepPending("findings")
					assert.deepInclude(Object(argsOf(s, "findings")).query, { severity: "critical" })
					assert.deepStrictEqual(argsOf(s, "authors"), authors)
				}),
			),
		).resolves.toBeUndefined()

		// a finding opens its review in the sheet, keeping the rows asked for
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene()
					s.click(button(/Issue 0/)).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), `/code-review/issues?review=${REVIEW}`)
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// closing the sheet drops `review` from the URL
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene({ review: REVIEW })
					s.childEmit(
						ReviewSheet,
						"code-review-issues-review",
						ReviewSheetEvents.Dismissed(),
					).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/code-review/issues")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// filtered to nothing, the list offers to clear the filters
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene({ state: "dismissed" }, NO_FINDINGS)
					s.expect(text("No issues match these filters")).toExist()
					s.click(button("Clear filters")).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/code-review/issues")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// Load more asks for another page and keeps the rows up, busy, until it lands
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene({}, MORE_FINDINGS)
					s.click(button("Load more"))
					s.keepPending("findings")
					assert.deepInclude(Object(argsOf(s, "findings")).query, { limit: 100 })
					s.expect(text("Issue 0")).toExist()
					s.expect(button("Load more")).toHaveAttribute("aria-busy", "true")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the search box puts the trimmed term in the URL once its debounce elapses", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ChangedSearchDraft({ value: "  auth bug " })).expectExact(
						WaitIssuesSearchDebounce,
					)
					// A stale debounce (an earlier keystroke's) does nothing.
					s.resolve(
						WaitIssuesSearchDebounce,
						Msg.ElapsedSearchDebounce({ generation: 0 }),
					).expectNone()
					s.send(Msg.ElapsedSearchDebounce({ generation: s.model.searchGeneration })).expectExact(
						Navigate,
					)
					assert.strictEqual(navigatedTo(s), "/code-review/issues?q=auth+bug")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// a new search keeps what was typed; clearing it elsewhere empties the box
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene()
					s.fire(SEARCH_BOX, "input", { value: "auth " })
					s.resolve(WaitIssuesSearchDebounce, Msg.ElapsedSearchDebounce({ generation: 0 }))
					s.props((current) => ({ ...current, search: { q: "auth" } }))
					s.keepPending("findings")
					s.subscription(`issues-url-q:"auth"`, Msg.ChangedUrlQuery({ q: "auth" }))
					assert.strictEqual(boxValue(s), "auth ")
					s.props((current) => ({ ...current, search: {} }))
					s.subscription(`issues-url-q:""`, Msg.ChangedUrlQuery({ q: "" }))
					assert.strictEqual(boxValue(s), "")
				}),
			),
		).resolves.toBeUndefined()

		// picking or resetting the time range resets the list limit back to one page
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ClickedLoadMore())
					s.loaded("findings", FINDINGS)
					assert.strictEqual(s.model.limit, 100)
					s.send(
						Msg.PickedTimeRange({
							patch: { startTime: undefined, endTime: undefined, timePreset: "7d" },
						}),
					).expectExact(Navigate)
					assert.strictEqual(s.model.limit, 50)
					s.resolve(Navigate, Component.noop)
					s.loaded("findings", FINDINGS)
					s.send(Msg.ClickedLoadMore())
					s.loaded("findings", FINDINGS)
					assert.strictEqual(s.model.limit, 100)
					s.send(Msg.ClickedResetTimeRange()).expectExact(Navigate)
					assert.strictEqual(s.model.limit, 50)
					s.resolve(Navigate, Component.noop)
					s.loaded("findings", FINDINGS)
				}),
			),
		).resolves.toBeUndefined()

		// a failed list offers Try again, which reads only the list again
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loadedScene({}, null)
					s.loadFailed("findings", failure)
					s.expect(text("Couldn't load issues")).toExist()
					s.expectMount(NetworkAutoRetry({ retryKey: JSON.stringify(Msg.ClickedRetry()) }))
					s.click(button("Try again")).expectExact(RefreshIssues)
					s.resolve(RefreshIssues, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
