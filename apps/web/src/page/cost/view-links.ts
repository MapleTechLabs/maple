import type { CostServiceLink } from "@maple/domain/http"
import { button } from "@maple/views/ui/button"
import { icon } from "@maple/views/ui/icon"
import { panel, panelHeader } from "@maple/views/ui/panel"
import { table, tableBody, tableHead, tableHeader, tableRow, truncatedTableCell } from "@maple/views/ui/table"
import { truncatedText } from "@maple/views/ui/truncated-text"
import { typography } from "@maple/views/ui/typography"
import { Array as Arr, Option } from "effect"
import { AsyncData } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { DIMENSIONS, keyLabel } from "../../native/pages/cost/shared/derive"
import { Message } from "./message"
import { canManageSources, sourcesOf, type Model } from "./model"

type H = HtmlBuilder<Message>

const FIRST = "in-data-[size=sm]:pl-4"
const LAST = "in-data-[size=sm]:pr-4"

/**
 * Every link the org holds, so one can be changed or removed even when the table no longer shows
 * its row (its source was removed, or the window has no cost for it). Left out while there is none.
 */
export const linksPanel = (h: H, model: Model): ReadonlyArray<Html> => {
	const links = Option.getOrUndefined(AsyncData.getData(model.serviceLinks))?.links ?? []
	if (links.length === 0) return []
	const sources = sourcesOf(model)
	const canManage = canManageSources(model)
	const row = (link: CostServiceLink): Html => {
		const label = keyLabel(link.match, link.value, sources)
		return tableRow(
			h,
			[
				truncatedTableCell(
					h,
					[
						typography(h, { size: "xs", tone: "muted" }, [DIMENSIONS[link.match].label]),
						" ",
						truncatedText(h, { text: label, className: "text-xs" }),
					],
					`min-w-48 ${FIRST}`,
				),
				truncatedTableCell(
					h,
					[
						canManage
							? button(
									h,
									{
										variant: "outline",
										size: "xs",
										className: "max-w-full",
										attributes: [
											h.AriaLabel(
												`Change the service of ${label}: ${link.serviceName}`,
											),
											h.Title(`Change the service of ${label}`),
											h.OnClick(
												Message.ClickedLinkRow({
													target: {
														match: link.match,
														value: link.value,
														label,
														link,
													},
												}),
											),
										],
									},
									[
										icon(h, "ServerIcon", { size: 12 }),
										truncatedText(h, { text: link.serviceName }),
									],
								)
							: truncatedText(h, { text: link.serviceName, className: "text-xs" }),
					],
					`max-w-48 ${LAST}`,
				),
			],
			undefined,
			[h.Key(link.id)],
		)
	}
	return [
		panel(h, {}, [
			panelHeader(h, {
				title: "Service links",
				action: typography(h, { size: "2xs", tone: "subtle" }, [
					"Cost with no service of its own counts toward its link",
				]),
			}),
			table(h, { size: "sm", ariaLabel: "Service links" }, [
				tableHeader(h, [
					tableRow(h, [tableHead(h, ["Linked"], FIRST), tableHead(h, ["Service"], LAST)]),
				]),
				tableBody(h, Arr.map(links, row)),
			]),
		]),
	]
}
