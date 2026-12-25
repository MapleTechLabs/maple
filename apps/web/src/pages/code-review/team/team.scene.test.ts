// The Foldkit Team tab's scene and update tests, on the native page.
import type { CodeReviewTeam, CodeReviewTeamQuery } from "@maple/domain/http"

import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { componentHtml } from "@maple/views/testing/render"
import { DateTime, Effect, Layer, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"

import { GetCodeReviewTeam } from "../../../queries/code-review"
import { GITHUB, NOW, ORG, PAYMENTS, WINDOW } from "../fixture-data"
import { ENTRY_MODEL, type Search } from "./def"
import { seededTeamPage, teamFixtureLayer, teamFixtureProps } from "./fixtures"
import { TEAM, teamOf } from "./states"
import { TeamPageNoDeps } from "./TeamPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value, { exact: false })
const row = (name: RegExp) => HtmlLocator.role("row", { name })

const DAY = 86_400_000

const given = (search: Search, team: CodeReviewTeam) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(TeamPageNoDeps, teamFixtureProps(ORG, { search }))
		s.given(ENTRY_MODEL, {})
		s.loaded("window", { window: WINDOW, nowMs: NOW })
		s.loaded("github", GITHUB)
		s.loaded("team", team)
		return s
	})

describe("code review team", () => {
	it("entry reads the team once, for the window, repository and time zone", async () => {
		const queries: Array<CodeReviewTeamQuery> = []
		const answers = { github: { ok: GITHUB }, team: { ok: TEAM }, search: { repo: PAYMENTS } }
		await componentHtml(
			seededTeamPage(),
			teamFixtureProps(ORG, answers),
			// The counting read, provided last, replaces the fixture's.
			Layer.merge(
				teamFixtureLayer(answers),
				GetCodeReviewTeam.toLayer(({ query }) => {
					queries.push(query)
					return Effect.succeed(TEAM)
				}),
			),
		)
		expect(queries).toEqual([
			{ startTime: NOW - 30 * DAY, endTime: NOW, repositoryId: PAYMENTS, timeZone: "UTC" },
		])

		// the scorecard shows everyone next to the team median, with highlights
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ranked: false }, TEAM)
					s.expect(row(/Team median/)).toExist()
					s.expect(row(/ada-l/)).toExist()
					s.expect(row(/zoe-q/)).toExist()
					s.expect(text("Most findings fixed")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the activity calendar has a cell per day, named by what happened on it", () => {
		const day = Str.slice(0, 10)(DateTime.formatIso(DateTime.makeUnsafe(NOW - 2 * DAY)))
		const team = teamOf([TEAM.members[0]!], {
			activity: [{ day, login: "ada-l", repository: "maple/maple", opened: 2, merged: 1 }],
		})
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({}, team)
					s.expect(
						HtmlLocator.role("grid", { name: "Pull requests opened and merged per day" }),
					).toExist()
					s.expect(HtmlLocator.role("gridcell", { name: /2 opened, 1 merged/ })).toExist()
					s.expect(row(/2 opened, 1 merged/)).toExist()
					s.expect(text("2 opened and 1 merged in the last 12 months")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org with no reviews and no CI points at the GitHub integration", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({}, teamOf([], { runnerMs: 0, activity: [] }))
					s.expect(text("No team activity yet")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Open the GitHub integration" })).toExist()
				}),
			),
		).resolves.toBeUndefined())
})
