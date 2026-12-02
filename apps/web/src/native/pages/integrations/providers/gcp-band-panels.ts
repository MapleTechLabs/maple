// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The usage band's two panels, as `view-gcp-workloads`: workloads by health, resources by type. */
import { EMPTY_LINE } from "../../../../page/infra-integrations/gcp/integration/gcp-classes"
import type { Html } from "@effect/ui/html"
import { GCP_INFRA_SERVICES } from "@maple/domain/gcp-infra"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { FilterChipItem } from "@maple/views/kit/FilterChip"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader, PanelTitle } from "@maple/views/kit/Panel"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { ToggleGroup } from "@maple/views/kit/ToggleGroup"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/ui/rule.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option, Order, String as Str } from "effect"
import { gcpTitles } from "../../../../page/infra-integrations/gcp/integration/view-gcp-band"
import { valueClass } from "../../../../page/infra-integrations/gcp/value-class"
import {
	formatGcpValue,
	GCP_INFRA_COLUMNS,
	GCP_RESOURCES_TAB,
	gcpAssetTypeLabel,
	type GcpFleetService,
	gcpWorkloadLocation,
	gcpWorkloadName,
	gcpWorkloadProject,
	gcpWorkloadSearch,
	gcpWorkloadTone,
} from "../../../../page/infra-integrations/gcp/tabs"
import { AppRoute, hrefOf } from "../../../../route"
import type { Inventory, Loaded } from "./gcp-band"
import { GcpCardMessage as Msg } from "./gcp-model"

type H = Html.H<Msg>

const TONE_ORDER = ["crit", "warn", "neutral"] as const
const VALUES_SHOWN = 3
const VALUE_VISIBLE = ["flex", "hidden @sm:flex", "hidden @lg:flex"]
const WINDOW = "24h"
const TYPES_SHOWN = 8
const FILTER_LABEL = "Filter workloads by Google Cloud service"

export const GcpWorkloadsPanel = (
	h: H,
	fleet: Loaded<ReadonlyArray<GcpFleetService>>,
	chosen: string,
	className: string,
) => {
	if (fleet === null) return Skeleton(h, { className: cn("h-40 rounded-md", className) })
	const services = fleet === "failed" ? [] : Arr.filter(fleet, ({ workloads }) => workloads.length > 0)
	const unread = fleet === "failed" ? [] : Arr.filter(fleet, ({ failed }) => failed)
	const service = Arr.some(services, (entry) => entry.service === chosen) ? chosen : "all"
	const all = Arr.flatMap(services, (entry) =>
		Arr.map(entry.workloads, (workload) => ({ service: entry.service, workload })),
	)
	type Row = (typeof all)[number]
	const rows = Arr.sort(
		Arr.filter(all, (row) => service === "all" || row.service === service),
		Order.combine(
			Order.mapInput(Order.Number, (row: Row) => TONE_ORDER.indexOf(gcpWorkloadTone(row.workload))),
			(a: Row, b: Row) =>
				Str.localeCompare(gcpWorkloadName(b.service, b.workload.keys))(
					gcpWorkloadName(a.service, a.workload.keys),
				),
		),
	)
	const manyProjects =
		new Set(Arr.map(all, (row) => gcpWorkloadProject(row.service, row.workload.keys))).size > 1
	const items = [
		FilterChipItem(h, { value: "all", label: "All", count: all.length }),
		...Arr.map(services, (entry) =>
			FilterChipItem(h, {
				value: entry.service,
				label: GCP_INFRA_SERVICES[entry.service].title,
				count: entry.workloads.length,
			}),
		),
	]
	const selected = Option.getOrElse(
		Arr.findFirstIndex(items, (item) => item.value === service),
		() => 0,
	)
	return Panel(h, { edge: "subtle", className: cn("@container", className) }).children(
		PanelHeader(h, {
			className: "gap-2 border-border-subtle pr-2.5",
			content: [
				HStack(h, { gap: "3", align: "baseline", shrink: true, grow: true }).children(
					PanelTitle(h).children("Workloads"),
					Typography(h, { size: "2xs", tone: "muted", truncate: true }).children("last 24h"),
				),
				services.length > 1 &&
					ToggleGroup(h, {
						label: FILTER_LABEL,
						values: [service],
						highlightedIndex: selected,
						onClick: (value) => Msg.ChangedWorkloadFilter({ value }),
						onArrow: (index) =>
							Msg.ChangedWorkloadFilter({ value: items[index]?.value ?? "all" }),
						isConnected: false,
						size: "xs",
						className: "gap-1.5",
						items,
					}),
			],
		}),
		unread.length > 0 &&
			h.p
				.class("border-b border-border-subtle px-4 py-2 text-2xs text-severity-warn")
				.children(`${gcpTitles(unread)} metrics could not be read. Reload to try again.`),
		rows.length === 0 && unread.length === 0
			? EmptyMessage(h, { className: "px-3 py-10" }).children(
					fleet === "failed"
						? "Not available right now"
						: "No workload reported metrics in 24 hours",
				)
			: rows.length > 0 &&
					h.div.class("max-h-[22rem] overflow-y-auto overscroll-contain").children(
						...Arr.map(rows, ({ service: rowService, workload }) => {
							const tone = gcpWorkloadTone(workload)
							return SelectableRow(h, {
								href: hrefOf(
									AppRoute.InfraGcpResource({
										service: rowService,
										name: workload.keys[0] ?? "",
										search: {
											...gcpWorkloadSearch(rowService, workload.keys),
											timePreset: WINDOW,
										},
									}),
								),
								isSelected: false,
								className: stripClass(
									"row",
									"group flex items-center gap-3 hover:bg-surface-sunken active:bg-surface-sunken focus-visible:bg-surface-sunken focus-visible:outline-none",
								),
							}).children(
								StatusDot(h, { tone: tone === "neutral" ? "ok" : tone }),
								VStack(h, { gap: "0.5", shrink: true, grow: true }).children(
									TruncatedText(h, {
										text: gcpWorkloadName(rowService, workload.keys),
										className:
											"text-xs font-medium text-foreground group-hover:text-primary",
									}),
									TruncatedText(h, {
										text: Arr.join(
											Arr.filter(
												[
													GCP_INFRA_SERVICES[rowService].title,
													gcpWorkloadLocation(rowService, workload.keys),
													manyProjects
														? gcpWorkloadProject(rowService, workload.keys)
														: undefined,
												],
												(part): part is string => part !== undefined && part !== "",
											),
											" · ",
										),
										className: typographyClass({ size: "2xs", tone: "muted" }),
									}),
								),
								...Arr.map(
									GCP_INFRA_COLUMNS[rowService].slice(0, VALUES_SHOWN),
									(spec, index) =>
										h.div
											.class(
												cn(
													"w-24 shrink-0 flex-col gap-0.5 text-right",
													VALUE_VISIBLE[index],
												),
											)
											.children(
												h.span
													.class(
														cn(
															"text-xs font-medium tabular-nums",
															valueClass(spec, workload.values[index]),
														),
													)
													.children(
														formatGcpValue(spec.format, workload.values[index]),
													),
												Typography(h, { size: "2xs", tone: "muted" }).children(
													spec.label,
												),
											),
								),
							)
						}),
					),
	)
}

const ROW_CLASS =
	"flex items-center justify-between gap-3 rounded-sm px-2 py-1.5 text-xs hover:bg-surface-sunken active:bg-surface-sunken focus-visible:bg-surface-sunken focus-visible:outline-none"

export const GcpResourcesPanel = (h: H, inventory: Loaded<Inventory>, className: string) => {
	if (inventory === null) return Skeleton(h, { className: cn("h-40 rounded-md", className) })
	const types =
		inventory === "failed"
			? []
			: Arr.sort(
					inventory.types,
					Order.flip(
						Order.mapInput(Order.Number, (type: { readonly count: number }) => type.count),
					),
				)
	return Panel(h, { edge: "subtle", className: cn("h-fit", className) }).children(
		PanelHeader(h, {
			className: "border-border-subtle",
			title: "Resources",
			action: Typography(h, { size: "2xs", tone: "muted" }).children("listed hourly"),
		}),
		types.length === 0
			? h.p
					.class(EMPTY_LINE)
					.children(
						inventory === "failed" ? "Not available right now" : "Listed within an hour of setup",
					)
			: VStack(h, { as: "ul", className: "px-2 py-1.5" }).children(
					...Arr.map(types.slice(0, TYPES_SHOWN), ({ assetType, count }) =>
						h.li.children(
							SelectableRow(h, {
								href: hrefOf(
									AppRoute.InfraGcp({
										search: { tab: GCP_RESOURCES_TAB, type: assetType },
									}),
								),
								isSelected: false,
								className: ROW_CLASS,
							}).children(
								TruncatedText(h, { text: gcpAssetTypeLabel(assetType) }),
								Typography(h, {
									tone: "muted",
									numeric: true,
									className: "shrink-0",
								}).children(formatNumber(count)),
							),
						),
					),
				),
		inventory !== "failed" &&
			inventory.total > 0 &&
			HStack(h, {
				gap: "3",
				align: "center",
				justify: "between",
				as: "footer",
				className: "border-t border-border-subtle px-4 py-2.5 text-xs text-muted-foreground",
			}).children(
				h.span.children(
					formatNumber(inventory.total),
					" in ",
					countLabel(inventory.projects, "project"),
				),
				TextLink(h, {
					href: hrefOf(AppRoute.InfraGcp({ search: { tab: GCP_RESOURCES_TAB } })),
					tone: "foreground",
					className: "shrink-0",
				}).children(
					types.length > TYPES_SHOWN ? `All ${countLabel(types.length, "type")}` : "All resources",
					Icon(h, "ArrowRightIcon", { size: 12 }),
				),
			),
	)
}
