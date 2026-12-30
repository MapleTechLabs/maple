/** Share steps: one write at a time, and the next waits for the list read after it. */
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command } from "effect/ui"
import {
	type Access,
	boardShareOf,
	chartShareOf,
	EXPIRY_PRESETS,
	isShareExpired,
	type ShareRow,
	type ShareWrite,
} from "./lib/share"
import { RefreshDashboardShares } from "../../../queries/dashboard-view"
import type { ViewDef, ViewModel } from "./def"
import { ReadShareOrigin, WriteBoardShare } from "./share-writes"

type Impl = Parameters<typeof ViewDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
type $ = Parameters<Update["ReadClock"]>[0]

const sharesOf = ($: $): ReadonlyArray<ShareRow> =>
	AsyncResult.isSuccess($.queries.shares) ? $.queries.shares.value : []

/** Busy lasts until the list is read again: a write derived from the old one could make the board public. */
const writeShare = ($: $, shareWrite: ShareWrite) =>
	WriteBoardShare.make({ dashboardId: $.props.dashboardId, write: shareWrite }).pipe(
		Command.afterRefetch("Infinity"),
	)

const write = ($: $, shareWrite: ShareWrite, patch: Partial<ViewModel> = {}) =>
	$.model.isShareBusy
		? $.model
		: $.evolve({ ...patch, isShareBusy: true, shareError: null }).run(writeShare($, shareWrite))

const isAccess = (value: string): value is Access => value === "off" || value === "org" || value === "public"

/** A chart of a public board that has no link of its own yet. */
const needsChartLink = ($: $, widgetId: string): boolean => {
	const board = boardShareOf(sharesOf($))
	return (
		board?.mode === "public" &&
		!isShareExpired(board, $.model.nowMs) &&
		chartShareOf(sharesOf($), widgetId) === undefined
	)
}

/** "Share…": the dialog over the board's share list. */
export const openShare = ($: $) =>
	$.evolve({ isShareOpen: true, pendingAccess: null, shareError: null }).run(ReadShareOrigin.make({}))

/**
 * A chart's "Embed chart": on a public board without a chart link, opening mints one. A list that
 * failed to read still opens the dialog, which shows the error.
 */
export const openEmbed = ($: $, widgetId: string) => {
	const shares = $.queries.shares
	if (!AsyncResult.isSuccess(shares) && !AsyncResult.isFailure(shares)) return $.model
	const patch: Partial<ViewModel> = {
		isEmbedOpen: true,
		embedWidgetId: widgetId,
		embedTab: "html",
		embedNowMs: $.model.nowMs ?? 0,
		shareError: null,
	}
	// A write is still settling: the list read after it decides.
	if ($.model.isShareBusy)
		return $.evolve({ ...patch, queuedChart: widgetId }).run(ReadShareOrigin.make({}))
	return needsChartLink($, widgetId)
		? $.evolve({ ...patch, isShareBusy: true }).run(
				ReadShareOrigin.make({}),
				writeShare($, { _tag: "MintChart", widgetId }),
			)
		: $.evolve(patch).run(ReadShareOrigin.make({}))
}

export const shareUpdate = {
	ReadShareOrigin: ($: $, { origin }: { readonly origin: string }) => $.evolve({ shareOrigin: origin }),
	ClosedShareDialog: ($: $) => $.evolve({ isShareOpen: false }),
	/** The list answered: a pick it now agrees with is no longer pending. */
	ChangedShares: ($: $) => {
		const server: Access = boardShareOf(sharesOf($))?.mode ?? "off"
		const patch: Partial<ViewModel> = $.model.pendingAccess === server ? { pendingAccess: null } : {}
		const queued = $.model.queuedChart
		if (queued === null || $.model.isShareBusy || !AsyncResult.isSuccess($.queries.shares))
			return $.evolve(patch)
		// The list after a write failed to read, and answers now: the chart link still waits for it.
		const isWanted = $.model.isEmbedOpen && $.model.embedWidgetId === queued && needsChartLink($, queued)
		return isWanted
			? $.evolve({ ...patch, queuedChart: null, isShareBusy: true }).run(
					writeShare($, { _tag: "MintChart", widgetId: queued }),
				)
			: $.evolve({ ...patch, queuedChart: null })
	},
	PickedShareAccess: ($: $, { value }: { readonly value: string }) =>
		!isAccess(value)
			? $.model
			: write($, { _tag: "SetBoardMode", access: value }, { pendingAccess: value }),
	/** A picked expiry preset rewrites the board link's expiry, keeping its mode. */
	PickedShareExpiry: ($: $, { value }: { readonly value: string }) => {
		const board = boardShareOf(sharesOf($))
		const preset = Option.getOrUndefined(
			Arr.findFirst(EXPIRY_PRESETS, (candidate) => candidate.value === value),
		)
		return board === undefined || preset === undefined
			? $.model
			: write($, { _tag: "SetBoardExpiry", mode: board.mode, days: preset.days })
	},
	ClickedRetryShares: ($: $) => $.run(RefreshDashboardShares.make({})),
	ClickedReplaceShare: ($: $) => $.evolve({ isReplaceOpen: true }),
	ClosedReplaceShare: ($: $) => $.evolve({ isReplaceOpen: false }),
	/** Replace: the chart's link when the embed dialog is open, else the board's. */
	ConfirmedReplaceShare: ($: $) => {
		const widgetId = $.model.isEmbedOpen ? $.model.embedWidgetId : null
		return write($, widgetId === null ? { _tag: "RotateBoard" } : { _tag: "RotateChart", widgetId }, {
			isReplaceOpen: false,
		})
	},
	CompletedShareWrite: ($: $, { error }: { readonly error: string | null }) => {
		const queued = $.model.queuedChart
		if (error !== null)
			return $.evolve({ isShareBusy: false, shareError: error, pendingAccess: null, queuedChart: null })
		if (queued !== null && !AsyncResult.isSuccess($.queries.shares))
			return $.evolve({ isShareBusy: false })
		return queued === null || !needsChartLink($, queued)
			? $.evolve({ isShareBusy: false, queuedChart: null })
			: $.evolve({ queuedChart: null }).run(writeShare($, { _tag: "MintChart", widgetId: queued }))
	},
	ClosedEmbedDialog: ($: $) => $.evolve({ isEmbedOpen: false }),
	PickedEmbedTab: ($: $, { value }: { readonly value: string }) =>
		value === "html" || value === "react" ? $.evolve({ embedTab: value }) : $.model,
	/** "Make dashboard public" from the embed dialog: the board's write, then the chart link. */
	ClickedMakePublic: ($: $) => {
		const widgetId = $.model.embedWidgetId
		if (widgetId === null) return $.model
		const queuedChart = chartShareOf(sharesOf($), widgetId) === undefined ? widgetId : null
		// The mode alone keeps the stored expiry, which would leave the embed as dead as before.
		return write(
			$,
			isShareExpired(boardShareOf(sharesOf($)), $.model.nowMs)
				? { _tag: "SetBoardExpiry", mode: "public", days: null }
				: { _tag: "SetBoardMode", access: "public" },
			{ queuedChart },
		)
	},
}
