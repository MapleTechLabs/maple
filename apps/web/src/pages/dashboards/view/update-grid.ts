/** Grid steps: pointer and keyboard moves, and the layout write a drop sends. */
import { Array as Arr, Result } from "effect"
import { behindToastContent } from "../model/kit/store"
import { ShowToast } from "../../../app-requests"
import { documentOf, type ViewDef, writeGateOf } from "./def"
import {
	cancelStaleMoves,
	endKeyboardMove,
	type GridFrame,
	type GridState,
	type GridStep,
	keyboardStep,
	move,
	press,
	receiveBoard,
	release,
	retryLayoutWrite,
	settleLayoutWrite,
} from "./gestures"
import { writeOfEdit } from "./unsaved-edit"
import { UpdateBoardLayouts } from "./writes-more"

type Impl = Parameters<typeof ViewDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
type $ = Parameters<Update["ReadClock"]>[0]

const frameOf = ($: $): GridFrame => ({
	document: documentOf($.model, $.queries),
	gridWidth: $.model.gridWidth,
	isEditing: writeGateOf($.props, $.model, $.queries).isEditing,
})

const targetOf = ($: $) => ({ orgId: $.props.context.orgId, dashboardId: $.props.dashboardId })

const layoutWritesOf = ($: $, { write }: GridStep) =>
	write === null
		? []
		: [
				UpdateBoardLayouts.make({
					...targetOf($),
					generation: write.generation,
					layouts: write.changes,
				}),
			]

/** The step's state, and its write when it sends one. */
const apply = ($: $, step: GridStep) => $.evolve(step.state).run(...layoutWritesOf($, step))

const stateOf = ($: $): GridState => $.model

const retry = ($: $) => {
	const step = retryLayoutWrite(stateOf($))
	const failed = Arr.filter($.model.unsavedEdits, (held) => held.isFailed)
	return $.evolve({
		...step.state,
		persistenceError: null,
		unsavedEdits: Arr.map($.model.unsavedEdits, (held) => ({ ...held, isFailed: false })),
	}).run(...layoutWritesOf($, step), ...Arr.map(failed, (held) => writeOfEdit(targetOf($), held)))
}

type Pressed = { readonly widgetId: string; readonly clientX: number; readonly clientY: number }

export const gridUpdate = {
	PressedGrip: ($: $, pressed: Pressed) => $.evolve(press(stateOf($), frameOf($), "drag", pressed)),
	PressedResizeHandle: ($: $, pressed: Pressed) =>
		$.evolve(press(stateOf($), frameOf($), "resize", pressed)),
	MovedPointer: (
		$: $,
		pointer: {
			readonly clientX: number
			readonly clientY: number
			readonly gridLeft: number
			readonly gridTop: number
		},
	) => $.evolve(move(stateOf($), frameOf($), pointer)),
	ReleasedPointer: ($: $) => apply($, release(stateOf($), frameOf($), true)),
	CancelledPointer: ($: $) => apply($, release(stateOf($), frameOf($), false)),
	PressedGripKey: (
		$: $,
		key: {
			readonly widgetId: string
			readonly label: string
			readonly key: string
			readonly isShift: boolean
		},
	) => apply($, keyboardStep(stateOf($), frameOf($), key)),
	/** Focus left a picked-up tile's grip for somewhere outside it: the tile drops where it is. */
	BlurredGrip: ($: $, { widgetId }: { readonly widgetId: string }) =>
		$.model.keyboardMove?.widgetId === widgetId
			? apply($, endKeyboardMove(stateOf($), frameOf($), true))
			: $.model,
	/** The board changed: a settled drop clears, and a move begun on another grid ends. */
	ChangedBoard: ($: $) => apply($, receiveBoard(stateOf($), frameOf($))),
	CompletedLayoutWrite: (
		$: $,
		{
			generation,
			result,
		}: { readonly generation: number; readonly result: Result.Result<"Synced" | "Behind", string> },
	) => {
		const settled = settleLayoutWrite(
			stateOf($),
			generation,
			Result.isSuccess(result),
			documentOf($.model, $.queries),
		)
		if (settled === null) return $.model
		return Result.match(result, {
			onFailure: (error) =>
				$.evolve({ ...settled, persistenceError: error, isPickerOpen: false, pickerTarget: null }),
			onSuccess: (sync) =>
				sync === "Behind"
					? $.evolve(settled).run(ShowToast.make(behindToastContent))
					: // A held edit that failed keeps its banner, and its Try again.
						$.evolve(
							$.model.unsavedEdits.length > 0
								? settled
								: { ...settled, persistenceError: null },
						),
		})
	},
	/** The persistence banner's Try again: editing comes back, and a failed drop or edit is sent again. */
	ClickedRetryPersistence: ($: $) => retry($),
	/** Back online: the same as Try again. */
	CameBackOnline: ($: $) => retry($),
	LeftEditMode: ($: $) => apply($, cancelStaleMoves(stateOf($), frameOf($))),
}
