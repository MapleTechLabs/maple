// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The panel types' own rail settings (stat, gauge, table, list, pie, funnel, paths, hbar, histogram, heatmap). */
import type { View } from "@effect/ui"
import type { PanelType } from "@maple/domain/http"
import type { EditorH, EditorR, EditorView } from "./editor"
import type { WidgetEditorMessage } from "./messages"

export const typeSettings = (
	_h: EditorH,
	_v: EditorView,
	_panel: PanelType,
): ReadonlyArray<View.Content<WidgetEditorMessage, EditorR>> => []
