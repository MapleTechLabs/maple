import type { NativePageEntry } from "../pages"
import * as DashboardsList from "../../pages/dashboards/list"
import * as DashboardTemplates from "../../pages/dashboards/templates"
import * as DashboardView from "../../pages/dashboards/view"
import * as DashboardWidget from "../../pages/dashboards/widget"

export const entries: ReadonlyArray<NativePageEntry> = [
	DashboardsList.page.native,
	DashboardView.page.native,
	DashboardTemplates.page.native,
	DashboardWidget.page.native,
]
