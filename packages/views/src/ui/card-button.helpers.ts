import { cn } from "@maple/ui/lib/utils"

// The framework-free part of `./card-button`: what Effect UI code takes from it.

// `CardButton`: a whole card as one click target (template tiles, source and destination pickers,
// metric cards). The card owns surface, border, hover, selection and focus; the caller's
// `className` owns layout (direction, gap, padding).

const BASE =
	"group rounded-md border bg-card text-left hover:border-border-strong active:border-border-strong hover:bg-surface-sunken active:bg-surface-sunken outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-64 disabled:hover:border-border disabled:active:border-border disabled:hover:bg-card disabled:active:bg-card"

const SELECTED =
	"border-primary-a4 bg-primary-a1 hover:border-primary-a4 active:border-primary-a4 hover:bg-primary-a2 active:bg-primary-a2"

export const cardButtonClass = (isSelected = false, className?: string): string =>
	cn(BASE, isSelected && SELECTED, className)
