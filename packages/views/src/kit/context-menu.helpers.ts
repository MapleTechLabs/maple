import { Schema } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

/**
 * Base UI `ContextMenu` (`@maple/ui/context-menu`): a right-click on the trigger opens a menu at
 * the pointer (fixed, side right, align start, offset 4); arrows move the highlight, Enter or a
 * click picks an item, Escape and a press outside close it. `context-menu-view.ts` renders it.
 */

export const Point = Schema.Struct({ x: Schema.Number, y: Schema.Number })
export type Point = typeof Point.Type

export const itemId = (id: string, index: number): string => `${id}-item-${index}`
export const subItemId = (id: string, index: number): string => `${id}-sub-item-${index}`
export const subPopupId = (id: string): string => `${id}-sub-popup`
