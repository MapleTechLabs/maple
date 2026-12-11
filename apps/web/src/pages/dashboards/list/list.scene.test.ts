// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ENGINEER, LIST_NOW } from "../list-states"
import type { ListDashboard, Search } from "./data"
import { entryModel, type ListModel } from "./def"
import { listFixtureProps } from "./fixtures"
import { ListPageNoDeps } from "./ListPage"
import { SaveListPreferences } from "./messages"
import { BOARDS, dashboard, run } from "./story-kit"

const { role } = HtmlLocator
const text = Locator.text

const modelOf = (search: Search, fields: Partial<ListModel> = {}): ListModel => ({
	...entryModel(search),
	nowMs: LIST_NOW,
	locale: "en-US",
	isPrefsLoaded: true,
	hasLiveAnswered: true,
	...fields,
})

/** A scene over live `rows`, entered on `search` with `fields` in its Model. */
const over = (
	rows: ReadonlyArray<ListDashboard>,
	options: Readonly<{ search?: Search; fields?: Partial<ListModel> }> = {},
) =>
	Effect.gen(function* () {
		const search = options.search ?? {}
		const s = yield* HtmlScene.make(ListPageNoDeps, listFixtureProps("org_scene", { search }))
		s.given(modelOf(search, options.fields), { live: { _tag: "Rows", rows }, grants: ENGINEER })
		return s
	})

describe("dashboards list view", () => {
	it("renders rows as links under a header that counts them", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* over(BOARDS)
					s.expect(role("link", { name: /Platform overview/ })).toHaveAttribute(
						"href",
						"/dashboards/dash_platform",
					)
					s.expect(
						text("3 dashboards · 16 widgets · last edited 1h ago · 1 with no widgets"),
					).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the header formats its counts and dates in the locale read with the clock", () =>
		expect(
			run(
				Effect.gen(function* () {
					const many = Array.from({ length: 1200 }, (_, index) =>
						dashboard({
							id: `dash_${index}`,
							widgetCount: 1,
							updatedAt: "2026-09-01T12:00:00.000Z",
						}),
					)
					const s = yield* over(many, { fields: { locale: "de-DE" } })
					s.expect(text("1.200 dashboards · 1.200 widgets · last edited 1. Sept. 2026")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an empty org shows the first-run state, with no second Create in the header", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* over([])
					s.expect(text("No dashboards yet")).toExist()
					s.expect(role("button", { name: "Create blank dashboard" })).toExist()
					s.expect(role("button", { name: "Create dashboard" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a search that matches nothing offers to clear it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* over(BOARDS, { search: { q: "zzz" } })
					s.expect(text('No dashboards match "zzz"')).toExist()
					s.expect(role("button", { name: "Clear search" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a starred row sits under Favorites with its star pressed", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* over(BOARDS, { fields: { favorites: ["dash_platform"] } })
					s.expect(text("Favorites")).toExist()
					s.expect(role("button", { name: "Unstar Platform overview" })).toHaveAttribute(
						"aria-pressed",
						"true",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("the read-only banner names a rejected write's reason, and an unreachable API as such", () =>
		expect(
			run(
				Effect.gen(function* () {
					const rejected = yield* over(BOARDS, {
						fields: { persistenceError: "A dashboard with this name already exists" },
					})
					rejected
						.expect(
							text(
								"A dashboard with this name already exists. Editing, import and delete are off until it recovers. Your dashboards are safe and still readable.",
							),
						)
						.toExist()
					const down = yield* over(BOARDS, { fields: { persistenceError: "Failed to fetch" } })
					down.expect(
						text(
							"Couldn't reach Maple, so editing, import and delete are off until it reconnects. Your dashboards are safe and still readable.",
						),
					).toExist()
					down.expect(role("button", { name: "Create dashboard" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined())

	it("clicking a star moves the row under Favorites", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* over(BOARDS)
					s.click(role("button", { name: "Star Platform overview" }))
					s.expect(role("button", { name: "Unstar Platform overview" })).toExist()
					s.expect(text("Favorites")).toExist()
					s.resolve(SaveListPreferences, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("renders up to three full tags per row with an overflow badge for additional tags", () =>
		expect(
			run(
				Effect.gen(function* () {
					const tagged = dashboard({
						id: "dash_tagged",
						name: "Checkout telemetry",
						tags: ["payments-production-primary", "slo", "on-call", "tier-1", "checkout"],
					})
					const s = yield* over([tagged])
					s.expect(text("payments-production-primary")).toExist()
					s.expect(text("slo")).toExist()
					s.expect(text("on-call")).toExist()
					s.expect(text("+2")).toExist()
					s.expect(text("tier-1")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
