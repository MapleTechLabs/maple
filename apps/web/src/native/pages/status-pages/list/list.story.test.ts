// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type * as Policy from "@maple/domain/policy"
import { makeSnapshot } from "@maple/status-page/fixtures"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { NOW } from "../../../../page/kit/alert-test-rows"
import { summarizePage } from "../../../../page/status-pages/shared/derive"
import { pageId, statusPage } from "../../../../page/status-pages/shared/test-pages"
import { Navigate, ShowToast } from "../../../app-requests"
import { statusPageHref, statusPageViewHref } from "../api"
import { ENGINEER, LIST_ORG_KEY, MEMBER } from "../list-states"
import { listFixtureProps } from "./fixtures"
import { ListPageNoDeps } from "./ListPage"
import { ComputeListOrgKey, DeleteListedPage, ListMessage, ReadListClock, RetryStatusPages } from "./messages"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const props = listFixtureProps("org_story")
const summary = (fields: Parameters<typeof statusPage>[0] = {}) =>
	summarizePage({ page: statusPage(fields), snapshot: makeSnapshot(), incidents: [] })

/** The list entered: its clock and org key read, its pages and the viewer's grants answered. */
const entered = (grants: ReadonlyArray<Policy.Permission> = ENGINEER, fields = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ListPageNoDeps, props)
		s.expectExact(ReadListClock, ComputeListOrgKey)
		s.resolve(ReadListClock, ListMessage.ReadClock({ nowMs: NOW }))
		s.resolve(ComputeListOrgKey, ListMessage.ComputedOrgKey({ orgKey: LIST_ORG_KEY }))
		s.loaded("grants", grants)
		s.loaded("pages", [summary(fields)])
		// A new answer reads the clock again, for the cards' relative times.
		s.expectExact(ReadListClock).resolve(ReadListClock, ListMessage.ReadClock({ nowMs: NOW }))
		return s
	})

const pick = (value: string) => ListMessage.PickedRowAction({ pageId: pageId(1), value })

describe("status page card menu", () => {
	it("Edit opens the editor; the dev preview opens in Maple", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered()
					s.send(pick("edit")).expectExact(Navigate)
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						url: statusPageHref(pageId(1)),
						isReplace: false,
					})
					s.resolve(Navigate, Component.noop)
					s.send(pick("open-preview")).expectExact(Navigate)
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						url: statusPageViewHref(pageId(1)),
						isReplace: false,
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("an internal or draft page has no public page to open", () =>
		expect(
			story(
				Effect.gen(function* () {
					const internal = yield* entered(ENGINEER, { visibility: "internal" })
					internal.send(pick("open-public")).expectNone()
					const draft = yield* entered(ENGINEER, { draft: true, published_at: null })
					draft.send(pick("open-public")).expectNone()
				}),
			),
		).resolves.toBeUndefined())

	it("no public page opens until the org key is derived", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* Story.make(ListPageNoDeps, props)
					s.expectExact(ReadListClock, ComputeListOrgKey)
					s.resolve(ReadListClock, ListMessage.ReadClock({ nowMs: NOW }))
					s.keepPending(ComputeListOrgKey)
					s.loaded("grants", ENGINEER)
					s.loaded("pages", [summary()])
					s.expectExact(ComputeListOrgKey, ReadListClock).resolve(
						ReadListClock,
						ListMessage.ReadClock({ nowMs: NOW }),
					)
					s.keepPending(ComputeListOrgKey).send(pick("open-public")).expectExact(ComputeListOrgKey)
					s.resolve(ComputeListOrgKey, ListMessage.ComputedOrgKey({ orgKey: LIST_ORG_KEY }))
				}),
			),
		).resolves.toBeUndefined())

	it("Delete asks first, then deletes and toasts; the delete's invalidation reads the list again", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered()
					s.send(pick("delete")).expectNone()
					assert.strictEqual(s.model.deletingPageId, pageId(1))
					s.send(ListMessage.ClickedConfirmDelete()).expectExact(DeleteListedPage)
					assert.deepStrictEqual(s.pending[0]?.command.args, { pageId: pageId(1) })
					assert.strictEqual(s.model.isDeleting, true)
					// While it runs, Escape does not close the dialog.
					s.keepPending(DeleteListedPage).send(ListMessage.RequestedCloseDeleteDialog())
					assert.strictEqual(s.model.deletingPageId, pageId(1))
					s.resolve(DeleteListedPage, ListMessage.SucceededDeletePage())
					assert.strictEqual(s.model.deletingPageId, null)
					assert.strictEqual(s.model.isDeleting, false)
					s.expectExact(ShowToast)
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						type: "success",
						title: "Status page deleted",
						description: "",
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a refused delete toasts and keeps the dialog open", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered()
					s.send(pick("delete"))
						.send(ListMessage.ClickedConfirmDelete())
						.expectExact(DeleteListedPage)
					const failure = toLoadFailure(new Error("refused"))
					s.resolve(DeleteListedPage, ListMessage.FailedDeletePage({ failure }))
					assert.strictEqual(s.model.deletingPageId, pageId(1))
					s.expectExact(ShowToast)
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						type: "error",
						title: "Couldn't delete the status page",
						description: failure.message,
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed read offers a retry that reads again", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered()
					s.send(ListMessage.ClickedRetry())
						.expectExact(RetryStatusPages)
						.resolve(RetryStatusPages, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("members cannot delete from the menu", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered(MEMBER)
					s.send(pick("delete")).expectNone()
					assert.strictEqual(s.model.deletingPageId, null)
					s.send(ListMessage.ClickedConfirmDelete()).expectNone()
				}),
			),
		).resolves.toBeUndefined())
})
