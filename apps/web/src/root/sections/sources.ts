import type { NativePageEntry } from "../pages"
import * as SourcesList from "../../pages/sources"
import * as SourcesNew from "../../pages/sources/connect"
import * as SourceDetail from "../../pages/sources/detail"

export const entries: ReadonlyArray<NativePageEntry> = [
	SourcesList.page.native,
	SourcesNew.page.native,
	SourceDetail.page.native,
]
