import { attributes } from "../worst-case-fixture"
import type { Html } from "foldkit/html"
import { worstCaseTools } from "../investigation-pieces"
import type * as AttributesPanel from "@maple/views/ui/attributes/attributes-panel"
import { tableView as attributesTableView } from "@maple/views/ui/attributes/attributes-view"
import { listFooterText } from "@maple/views/ui/logs/viewer"
import type * as LogsStream from "@maple/views/ui/logs/logs-stream"
import * as LogsStreamView from "@maple/views/ui/logs/logs-stream-view"
import { severityBadge } from "@maple/views/ui/logs/severity-badge"
import { PINNED_COLUMNS } from "./fixture"
import { Message, type Model } from "./model"
import { type H, narrow, wcSection } from "./view-parts"
import { Array as Arr } from "effect"

// The misc section. The alert rules table over worst-case rows is `/lab/alerts-hub?item=rules&data=worst`.

export const miscSection = (h: H, model: Model): Html => {
	const isDemo = model.mode === "demo"
	const severities = isDemo ? ["INFO", "ERROR"] : ["", "TRACE2", "EMERGENCY_UNRECOVERABLE"]
	return wcSection(h, "wc-misc", "Misc: severity, log body, attributes, tool header", [
		h.div(
			[h.Class("flex items-center gap-2")],
			Arr.map(severities, (severity) => severityBadge(h, { severity })),
		),
		h.div(
			[h.Class("flex h-[260px] flex-col rounded-md border")],
			[
				h.submodel({
					slotId: "wc-logs",
					model: model.logs,
					view: LogsStreamView.view,
					viewInputs: {
						wrap: false,
						density: "compact",
						pinnedColumns: PINNED_COLUMNS,
						searchText: undefined,
						timeZone: model.timeZone,
						isWaiting: false,
						footerText: listFooterText("en-US", {
							shown: model.logs.rows.length,
							noun: "logs",
							capped: false,
							hasMore: false,
						}),
						canFilter: false,
					},
					toParentMessage: (message: LogsStream.Message) => Message.GotLogsMessage({ message }),
				}),
			],
		),
		narrow(h, [
			h.submodel({
				slotId: "wc-attributes",
				model: model.attributes,
				view: attributesTableView,
				viewInputs: { attributes: attributes(model.mode), title: "Span attributes" },
				toParentMessage: (message: AttributesPanel.Message) =>
					Message.GotAttributesMessage({ message }),
			}),
		]),
		narrow(h, [worstCaseTools[model.mode](h)]),
	])
}
