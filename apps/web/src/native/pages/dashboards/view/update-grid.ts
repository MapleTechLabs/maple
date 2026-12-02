// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Grid steps: pointer and keyboard moves, and the layout write a drop sends. */
import { Result } from "effect"
import { behindToastContent } from "../../../../page/dashboards/kit/store"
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
	receiveLayoutWrite,
	release,
	retryLayoutWrite,
	settleLayoutWrite,
} from "./gestures"
import { UpdateBoardLayouts } from "./writes-more"

type Impl = Parameters<typeof ViewDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
type $ = Parameters<Update["ReadClock"]>[0]

const frameOf = ($: $): GridFrame => ({
	document: documentOf($.model, $.queries),
	gridWidth: $.model.gridWidth,
	isEditing: writeGateOf($.props, $.model, $.queries).isEditing,
})

/** The step's state, and its write when it sends one. */
const apply = ($: $, step: GridStep, patch: Readonly<{ persistenceError?: null }> = {}) => {
	const next = $.evolve({ ...step.state, ...patch })
	return step.write === null
		? next
		: next.run(
				UpdateBoardLayouts.make({
					orgId: $.props.context.orgId,
					dashboardId: $.props.dashboardId,
					generation: step.write.generation,
					layouts: step.write.changes,
				}),
			)
}

const stateOf = ($: $): GridState => $.model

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
	ChangedBoard: ($: $) =>
		apply(
			$,
			cancelStaleMoves(
				{ ...stateOf($), layoutWrite: receiveLayoutWrite($.model.layoutWrite) },
				frameOf($),
			),
		),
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
					: $.evolve({ ...settled, persistenceError: null }),
		})
	},
	/** The persistence banner's Try again: editing comes back, and a failed drop is sent again. */
	ClickedRetryPersistence: ($: $) => apply($, retryLayoutWrite(stateOf($)), { persistenceError: null }),
	/** Back online: the same as Try again. */
	CameBackOnline: ($: $) => apply($, retryLayoutWrite(stateOf($)), { persistenceError: null }),
	LeftEditMode: ($: $) => apply($, cancelStaleMoves(stateOf($), frameOf($))),
}
