import type { NativePageEntry } from "../pages"
import * as LogsList from "../../pages/logs/list"
import * as LogPage from "../../pages/logs/log"

export const entries: ReadonlyArray<NativePageEntry> = [LogsList.page.native, LogPage.page.native]
