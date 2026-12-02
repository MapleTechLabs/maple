// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The editor's entry and reads, as the Foldkit editor's scene tests drove them.
import { Story } from "@effect/ui/testing"
import { AsyncResult } from "effect/reactivity"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { downMonitor } from "../../../../page/kit/uptime/test-monitors"
import { component, statusPage } from "../../../../page/status-pages/shared/test-pages"
import { ComputeEditorOrgKey, ReadEditorClock, WaitEditorPreview } from "./commands-local"
import { EditorPageNoDeps } from "./EditorPage"
import { drawn, entered, KEY, NOW, pendingNames, propsOf, role, run, text } from "./editor-test-kit"
import { EditorMessage as Msg } from "./messages"

describe("status page editor", () => {
	it("entering reads the page, its components, incidents and the monitors", () => {
		const s = entered()
		expect(AsyncResult.isSuccess(s.queries.page)).toBe(true)
		expect(AsyncResult.isSuccess(s.queries.components)).toBe(true)
		expect(AsyncResult.isSuccess(s.queries.incidents)).toBe(true)
		expect(AsyncResult.isSuccess(s.queries.monitors)).toBe(true)
	})

	it("fresh page and incident reads re-read the clock, so relative times never run ahead", () => {
		const page = Story.start(EditorPageNoDeps, propsOf({}))
			.resolve(ReadEditorClock, Msg.ReadClock({ nowMs: NOW }))
			.resolve(ComputeEditorOrgKey, Msg.ComputedOrgKey({ orgKey: KEY }))
			.loaded("page", statusPage())
		expect(pendingNames(page)).toContain("statusPageEditor/ReadClock")
		const incidents = Story.start(EditorPageNoDeps, propsOf({}))
			.resolve(ReadEditorClock, Msg.ReadClock({ nowMs: NOW }))
			.resolve(ComputeEditorOrgKey, Msg.ComputedOrgKey({ orgKey: KEY }))
			.loaded("incidents", [])
		expect(pendingNames(incidents)).toContain("statusPageEditor/ReadClock")
	})

	it("the preview reads monitor history even when the page lands after the components' debounce", () => {
		const s = Story.start(EditorPageNoDeps, propsOf({}))
			.resolve(ReadEditorClock, Msg.ReadClock({ nowMs: NOW }))
			.resolve(ComputeEditorOrgKey, Msg.ComputedOrgKey({ orgKey: KEY }))
			.loaded("components", [component(1)])
		const early = s.model.previewGeneration
		s.resolve(WaitEditorPreview, Msg.ElapsedPreviewDebounce({ generation: early }))
		expect(pendingNames(s)).not.toContain("statusPageEditor/Preview")
		s.loaded("page", statusPage())
		expect(pendingNames(s)).toContain("statusPageEditor/WaitPreview")
		s.resolve(WaitEditorPreview, Msg.ElapsedPreviewDebounce({ generation: s.model.previewGeneration }))
		expect(pendingNames(s)).toContain("statusPageEditor/Preview")
	})

	it("an id that is not a page id shows not found without a read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = Story.start(EditorPageNoDeps, propsOf({ rawPageId: "nope" }))
					expect(AsyncResult.isInitial(s.queries.page)).toBe(true)
					const scene = yield* drawn(s.model, { rawPageId: "nope" })
					scene.expect(text("Status page not found")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the header shows the worst component, here one whose monitor is down", () =>
		expect(
			run(
				Effect.gen(function* () {
					const fixture = {
						components: [component(1), component(2, { monitor_id: downMonitor().id })],
					}
					const s = yield* drawn(entered(fixture).model, fixture)
					s.expect(role("heading", { name: /^Acme Status\s*Major outage$/u })).toExist()
				}),
			),
		).resolves.toBeUndefined())
})

describe("read failures", () => {
	it("a failed monitors read shows an error, not every component Operational", () =>
		expect(
			run(
				Effect.gen(function* () {
					const fixture = {
						components: [component(1, { monitor_id: downMonitor().id })],
						monitorsFail: true,
					}
					const s = yield* drawn(entered(fixture).model, fixture)
					s.expect(text("Couldn't load the page's components")).toExist()
					s.expect(role("heading", { name: /^Acme Status$/u })).toExist()
					s.expect(text("Operational")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
