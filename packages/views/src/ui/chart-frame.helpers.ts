import { cn } from "@maple/ui/lib/utils"

// The framework-free part of `./chart-frame`: what Effect UI code takes from it.

const FRAMES = {
	fill: "h-full w-full aspect-auto",
	plot: "relative h-full w-full select-none",
	centered: "relative grid h-full w-full place-items-center",
} as const

/** The classes of a chart's box: `fill` is the className a host gives a chart to fill its tile instead of
 * keeping an aspect ratio, `plot` a chart's own root, `centered` its message box. */
export const chartFrameClass = (frame: keyof typeof FRAMES, className?: string): string =>
	cn(FRAMES[frame], className)
