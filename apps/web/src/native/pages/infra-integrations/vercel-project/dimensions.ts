/** The traffic tab's breakdown dimensions: the strip's tab, the table's column and the footer's noun. */
import type { VercelBreakdownBy } from "../../../../route/search"

export type Dimension = Readonly<{ tab: string; column: string; noun: string }>

export const DIMENSIONS = {
	path: { tab: "Paths", column: "Path", noun: "paths" },
	host: { tab: "Hosts", column: "Host", noun: "hosts" },
	region: { tab: "Regions", column: "Region", noun: "regions" },
	source: { tab: "Source", column: "Source", noun: "sources" },
	cache: { tab: "Cache", column: "Cache status", noun: "cache statuses" },
	waf: { tab: "WAF", column: "WAF action", noun: "WAF actions" },
	status: { tab: "Status", column: "Status", noun: "status codes" },
} satisfies Record<VercelBreakdownBy, Dimension>
