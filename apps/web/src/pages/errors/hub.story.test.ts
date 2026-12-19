import type { V2ErrorIssue } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"

import { Story } from "effect/ui/testing"

import { componentHtml } from "@maple/views/testing/render"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import type { ErrorsSearch } from "../../route/search"

import { listQueryOf } from "./hub-data"
import {
	HUB_INVESTIGATIONS,
	HUB_NOW,
	HUB_ORG,
	HUB_SERVICE_COUNTS,
	HUB_SUMMARY,
	HUB_WINDOW,
	hubIssue,
	issuePage,
} from "./hub-fixture-wire"
import {
	type HubAnswers,
	hubFixtureLayer,
	hubFixtureProps,
	type HubSeed,
	seededHubPage,
} from "./hub-fixtures"
import { HubMessage } from "./hub-messages"
import { canMergeSelection } from "./hub-view"
import { ErrorsHubPageNoDeps } from "./HubPage"

type Search = typeof ErrorsSearch.Type

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const MEMBER = Policy.grantsOf(["org:member"])
const ANALYST = Policy.grantsOf(["org:analyst"])
const ROWS: ReadonlyArray<V2ErrorIssue> = [hubIssue(0), hubIssue(1), hubIssue(2)]
const [FIRST, SECOND] = Arr.map(ROWS, (issue) => issue.id)

/** The hub entered on `search`, its window resolved and its rail mounted. */
const entered = (search: Search = {}, grants?: ReadonlyArray<Policy.Permission>) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			ErrorsHubPageNoDeps,
			hubFixtureProps(HUB_ORG, search, { requiresSession: grants !== undefined }),
		)
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		if (grants !== undefined) s.loaded("grants", grants)
		s.loaded("window", { window: HUB_WINDOW, nowMs: HUB_NOW })
			.loaded("presence", { traces: { status: "present", lastSeenMs: null } })
			.loaded("summary", HUB_SUMMARY)
			.loaded("investigations", HUB_INVESTIGATIONS)
		s.keepPending(search.sort === "volume" ? "ranking" : "pages")
		s.send(HubMessage.MountedFilterRail())
		s.loaded("serviceCounts", HUB_SERVICE_COUNTS).loaded("environments", ["production"])
		return s
	})

type Scene = Effect.Success<ReturnType<typeof entered>>

const listArgs = (search: Search, ranked: ReadonlyArray<string> | null = null) => ({
	orgId: HUB_ORG,
	query: listQueryOf(search, ranked),
})

/** The first page answered with `rows`; their volume and trend stay out unless a test answers them. */
const withRows = (s: Scene, rows: ReadonlyArray<V2ErrorIssue> = ROWS, search: Search = {}) => {
	s.loaded("pages", listArgs(search), issuePage(rows))
	s.keepPending("volume").keepPending("spark")
	return s
}

/** The hub's server render on fixtures: what a viewer sees for these reads and this Model. */
const htmlOf = (
	answers: HubAnswers,
	options: Readonly<{ seed?: HubSeed; search?: Search; grants?: ReadonlyArray<Policy.Permission> }> = {},
) =>
	componentHtml(
		seededHubPage({ isFilterRailMounted: true, ...options.seed }),
		hubFixtureProps(HUB_ORG, options.search ?? {}, { requiresSession: options.grants !== undefined }),
		hubFixtureLayer({ ...answers, grants: options.grants }),
	)

const rowsAnswers = (rows: ReadonlyArray<V2ErrorIssue> = ROWS): HubAnswers => ({
	presence: Effect.succeed({ traces: { status: "present", lastSeenMs: null } }),
	summary: Effect.succeed(HUB_SUMMARY),
	serviceCounts: Effect.succeed(HUB_SERVICE_COUNTS),
	environments: Effect.succeed(["production"]),
	investigations: Effect.succeed([]),
	page: () => Effect.succeed(issuePage(rows)),
})

const press = (s: Scene, key: string, isShift = false) => s.send(HubMessage.PressedListKey({ key, isShift }))

describe("errors hub", () => {
	it("the focused row, and only it, carries the focus mark", async () => {
		const html = await htmlOf(rowsAnswers([hubIssue(0), hubIssue(1)]), {
			seed: { focusedId: SECOND ?? null },
		})
		expect(html).toMatch(new RegExp(`data-focused="true" data-issue-id="${SECOND}"`))
		expect(html).not.toMatch(new RegExp(`data-focused="true" data-issue-id="${FIRST}"`))
	})

	it("an empty org shows a skeleton until presence is known, never an all-clear", async () => {
		const loading = await htmlOf({ ...rowsAnswers([]), presence: null })
		expect(loading).not.toContain("Nothing open")
		expect(loading).toContain('aria-label="Loading"')
		const absent = await htmlOf({
			...rowsAnswers([]),
			presence: Effect.succeed({ traces: { status: "absent", lastSeenMs: null } }),
		})
		expect(absent).toContain("No errors yet")
	})
})

describe("errors hub selection and writes", () => {
	it("j moves the focus down, x selects it, Escape clears the selection first", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				press(s, "j")
				const focused = s.model.focusedId
				expect(focused).not.toBeNull()
				press(s, "x")
				expect(s.model.selectedIds).toEqual([focused])
				press(s, "Escape")
				expect(s.model.selectedIds).toEqual([])
				expect(s.model.focusedId).toBe(focused)
				press(s, "Escape")
				expect(s.model.focusedId).toBeNull()
			}),
		))
})

describe("errors hub for an analyst", () => {
	it("a selection brings a member the bulk bar and an analyst nothing", async () => {
		const seed = { selectedIds: [FIRST ?? ""] }
		const member = await htmlOf(rowsAnswers([hubIssue(0)]), { grants: MEMBER, seed })
		expect(member).toContain('aria-label="Bulk actions"')
		expect(member).toContain(">Claim<")
		const analyst = await htmlOf(rowsAnswers([hubIssue(0)]), { grants: ANALYST, seed })
		expect(analyst).not.toContain('aria-label="Bulk actions"')
	})
})

describe("bulk merge", () => {
	const signal = (kind: "error" | "alert" | "integration", archivedAt: string | null = null) => ({
		issue: { kind, archivedAt },
	})

	it("never merges an alert or integration issue, or an archived one", () => {
		expect(canMergeSelection([signal("error"), signal("alert")])).toBe(false)
		expect(canMergeSelection([signal("error"), signal("integration")])).toBe(false)
		expect(canMergeSelection([signal("error"), signal("error", "2026-01-01T00:00:00.000Z")])).toBe(false)
	})
})
