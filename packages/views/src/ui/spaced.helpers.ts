import { cn } from "@maple/ui/lib/utils"

// The framework-free part of `./spaced`: what Effect UI code takes from it.

// `Spaced`: a block whose children stack with `space-y-*` margins (not a flex column), usually a
// row's text column that fills the free width and lets its lines truncate.

export type SpacedSpace = "0.5" | "1" | "2"

const SPACE = {
	"0.5": "space-y-0.5",
	"1": "space-y-1",
	"2": "space-y-2",
} as const satisfies Record<SpacedSpace, string>

export type SpacedBaseOptions = Readonly<{
	space: SpacedSpace
	/** `min-w-0 flex-1`: fills a flex row's free width and can shrink below its content. */
	fill?: boolean
	className?: string
}>

export const spacedClass = (options: SpacedBaseOptions): string =>
	cn((options.fill ?? false) && "min-w-0 flex-1", SPACE[options.space], options.className)
