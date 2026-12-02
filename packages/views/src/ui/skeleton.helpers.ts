import { cn } from "@maple/ui/lib/utils"

// The framework-free part of `./skeleton`: what Effect UI code takes from it.

export const SKELETON_BLOCK_HEIGHTS = {
	"16": "h-16",
	"24": "h-24",
	"32": "h-32",
	"40": "h-40",
	"44": "h-44",
	"48": "h-48",
} as const

export const SKELETON_METER_WIDTHS = { full: "w-full", half: "w-1/2" } as const

/** The classes of a meter track's ghost, for a bar the kit doesn't render. */
export const skeletonMeterClass = (width: keyof typeof SKELETON_METER_WIDTHS = "full"): string =>
	cn("h-1.5 rounded-full", SKELETON_METER_WIDTHS[width])

/** The classes of a switch's ghost, for a bar the kit doesn't render. */
export const skeletonSwitchClass = (): string => "h-5 w-9 rounded-full"

export const SKELETON_LINE_WIDTHS = {
	"20": "w-20",
	"24": "w-24",
	"28": "w-28",
	"32": "w-32",
	"40": "w-40",
	"44": "w-44",
	"48": "w-48",
} as const
