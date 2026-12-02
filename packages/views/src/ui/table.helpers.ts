import { cn } from "@maple/ui/lib/utils"
import { tableRowLinkLiftStyles } from "./table.styles"

// The framework-free part of `./table`: what Effect UI code takes from it.

export type TableVariant = "default" | "card" | "bare"
export type TableSize = "default" | "sm" | "xs"

/** A `tableRow` whose whole row opens something: the pointer and the sunken hover, strong while selected. */
export const clickableRowClass = (isSelected = false): string =>
	cn("cursor-pointer hover:bg-surface-sunken active:bg-surface-sunken", isSelected && "bg-surface-strong")

/** Lift for a control inside a `rowLink` row: it stays clickable above the overlay. */
export const ROW_LINK_LIFT = tableRowLinkLiftStyles

export type SortDirection = "asc" | "desc"
