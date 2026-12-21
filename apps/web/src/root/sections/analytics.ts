import type { NativePageEntry } from "../pages"
import * as Analytics from "../../pages/analytics"
import * as ProductAnalytics from "../../pages/product-analytics"

export const entries: ReadonlyArray<NativePageEntry> = [Analytics.page.native, ProductAnalytics.page.native]
