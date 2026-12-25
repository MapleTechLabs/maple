import type { IssueKind } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes, type V2ErrorIssue } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"

import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"

import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/testing/render"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, DateTime, Effect, Number as Num, Option, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../app-requests"
import { errorIssueFromV2 } from "../../data/error-issues"
import type { ErrorsSearch } from "../../route/search"

import {
	busiestMatches,
	listKeyOf,
	listQueryOf,
	PAGE_LIMIT,
	RANK_LOOKUP_LIMIT,
	sortOf,
	warehouseFiltersOf,
	viewOf,
} from "./hub-data"
import {
	HUB_INVESTIGATIONS,
	HUB_NOW,
	HUB_ORG,
	HUB_SERVICE_COUNTS,
	HUB_SUMMARY,
	HUB_WINDOW,
	hubIssue,
	issuePage,
	uuid,
} from "./hub-fixture-wire"
import {
	type HubAnswers,
	hubFixtureLayer,
	hubFixtureProps,
	type HubSeed,
	seededHubPage,
} from "./hub-fixtures"
import {
	CompleteErrorsReloadSpin,
	EvaluateHubEscalation,
	HubMessage,
	RefreshErrorIssues,
	RunHubWrite,
} from "./hub-messages"
import { type RowAction, rowActionsOf } from "./hub-rows"
import { headlineOf } from "./hub-signal"
import { canMergeSelection, mergeLabel } from "./hub-view"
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
		s.keepPending("pages")
		if (sortOf(search) === "volume") s.keepPending("busiest")
		s.send(HubMessage.MountedFilterRail())
		s.loaded("serviceCounts", HUB_SERVICE_COUNTS).loaded("environments", ["production"])
		return s
	})

type Scene = Effect.Success<ReturnType<typeof entered>>

const listArgs = (search: Search) => ({ orgId: HUB_ORG, query: listQueryOf(search) })

/** The first page answered with `rows` and nothing ranked; their volume and trend stay out unless a test answers them. */
const withRows = (s: Scene, rows: ReadonlyArray<V2ErrorIssue> = ROWS, search: Search = {}) => {
	s.loaded("pages", listArgs(search), issuePage(rows))
	if (sortOf(search) === "volume")
		s.loaded("busiest", { listKey: listKeyOf(search), ranking: [], issues: [] })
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

it("errors hub", async () => {
	// the focused row, and only it, carries the focus mark
	const html = await htmlOf(rowsAnswers([hubIssue(0), hubIssue(1)]), {
		seed: { focusedId: SECOND ?? null },
	})
	expect(html).toMatch(new RegExp(`data-focused="true" data-issue-id="${SECOND}"`))
	expect(html).not.toMatch(new RegExp(`data-focused="true" data-issue-id="${FIRST}"`))

	// one link per row, closed before the row's controls start, inside the context menu's trigger
	const triaged = { ...hubIssue(0), workflow_state: "in_progress" as const, severity: "high" as const }
	const row = await htmlOf(rowsAnswers([triaged]), { grants: MEMBER, seed: { selectedIds: [triaged.id] } })
	const links = Arr.map(
		Arr.fromIterable(
			Str.matchAll(
				new RegExp(
					`<a [^>]*href="[^"]*/errors/issues/${triaged.id}\\?timePreset=24h"[^>]*>(.*?)</a>`,
					"gs",
				),
			)(row),
		),
		(match) => match[1] ?? "",
	)
	expect(links).toHaveLength(1)
	expect(links[0]).not.toMatch(/<button|role="checkbox"/)
	expect(row).toMatch(/data-picker="state"/)
	expect(row).toMatch(/data-picker="severity"/)
	expect(row).toMatch(/data-slot="context-menu-trigger".*data-issue-id=/s)

	// an empty org shows a skeleton until presence is known, never an all-clear
	const loading = await htmlOf({ ...rowsAnswers([]), presence: null })
	expect(loading).not.toContain("Nothing open")
	expect(loading).toContain('aria-label="Loading"')
	const absent = await htmlOf({
		...rowsAnswers([]),
		presence: Effect.succeed({ traces: { status: "absent", lastSeenMs: null } }),
	})
	expect(absent).toContain("No errors yet")
})

describe("errors hub selection and writes", () => {
	it("the row menu selects a row and opens its severity picker", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				const id = FIRST ?? ""
				const pick = (action: RowAction) =>
					s.send(
						HubMessage.GotRowMenuEvent({
							id,
							event: {
								_tag: "SelectedItem",
								index: rowActionsOf(errorIssueFromV2(hubIssue(0)), true).indexOf(action),
							},
						}),
					)
				pick("select")
				expect(s.model.selectedIds).toEqual([id])
				pick("severity")
				expect(s.model.picker).toEqual({ issueId: id, kind: "severity" })
			}),
		))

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

/** The rows' ids in the order the page draws them. */
const drawnIds = (html: string) =>
	Arr.map(Arr.fromIterable(Str.matchAll(/data-issue-id="([^"]+)"/g)(html)), (match) => match[1])

describe("errors hub severity changes", () => {
	const routed = { outcome: "route" as const, destinationIds: ["dest_oncall"] }
	const picked = (s: Scene) =>
		Option.getOrUndefined(
			Arr.findFirst(s.pending, (pending) => pending.command.name === EvaluateHubEscalation.key),
		)?.command.args

	it("a bulk raise that notifies someone waits for the confirmation, and keeps the selection until then", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				press(s, "j")
				press(s, "x")
				press(s, "j")
				press(s, "x")
				const ids = s.model.selectedIds
				expect(ids).toHaveLength(2)
				s.send(HubMessage.PickedBulkSeverity({ value: "critical" })).expectExact(
					EvaluateHubEscalation,
				)
				expect(picked(s)).toMatchObject({ severity: "critical", ids, isBulk: true })
				const evaluated = { severity: "critical" as const, ids, isBulk: true }
				s.resolve(
					EvaluateHubEscalation,
					HubMessage.EvaluatedEscalation({ ...evaluated, preview: routed }),
				).keepPending("destinations")
				expect(s.model.pendingSeverity).toMatchObject({ severity: "critical", ids })
				s.send(HubMessage.ClosedSeverityConfirm())
				expect(s.model.selectedIds).toEqual(ids)
				expect(s.pending).toEqual([])
				s.send(HubMessage.EvaluatedEscalation({ ...evaluated, preview: routed })).keepPending(
					"destinations",
				)
				s.send(HubMessage.ClickedConfirmSeverity()).expectExact(RunHubWrite)
				expect(s.model.selectedIds).toEqual([])
				s.resolve(RunHubWrite, HubMessage.CompletedOpenInNewTab())
			}),
		))

	it("the confirmation names who is notified, and counts them while a name is unknown", async () => {
		const confirming = (destinationIds: ReadonlyArray<string>) =>
			htmlOf(rowsAnswers(), {
				seed: {
					pendingSeverity: {
						severity: "critical",
						ids: [FIRST ?? ""],
						isBulk: false,
						destinationIds,
					},
				},
			})
		expect(await confirming(["dest_oncall"])).toContain("This notifies #oncall.")
		const unknown = await confirming(["dest_oncall", "dest_gone"])
		expect(unknown).toContain("This notifies 2 alert destinations.")
		expect(unknown).not.toContain("dest_gone")
	})

	it("a raise that notifies nobody is written at once, and one it cannot check is not written", () =>
		run(
			Effect.gen(function* () {
				const s = withRows(yield* entered())
				const evaluated = { severity: "low" as const, ids: [FIRST ?? ""], isBulk: false }
				s.send(
					HubMessage.EvaluatedEscalation({
						...evaluated,
						preview: { outcome: "skip", destinationIds: [] },
					}),
				).expectExact(RunHubWrite)
				s.resolve(RunHubWrite, HubMessage.CompletedOpenInNewTab())
				s.send(HubMessage.EvaluatedEscalation({ ...evaluated, preview: null })).expectExact(ShowToast)
				expect(s.model.pendingSeverity).toBeNull()
				s.resolve(ShowToast, Component.noop)
			}),
		))
})

it("Reload asks for the issues again, not only for a later window", () =>
	run(
		Effect.gen(function* () {
			const s = withRows(yield* entered())
			s.send(HubMessage.ClickedReload())
			expect(Arr.map(s.pending, (pending) => pending.command.name)).toContain(RefreshErrorIssues.key)
			s.resolve(RefreshErrorIssues, Component.noop)
				.resolve(CompleteErrorsReloadSpin, HubMessage.CompletedReloadSpin({ version: 1 }))
				.keepPending("window")
		}),
	))

describe("errors hub by impact", () => {
	const quiet = hubIssue(0, { last_seen_at: "2026-10-01T11:59:00.000Z" })
	const busy = hubIssue(1, { last_seen_at: "2026-10-01T01:00:00.000Z" })
	const fresh = hubIssue(2, { first_seen_at: "2026-10-01T09:00:00.000Z" })
	const alert = hubIssue(3, { kind: "alert", last_seen_at: "2026-10-01T11:58:00.000Z" })
	const page = () => Effect.succeed(issuePage([quiet, alert]))

	it("lists new issues, then the busiest, then quiet ones, then alerts, each once", async () => {
		const html = await htmlOf({ ...rowsAnswers(), page, busiest: Effect.succeed([busy, fresh, quiet]) })
		expect(drawnIds(html)).toEqual([fresh.id, busy.id, quiet.id, alert.id])
		expect(html).toContain("New or regressed")
	})

	it("falls back to last activity when the ranking fails", async () => {
		const busiest = Effect.fail(toLoadFailure(new Error("warehouse down")))
		const html = await htmlOf({ ...rowsAnswers([busy, quiet]), busiest })
		expect(drawnIds(html)).toEqual([quiet.id, busy.id])
	})

	it("keeps the ranking's order when the rows' own counts arrive", async () => {
		const seenAt = DateTime.toDate(DateTime.makeUnsafe(HUB_NOW))
		const volumeOf = (issue: V2ErrorIssue, count: number) => ({
			fingerprintHash: issue.fingerprint_hash,
			errorLabel: "",
			sampleMessage: "",
			count,
			affectedServicesCount: 1,
			firstSeen: seenAt,
			lastSeen: seenAt,
		})
		const answers = { ...rowsAnswers(), page, busiest: Effect.succeed([busy]) }
		const before = await htmlOf({ ...answers, volume: null })
		const after = await htmlOf({
			...answers,
			volume: Effect.succeed([volumeOf(quiet, 900), volumeOf(busy, 5)]),
		})
		expect(drawnIds(before)).toEqual([busy.id, quiet.id, alert.id])
		expect(after).toContain("900")
		expect(drawnIds(after)).toEqual(drawnIds(before))
	})

	it("looks past busy issues the filters drop, and stops once a page matches", async () => {
		const ranking = Arr.makeBy(RANK_LOOKUP_LIMIT * 4, (index) => ({
			fingerprintHash: String(index),
			count: 1000 - index,
		}))
		const lookups: Array<ReadonlyArray<string>> = []
		const matches = Arr.makeBy(PAGE_LIMIT, (index) =>
			hubIssue(index, {
				id: encodePublicId(PublicIdPrefixes.errorIssue, uuid(index)),
				last_seen_at: "2026-10-01T11:00:00.000Z",
			}),
		)
		const found = await Effect.runPromise(
			busiestMatches(ranking, (hashes) =>
				Effect.sync(() => {
					lookups.push(hashes)
					return lookups.length === 1 ? [] : matches
				}),
			),
		)
		expect(found.length).toBe(PAGE_LIMIT)
		expect(Arr.map(lookups, (hashes) => hashes[0])).toEqual(["0", String(RANK_LOOKUP_LIMIT)])
	})

	it("stops once as many matched as the caller wanted", async () => {
		const ranking = Arr.makeBy(Num.multiply(RANK_LOOKUP_LIMIT, 3), (index) => ({
			fingerprintHash: String(index),
			count: 1000 - index,
		}))
		const lookups: Array<number> = []
		const found = await Effect.runPromise(
			busiestMatches(
				ranking,
				(hashes) =>
					Effect.sync(() => {
						lookups.push(hashes.length)
						return lookups.length === 1 ? [] : [hubIssue(0)]
					}),
				1,
			),
		)
		expect(found.length).toBe(1)
		expect(lookups).toEqual([RANK_LOOKUP_LIMIT, RANK_LOOKUP_LIMIT])
	})

	it("says a row has none in the window only once the counts are in", async () => {
		const counted = await htmlOf({
			...rowsAnswers([quiet]),
			busiest: Effect.succeed([]),
			volume: Effect.succeed([]),
		})
		const failed = await htmlOf({
			...rowsAnswers([quiet]),
			busiest: Effect.succeed([]),
			volume: Effect.fail(toLoadFailure(new Error("The warehouse is unreachable"))),
		})
		expect(counted).toContain("None in the last 24 hours")
		expect(failed).toContain("all time")
		expect(failed).not.toContain("None in the last 24 hours")
	})

	it("waits for the ranking instead of drawing rows that would move", async () => {
		const html = await htmlOf({ ...rowsAnswers([quiet]), busiest: null })
		expect(drawnIds(html)).toEqual([])
	})
})

describe("row headline", () => {
	const headline = (exceptionType: string, detail: string, kind: IssueKind = "error") =>
		headlineOf({ detail, issue: { kind, exceptionType } })

	it("names an exception by its message over its short type", () => {
		expect(headline("@acme/http/PoolError", "\n  Timed out\n  at x")).toEqual({
			title: "Timed out",
			detail: "PoolError",
		})
		expect(headline("java.lang.IllegalStateException", "closed").detail).toBe(
			"java.lang.IllegalStateException",
		)
	})

	it("names one without a message by its type, and an alert by its rule", () => {
		expect(headline("@acme/cli/StoreDirty", "")).toEqual({ title: "StoreDirty", detail: "@acme/cli" })
		expect(headline("", "")).toEqual({ title: "Unknown error", detail: "" })
		expect(headline("High 4xx/5xx", "rate gt 5", "alert").title).toBe("High 4xx/5xx")
	})
})

describe("errors hub for an analyst", () => {
	it("draws checkboxes only while rows are being selected", async () => {
		const atRest = await htmlOf(rowsAnswers(), { grants: MEMBER })
		expect(atRest).not.toContain("data-row-select")
		expect(atRest).not.toContain("Select all errors")
		const selecting = await htmlOf(rowsAnswers(), { seed: { selectedIds: [FIRST ?? ""] } })
		expect(Arr.fromIterable(Str.matchAll(/data-row-select/g)(selecting))).toHaveLength(ROWS.length)
	})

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

	it("tells two types with the same message apart", () => {
		const target = { detail: "Timed out", serviceName: "api", totalCount: 5 }
		const labelOf = (exceptionType: string) =>
			mergeLabel({ ...target, title: exceptionType, issue: { kind: "error", exceptionType } })
		expect(labelOf("@acme/a/PoolError")).toBe("Timed out · @acme/a/PoolError · api · 5")
		expect(labelOf("@acme/b/PoolError")).not.toBe(labelOf("@acme/a/PoolError"))
	})

	it("never merges an alert or integration issue, or an archived one", () => {
		expect(canMergeSelection([signal("error"), signal("alert")])).toBe(false)
		expect(canMergeSelection([signal("error"), signal("integration")])).toBe(false)
		expect(canMergeSelection([signal("error"), signal("error", "2026-01-01T00:00:00.000Z")])).toBe(false)
	})
})

it("the unknown environment asks for the events that name none", () => {
	expect(listQueryOf({ env: "unknown" }).deployment_environment).toBe("")
	expect(warehouseFiltersOf(HUB_ORG, { env: "unknown" }, HUB_WINDOW).deploymentEnvs).toEqual([""])
	expect(listQueryOf({ env: "production" }).deployment_environment).toBe("production")
	expect(listQueryOf({})).not.toHaveProperty("deployment_environment")
	expect(warehouseFiltersOf(HUB_ORG, {}, HUB_WINDOW).deploymentEnvs).toBeUndefined()
})

it("asking for regressed issues leaves the Closed list, which holds none", async () => {
	expect(viewOf({ view: "closed", regressed: true })).toBe("open")
	expect(listQueryOf({ view: "closed", regressed: true })).toEqual(listQueryOf({ regressed: true }))
	expect(viewOf({ view: "closed" })).toBe("closed")
	const toggle = HubMessage.ToggledFilterOption({ param: "regressed", name: "regressed" })
	const goesTo = (search: Search, url: string, message: HubMessage = toggle) =>
		entered(search).pipe(
			Effect.map((s) => {
				s.send(message)
				s.expectExact(Navigate.make({ url, isReplace: false })).resolve(Navigate, Component.noop)
			}),
			Effect.scoped,
			Effect.runPromise,
		)
	await expect(goesTo({ view: "closed" }, "/errors?regressed=true")).resolves.toBeUndefined()
	await expect(goesTo({ view: "all" }, "/errors?regressed=true&view=all")).resolves.toBeUndefined()

	// An older link holds both: every way out of the filter stays on the Open list it showed.
	const both: Search = { view: "closed", regressed: true }
	await expect(goesTo(both, "/errors")).resolves.toBeUndefined()
	// `resolved` is the view's old name in links.
	await expect(goesTo({ view: "resolved" }, "/errors?regressed=true")).resolves.toBeUndefined()
	await expect(goesTo({ view: "resolved", regressed: true }, "/errors")).resolves.toBeUndefined()
	await expect(
		goesTo(both, "/errors", HubMessage.RemovedFilterChip({ param: "regressed" })),
	).resolves.toBeUndefined()
	await expect(goesTo(both, "/errors", HubMessage.ClickedClearFilters())).resolves.toBeUndefined()
	await expect(
		goesTo({ view: "closed", service: "api" }, "/errors?view=closed", HubMessage.ClickedClearFilters()),
	).resolves.toBeUndefined()
})
