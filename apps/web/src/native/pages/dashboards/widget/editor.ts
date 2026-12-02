// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The open editor: the preview and the query editor, beside the settings rail. */
import type { WidgetEditorDef, WidgetEditorModel } from "./def"

type Impl = Parameters<typeof WidgetEditorDef.make>[0]
export type EditorH = Parameters<Impl["view"]>[0]

export const editorView = (h: EditorH, _model: WidgetEditorModel) =>
	// Below `md` the rail stacks under the editor and the page scrolls; from `md` each pane scrolls.
	h.div
		.class(
			"animate-in fade-in slide-in-from-bottom-2 duration-200 flex flex-col md:flex-row md:flex-1 md:min-h-0 -m-4",
		)
		.children(
			h.div.class("min-w-0 md:flex-1 md:overflow-y-auto"),
			h.aside.class(
				"w-full md:w-[272px] shrink-0 border-t md:border-t-0 md:border-l md:overflow-y-auto p-5 bg-surface-faint",
			),
		)
