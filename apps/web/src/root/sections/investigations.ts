import type { NativePageEntry } from "../pages"
import * as InvestigationDetail from "../../pages/investigations/detail"
import * as InvestigationsList from "../../pages/investigations/list"

export const entries: ReadonlyArray<NativePageEntry> = [
	InvestigationsList.page.native,
	InvestigationDetail.page.native,
]
