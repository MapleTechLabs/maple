import type { NativePageEntry } from "../pages"
import * as StatusPageBuilder from "../../pages/status-pages/builder"
import * as StatusPageEditor from "../../pages/status-pages/editor"
import * as StatusPagesList from "../../pages/status-pages/list"
import * as StatusPageViewer from "../../pages/status-pages/viewer"

export const entries: ReadonlyArray<NativePageEntry> = [
	StatusPagesList.page.native,
	StatusPageBuilder.page.native,
	StatusPageEditor.page.native,
	StatusPageViewer.page.native,
]
