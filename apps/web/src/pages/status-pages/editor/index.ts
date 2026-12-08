// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { statusPagesHref } from "../api"
import { EditorProps } from "./def"
import { EditorPage } from "./EditorPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const statusPageEditorSpec: NativePageSpec<"StatusPage", EditorProps> = {
	routes: ["StatusPage"],
	key: (route) => route.pageId,
	propsSchema: EditorProps,
	// The tab and Settings section follow the address; the editor keeps its edits when they change.
	props: (route, envelope) => ({ pageId: route.pageId, search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Status pages", href: statusPagesHref() }],
}

/** `/status-pages/$pageId`: one instance per page; its tabs and settings sections are search. */
export const page = defineNativePage("StatusPage", EditorPage, statusPageEditorSpec)
