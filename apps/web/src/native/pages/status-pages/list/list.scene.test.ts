// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2StatusPage, V2StatusPageIncident } from "@maple/domain/http/v2"
import { makeComponent, makeSnapshot } from "@maple/status-page/fixtures"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { docsUrl } from "../../../../page/kit/docs"
import { NOW } from "../../../../page/kit/alert-test-rows"
import { monitorHref } from "../../../../page/kit/uptime/commands"
import { monitorId } from "../../../../page/kit/uptime/test-monitors"
import { type StatusPageSummary, summarizePage } from "../../../../page/status-pages/shared/derive"
import { incident, pageId, statusPage } from "../../../../page/status-pages/shared/test-pages"
import { newStatusPageHref, statusPageHref } from "../api"
import { ENGINEER, LIST_ORG_KEY, MEMBER } from "../list-states"
import { listFixtureProps } from "./fixtures"
import { LIST_INITIAL, type ListModel, ListPageNoDeps } from "./ListPage"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const props = listFixtureProps("org_scene")
const MODEL: ListModel = { ...LIST_INITIAL, nowMs: NOW, orgKey: Option.some(LIST_ORG_KEY) }
const { role } = HtmlLocator
const text = Locator.text

const summaryOf = (
	page: V2StatusPage,
	snapshot: Parameters<typeof makeSnapshot>[0] = {},
	incidents: ReadonlyArray<V2StatusPageIncident> = [],
): StatusPageSummary => summarizePage({ page, snapshot: makeSnapshot(snapshot), incidents })

/** A scene over `pages` read by a viewer holding `grants`, from `model`. */
const over = (pages: ReadonlyArray<StatusPageSummary>, grants = ENGINEER, model: ListModel = MODEL) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(ListPageNoDeps, props)
		s.given(model, { pages, grants })
		return s
	})

describe("status pages list", () => {
	it("an org without pages gets the builder as its on-ramp", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* over([])
					s.expect(text("No status pages yet")).toExist()
					s.expect(role("link", { name: "Create a status page" })).toHaveAttribute(
						"href",
						newStatusPageHref(),
					)
					s.expect(role("link", { name: "How status pages work" })).toHaveAttribute(
						"href",
						docsUrl("statusPages"),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("each card says who can view the page; an internal one has no public address", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* over([
						summaryOf(statusPage({ visibility: "password", has_password: true })),
						summaryOf(
							statusPage({ id: pageId(2), slug: "acme-internal", visibility: "internal" }),
						),
					])
					s.expect(text("Password")).toExist()
					s.expect(text("Internal")).toExist()
					s.expect(text("Members only, in Maple")).toExist()
					s.expect(text(`/s/${LIST_ORG_KEY}/acme-internal`)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a card shows the page's status, each component's status and uptime, and links into the editor", async () => {
		const page = statusPage({ published_at: null })
		const live = summaryOf(page, {
			components: [
				makeComponent(0, { name: "API", group: "Platform", status: "partial_outage" }),
				makeComponent(1, { name: "Docs", monitored: false, days: [] }),
			],
		})
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* over([
						live,
						summaryOf(statusPage({ id: pageId(2), name: "Internal", draft: true })),
					])
					s.expect(role("link", { name: "Acme Status" })).toHaveAttribute(
						"href",
						statusPageHref(page.id),
					)
					s.expect(text(`/s/${LIST_ORG_KEY}/acme-status`)).toExist()
					s.expect(text("Partial outage")).toExist()
					s.expect(text("Platform")).toExist()
					s.expect(role("img", { name: "API: 100.00% over the last 90 days" })).toExist()
					s.expect(text("No monitor: set by hand")).toExist()
					s.expect(text("Not published")).toExist()
					s.expect(text("Draft")).toExist()
					s.expect(role("link", { name: "New status page" })).toHaveAttribute(
						"href",
						newStatusPageHref(),
					)
					s.expect(role("button", { name: "Actions for Acme Status" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a monitored component opens its uptime monitor; a hand-set one links nowhere", async () => {
		const snapshot = makeSnapshot({
			components: [
				makeComponent(0, { name: "API" }),
				makeComponent(1, { name: "Docs", monitored: false, days: [] }),
			],
		})
		const summary = summarizePage({
			page: statusPage(),
			snapshot,
			incidents: [],
			components: Arr.map(snapshot.components, (component, index) => ({
				id: component.id,
				monitor_id: index === 0 ? monitorId(1) : null,
			})),
		})
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* over([summary])
					s.expect(role("link", { name: /^API/u })).toHaveAttribute(
						"href",
						monitorHref(monitorId(1)),
					)
					s.expect(role("link", { name: /^Docs/u })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("open incidents and the next maintenance link to their tabs; a draft says so", async () => {
		const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString()
		const summary = summaryOf(statusPage(), {}, [
			incident(1, { title: "Elevated API errors" }),
			incident(2, { title: "Slow search", published: false }),
			incident(3, {
				kind: "maintenance",
				status: "scheduled",
				title: "Database upgrade",
				scheduled_start: at(24),
				scheduled_end: at(26),
				published: false,
			}),
		])
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* over([summary])
					s.expect(role("link", { name: "Elevated API errors" })).toHaveAttribute(
						"href",
						statusPageHref(summary.page.id, "incidents"),
					)
					s.expect(text("+1 more incident")).toExist()
					s.expect(text("Next maintenance")).toExist()
					s.expect(role("link", { name: "Database upgrade" })).toHaveAttribute(
						"href",
						statusPageHref(summary.page.id, "maintenance"),
					)
					s.expect(text("Draft")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a page without components points to where they are added", async () => {
		const summary = summaryOf(statusPage(), { components: [] })
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* over([summary])
					s.expect(text("No components yet")).toExist()
					s.expect(role("link", { name: "Add components" })).toHaveAttribute(
						"href",
						statusPageHref(summary.page.id, "settings", "monitors"),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("no address renders until the org key is derived", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* over([summaryOf(statusPage())], ENGINEER, {
						...MODEL,
						orgKey: Option.none(),
					})
					s.expect(role("link", { name: "Acme Status" })).toExist()
					s.expect(text(`/s/${LIST_ORG_KEY}/acme-status`)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member's card has no open buttons, only the menu to open the page", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* over([summaryOf(statusPage({ visibility: "internal" }))], MEMBER)
					s.expect(role("link", { name: /Open dev preview/u })).toBeAbsent()
					s.expect(role("button", { name: /Open public page/u })).toBeAbsent()
					s.expect(role("button", { name: "Actions for Acme Status" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
