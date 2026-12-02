// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { PRESSABLE_BASE } from "../ui/pressable.helpers"
import { Icon } from "./Icon"

// `DragGrip` (Effect UI): the handle at the start of a reorderable row, as `../ui/drag-grip`.
// The page's pointer listener finds it by an attribute the caller chains on; ArrowUp and
// ArrowDown move the row a slot without a pointer.

export type DragGripOptions<M> = Readonly<{
	/** `aria-label`, "Reorder <name>". */
	label: string
	/** ArrowUp is -1, ArrowDown 1. */
	onMove: (offset: -1 | 1) => M
	className?: string | undefined
}>

/** The grip: a pressable button holding the dots glyph. */
export const DragGrip = <M>(h: Html.H<M>, options: DragGripOptions<M>) =>
	h.button
		.attrs({
			type: "button",
			class: cn(
				PRESSABLE_BASE,
				cn(
					"shrink-0 cursor-grab touch-none text-foreground-faint hover:text-muted-foreground active:text-muted-foreground active:cursor-grabbing aria-disabled:cursor-progress",
					options.className,
				),
			),
			"data-slot": "pressable",
			"aria-label": options.label,
		})
		.on(
			"keydown",
			({ key }) =>
				key === "ArrowUp" ? options.onMove(-1) : key === "ArrowDown" ? options.onMove(1) : undefined,
			{ preventDefault: true },
		)
		.children(Icon(h, "GripDotsIcon", { size: 14 }))
