// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit Team tab's scene and update tests, on the native page.
import type { CodeReviewTeam, CodeReviewTeamQuery } from "@maple/domain/http"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { componentHtml } from "@maple/views/testing/render"
import { DateTime, Effect, Layer, type Scope, String as Str } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { GetCodeReviewTeam } from "../../../queries/code-review"
import { GITHUB, NOW, ORG, PAYMENTS, WINDOW } from "../fixture-data"
import { ENTRY_MODEL, type Search, type TeamMessage, TeamMessage as Msg } from "./def"
import { seededTeamPage, teamFixtureLayer, teamFixtureProps } from "./fixtures"
import { TEAM, teamOf } from "./states"
import { TeamPageNoDeps } from "./TeamPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value, { exact: false })
const row = (name: RegExp) => HtmlLocator.role("row", { name })
const button = (name: string) => HtmlLocator.role("button", { name })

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

const story = (search: Search = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(TeamPageNoDeps, teamFixtureProps(ORG, { search }))
		s.given(ENTRY_MODEL, {})
		s.loaded("window", { window: WINDOW, nowMs: NOW })
		s.loaded("github", GITHUB)
		s.loaded("team", TEAM)
		return s
	})

/** The URL the page's one Navigate asked for. */
const navigatedTo = (s: {
	readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }>
}) => {
	const args = s.pending[0]?.command.args
	return typeof args === "object" && args !== null && "url" in args ? args.url : undefined
}

/** Sends `message` and returns the URL its one Navigate asked for. */
const urlAfter = (search: Search, message: TeamMessage) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const s = yield* story(search)
				s.send(message).expectExact(Navigate)
				const url = navigatedTo(s)
				s.resolve(Navigate, Component.noop)
				return url
			}),
		),
	)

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
	})

	it("sorting by a column puts it in the URL, and a second click goes back to by person", async () => {
		expect(await urlAfter({}, Msg.ClickedSort({ sort: "fixRate" }))).toBe(
			"/code-review/team?sort=fixRate",
		)
		expect(await urlAfter({ sort: "fixRate" }, Msg.ClickedSort({ sort: "fixRate" }))).toBe(
			"/code-review/team?sort=person",
		)
		expect(await urlAfter({ sort: "fixRate" }, Msg.ClickedSort({ sort: "score" }))).toBe(
			"/code-review/team",
		)
	})

	it("everyone is a URL of its own; ranked is the bare page", async () => {
		expect(await urlAfter({}, Msg.SelectedView({ view: "scorecard" }))).toBe(
			"/code-review/team?ranked=false",
		)
		expect(await urlAfter({ ranked: false }, Msg.SelectedView({ view: "ranked" }))).toBe(
			"/code-review/team",
		)
	})

	it("the scorecard shows everyone next to the team median, with highlights", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ranked: false }, TEAM)
					s.expect(row(/Team median/)).toExist()
					s.expect(row(/ada-l/)).toExist()
					s.expect(row(/zoe-q/)).toExist()
					s.expect(text("Most findings fixed")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the page opens ranked by score, leaving out people with too few pull requests", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({}, TEAM)
					s.expect(text("Ranked by score")).toExist()
					s.expect(row(/ada-l/)).toExist()
					s.expect(row(/zoe-q/)).toBeAbsent()
					// A count is never a ranking: its header does not sort.
					s.expect(button("Merged")).toBeAbsent()
					s.click(button("Fixed")).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/code-review/team?sort=fixRate")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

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

	it("a filtered window with nobody in it offers to clear the repository", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ repo: PAYMENTS }, teamOf([]))
					s.click(button("Clear filters")).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/code-review/team")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
