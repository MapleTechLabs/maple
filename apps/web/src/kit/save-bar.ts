// Floats while a settings tab has unsaved edits; Mod+S presses its Save (the shell's `globalShortcuts`).
// TODO(settings): the settings and account tabs still let an in-app link drop their edits; the role
// and status page editors ask (`confirmUnsavedEdits`), and a reload asks everywhere (`hasUnsavedEdits`).

/** Marks the button Mod+S presses: the one save bar on the page. */
export const SAVE_SHORTCUT_ATTRIBUTE = "shortcut-save"

/** A save bar is on screen: a reload or tab close would lose the tab's edits. */
export const hasUnsavedEdits = (): boolean =>
	document.querySelector(`[data-${SAVE_SHORTCUT_ATTRIBUTE}]`) !== null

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
