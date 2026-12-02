// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The JSON editor under Advanced, as the Foldkit editor's scene tests drove it. The re-reads after
// an apply are the write's `invalidates`; a superseded read never reaches the page (the query cache
// keeps only the newest answer).
import { Component } from "@effect/ui"
import { Locator } from "@effect/ui/testing"
import { StatusPageComponentPublicId } from "@maple/domain/http/v2"
import { DEFAULT_STATUS_PAGE_THEME } from "@maple/domain/status-page"
import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
	component,
	componentId,
	statusPage,
	statusPageConfig,
} from "../../../../page/status-pages/shared/test-pages"
import { MEMBER } from "../editor-states"
import { RetryEditorReads } from "./commands-local"
import { ApplyEditorConfig } from "./commands-writes"
import {
	argsOf,
	countOf,
	type Cursor,
	drawn,
	entered,
	type Fixture,
	pendingNames,
	propsOf,
	role,
	run,
	text,
	toastsOf,
} from "./editor-test-kit"
import { EDITOR_PUBLIC_ID } from "./fixtures"
import { EditorMessage as Msg } from "./messages"

const ADVANCED = { tab: "settings", section: "advanced" } as const
const pre = Locator.tag("pre")

const publicComponentId = (n: number) => Schema.encodeSync(StatusPageComponentPublicId)(componentId(n))

/** The document the tab shows, as the user would edit it. */
const documentOf = (components: ReadonlyArray<number>) => ({
	name: "Acme Status",
	slug: "acme-status",
	components: Arr.map(components, (n) => ({ id: publicComponentId(n), name: `Component ${n}` })),
})

const editing = (draft: string, fixture: Fixture = {}) =>
	entered({ ...ADVANCED, ...fixture })
		.send(Msg.ClickedEditJson())
		.send(Msg.ChangedJson({ value: draft }))

const conflict = (message = "changed"): LoadFailure => ({
	...toLoadFailure(new Error(message)),
	code: "status_page_conflict",
	message,
	retryable: false,
})

const BASE = { ...statusPageConfig(statusPage(), [component(1), component(2)]), version: "v7" }

/** A conflict refused the apply of `documentOf([1])` drafted on `BASE`. */
const refused = (): Cursor =>
	editing(JSON.stringify(documentOf([1])), { config: BASE })
		.send(Msg.ClickedApplyJson())
		.resolve(ApplyEditorConfig, Msg.FailedApplyJson({ failure: conflict() }))

const ifVersionOf = (s: Cursor) => {
	s.send(Msg.ClickedApplyJson())
	return argsOf(s, "statusPageEditor/ApplyConfig")
}

describe("the JSON editor under Advanced", () => {
	it("shows the page as its config document, with public ids", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(ADVANCED).model, ADVANCED)
					s.expect(role("link", { name: "Live page" })).toHaveAttribute(
						"href",
						`/status-pages/${EDITOR_PUBLIC_ID}`,
					)
					s.expect(role("link", { name: "Advanced" })).toHaveAttribute("aria-current", "page")
					s.expect(pre).toHaveText(/"slug": "acme-status"/u)
					s.expect(pre).toHaveText(new RegExp(`"id": "${publicComponentId(2)}"`, "u"))
					s.expect(pre).toHaveText(/"auto_incidents": "draft"/u)
					s.expect(text("GET /v2/status_pages/{id}/config")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("members read the document but cannot edit it", () => {
		const member = { ...ADVANCED, grants: MEMBER }
		expect(entered(member).send(Msg.ClickedEditJson()).model.jsonEdit).toBeNull()
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(member).model, member)
					s.expect(pre).toHaveText(/"name": "Acme Status"/u)
					s.expect(role("button", { name: "Edit JSON" })).toBeDisabled()
					s.expect(role("textbox", { name: "Config JSON" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Edit fills the editor with the current document, and Reset brings it back", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(ADVANCED).model, ADVANCED)
					s.click(role("button", { name: "Edit JSON" }))
					s.expect(role("textbox", { name: "Config JSON" })).toExist()
					s.expect(text("No changes yet")).toExist()
					s.expect(role("button", { name: "Apply" })).toBeDisabled()
					s.type(role("textbox", { name: "Config JSON" }), "{}")
					s.expect(text("Not a valid page config")).toExist()
					s.click(role("button", { name: "Reset" }))
					s.expect(text("No changes yet")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("invalid JSON shows where it breaks and disables Apply", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(
						editing('{\n  "name": "Acme",\n  "slug" "acme"\n}').model,
						ADVANCED,
					)
					s.expect(text("Invalid JSON")).toExist()
					s.expect(text("Line 3, column 10: Expected ':' after the property name")).toExist()
					s.expect(role("button", { name: "Apply" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined())

	it("a schema error names the path of the bad field", () => {
		const draft = JSON.stringify({ ...documentOf([1]), components: [{ name: "" }] })
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(editing(draft).model, ADVANCED)
					s.expect(text("Not a valid page config")).toExist()
					s.expect(Locator.attr("id", "status-page-json-error")).toHaveText(
						/components\[0\]\.name: /u,
					)
					s.expect(role("button", { name: "Apply" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an id from elsewhere is refused before the write", () => {
		const draft = JSON.stringify({
			...documentOf([1]),
			components: [{ id: publicComponentId(9), name: "X" }],
		})
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(editing(draft).model, ADVANCED)
					s.expect(
						text(
							`components[0].id: ${publicComponentId(9)} is not a component of this page. Remove the id to add a new one.`,
						),
					).toExist()
					s.expect(role("button", { name: "Apply" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the summary lists a created and a deleted component", () => {
		const draft = JSON.stringify({
			...documentOf([1, 2]),
			components: [...documentOf([1, 2]).components, { name: "Status API" }],
		})
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(editing(draft).model, ADVANCED)
					s.expect(text("Components to create")).toExist()
					s.expect(text("Status API")).toExist()
					s.expect(text("Components to delete")).toExist()
					s.expect(text("Component 3")).toExist()
					s.expect(text("Fields changed")).toExist()
					s.expect(role("button", { name: "Apply" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Apply sends one PUT with the decoded config, and the write reads the page again", () => {
		const s = editing(
			JSON.stringify({ ...documentOf([2, 1]), components: documentOf([2, 1]).components }),
		).send(Msg.ClickedApplyJson())
		expect(argsOf(s, "statusPageEditor/ApplyConfig")).toMatchObject({
			pageId: statusPage().id,
			config: {
				name: "Acme Status",
				slug: "acme-status",
				components: [
					{ id: componentId(2), name: "Component 2" },
					{ id: componentId(1), name: "Component 1" },
				],
			},
		})
		s.keepPending(ApplyEditorConfig).send(Msg.ClickedApplyJson())
		expect(countOf(s, "statusPageEditor/ApplyConfig")).toBe(1)
		s.resolve(
			ApplyEditorConfig,
			Msg.SucceededApplyJson({ config: { name: "Acme Status", slug: "acme-status", components: [] } }),
		)
		expect(s.model.jsonEdit).toBeNull()
		expect(toastsOf(s)).toContainEqual(expect.objectContaining({ title: "Config applied" }))
	})

	it("a refused apply shows the server's reason inline and keeps the draft", () => {
		const reason = "Text needs a contrast of 4.5:1"
		const s = editing(JSON.stringify(documentOf([1])))
		const draft = s.model.jsonEdit?.draft
		s.send(Msg.ClickedApplyJson()).resolve(
			ApplyEditorConfig,
			Msg.FailedApplyJson({
				failure: { ...toLoadFailure(new Error(reason)), message: reason, retryable: false },
			}),
		)
		expect(s.model.jsonEdit?.draft).toBe(draft)
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(s.model, ADVANCED)
					scene.expect(text("Couldn't apply the config")).toExist()
					scene.expect(text(reason)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the document comes from the config read, so components past the list's first page stay", () => {
		const listed = [component(1), component(2)]
		const config = statusPageConfig(statusPage(), [...listed, component(3), component(4)])
		const fixture = { ...ADVANCED, components: listed, config }
		const dropped = entered(fixture)
			.send(Msg.ClickedEditJson())
			.send(Msg.ChangedJson({ value: JSON.stringify(documentOf([1, 2, 3])) }))
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(fixture).model, fixture)
					s.expect(pre).toHaveText(new RegExp(`"id": "${publicComponentId(4)}"`, "u"))
					s.click(role("button", { name: "Edit JSON" }))
					s.expect(text("No changes yet")).toExist()
					s.expect(role("button", { name: "Apply" })).toBeDisabled()
					const deleting = yield* drawn(dropped.model, fixture)
					deleting.expect(text("Components to delete")).toExist()
					deleting.expect(text("Component 4")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the tab shows the config read's loading and failure states", () => {
		const loading = { ...ADVANCED, configPending: true }
		const failed = { ...ADVANCED, configFail: true }
		const retried = entered(failed).send(Msg.ClickedRetry())
		expect(pendingNames(retried)).toContain("statusPageEditor/Retry")
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(loading).model, loading)
					s.expect(pre).toBeAbsent()
					s.expect(role("button", { name: "Edit JSON" })).toBeAbsent()
					const error = yield* drawn(entered(failed).model, failed)
					error.expect(text("Couldn't load the config")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("opening Advanced reads the config, since other sections write the page too", () => {
		const s = entered({ tab: "settings" })
		expect(s.queries.config._tag).toBe("Initial")
		s.props(propsOf(ADVANCED))
		// The config query now runs: its answer is taken.
		s.loaded("config", statusPageConfig(statusPage(), [component(1), component(2), component(3)]))
		expect(s.queries.config._tag).toBe("Success")
	})

	it("Apply sends the version the document was read with", () => {
		const config = {
			...statusPageConfig(statusPage(), [component(1), component(2), component(3)]),
			version: "v7",
		}
		expect(ifVersionOf(editing(JSON.stringify({ ...documentOf([1, 2]) }), { config }))).toMatchObject({
			ifVersion: "v7",
		})
	})

	it("a newer config read while editing does not replace the version the draft was opened from", () => {
		const base = {
			...statusPageConfig(statusPage(), [component(1), component(2), component(3)]),
			version: "v7",
		}
		const s = editing(JSON.stringify({ ...documentOf([1, 2]) }), { config: base })
		// Someone else's edit lands and the tab reads it again, mid-edit.
		s.loaded("config", { ...base, version: "v8" })
		expect(ifVersionOf(s)).toMatchObject({ ifVersion: "v7" })
	})

	it("a draft that differs only by spacing or colour case is no change", () => {
		const theme = { ...DEFAULT_STATUS_PAGE_THEME, appearance: "light" as const, accent: "#1a2b3c" }
		const page = statusPage({ description: "Live status.", theme })
		const draft = JSON.stringify({
			...documentOf([1, 2, 3]),
			name: " Acme Status ",
			description: " Live status. ",
			auto_incidents: "draft",
			theme: { ...theme, accent: "#1A2B3C" },
			components: Arr.map(documentOf([1, 2, 3]).components, (c) => ({
				...c,
				name: ` ${c.name}`,
				group: " ",
			})),
		})
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(editing(draft, { page }).model, { ...ADVANCED, page })
					s.expect(text("No changes yet")).toExist()
					s.expect(role("button", { name: "Apply" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("while an apply runs, typing is ignored, the editor is disabled, and Settings cannot save", () => {
		const draft = JSON.stringify(documentOf([1]))
		const s = editing(draft).send(Msg.ClickedApplyJson()).keepPending(ApplyEditorConfig)
		expect(s.model.isApplyingJson).toBe(true)
		expect(s.send(Msg.ChangedJson({ value: "{}" })).model.jsonEdit?.draft).toBe(draft)
		const applying = s.model
		s.send(Msg.ChangedSetting({ field: "name", value: "Typed meanwhile" })).send(
			Msg.ClickedSaveSettings(),
		)
		expect(pendingNames(s)).not.toContain("statusPageEditor/SaveSettings")
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(applying, ADVANCED)
					scene.expect(role("textbox", { name: "Config JSON" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a successful apply keeps Settings edits typed meanwhile", () => {
		const applied = Msg.SucceededApplyJson({
			config: { ...documentOf([1]), components: [], version: "v8" },
		})
		const applying = () =>
			editing(JSON.stringify(documentOf([1])))
				.send(Msg.ClickedApplyJson())
				.keepPending(ApplyEditorConfig)
		const kept = applying()
			.send(Msg.ChangedSetting({ field: "name", value: "Typed meanwhile" }))
			.resolve(ApplyEditorConfig, applied)
		expect(kept.model.settingsEdits?.name).toBe("Typed meanwhile")
		expect(applying().resolve(ApplyEditorConfig, applied).model.settingsEdits).toBeNull()
	})

	it("a conflict keeps the draft and says why", () => {
		const reason = "The page's config changed since it was read."
		const s = editing(JSON.stringify(documentOf([1])))
		const draft = s.model.jsonEdit?.draft
		s.send(Msg.ClickedApplyJson()).resolve(
			ApplyEditorConfig,
			Msg.FailedApplyJson({ failure: conflict(reason) }),
		)
		expect(s.model.jsonEdit?.draft).toBe(draft)
		expect(s.model.jsonEdit?.isRebasing).toBe(true)
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(s.model, ADVANCED)
					scene.expect(text(reason)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("after a conflict the next read becomes the draft's base, so the next Apply can go through", () => {
		const s = refused()
		const draftText = s.model.jsonEdit?.draft
		s.loaded("config", { ...BASE, version: "v8" })
		expect(s.model.jsonEdit?.draft).toBe(draftText)
		const reread = s.model
		expect(ifVersionOf(s)).toMatchObject({ ifVersion: "v8" })
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(reread, { ...ADVANCED, config: { ...BASE, version: "v8" } })
					scene.expect(text("Couldn't apply the config")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("cancelling after a conflict ends the rebase, so a later draft keeps its own base", () => {
		const s = refused()
			// Cancel before the read lands, then start a fresh draft on v7.
			.send(Msg.ClickedCancelJson())
			.send(Msg.ClickedEditJson())
			.send(Msg.ChangedJson({ value: JSON.stringify(documentOf([1])) }))
		s.loaded("config", { ...BASE, version: "v8" })
		expect(ifVersionOf(s)).toMatchObject({ ifVersion: "v7" })
	})

	it("a failed read after a conflict leaves the rebase pending for the next good read", () => {
		const s = refused()
		s.loadFailed("config", toLoadFailure(new Error("unreachable")))
		expect(s.model.jsonEdit?.isRebasing).toBe(true)
		s.send(Msg.ClickedRetry()).resolve(RetryEditorReads, Component.noop)
		s.loaded("config", { ...BASE, version: "v8" })
		expect(ifVersionOf(s)).toMatchObject({ ifVersion: "v8" })
	})

	it("unsaved Settings edits block Apply until they are saved or discarded", () => {
		const dirty = () =>
			editing(JSON.stringify(documentOf([1]))).send(
				Msg.ChangedSetting({ field: "name", value: "Edited elsewhere" }),
			)
		const s = dirty().send(Msg.ClickedApplyJson())
		expect(pendingNames(s)).not.toContain("statusPageEditor/ApplyConfig")
		const discarded = dirty().send(Msg.ClickedDiscardSettings()).send(Msg.ClickedApplyJson())
		expect(pendingNames(discarded)).toContain("statusPageEditor/ApplyConfig")
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(dirty().model, ADVANCED)
					scene.expect(text("Unsaved settings")).toExist()
					scene.expect(role("button", { name: "Apply" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})
})
