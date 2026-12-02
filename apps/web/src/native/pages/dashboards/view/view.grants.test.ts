// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A custom role reads every board, but edits and shares only with the permission the API checks.
import { DashboardDocument } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { VIEW_NOW } from "../view-states"
import { entryModel, type ViewModel } from "./def"
import { viewFixtureProps } from "./fixtures"
import { ViewPageNoDeps } from "./ViewPage"

const { role } = HtmlLocator

const READER: ReadonlyArray<Policy.Permission> = ["telemetry:read", "dashboards:share"]
const EDITOR_NO_SHARE: ReadonlyArray<Policy.Permission> = ["telemetry:read", "dashboards:edit"]

const BOARD = Schema.decodeSync(DashboardDocument)({
	id: "dash_platform",
	name: "Checkout",
	timeRange: { type: "relative", value: "6h" },
	widgets: [],
	createdAt: "2026-09-19T12:00:00.000Z",
	updatedAt: "2026-09-28T12:00:00.000Z",
	schemaVersion: 3,
})

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const over = (
	grants: ReadonlyArray<Policy.Permission>,
	options: Readonly<{ search?: { readonly mode?: "edit" }; seed?: Partial<ViewModel> }> = {},
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			ViewPageNoDeps,
			viewFixtureProps("org_grants", { search: options.search ?? {} }),
		)
		s.given(
			{ ...entryModel, nowMs: VIEW_NOW, gridWidth: 1200, ...options.seed },
			{
				board: { _tag: "Document", document: BOARD },
				grants,
			},
		)
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		return s
	})

describe("a dashboard for a role without dashboards:edit", () => {
	it("reads the board with Edit, rename and the first widget locked, naming the permission", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* over(READER)
					s.expect(role("button", { name: "Edit dashboard" })).toBeDisabled()
					s.expect(role("button", { name: "Add your first widget" })).toBeDisabled()
					s.expect(role("group", { name: Policy.denialFor("dashboards:edit").message })).toExist()
					s.expect(role("button", { name: "Checkout" })).toHaveAttribute("aria-disabled", "true")
				}),
			),
		).resolves.toBeUndefined())

	it("an edit link opens the board in view mode; a role with dashboards:edit gets edit mode", () =>
		expect(
			run(
				Effect.gen(function* () {
					const reader = yield* over(READER, { search: { mode: "edit" } })
					reader.expect(role("button", { name: "Edit dashboard" })).toExist()
					reader.expect(role("button", { name: "Add widget" })).toBeAbsent()
					const editor = yield* over(EDITOR_NO_SHARE, { search: { mode: "edit" } })
					editor.expect(role("button", { name: "Done editing" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined())
})

describe("sharing a dashboard", () => {
	it("Share… is locked for a role without dashboards:share and open to one with it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const editor = yield* over(EDITOR_NO_SHARE, { seed: { isMoreMenuInitiallyOpen: true } })
					editor
						.expect(role("menuitem", { name: "Share…" }))
						.toHaveAttribute("aria-disabled", "true")
					editor.expect(role("button", { name: "Edit dashboard" })).toBeDisabled(false)
					const reader = yield* over(READER, { seed: { isMoreMenuInitiallyOpen: true } })
					reader
						.expect(role("menuitem", { name: "Share…" }))
						.toHaveAttribute("aria-disabled", false)
				}),
			),
		).resolves.toBeUndefined())
})
