import { cn } from "@maple/ui/lib/utils"
import { badgeClass } from "@maple/views/kit/display.helpers"

const FIELD_CLASS = "min-w-0 gap-1 font-normal text-muted-foreground"

/**
 * The title row's label-and-value chip frame. A picker is bordered with hover and a caret; a
 * static chip is a borderless tint, so a scope you cannot switch never reads as a control.
 */
export const heroFieldChipClass = (isPicker: boolean): string =>
	cn(
		badgeClass({ variant: isPicker ? "meta" : "muted", size: "xs", mono: true }),
		FIELD_CLASS,
		isPicker && "cursor-pointer hover:text-foreground active:text-foreground",
	)

export type HeroFieldChipOptions = Readonly<{
	label: string
	value: string
	/** "1 account" reads value first; the default is label first ("account Acme"). */
	isValueFirst?: boolean
	isPicker?: boolean
}>
