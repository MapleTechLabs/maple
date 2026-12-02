// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The list, funnel and paths panels, in place of the query panels. */
import type { View } from "@effect/ui"
import type { EditorState } from "../../../../page/dashboards/widget/editor-state"
import type { EditorH, EditorR, EditorView } from "./editor"
import type { WidgetEditorMessage } from "./messages"

export const productPanel = (
	_h: EditorH,
	_v: EditorView,
	_state: EditorState,
): ReadonlyArray<View.Content<WidgetEditorMessage, EditorR>> => []
