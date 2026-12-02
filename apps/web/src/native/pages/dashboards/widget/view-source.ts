// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Raw SQL and PromQL editors, in place of the query builder. */
import type { View } from "@effect/ui"
import type { EditorH, EditorR, EditorView } from "./editor"
import type { WidgetEditorMessage } from "./messages"

export const sourceEditor = (
	_h: EditorH,
	_v: EditorView,
): ReadonlyArray<View.Content<WidgetEditorMessage, EditorR>> => []
