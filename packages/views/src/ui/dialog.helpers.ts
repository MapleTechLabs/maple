import { Schema } from "effect"

// The framework-free part of `./dialog`: what Effect UI code takes from it.

/**
 * Base UI `Dialog` / `AlertDialog` as one Submodel: open state, the enter/exit transition, and a
 * Mount that portals the popup to `<body>`, marks the page outside it, locks scroll and traps
 * focus. `dialog-view.ts` renders Dialog, AlertDialog, Sheet and the command palette's dialog.
 */

export const Kind = Schema.Literals(["dialog", "alert-dialog", "sheet", "command-dialog"])
export type Kind = typeof Kind.Type

export const popupId = (id: string): string => `${id}-popup`
export const triggerId = (id: string): string => `${id}-trigger`
export const titleId = (id: string): string => `${id}-title`
export const descriptionId = (id: string): string => `${id}-description`

/** A popup opened from inside the dialog (a select, a menu): its portal is outside the popup but
 * pressing in it is not a press outside the dialog (Base UI's floating tree). */
export const nestedPopups = (portal: Element) =>
	`[data-base-ui-portal]:not([data-slot^="toast"])${portal.id === "" ? "" : `:not(#${CSS.escape(portal.id)})`}`
