// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The dashboards list on fixture data, for its tests and lab entries: no sync, no API, no writes. */
import type * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer, Stream } from "effect"
import {
	appRequestsLayer,
	CloseRailSheet,
	Navigate,
	ReconnectOrgCollections,
	ShowToast,
} from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { DashboardsSnapshot, LiveDashboardRows } from "../../../queries/dashboards"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ENGINEER, IMPORT_REPORT, LIST_DASHBOARDS, LIST_NOW, type ListCase } from "../list-states"
import { queryOf } from "./data"
import type { ListModel } from "./def"
import { seededListPage } from "./ListPage"
import { OpenImportPicker, SaveListPreferences } from "./messages"
import {
	CreateDashboard,
	DeleteListedDashboard,
	DuplicateDashboard,
	ExportDashboard,
	ImportDashboard,
	SaveDashboardTags,
} from "./writes"

const fixtureData = (c: ListCase) =>
	Layer.mergeAll(
		LiveDashboardRows.toLayer(() =>
			c.live === undefined ? Stream.never : Stream.make({ _tag: "Rows" as const, rows: c.live }),
		),
		DashboardsSnapshot.toLayer(() =>
			c.fallback === undefined
				? Effect.never
				: c.fallback === "failed"
					? Effect.fail(toLoadFailure(new Error("down")))
					: Effect.succeed(c.fallback.ok),
		),
		ReadSessionGrants.toLayer(() =>
			Effect.succeed<ReadonlyArray<Policy.Permission>>(c.grants ?? ENGINEER),
		),
		SaveListPreferences.toLayer(() => Effect.void),
		OpenImportPicker.toLayer(() => Effect.void),
		CreateDashboard.toLayer(() => Effect.never),
		DuplicateDashboard.toLayer(() => Effect.never),
		ExportDashboard.toLayer(() => Effect.never),
		ImportDashboard.toLayer(() => Effect.never),
		DeleteListedDashboard.toLayer(() => Effect.never),
		SaveDashboardTags.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const listFixtureLayer = (c: ListCase) =>
	Layer.mergeAll(
		fixtureData(c),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		ReconnectOrgCollections.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The list's props in `orgId` at UTC on a desktop viewport, with a session: controls follow the grants. */
export const listFixtureProps = (orgId: string, c: ListCase = {}) => ({
	search: c.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true }),
	media: DESKTOP_MEDIA,
})

const FIRST = LIST_DASHBOARDS[0] ?? null

/** A state's Model: the fixture clock and preferences, and its open dialog. */
export const seedOf = (c: ListCase): Partial<ListModel> => ({
	nowMs: LIST_NOW,
	locale: "en-US",
	favorites: c.favorites ?? [],
	isPrefsLoaded: true,
	searchDraft: queryOf(c.search ?? {}),
	isSnapshotRequested: c.fallback !== undefined,
	persistenceError: c.persistenceError ?? null,
	focusedId: c.focusedId ?? null,
	pendingDelete: c.deleting === undefined ? null : FIRST,
	isDeleteOpen: c.deleting !== undefined,
	isDeleting: c.deleting?.pending ?? false,
	importReport: c.importReport === true ? IMPORT_REPORT : null,
	isImportReportOpen: c.importReport === true,
	pendingTags: c.editingTags === true ? FIRST : null,
	isTagEditorOpen: c.editingTags === true,
})

/** The page seeded as `c`, with the real app requests, for the shell lab's island. */
export const listIslandFixturePage = (c: ListCase) =>
	seededListPage(seedOf(c)).pipe(Component.provide([fixtureData(c), ...appRequestsLayer]))
