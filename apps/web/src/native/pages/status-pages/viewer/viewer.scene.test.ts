// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { pageId } from "../../../../page/status-pages/shared/test-pages"
import { statusPageHref } from "../api"
import { VIEWER_PAGE_ID, viewerSnapshot } from "../viewer-states"
import { viewerFixtureProps } from "./fixtures"
import { RetryViewer, VIEWER_INITIAL, ViewerPageNoDeps } from "./ViewerPage"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const props = (raw = VIEWER_PAGE_ID) => viewerFixtureProps("org_scene", raw)
const frame = Locator.tag("maple-preview-frame")
const pick = (group: string, name: string) =>
	Locator.inside(HtmlLocator.role("group", { name: group }), HtmlLocator.role("button", { name }))
const NOTE = Locator.text("Showing an example state. Visitors still see the live page.")

describe("status page viewer", () => {
	it("draws the page in the sandboxed frame, whose web links open a new tab, with a way back", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ViewerPageNoDeps, props())
					s.given(VIEWER_INITIAL, { snapshot: viewerSnapshot("internal") })
					s.expect(Locator.text("Only members of this organization can read this page.")).toExist()
					s.expect(frame).toHaveAttribute("frame-title", "Acme status")
					s.expect(frame).toHaveAttribute(
						"sandbox",
						"allow-scripts allow-popups allow-popups-to-escape-sandbox",
					)
					s.expect(HtmlLocator.role("link", { name: "Close preview" })).toHaveAttribute(
						"href",
						statusPageHref(pageId(1)),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("switches between example states, a phone width and, for an Auto page, light and dark", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ViewerPageNoDeps, props())
					s.given(VIEWER_INITIAL, { snapshot: viewerSnapshot("public", "auto") })
					s.expect(NOTE).toBeAbsent()
					s.expect(frame).toHaveAttribute("srcdoc", /^(?![\s\S]*Example incident)/u)
					s.click(pick("Preview state", "Outage"))
					s.expect(frame).toHaveAttribute("srcdoc", /Example incident/u)
					s.expect(NOTE).toExist()
					s.click(pick("Preview state", "Maintenance"))
					s.expect(frame).toHaveAttribute("srcdoc", /Example maintenance/u)
					s.click(pick("Preview width", "Mobile"))
					s.expect(frame).toHaveAttribute("data-width", "mobile")
					s.expect(HtmlLocator.role("group", { name: "Preview mode" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ViewerPageNoDeps, props())
					s.given(VIEWER_INITIAL, { snapshot: viewerSnapshot("public", "light") })
					s.expect(HtmlLocator.role("group", { name: "Preview mode" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an id that is not a page id, or a page that is gone, is not found, with a way back", async () => {
		const notFound = { ...toLoadFailure(new Error("gone")), code: "status_page_not_found" }
		const cases = [
			{ raw: "nope", failure: null },
			{ raw: VIEWER_PAGE_ID, failure: notFound },
		]
		await Promise.all(
			Arr.map(cases, (c) =>
				expect(
					scene(
						Effect.gen(function* () {
							const s = yield* HtmlScene.make(ViewerPageNoDeps, props(c.raw))
							s.given(VIEWER_INITIAL)
							if (c.failure !== null) s.loadFailed("snapshot", c.failure)
							s.expect(Locator.text("Status page not found")).toExist()
							s.expect(
								HtmlLocator.role("link", { name: "Back to status pages" }),
							).toHaveAttribute("href", "/status-pages")
							s.expect(HtmlLocator.role("button", { name: "Try again" })).toBeAbsent()
						}),
					),
				).resolves.toBeUndefined(),
			),
		)
	})

	it("a failed read offers Try again, which reads the page again", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ViewerPageNoDeps, props())
					s.given(VIEWER_INITIAL).loadFailed("snapshot", toLoadFailure(new Error("unavailable")))
					s.expect(Locator.text("Couldn't load the status page")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" }))
						.expectExact(RetryViewer)
						.resolve(RetryViewer, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
