// Floats while a settings tab has unsaved edits; Mod+S presses its Save (the shell's `globalShortcuts`).
// TODO(settings): confirm before navigating away (and the browser's beforeunload prompt) needs a
// root-level navigation blocker.

/** Marks the button Mod+S presses: the one save bar on the page. */
export const SAVE_SHORTCUT_ATTRIBUTE = "shortcut-save"

export type SaveBarOptions<M> = Readonly<{
	isDirty: boolean
	isPending?: boolean
	/** How many edits are unsaved, when the page counts them ("2 unsaved changes"). */
	changeCount?: number
	context?: string
	onDiscard: M
	onSave: M
	saveLabel?: string
	isSaveDisabled?: boolean
	/** Set false when rendered inline (such as a gallery) instead of pinned to a scroll area. */
	isSticky?: boolean | undefined
	className?: string
}>
