import type { NativePageEntry } from "../pages"
import * as TracesList from "../../pages/traces/list"
import * as TraceDetail from "../../pages/traces/trace"

export const entries: ReadonlyArray<NativePageEntry> = [TracesList.page.native, TraceDetail.page.native]
