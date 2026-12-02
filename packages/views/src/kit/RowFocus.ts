// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off

// The keyboard-focused row (Effect UI): `../ui/row-focus`'s marker as an attrs record,
// `h.div.attrs(rowFocusAttributes(isFocused))`. Nothing for a row no list keys.

export { LIST_ROW_SELECTOR, ROW_FOCUSED_CLASS } from "../ui/row-focus.helpers"

export const rowFocusAttributes = (
	isFocused: boolean | undefined,
): Readonly<Record<string, string | undefined>> =>
	isFocused === undefined ? {} : { "data-list-row": "", "data-focused": isFocused ? "true" : undefined }
