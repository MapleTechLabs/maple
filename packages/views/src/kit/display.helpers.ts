import { cn } from "@maple/ui/lib/utils"
import { badgeVariants } from "./badge.styles"
import type { VariantProps } from "@maple/ui/lib/variants"

// Framework-free state, ids and helpers the Effect UI kit reads.

export type BadgeBaseOptions = VariantProps<typeof badgeVariants> &
	Readonly<{
		className?: string | undefined
		/** Renders the badge as a link (a chip that opens what it names). */
		href?: string | undefined
	}>

/** The badge's classes, for a control that must look like a badge (a picker chip trigger). */
export const badgeClass = (
	options: VariantProps<typeof badgeVariants> & Readonly<{ className?: string | undefined }>,
): string =>
	cn(
		badgeVariants({
			caps: options.caps ?? false,
			className: options.className,
			mono: options.mono ?? false,
			pill: options.pill ?? false,
			size: options.size,
			variant: options.variant,
			textTone: options.textTone,
			textSize: options.textSize,
			softTone: options.softTone,
			weight: options.weight,
		}),
	)
