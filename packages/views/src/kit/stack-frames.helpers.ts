import { cn } from "@maple/ui/lib/utils"
import type { StackFrame } from "@maple/domain/errors/js-stack"
import { Number as Num, Array as Arr, Option } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

// A symbolicated stack trace as a frame list: library runs fold, in-app frames open on their code.

/** One row of the list: an app frame, or a run of two or more library frames folded into one. */
export type StackFrameRow =
	| Readonly<{ _tag: "Frame"; key: string; frame: StackFrame }>
	| Readonly<{ _tag: "Library"; key: string; frames: ReadonlyArray<StackFrame> }>

type Run = Readonly<{ start: number; inApp: boolean; frames: ReadonlyArray<StackFrame> }>

/** The frames as rows, top of stack first: consecutive library frames fold into one row. */
export const stackFrameRows = (frames: ReadonlyArray<StackFrame>): ReadonlyArray<StackFrameRow> => {
	const none: ReadonlyArray<Run> = []
	const runs = Arr.reduce(frames, none, (acc, frame, index) =>
		Option.match(Arr.last(acc), {
			onSome: (run) =>
				run.inApp === frame.in_app
					? [...Arr.dropRight(acc, 1), { ...run, frames: [...run.frames, frame] }]
					: [...acc, { start: index, inApp: frame.in_app, frames: [frame] }],
			onNone: () => [{ start: index, inApp: frame.in_app, frames: [frame] }],
		}),
	)
	return Arr.flatMap(runs, (run): ReadonlyArray<StackFrameRow> =>
		!run.inApp && run.frames.length > 1
			? [{ _tag: "Library", key: `lib-${run.start}`, frames: run.frames }]
			: Arr.map(run.frames, (frame, offset) => ({
					_tag: "Frame",
					key: `frame-${Num.sum(run.start, offset)}`,
					frame,
				})),
	)
}

/** The row open on load: the top in-app frame, when it carries code context. */
const defaultOpenFrameKey = (frames: ReadonlyArray<StackFrame>): string | null =>
	Option.match(
		Arr.findFirstIndex(frames, (frame) => frame.in_app),
		{
			onNone: () => null,
			onSome: (index) => (frames[index]?.context === null ? null : `frame-${index}`),
		},
	)

/** Whether a row is open: its default, flipped when its key is in `toggled`. */
export const isStackRowOpen = (
	frames: ReadonlyArray<StackFrame>,
	toggled: ReadonlyArray<string>,
	key: string,
): boolean => (defaultOpenFrameKey(frames) === key) !== toggled.includes(key)

export const STACK_ROW_CLASS = "w-full min-w-0 px-4 py-1.5 text-left"
export const STACK_TOGGLE_CLASS = cn(
	STACK_ROW_CLASS,
	"cursor-pointer outline-none hover:bg-surface-sunken active:bg-surface-sunken focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
)

export const framePosition = (frame: StackFrame): string =>
	frame.line === null ? "" : frame.column === null ? `:${frame.line}` : `:${frame.line}:${frame.column}`
