// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The dashboard view on fixture data, for its tests and lab entries: no sync, no API, no writes. */
import type { DashboardDocument } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "effect/ui"
import { Array as Arr, Effect, Layer, Option, Record as Rec, Stream } from "effect"
import {
	appRequestsLayer,
	CloseRailSheet,
	Navigate,
	ReconnectOrgCollections,
	ShowToast,
} from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	DashboardBoardSnapshot,
	LiveDashboardBoard,
	LiveOrgDashboardTags,
	type LiveBoard,
	ReadDashboardShares,
	ReadDashboardVersions,
	ReadDashboardVersionSnapshot,
	ReadVariableOptions,
} from "../../../queries/dashboard-view"
import { ReadTemplateTile } from "../../../queries/dashboard-templates"
import { ReadTileDeploys, ReadTileExemplars } from "../../../queries/dashboard-overlays"
import { GetCommitDetail } from "../../../kit/CommitCard"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { EDITOR, RESPONSES, VIEW_NOW, type ViewCase } from "../view-states"
import type { ViewModel, ViewProps } from "./def"
import { ReloadViewPage } from "./messages"
import { ReadShareOrigin, RestoreBoardVersion, WriteBoardShare } from "./share-writes"
import { seededViewPage } from "./ViewPage"
import {
	AddBoardWidget,
	AutoLayoutBoard,
	CloneBoardWidget,
	DismissBoardImportReport,
	RemoveBoardWidget,
	RenameBoard,
	SaveBoardRefreshInterval,
	SaveBoardTags,
	SaveBoardTimeRange,
	SaveBoardVariables,
} from "./writes"
import { EditBoardSections, ExportBoard, UpdateBoardLayouts } from "./writes-more"

export const VIEW_DASHBOARD_ID = "dash_platform"

/** What the live board says: nothing yet, no row, nothing in time (a snapshot is read), or the board. */
const liveOf = (c: ViewCase): Stream.Stream<LiveBoard> =>
	c.snapshot !== undefined
		? Stream.make({ _tag: "Unavailable" })
		: c.document === undefined
			? Stream.never
			: c.document === null
				? Stream.make({ _tag: "Missing" })
				: Stream.make({ _tag: "Document", document: c.document })

const endpointOf = (widget: DashboardDocument["widgets"][number]): string | null => {
	const source = widget.dataSource
	return typeof source === "object" &&
		source !== null &&
		"endpoint" in source &&
		typeof source.endpoint === "string"
		? source.endpoint
		: null
}

/** Each endpoint's answer, as the baselines answered it: tiles sharing a request take the last one. */
const answersOf = (c: ViewCase): Readonly<Record<string, Readonly<{ widgetId: string }>>> =>
	Rec.fromEntries(
		Arr.flatMap(c.document?.widgets ?? [], (widget) => {
			const endpoint = endpointOf(widget)
			return endpoint === null ? [] : [[endpoint, { widgetId: widget.id }] as const]
		}),
	)

const tileLayer = (c: ViewCase) => {
	const answers = answersOf(c)
	return ReadTemplateTile.toLayer(({ endpoint }) => {
		if (c.answered !== true) return Effect.never
		const answer = answers[endpoint]
		if (answer === undefined) return Effect.succeed({ data: [] })
		return answer.widgetId === c.failedWidget
			? Effect.fail({ title: null, message: "The warehouse timed out", kind: "runtime" as const })
			: Effect.succeed(
					Option.getOrElse(Rec.get<string, unknown>(RESPONSES, answer.widgetId), () => ({
						data: [],
					})),
				)
	})
}

/** A lab's own answers in place of the baselines' (the Google Cloud board's series and options). */
export type FixtureReads = Readonly<{
	tiles?: Layer.Layer<ReadTemplateTile>
	/** What the tiles draw over their plots; no deploys, no exemplars and unanswered commits by default. */
	deploys?: Layer.Layer<ReadTileDeploys>
	exemplars?: Layer.Layer<ReadTileExemplars>
	commits?: Layer.Layer<GetCommitDetail>
	variableOptions?: Layer.Layer<ReadVariableOptions>
	/** The live board, in place of the case's one answer (a bench whose drops move the board). */
	live?: Layer.Layer<LiveDashboardBoard>
	/** Where a drop's layout write lands; nowhere by default. */
	layoutWrites?: Layer.Layer<UpdateBoardLayouts>
	/** The real chart runtime and theme colours, so a lab's charts draw (the baselines keep them loading). */
	isChartReady?: boolean
}>

const fixtureData = (c: ViewCase, reads: FixtureReads = {}) =>
	Layer.mergeAll(
		reads.live ?? LiveDashboardBoard.toLayer(() => liveOf(c)),
		DashboardBoardSnapshot.toLayer(() =>
			c.snapshot === "shown" && c.document != null
				? Effect.succeed(c.document)
				: c.snapshot === "failed"
					? Effect.fail(toLoadFailure(new TypeError("Failed to fetch")))
					: Effect.never,
		),
		ReadSessionGrants.toLayer(() => Effect.succeed<ReadonlyArray<Policy.Permission>>(c.grants ?? EDITOR)),
		// An answered board has read its share links too: widget menus gain "Embed chart".
		ReadDashboardShares.toLayer(() => (c.answered === true ? Effect.succeed([]) : Effect.never)),
		LiveOrgDashboardTags.toLayer(() => Stream.make([])),
		reads.isChartReady === true ? ReadThemeColors.layer : ReadThemeColors.toLayer(() => Stream.never),
		reads.isChartReady === true ? LoadChartRuntime.layer : LoadChartRuntime.toLayer(() => Effect.never),
		reads.tiles ?? tileLayer(c),
		reads.deploys ?? ReadTileDeploys.toLayer(() => Effect.succeed([])),
		reads.exemplars ?? ReadTileExemplars.toLayer(() => Effect.succeed([])),
		reads.commits ?? GetCommitDetail.toLayer(() => Effect.never),
		reads.variableOptions ?? ReadVariableOptions.toLayer(() => Effect.never),
		SaveBoardTimeRange.toLayer(() => Effect.never),
		SaveBoardRefreshInterval.toLayer(() => Effect.never),
		RenameBoard.toLayer(() => Effect.never),
		SaveBoardTags.toLayer(() => Effect.never),
		SaveBoardVariables.toLayer(() => Effect.never),
		RemoveBoardWidget.toLayer(() => Effect.never),
		AutoLayoutBoard.toLayer(() => Effect.never),
		DismissBoardImportReport.toLayer(() => Effect.never),
		CloneBoardWidget.toLayer(() => Effect.never),
		AddBoardWidget.toLayer(() => Effect.never),
		EditBoardSections.toLayer(() => Effect.never),
		reads.layoutWrites ?? UpdateBoardLayouts.toLayer(() => Effect.never),
		ExportBoard.toLayer(() => Effect.never),
		ReloadViewPage.toLayer(() => Effect.void),
		ReadShareOrigin.toLayer(() => Effect.never),
		WriteBoardShare.toLayer(() => Effect.never),
		RestoreBoardVersion.toLayer(() => Effect.never),
		ReadDashboardVersions.toLayer(() => Effect.never),
		ReadDashboardVersionSnapshot.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const viewFixtureLayer = (c: ViewCase) =>
	Layer.mergeAll(
		fixtureData(c),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		ReconnectOrgCollections.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The view's props in `orgId` at UTC on a desktop viewport, with a session: controls follow the grants. */
export const viewFixtureProps = (orgId: string, c: ViewCase = {}): ViewProps => ({
	dashboardId: VIEW_DASHBOARD_ID,
	search: c.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true }),
	media: DESKTOP_MEDIA,
})

/** A state's Model: the fixture clock, a 1200 px canvas with every tile revealed, its open menu. */
export const seedOf = (c: ViewCase): Partial<ViewModel> => ({
	nowMs: VIEW_NOW,
	gridWidth: 1200,
	tiles: Rec.fromEntries(
		Arr.map(
			c.document?.widgets ?? [],
			(widget) => [widget.id, { isRevealed: true, widthPx: 600 }] as const,
		),
	),
	isSnapshotRequested: c.snapshot !== undefined,
	persistenceError: c.persistenceError ?? null,
	titleDraft: c.titleDraft ?? null,
	isImportReportOpen: c.isImportReportOpen === true,
	initialWidgetMenu: c.widgetMenu ?? null,
	isMoreMenuInitiallyOpen: c.isMoreMenuOpen === true,
	isTagEditorOpen: c.isTagEditorOpen === true,
	isShareOpen: c.isShareOpen === true,
	isPickerOpen: c.isPickerOpen === true,
	shareOrigin: c.isShareOpen === true ? "https://app.maple.dev" : "",
})

/** The page seeded as `c`, with the real app requests, for the shell lab's island. */
export const viewIslandFixturePage = (c: ViewCase, reads: FixtureReads = {}) =>
	seededViewPage(seedOf(c)).pipe(Component.provide([fixtureData(c, reads), ...appRequestsLayer]))
