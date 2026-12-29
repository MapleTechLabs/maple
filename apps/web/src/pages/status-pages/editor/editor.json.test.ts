// The JSON editor under Advanced, as the Foldkit editor's scene tests drove it. The re-reads after
// an apply are the write's `invalidates`; a superseded read never reaches the page (the query cache
// keeps only the newest answer).
import { Component } from "effect/ui"
import { Locator } from "effect/ui/testing"
import { StatusPageComponentPublicId } from "@maple/domain/http/v2"

import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { component, componentId, statusPage, statusPageConfig } from "../model/shared/test-pages"
import { MEMBER } from "../editor-states"
import { RetryEditorReads } from "./commands-local"
import { ApplyEditorConfig } from "./commands-writes"
import { argsOf, type Cursor, drawn, entered, type Fixture, role, run, text } from "./editor-test-kit"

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

	it("leaving asks once the document is edited", () => {
		const opened = entered(ADVANCED).send(Msg.ClickedEditJson())
		expect(opened.subscriptions).toContain("blocking:false")
		const edited = editing(JSON.stringify(documentOf([1])))
		expect(edited.subscriptions).toContain("blocking:true")
		edited.send(Msg.ClickedApplyJson())
		expect(edited.subscriptions).toContain("blocking:false")
	})

	it("Edit fills the editor with the current document, and Reset brings it back", async () => {
		await expect(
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
		).resolves.toBeUndefined()

		// invalid JSON shows where it breaks and disables Apply
		await expect(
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
		).resolves.toBeUndefined()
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
		{
			const s = refused()
				// Cancel before the read lands, then start a fresh draft on v7.
				.send(Msg.ClickedCancelJson())
				.send(Msg.ClickedEditJson())
				.send(Msg.ChangedJson({ value: JSON.stringify(documentOf([1])) }))
			s.loaded("config", { ...BASE, version: "v8" })
			expect.soft(ifVersionOf(s)).toMatchObject({ ifVersion: "v7" })
		}
		{
			// a failed read after a conflict leaves the rebase pending for the next good read
			const s = refused()
			s.loadFailed("config", toLoadFailure(new Error("unreachable")))
			expect.soft(s.model.jsonEdit?.isRebasing).toBe(true)
			s.send(Msg.ClickedRetry()).resolve(RetryEditorReads, Component.noop)
			s.loaded("config", { ...BASE, version: "v8" })
			expect.soft(ifVersionOf(s)).toMatchObject({ ifVersion: "v8" })
		}
	})
})
