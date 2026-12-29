/** Version history steps: the panel reads the list per opening; a preview reads its snapshot. */
import { ShowToast } from "../../../app-requests"
import { RefreshDashboardVersions } from "../../../queries/dashboard-view"
import { previewedOf, type ViewDef, writeGateOf } from "./def"
import { RestoreBoardVersion } from "./share-writes"

type Impl = Parameters<typeof ViewDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
type $ = Parameters<Update["ReadClock"]>[0]

const closedPreview = { previewedVersionId: null, previewSectionView: {} } as const

/** The panel opens on a new read of the version list; a preview has kept the last one. */
export const openHistory = ($: $) => {
	if ($.model.isHistoryOpen) return $.model
	const opened = $.evolve({ isHistoryOpen: true })
	return $.model.previewedVersionId === null ? opened : opened.run(RefreshDashboardVersions.make({}))
}

export const historyUpdate = {
	ClickedRetryVersions: ($: $) => $.run(RefreshDashboardVersions.make({})),
	ClickedCloseHistory: ($: $) => $.evolve({ ...closedPreview, isHistoryOpen: false }),
	ClosedHistorySheet: ($: $) => $.evolve({ isHistoryOpen: false }),
	ClickedVersion: ($: $, { versionId }: { readonly versionId: string }) => {
		// The sheet covers the board the version is previewed on.
		const isHistoryOpen = !$.props.media.isBelowLg
		return $.model.previewedVersionId === versionId
			? $.evolve({ isHistoryOpen })
			: $.evolve({ isHistoryOpen, previewedVersionId: versionId, previewSectionView: {} })
	},
	ClickedCancelPreview: ($: $) => $.evolve(closedPreview),
	ClickedRestoreVersion: ($: $) =>
		writeGateOf($.props, $.model, $.queries).isWriteBlocked ? $.model : $.evolve({ isRestoreOpen: true }),
	ClosedRestoreDialog: ($: $) => $.evolve({ isRestoreOpen: false }),
	// A restore is a write: off while the board is a snapshot or a write failed.
	ConfirmedRestore: ($: $) => {
		const previewed = previewedOf($.model, $.queries)
		return previewed === null ||
			$.model.isRestoring ||
			writeGateOf($.props, $.model, $.queries).isWriteBlocked
			? $.model
			: $.evolve({ isRestoring: true }).run(
					RestoreBoardVersion.make({
						dashboardId: $.props.dashboardId,
						versionId: previewed.id,
						versionNumber: previewed.versionNumber,
					}),
				)
	},
	// The restore cuts a version: the list reads again.
	CompletedRestore: (
		$: $,
		{ versionNumber, error }: { readonly versionNumber: number; readonly error: string | null },
	) =>
		error !== null
			? $.evolve({ isRestoring: false }).run(
					ShowToast.make({ type: "error", title: "Couldn't restore version", description: error }),
				)
			: $.evolve({
					...closedPreview,
					isRestoring: false,
					isRestoreOpen: false,
				}).run(
					ShowToast.make({
						type: "success",
						title: `Restored from v${versionNumber}`,
						description: "",
					}),
				),
}
