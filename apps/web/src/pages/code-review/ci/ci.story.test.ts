import { CodeReviewCiJob, CodeReviewCiPipeline } from "@maple/domain/http"
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { failure } from "../analytics/states"
import { CHECKOUT, GITHUB, NOW, ORG, PAYMENTS, WINDOW } from "../fixture-data"
import { issuesFixtureProps } from "../issues/fixtures"
import { CiPageNoDeps } from "./CiPage"
import { type CiMessage, CiMessage as Msg, ENTRY_MODEL, type Search } from "./def"
import { CI_ANALYTICS, GITHUB_NO_CI, NO_CI_ANALYTICS } from "./fixture-data"
import { failRate, successRate } from "../model/kit/ci-format"
import { JobsTable, repoToPick } from "./view-tables"

/** Where a click on a workflow row goes. */
const clicked = (message: CiMessage, search: Search) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const s = yield* Story.make(CiPageNoDeps, issuesFixtureProps(ORG, { search }))
				s.given(ENTRY_MODEL)
				s.keepPending("window").keepPending("github")
				s.keepPending("chartRuntime").keepPending("themeColors")
				s.send(message).expectExact(Navigate)
				const args = s.pending[0]?.command.args
				s.resolve(Navigate, Component.noop)
				return args
			}),
		),
	)

/** The tab over a window with no run, while the GitHub integration's own read is pending. */
const withoutRuns = Effect.gen(function* () {
	const s = yield* HtmlScene.make(CiPageNoDeps, issuesFixtureProps(ORG, { search: {} }))
	s.given(ENTRY_MODEL)
	s.loaded("window", { window: WINDOW, nowMs: NOW })
	s.loaded("analytics", NO_CI_ANALYTICS)
	s.loaded("pipelines", NO_CI_ANALYTICS)
	s.keepPending("github").keepPending("chartRuntime").keepPending("themeColors")
	return s
})

it("says the jobs table stops at its cap", () => {
	const job = Option.getOrThrow(Arr.head(CI_ANALYTICS.jobs))
	const notes = (count: number) => {
		const jobs = Arr.makeBy(count, (index) => new CodeReviewCiJob({ ...job, job: `job ${index}` }))
		const Table = Html.component({ name: "JobsTable", model: Schema.Struct({}), message: Msg }).make({
			init: () => ({}),
			update: ($) => $.model,
			view: (h) => JobsTable(h, jobs),
		})
		return HtmlScene.start(Table, {}).all(Locator.text("Only the top 50 are listed", { exact: false }))
			.length
	}
	expect(notes(49)).toBe(0)
	expect(notes(50)).toBe(1)
})

describe("a CI window with no run", () => {
	it("asks for the GitHub setup only once the integration says CI traces are off", async () => {
		await expect(
			Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const setup = Locator.text("No CI runs yet")
						const pending = yield* withoutRuns
						pending.expect(setup).toBeAbsent()
						const unread = yield* withoutRuns
						unread.loadFailed("github", failure)
						unread.expect(setup).toBeAbsent()
						unread.expect(Locator.text("No CI runs in this window")).toExist()
						const off = yield* withoutRuns
						off.loaded("github", GITHUB_NO_CI)
						off.expect(setup).toExist()
					}),
				),
			),
		).resolves.toBeUndefined()
	})
})

describe("a workflow's fail rate", () => {
	it("leaves cancelled runs out, as the success rate does", () => {
		const row = { runs: 825, failed: 133, cancelled: 289, succeeded: 403 }
		expect(failRate(row)).toBeCloseTo(0.248, 3)
		expect(successRate(row)).toBeCloseTo(0.752, 3)
		expect(failRate({ runs: 3, failed: 0, cancelled: 3 })).toBeNull()
	})
})

describe("the CI workflows table", () => {
	it("a row names its repository only when another one shares its workflow's name", () => {
		const [ci, nightly] = CI_ANALYTICS.pipelines
		const rows = [ci!, new CodeReviewCiPipeline({ ...ci!, repository: "checkout" }), nightly!]
		expect(Arr.map(rows, (row) => repoToPick(row, rows, GITHUB.repositories))).toEqual([
			PAYMENTS,
			CHECKOUT,
			undefined,
		])
	})

	it("a named repository is picked with its workflow, and a selected workflow's row clears it", async () => {
		const shared = Msg.ClickedWorkflow({ pipeline: "CI", repo: CHECKOUT })
		const sharedUrl = expect.objectContaining({ url: `/code-review/ci?repo=${CHECKOUT}&pipeline=CI` })
		await expect(clicked(shared, {})).resolves.toEqual(sharedUrl)
		// The name alone was picked, so its rows are still two repositories' until one is clicked.
		await expect(clicked(shared, { pipeline: "CI" })).resolves.toEqual(sharedUrl)
		await expect(
			clicked(Msg.ClickedWorkflow({ pipeline: "CI" }), { repo: CHECKOUT, pipeline: "CI" }),
		).resolves.toEqual(expect.objectContaining({ url: `/code-review/ci?repo=${CHECKOUT}` }))
	})
})
