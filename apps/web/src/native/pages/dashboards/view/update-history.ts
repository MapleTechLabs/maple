// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Version history steps: the panel reads the list per opening; a preview reads its snapshot. */
import { ShowToast } from "../../../app-requests"
import { previewedOf, type ViewDef, writeGateOf } from "./def"
import { RestoreBoardVersion } from "./share-writes"

type Impl = Parameters<typeof ViewDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
type $ = Parameters<Update["ReadClock"]>[0]

const closedPreview = { previewedVersionId: null, previewSectionView: {} } as const

/** The panel opens and reads the version list under a new generation. */
export const openHistory = ($: $) =>
	$.model.isHistoryOpen
		? $.model
		: $.evolve({ isHistoryOpen: true, versionsGeneration: $.model.versionsGeneration + 1 })

export const historyUpdate = {
	ClickedCloseHistory: ($: $) => $.evolve({ ...closedPreview, isHistoryOpen: false }),
	ClickedVersion: ($: $, { versionId }: { readonly versionId: string }) =>
		$.model.previewedVersionId === versionId
			? $.model
			: $.evolve({ previewedVersionId: versionId, previewSectionView: {} }),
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
					ShowToast.make({ type: "error", title: "Restore failed", description: error }),
				)
			: $.evolve({
					...closedPreview,
					isRestoring: false,
					isRestoreOpen: false,
					versionsGeneration: $.model.versionsGeneration + 1,
				}).run(
					ShowToast.make({
						type: "success",
						title: `Restored from v${versionNumber}`,
						description: "",
					}),
				),
}
