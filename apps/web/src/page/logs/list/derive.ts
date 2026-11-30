import * as LogsExplorer from "@maple/views/logs/explorer"
import type { LogRecord, LogRowLinks } from "@maple/views/ui/logs/log-row-view"
import { Option } from "effect"
import type { LogsSearch } from "../../../route/search"
import type { PageContext } from "../../contract"
import { getActiveInfraCorrelations } from "../../kit/infra-correlation/correlations"
import { logPageHref } from "../log-links"
import type { Model } from "./model"

export type Search = typeof LogsSearch.Type

/** The trace page and the standalone `/logs/$logId` page. */
const LOG_LINKS: LogRowLinks = {
	trace: (traceId) => `/traces/${traceId}`,
	log: Option.some(logPageHref),
}

/** A log whose resource names a host or pod gets the sheet's Infrastructure tab. */
export const hasInfraCorrelations = (log: LogRecord): boolean =>
	getActiveInfraCorrelations({ ...log.resourceAttributes }).length > 0

/** What the explorer reads from the page: the URL's filters, the resolved window and the org. */
export const explorerInput = (model: Model, context: PageContext): LogsExplorer.Input => ({
	query: LogsExplorer.logsQueryOf(model.search),
	window:
		model.window === null ? null : { startTime: model.window.startTime, endTime: model.window.endTime },
	pinnedNamespace: context.pinnedNamespace,
	timeZone: context.timeZone,
	scope: context.orgId,
	links: LOG_LINKS,
	hasInfraTab: hasInfraCorrelations,
})
