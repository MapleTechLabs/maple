import type { NativePageEntry } from "../pages"
import * as ServiceDetail from "../../pages/service-detail"
import * as ServicesList from "../../pages/services"

export const entries: ReadonlyArray<NativePageEntry> = [
	ServicesList.listPage.native,
	ServiceDetail.detailPage.native,
]
