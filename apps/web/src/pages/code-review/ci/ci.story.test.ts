import { CodeReviewCiPipeline } from "@maple/domain/http"
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { CHECKOUT, GITHUB, ORG, PAYMENTS } from "../fixture-data"
import { issuesFixtureProps } from "../issues/fixtures"
import { CiPageNoDeps } from "./CiPage"
import { type CiMessage, CiMessage as Msg, ENTRY_MODEL, type Search } from "./def"
import { CI_ANALYTICS } from "./fixture-data"
import { repoToPick } from "./view-tables"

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
