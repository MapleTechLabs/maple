import { cn } from "@maple/ui/lib/utils"

// Framework-free state, ids and helpers the Effect UI kit reads.

/** The swatch's classes, for a kit port drawing the same element. */
export const swatchClass = (
	options: {
		readonly dashed?: boolean | undefined
		readonly round?: boolean | undefined
		readonly className?: string | undefined
	} = {},
): string =>
	cn(
		"size-2 shrink-0",
		options.round === true ? "rounded-full" : "rounded-xs",
		options.dashed === true && "border border-dashed",
		options.className,
	)
