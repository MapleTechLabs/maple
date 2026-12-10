// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Writes off and back on, ported from the Foldkit write-blocked, persistence and import-report scene
// tests: history while blocked, sharing on a snapshot, dialogs behind a failed write, the import notice.
import { DashboardDocument } from "@maple/domain/http"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Effect, Result, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { ReconnectOrgCollections } from "../../../app-requests"
import { EDITOR, IMPORTED, VIEW_NOW } from "../view-states"
import type { ViewModel } from "./def"
import { viewFixtureProps } from "./fixtures"
import { MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"
import { MeasureViewGrid, ReadViewClock, ViewMessage } from "./messages"
import { ReadShareOrigin, WriteBoardShare } from "./share-writes"
import { ViewPageNoDeps } from "./ViewPage"
import { SaveBoardVariables } from "./writes"
import { EditBoardSections } from "./writes-more"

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

const VERSIONS = { rows: [VERSION], listedAtMs: VIEW_NOW }

const failedWrite = ViewMessage.CompletedWrite({ result: Result.fail("Conflict") })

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

it("with writes on, Restore stays enabled", () =>
	expectSteps(
		Effect.gen(function* () {
			const s = previewV2(yield* opened())
			const page = yield* drawn(s.model, false)
			page.expect(role("button", { name: /Restore this version/ })).toBeDisabled(false)
			page.expect(Locator.text("Restore is off while editing is unavailable")).toBeAbsent()
		}),
	))

it("sharing stays available on a snapshot: share links are not board writes", () =>
	expectSteps(
		Effect.gen(function* () {
			const s = yield* onSnapshot()
			s.loaded("shares", [])
			s.send(ViewMessage.PickedMoreAction({ value: "share" })).expectExact(ReadShareOrigin)
			s.resolve(ReadShareOrigin, ViewMessage.ReadShareOrigin({ origin: "https://app.maple.dev" }))
			s.send(ViewMessage.PickedShareAccess({ value: "public" })).expectExact(
				WriteBoardShare.make({
					dashboardId: "dash_platform",
					write: { _tag: "SetBoardMode", access: "public" },
				}),
			)
			s.resolve(WriteBoardShare, ViewMessage.CompletedShareWrite({ error: null }))
			s.keepPending("shares")
		}),
	))

describe("a write failing behind an open dialog", () => {
	it("the variables dialog's Save still writes", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(ViewMessage.PickedMoreAction({ value: "variables" }))
				assert.strictEqual(s.model.isVariablesOpen, true)
				s.send(failedWrite)
				s.send(ViewMessage.SavedVariables({ variables: DOCUMENT.variables ?? [] }))
				s.expectExact(SaveBoardVariables)
				s.resolve(
					SaveBoardVariables,
					ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }),
				)
				assert.strictEqual(s.model.persistenceError, null)
			}),
		))

	it("Retry on the banner brings editing back without writing anything", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(failedWrite)
				assert.strictEqual(s.model.persistenceError, "Conflict")
				s.send(ViewMessage.PickedMoreAction({ value: "add-group" })).expectNone()
				s.send(ViewMessage.ClickedRetryPersistence()).expectNone()
				assert.strictEqual(s.model.persistenceError, null)
				s.send(ViewMessage.PickedMoreAction({ value: "add-group" })).expectExact(EditBoardSections)
				s.resolve(EditBoardSections, ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }))
			}),
		))
})

describe("the import report notice", () => {
	it("starts collapsed and toggles its list without writing", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened(IMPORTED, {})
				assert.strictEqual(s.model.isImportReportOpen, false)
				s.send(ViewMessage.ToggledImportReport()).expectNone()
				assert.strictEqual(s.model.isImportReportOpen, true)
				s.send(ViewMessage.ToggledImportReport()).expectNone()
				assert.strictEqual(s.model.isImportReportOpen, false)
			}),
		))
})
