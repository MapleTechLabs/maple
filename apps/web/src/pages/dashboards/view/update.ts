/** The dashboard view's update: reads are queries, the URL owns the viewer controls, writes are Commands. */
import { Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Navigate, ReconnectOrgCollections } from "../../../app-requests"
import { AppRoute, hrefOf } from "../../../route"
import {
	boardOf,
	documentOf,
	shownDocumentOf,
	type TileSlot,
	type ViewDef,
	type ViewModel,
	writeGateOf,
} from "./def"
import { cancelStaleMoves } from "./gestures"
import { CompleteViewReloadSpin, ReadViewClock, ReloadViewPage } from "./messages"
import { planContextOf, slotOf, tilePlanOf, timeRangeOf } from "./plan"
import { gridUpdate } from "./update-grid"
import { historyUpdate } from "./update-history"
import { sectionUpdate } from "./update-sections"
import { shareUpdate } from "./update-share"
import { variableUpdate } from "./update-variables"
import { openVariables, pickerUpdate, writeUpdate } from "./update-writes"

type Impl = Parameters<typeof ViewDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
export type $ = Parameters<Update["ReadClock"]>[0]

const withSlot = (model: ViewModel, widgetId: string, patch: Partial<TileSlot>): ViewModel["tiles"] => ({
	...model.tiles,
	[widgetId]: { ...slotOf(model, widgetId), ...patch },
})

/** A tile that left the viewport keeps the plan it shows; a Reload or tick passes it by. */
const hide = ($: $, widgetId: string) => {
	const slot = slotOf($.model, widgetId)
	const document = shownDocumentOf($.model, $.queries)
	const widget =
		document === null
			? undefined
			: Option.getOrUndefined(Arr.findFirst(document.widgets, (candidate) => candidate.id === widgetId))
	if (!slot.isRevealed || slot.held !== undefined || document === null || widget === undefined)
		return $.model
	const isEditing = writeGateOf($.props, $.model, $.queries).isEditing
	const ctx = planContextOf(
		$.props,
		$.model,
		document,
		timeRangeOf($.props, document, isEditing),
		$.model.variableOptions,
	)
	return $.evolve({ tiles: withSlot($.model, widgetId, { held: tilePlanOf(ctx, $.model, slot, widget) }) })
}

/** A new clock and the Reload spinner; a Reload also unsnaps the window, a tick keeps it snapped. */
const reload = ($: $, clockRead: "AutoRefresh" | "Reload") => {
	const refreshVersion = Num.increment($.model.refreshVersion)
	// A tick reads only windows that moved; an explicit Reload reads every tile again.
	const reloadGeneration = Num.sum($.model.reloadGeneration, clockRead === "Reload" ? 1 : 0)
	return $.evolve({ refreshVersion, reloadGeneration, clockRead, isReloading: true }).run(
		ReadViewClock.make({}),
		CompleteViewReloadSpin.make({ version: refreshVersion }),
	)
}

export const update: Impl["update"] = {
	// The board read on entry stands in. If that read brought no board, the fallback is a new one: the
	// API may be back since. An edit session read none on entry.
	TimedOutLiveBoard: ($) => {
		const isReadAgain =
			!$.model.isSnapshotRequested &&
			$.props.search.mode !== "edit" &&
			!AsyncResult.isSuccess($.queries.snapshot)
		return $.evolve({
			isSnapshotRequested: true,
			snapshotAttempt: Num.sum($.model.snapshotAttempt, isReadAgain ? 1 : 0),
		}).run(ReconnectOrgCollections.make({}))
	},
	// A shown snapshot stays up while the collections reconnect (the live board takes over when it
	// answers); otherwise a fresh bounded wait on the live board.
	ClickedRetrySync: ($) => {
		const board = boardOf($.model, $.queries)
		return board._tag === "Ready" && board.isSnapshot
			? $.run(ReconnectOrgCollections.make({}))
			: $.evolve({
					syncAttempt: Num.increment($.model.syncAttempt),
					snapshotAttempt: Num.increment($.model.snapshotAttempt),
					isSnapshotRequested: false,
				}).run(ReconnectOrgCollections.make({}))
	},
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
	// A new width may change the tier: a move begun on the old one ends where it began.
	MeasuredGrid: ($, { width }) =>
		width === $.model.gridWidth
			? $.model
			: $.evolve({
					...cancelStaleMoves($.model, {
						document: documentOf($.model, $.queries),
						gridWidth: width,
						isEditing: writeGateOf($.props, $.model, $.queries).isEditing,
					}).state,
					gridWidth: width,
				}),
	MeasuredTile: ($, { widgetId, widthPx }) =>
		slotOf($.model, widgetId).widthPx === widthPx
			? $.model
			: $.evolve({ tiles: withSlot($.model, widgetId, { widthPx }) }),
	RevealedTile: ($, { widgetId }) => {
		const { held, ...slot } = slotOf($.model, widgetId)
		return slot.isRevealed && held === undefined
			? $.model
			: $.evolve({ tiles: { ...$.model.tiles, [widgetId]: { ...slot, isRevealed: true } } })
	},
	HidTile: ($, { widgetId }) => hide($, widgetId),
	ClickedNarrowRange: ($, { widgetId }) =>
		$.evolve({ tiles: withSlot($.model, widgetId, { isNarrowed: true }) }),
	ClickedReload: ($) => reload($, "Reload"),
	TickedAutoRefresh: ($) => reload($, "AutoRefresh"),
	CompletedReloadSpin: ($, { version }) =>
		version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
	ClickedReloadPage: ($) => $.run(ReloadViewPage.make({})),
	ClickedExemplar: ($, { traceId, spanId }) =>
		$.run(
			Navigate.make({
				url: hrefOf(AppRoute.Trace({ traceId, search: { spanId } })),
				isReplace: false,
			}),
		),
	...writeUpdate,
	...variableUpdate,
	...sectionUpdate,
	...shareUpdate,
	...pickerUpdate,
	...historyUpdate,
	ClickedManageVariables: ($) => openVariables($),
	...gridUpdate,
}
