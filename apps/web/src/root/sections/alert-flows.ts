import type { NativePageEntry } from "../pages"
import * as AlertFlowEditor from "../../pages/alerts/flows/editor"
import * as AlertFlows from "../../pages/alerts/flows/list"
import * as AlertFlowRun from "../../pages/alerts/flows/run"

export const entries: ReadonlyArray<NativePageEntry> = [
	AlertFlows.page.native,
	AlertFlowEditor.page.native,
	AlertFlowRun.page.native,
]
