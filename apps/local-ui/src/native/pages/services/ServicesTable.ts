// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local services list's table, its rows and its loading skeleton. */
import type { Html } from "@effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { TableSkeleton } from "@maple/views/kit/TableSkeleton"
import { Typography } from "@maple/views/kit/Typography"
import { ErrorRateValue, LatencyValue } from "@maple/views/kit/Values"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr } from "effect"
import { hrefFor } from "../../../route"
import { LinkRow, RowLink } from "../../kit/RowLink"
import type { ServiceCatalogEntry } from "./fetch"

const NUMBER_COLUMNS = ["Spans", "Errors", "Error rate", "p50", "p95", "Logs"]

export const ServicesSkeleton = <M>(h: Html.H<M>) =>
	h.div.class("p-4").children(
		TableSkeleton(h, {
			rows: 8,
			columns: [
				{ header: "Service", skeleton: "w-40" },
				...Arr.map(NUMBER_COLUMNS, (header) => ({
					header,
					headClassName: "text-right",
					skeleton: "ml-auto w-12",
				})),
			],
		}),
	)

const ServiceRow = <M>(h: Html.H<M>, entry: ServiceCatalogEntry, query: URLSearchParams) =>
	LinkRow(h).children(
		TableCell(h).children(
			RowLink(h, {
				href: hrefFor(`/services/${encodeURIComponent(entry.serviceName)}`, query),
				className: hstackClass({ gap: "2" }),
			}).children(
				ServiceLabel(
					h,
					{
						serviceName: entry.serviceName,
						weight: "medium",
						truncate: "none",
						className: "min-w-0",
					},
					entry.serviceNamespaces.length > 0
						? [
								Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
									Arr.join(entry.serviceNamespaces, ", "),
								),
							]
						: [],
				),
			),
		),
		NumericTableCell(h).children(formatNumber(entry.spanCount)),
		NumericTableCell(h, cn(entry.errorCount > 0 && "text-severity-error")).children(
			formatNumber(entry.errorCount),
		),
		TableCell(h, "text-right").children(ErrorRateValue(h, { rate: entry.errorRate })),
		TableCell(h, "text-right").children(LatencyValue(h, { ms: entry.p50LatencyMs, scale: "p50" })),
		TableCell(h, "text-right").children(LatencyValue(h, { ms: entry.p95LatencyMs, scale: "p95" })),
		NumericTableCell(h).children(formatNumber(entry.logCount)),
	)

export const ServicesTable = <M>(
	h: Html.H<M>,
	entries: ReadonlyArray<ServiceCatalogEntry>,
	query: URLSearchParams,
	isPlaceholder: boolean,
) =>
	h.div
		.class(cn("p-4", refreshingClass(isPlaceholder)))
		.children(
			h.div
				.class("rounded-md border")
				.children(
					Table(h).children(
						TableHeader(h).children(
							TableRow(h).children(
								TableHead(h, ["Service"]),
								...Arr.map(NUMBER_COLUMNS, (header) => TableHead(h, [header], "text-right")),
							),
						),
						TableBody(h).children(Arr.map(entries, (entry) => ServiceRow(h, entry, query))),
					),
				),
		)
