// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The share page on fixture data, for the lab. */
import { Component } from "effect/ui"
import { Array as Arr, Effect, Layer, Option, Record as Rec, Schema, Stream } from "effect"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../app-requests"
import { Outbox } from "../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import { ResolveShareLink } from "../../queries/share"
import {
	GROUPED_WIDGETS,
	SECTIONS,
	SHARE_NOW,
	SHARE_STATES_BY_WIDGET,
	SHARE_WIDGETS,
	type ShareCase,
} from "../dashboards/share-states"
import { type ShareModel, SharedDashboard, type WidgetState } from "./def"
import { FetchBatch } from "./messages"
import { seededSharePage } from "./SharePage"

/** The board a case resolves to. */
export const sharedOf = (c: ShareCase): SharedDashboard => {
	const dashboard = {
		id: "dash_platform",
		name: "Platform overview",
		timeRange: { type: "relative", value: "6h" },
		widgets:
			c.scope === "widget" ? [SHARE_WIDGETS[1]] : c.grouped === true ? GROUPED_WIDGETS : SHARE_WIDGETS,
		sections: c.grouped === true ? SECTIONS : [],
	}
	return Schema.decodeSync(SharedDashboard)({
		mode: c.mode ?? "public",
		scope: c.scope ?? "dashboard",
		embeddable: c.embeddable === true,
		dashboard:
			c.refreshIntervalSeconds === undefined
				? dashboard
				: { ...dashboard, refreshIntervalSeconds: c.refreshIntervalSeconds },
	})
}

const stateOf = (c: ShareCase, id: string): WidgetState | undefined =>
	c.failedWidget === id
		? { _tag: "Error", message: "The warehouse timed out", kind: "runtime" }
		: Option.getOrUndefined(Rec.get<string, WidgetState>(SHARE_STATES_BY_WIDGET, id))

/** The reads each case answers; a pending token never resolves, and the theme and charts never load. */
const fixtureData = (c: ShareCase) =>
	Layer.mergeAll(
		ResolveShareLink.toLayer(() =>
			c.isPending === true
				? Effect.never
				: Effect.succeed(
						c.error === undefined
							? { _tag: "Ready" as const, share: sharedOf(c) }
							: { _tag: "Failed" as const, error: c.error },
					),
		),
		// Keep the theme and chart library loading.
		ReadThemeColors.toLayer(() => Stream.never),
		LoadChartRuntime.toLayer(() => Effect.never),
		FetchBatch.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const shareFixtureLayer = (c: ShareCase) =>
	Layer.mergeAll(
		fixtureData(c),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** A case's Model: the clock and frame read, the grid measured, the picked tab and the tiles answered. */
export const seedOf = (c: ShareCase): Partial<ShareModel> => {
	if (c.isPending === true) return {}
	const share = sharedOf(c)
	const states = Rec.fromEntries(
		Arr.flatMap(share.dashboard.widgets, (widget) => {
			const state = stateOf(c, widget.id)
			return state === undefined ? [] : [[widget.id, state] as const]
		}),
	)
	return {
		nowMs: SHARE_NOW,
		isFramed: c.isFramed === true,
		gridWidth: 1200,
		sectionView: c.sectionTab === undefined ? {} : { tab: c.sectionTab },
		states: c.answered === true ? states : {},
	}
}

/** The page seeded as `c`, with the real app requests, for the shell lab's island. */
export const shareIslandFixturePage = (c: ShareCase) =>
	seededSharePage(seedOf(c)).pipe(Component.provide([fixtureData(c), ...appRequestsLayer]))
