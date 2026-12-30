// Writes off and back on, ported from the Foldkit write-blocked, persistence and import-report scene
// tests: history while blocked, sharing on a snapshot, dialogs behind a failed write, the import notice.
import { DashboardDocument } from "@maple/domain/http"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Effect, Result, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { ReconnectOrgCollections } from "../../../app-requests"
import { RenameBoard, SaveBoardTags, SaveBoardVariables } from "./writes"
import { EDITOR, VIEW_NOW } from "../view-states"
import type { ViewModel } from "./def"
import { viewFixtureProps } from "./fixtures"
import { MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"
import { MeasureViewGrid, ReadViewClock, ViewMessage } from "./messages"

import { ViewPageNoDeps } from "./ViewPage"

const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator

const DOCUMENT = Schema.decodeSync(DashboardDocument)({
	id: "dash_platform",
	name: "History",
	timeRange: { type: "relative", value: "6h" },
	widgets: [],
	variables: [{ name: "env", type: "custom", options: [{ value: "production" }] }],
	createdAt: "2026-09-19T12:00:00.000Z",
	updatedAt: "2026-09-28T12:00:00.000Z",
	schemaVersion: 3,
})

const VERSION = {
	id: "0192a3b4-0000-7000-8000-000000000002",
	versionNumber: 2,
	changeKind: "widget_added" as const,
	changeSummary: null,
	isRestore: false,
	createdAt: "2026-09-29T12:00:00.000Z",
	createdBy: "user_ada",
}

const VERSIONS = { rows: [VERSION], hasMore: false, listedAtMs: VIEW_NOW }

const failedWrite = ViewMessage.CompletedWrite({ result: Result.fail("Conflict") })

/** The held edit `editGeneration` failed. */
const failed = (editGeneration: number) =>
	ViewMessage.CompletedWrite({ result: Result.fail("Conflict"), editGeneration })

/** The held edit `editGeneration` landed. */
const landed = (editGeneration: number) =>
	ViewMessage.CompletedWrite({ result: Result.succeed("Synced"), editGeneration })

/** The board in edit mode, its clock and grants read; the live board left for the case to answer. */
const opened = (
	document: DashboardDocument | null = DOCUMENT,
	search: { readonly mode?: "edit" } = { mode: "edit" },
) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ViewPageNoDeps, viewFixtureProps("org_story", { search }))
		s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
		s.loaded("grants", EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		if (document !== null) s.loaded("board", { _tag: "Document", document })
		return s
	})

type Opened = Effect.Success<ReturnType<typeof opened>>

/** Live sync never answered: the page reconnects and reads the HTTP snapshot, drawn read-only. */
const onSnapshot = () =>
	Effect.gen(function* () {
		const s = yield* opened(null)
		s.loaded("board", { _tag: "Unavailable" }).expectExact(ReconnectOrgCollections)
		s.resolve(ReconnectOrgCollections, Component.noop)
		s.loaded("snapshot", DOCUMENT)
		return s
	})

/** The live board answered, then a write failed. */
const afterFailedWrite = () => Effect.map(opened(), (s) => s.send(failedWrite))

/** History opened, v2 previewed with its snapshot read. */
const previewV2 = (s: Opened) =>
	s
		.send(ViewMessage.PickedMoreAction({ value: "history" }))
		.loaded("versions", VERSIONS)
		.send(ViewMessage.ClickedVersion({ versionId: VERSION.id }))
		.loaded("versionSnapshot", DOCUMENT)

/** The page drawn at `model`, the previewed version's reads answered. */
const drawn = (model: ViewModel, isSnapshot: boolean) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			ViewPageNoDeps,
			viewFixtureProps("org_story", { search: { mode: "edit" } }),
		)
		s.given(model, {
			grants: EDITOR,
			versions: VERSIONS,
			versionSnapshot: DOCUMENT,
			...(isSnapshot
				? { board: { _tag: "Unavailable" }, snapshot: DOCUMENT }
				: { board: { _tag: "Document", document: DOCUMENT } }),
		})
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		s.expectMount(MeasureViewGrid())
		s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
		return s
	})

describe.each([
	["the board is an HTTP snapshot", onSnapshot, true],
	["a write failed", afterFailedWrite, false],
] as const)("restoring a version while %s", (_, blocked, isSnapshot) => {
	it("the preview loads, Restore is disabled with its reason, and a confirm writes nothing", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = previewV2(yield* blocked())
				assert.strictEqual(s.model.previewedVersionId, VERSION.id)
				s.send(ViewMessage.ClickedRestoreVersion()).expectNone()
				assert.strictEqual(s.model.isRestoreOpen, false)
				s.send(ViewMessage.ConfirmedRestore()).expectNone()
				assert.strictEqual(s.model.isRestoring, false)
				const page = yield* drawn(s.model, isSnapshot)
				page.expect(role("button", { name: /Restore this version/ })).toBeDisabled()
				page.expect(Locator.text("Restore is off while editing is unavailable")).toExist()
			}),
		))
})

describe("an edit whose write failed", () => {
	it("Try again and coming back online send it again, until it lands", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened()
				const variables = DOCUMENT.variables ?? []
				s.send(ViewMessage.SavedVariables({ variables })).expectExact(SaveBoardVariables)
				s.resolve(SaveBoardVariables, failed(0))
				assert.strictEqual(s.model.persistenceError, "Conflict")
				s.send(ViewMessage.ClickedRetryPersistence()).expectExact(
					SaveBoardVariables.make({
						orgId: "org_story",
						dashboardId: "dash_platform",
						editGeneration: 0,
						variables,
					}),
				)
				s.resolve(SaveBoardVariables, failed(0))
				s.send(ViewMessage.CameBackOnline()).expectExact(SaveBoardVariables)
				s.resolve(SaveBoardVariables, landed(0))
				s.send(ViewMessage.ClickedRetryPersistence()).expectNone()
			}),
		))

	it("the banner offers Try again only while the failed edit is still held", () =>
		expectSteps(
			Effect.gen(function* () {
				const lost = yield* drawn(previewV2(yield* afterFailedWrite()).model, false)
				lost.expect(role("button", { name: "Resume editing" })).toExist()
				const s = yield* opened()
				s.send(ViewMessage.SavedTags({ tags: ["new"] })).resolve(SaveBoardTags, failed(0))
				const held = yield* drawn(previewV2(s).model, false)
				held.expect(role("button", { name: "Try again" })).toExist()
			}),
		))

	it("only the newest edit is sent again", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(ViewMessage.SavedTags({ tags: ["old"] })).resolve(SaveBoardTags, failed(0))
				s.send(ViewMessage.SavedTags({ tags: ["new"] })).resolve(SaveBoardTags, failed(1))
				s.send(ViewMessage.ClickedRetryPersistence()).expectExact(
					SaveBoardTags.make({
						orgId: "org_story",
						dashboardId: "dash_platform",
						editGeneration: 1,
						tags: ["new"],
					}),
				)
				s.resolve(SaveBoardTags, landed(1))
			}),
		))

	it("an older save of the same field that fails does not block the board", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened()
				const save = (editGeneration: number, tag: string) =>
					SaveBoardTags.make({
						orgId: "org_story",
						dashboardId: "dash_platform",
						editGeneration,
						tags: [tag],
					})
				const saveBoth = () => {
					s.send(ViewMessage.SavedTags({ tags: ["old"] })).keepPending(SaveBoardTags)
					s.send(ViewMessage.SavedTags({ tags: ["new"] })).keepPending(SaveBoardTags)
				}
				saveBoth()
				s.resolve(save(1, "new"), landed(1)).resolve(save(0, "old"), failed(0))
				assert.strictEqual(s.model.persistenceError, null)
				saveBoth()
				s.resolve(save(2, "old"), failed(2))
				assert.strictEqual(s.model.persistenceError, null)
				// The newest one still reports its own failure.
				s.resolve(save(3, "new"), failed(3))
				assert.strictEqual(s.model.persistenceError, "Conflict")
			}),
		))

	it("Try again leaves an edit still being saved alone", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(ViewMessage.SavedVariables({ variables: [] })).keepPending(SaveBoardVariables)
				s.send(ViewMessage.SavedTags({ tags: ["new"] })).resolve(SaveBoardTags, failed(1))
				s.send(ViewMessage.ClickedRetryPersistence()).expectExact(SaveBoardVariables, SaveBoardTags)
				s.resolve(SaveBoardTags, landed(1))
				s.resolve(SaveBoardVariables, landed(0))
				assert.deepStrictEqual(s.model.unsavedEdits, [])
			}),
		))

	it("an earlier write that lands keeps a newer edit for Try again", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(ViewMessage.ClickedTitle())
					.send(ViewMessage.ChangedTitleDraft({ value: "Renamed" }))
					.send(ViewMessage.SubmittedTitle())
					.keepPending(RenameBoard)
				s.send(ViewMessage.SavedTags({ tags: ["new"] })).keepPending(SaveBoardTags)
				s.resolve(RenameBoard, landed(0))
				s.resolve(SaveBoardTags, failed(1))
				assert.strictEqual(s.model.persistenceError, "Conflict")
				// An unrelated write that lands does not take the banner off the failed edit.
				s.send(ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }))
				assert.strictEqual(s.model.persistenceError, "Conflict")
				s.send(ViewMessage.ClickedRetryPersistence()).expectExact(SaveBoardTags)
				s.resolve(SaveBoardTags, landed(1))
				assert.deepStrictEqual(s.model.unsavedEdits, [])
			}),
		))
})
