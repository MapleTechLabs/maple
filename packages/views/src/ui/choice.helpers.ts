// The framework-free part of `./choice`: what Effect UI code takes from it.

// Shared by checkbox, radio, switch, select and combobox: the parts Base UI renders the same way.

/** Base UI's `visuallyHidden` inline style on the native input it keeps beside a custom control. */
export const VISUALLY_HIDDEN_STYLE = {
	"clip-path": "inset(50%)",
	overflow: "hidden",
	"white-space": "nowrap",
	border: "0px",
	padding: "0px",
	width: "1px",
	height: "1px",
	margin: "-1px",
	position: "fixed",
	top: "0px",
	left: "0px",
} satisfies Record<string, string>

/** The id Base UI gives a wrapping `<Label>` (`<input id>-label`). */
export const labelIdOf = (inputId: string): string => `${inputId}-label`
