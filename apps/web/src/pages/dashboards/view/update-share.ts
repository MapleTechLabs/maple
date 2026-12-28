/** Share steps: writes never stack, one runs at a time, and each success reads the list again. */
import { Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	type Access,
	boardShareOf,
	chartShareOf,
	EXPIRY_PRESETS,
	isShareExpired,
	type ShareRow,
	type ShareWrite,
} from "./lib/share"
import type { ViewDef, ViewModel } from "./def"
import { ReadShareOrigin, WriteBoardShare } from "./share-writes"

type Impl = Parameters<typeof ViewDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
type $ = Parameters<Update["ReadClock"]>[0]

const sharesOf = ($: $): ReadonlyArray<ShareRow> =>
	AsyncResult.isSuccess($.queries.shares) ? $.queries.shares.value : []

const write = ($: $, shareWrite: ShareWrite, patch: Partial<ViewModel> = {}) =>
	$.model.isShareBusy
		? $.model
		: $.evolve({ ...patch, isShareBusy: true, shareError: null }).run(
				WriteBoardShare.make({ dashboardId: $.props.dashboardId, write: shareWrite }),
			)

const isAccess = (value: string): value is Access => value === "off" || value === "org" || value === "public"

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
	const mint =
		AsyncResult.isSuccess(shares) &&
		boardShareOf(shares.value)?.mode === "public" &&
		!isShareExpired(boardShareOf(shares.value), $.model.nowMs) &&
		chartShareOf(shares.value, widgetId) === undefined
	return mint && !$.model.isShareBusy
		? $.evolve({ ...patch, isShareBusy: true }).run(
				ReadShareOrigin.make({}),
				WriteBoardShare.make({
					dashboardId: $.props.dashboardId,
					write: { _tag: "MintChart", widgetId },
				}),
			)
		: $.evolve(patch).run(ReadShareOrigin.make({}))
}

export const shareUpdate = {
	ReadShareOrigin: ($: $, { origin }: { readonly origin: string }) => $.evolve({ shareOrigin: origin }),
	ClosedShareDialog: ($: $) => $.evolve({ isShareOpen: false }),
	/** The list answered: a pick it now agrees with is no longer pending. */
	ChangedShares: ($: $) => {
		const server: Access = boardShareOf(sharesOf($))?.mode ?? "off"
		return $.model.pendingAccess === server ? $.evolve({ pendingAccess: null }) : $.model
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
	ClickedRetryShares: ($: $) => $.evolve({ sharesGeneration: Num.increment($.model.sharesGeneration) }),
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
		const reread = { sharesGeneration: Num.increment($.model.sharesGeneration) }
		return queued === null
			? $.evolve({ ...reread, isShareBusy: false })
			: $.evolve({ ...reread, queuedChart: null }).run(
					WriteBoardShare.make({
						dashboardId: $.props.dashboardId,
						write: { _tag: "MintChart", widgetId: queued },
					}),
				)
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
