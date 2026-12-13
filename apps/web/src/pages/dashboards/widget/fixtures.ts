// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The widget editor on fixture data, for its tests and lab entries: no API, no warehouse, no writes. */
import type * as Policy from "@maple/domain/policy"
import { DashboardId } from "@maple/domain/http"
import { Component } from "effect/ui"
import { Array as Arr, Effect, Layer, Option, Stream } from "effect"
import { appRequestsLayer, LeavePage, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	LiveWidgetBoard,
	ReadWidgetMetricKeys,
	ReadWidgetMetricUnits,
	ReadWidgetPreview,
	ReadWidgetSuggestions,
	ReadWidgetVariableOptions,
} from "../../../queries/dashboard-widget"
import { ListMetricOptions, ReadAutocompleteLookups } from "../../../queries/rule-editor"
import { ReadWhereKeyValues } from "../../../queries/where-values"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { EDITOR, EDITOR_BOARD, PREVIEW_RESPONSE, WIDGET_NOW, type WidgetCase } from "../widget-states"
import { seededFrom } from "./data"
import { ENTRY_MODEL, type WidgetEditorModel, type WidgetEditorProps } from "./def"
import { FetchPromqlDiscovery, GenerateEditorId, GenerateListQueryId, SaveDashboardWidget } from "./messages"
import { seededWidgetEditorPage } from "./WidgetEditorPage"

const PREVIEW_FAILURE = { title: null, message: "The warehouse timed out", kind: "runtime" } as const

/** The reads each case answers; what it leaves out never answers (still loading). */
const fixtureData = (c: WidgetCase) =>
	Layer.mergeAll(
		LiveWidgetBoard.toLayer(() => (c.isPending === true ? Stream.never : Stream.make(EDITOR_BOARD))),
		ReadWidgetPreview.toLayer(() =>
			c.preview === "answered"
				? Effect.succeed(PREVIEW_RESPONSE)
				: c.preview === "failed"
					? Effect.fail(PREVIEW_FAILURE)
					: Effect.never,
		),
		// The Foldkit baselines draw with the theme and chart library already read.
		ReadThemeColors.toLayer(() => Stream.make({})),
		LoadChartRuntime.toLayer(() => Effect.succeed({})),
		ReadSessionGrants.toLayer(() => Effect.succeed<ReadonlyArray<Policy.Permission>>(c.grants ?? EDITOR)),
		// The lookups never answer: the baselines draw before any arrived.
		ReadWidgetMetricKeys.toLayer(() => Effect.never),
		ReadWidgetMetricUnits.toLayer(() => Effect.never),
		ReadWidgetVariableOptions.toLayer(() => Effect.never),
		ReadWidgetSuggestions.toLayer(() => Effect.never),
		ListMetricOptions.toLayer(() => Effect.never),
		ReadAutocompleteLookups.toLayer(() => Effect.never),
		ReadWhereKeyValues.toLayer(() => Effect.never),
		SaveDashboardWidget.toLayer(() => Effect.never),
		GenerateListQueryId.toLayer(() => Effect.never),
		GenerateEditorId.toLayer(() => Effect.never),
		FetchPromqlDiscovery.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const widgetFixtureLayer = (c: WidgetCase) =>
	Layer.mergeAll(
		fixtureData(c),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		LeavePage.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The editor's props in `orgId` at UTC, with a session, on a desktop. */
export const widgetFixtureProps = (orgId: string, c: WidgetCase): WidgetEditorProps => ({
	dashboardId: DashboardId.make("dash_platform"),
	widgetId: c.widgetId,
	search: {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true }),
	media: DESKTOP_MEDIA,
})

/** A case's Model: seeded from the board (unless it never arrives), with its edits and dialogs. */
export const seedOf = (c: WidgetCase): WidgetEditorModel => {
	const widget = Option.getOrNull(Arr.findFirst(EDITOR_BOARD.widgets, (w) => w.id === c.widgetId))
	const seeded =
		c.isPending === true || widget === null ? ENTRY_MODEL : seededFrom(ENTRY_MODEL, EDITOR_BOARD, widget)
	const state =
		seeded.state === null || c.title === undefined ? seeded.state : { ...seeded.state, title: c.title }
	return {
		...seeded,
		state,
		nowMs: WIDGET_NOW,
		previewWidth: c.preview === undefined ? null : 800,
		isSaving: c.isSaving === true,
		isLeaveOpen: c.isLeaveOpen === true,
		pendingLeaveUrl: c.isLeaveOpen === true ? "/dashboards" : null,
	}
}

/** The page seeded as `c`, with the real app requests, for the shell lab's island. */
export const widgetIslandFixturePage = (c: WidgetCase) =>
	seededWidgetEditorPage(seedOf(c)).pipe(Component.provide([fixtureData(c), ...appRequestsLayer]))
