import { Schema } from "effect"
import { Align, Side } from "./overlay/position"

// The framework-free part of `./menu`: what Effect UI code takes from it.

/**
 * Base UI `Menu` (`@maple/ui/dropdown-menu`): the trigger toggles it; arrows move the highlight,
 * Enter or a click picks an item, a checkbox or radio item stays open, a submenu opens on
 * hover (100 ms) or ArrowRight and closes on ArrowLeft; Escape and a press outside close it.
 * `menu-view.ts` renders it from the `dropdown-menu.ts` parts.
 */

/** What the update needs to know about a highlightable entry: what it does, and its value. */
const ItemKind = Schema.Literals(["Item", "Submenu", "Checkbox", "Radio"])
type ItemKind = typeof ItemKind.Type

/** A disabled item stays reachable by arrows (Base UI's empty `disabledIndices`) but never runs. */
export const ItemRef = Schema.Struct({
	kind: ItemKind,
	value: Schema.String,
	isDisabled: Schema.optionalKey(Schema.Boolean),
})
export type ItemRef = typeof ItemRef.Type

export const Submenu = Schema.Struct({
	/** The root index of its trigger. */
	index: Schema.Number,
	value: Schema.String,
	side: Side,
	align: Align,
	highlighted: Schema.NullOr(Schema.Number),
})
export type Submenu = typeof Submenu.Type

export const itemId = (id: string, index: number): string => `${id}-item-${index}`
export const subItemId = (id: string, index: number): string => `${id}-sub-item-${index}`
export const subPopupId = (id: string): string => `${id}-sub-popup`
export const subPortalId = (id: string): string => `${id}-sub-portal`
export const itemTooltipId = (id: string): string => `${id}-item-tooltip`
export const itemTooltipTriggerId = (id: string, index: number): string => `${id}-item-${index}-tooltip`
