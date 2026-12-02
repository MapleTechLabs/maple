// The framework-free part of `./setting-row`: what Effect UI code takes from it.

// A settings row: label, description and a control. It is a Base UI `Field`: its label points at the control's input, and the field
// state (`data-filled`, `data-disabled`) is mirrored onto the root, label and description. Ids are
// the caller's (the control uses them too).

export interface SettingRowIds {
	/** The control's form input, the label's `for`. */
	readonly control: string
	readonly label: string
	readonly description: string
}
