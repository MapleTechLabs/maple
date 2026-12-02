// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Resources view (Effect UI), as the Foldkit `gcp/list/view-resources`: the inventory, filtered by type and project. */
import type { View } from "@effect/ui"
import { GCP_PROJECT_ASSET_TYPE } from "@maple/domain/gcp-metrics"
import { countLabel, EMPTY_VALUE } from "@maple/ui/lib/format"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/ui/column"
import { stripClass } from "@maple/views/ui/rule"
import { Array as Arr, Option, Record as Rec } from "effect"
import type { Resources } from "../../../../page/infra-integrations/gcp/data"
import { gcpResourceWorkload } from "../../../../page/infra-integrations/gcp/inventory"
import {
	gcpAssetTypeLabel,
	gcpResourceName,
	gcpStateLabel,
} from "../../../../page/infra-integrations/gcp/tabs"
import { ColumnHead, DataTable, DataTableEmpty, ROW_LINK_CLASS, SkeletonRows } from "../../../kit/DataTable"
import { ListToolbar, ToolbarCount } from "../../../kit/ListToolbar"
import { GcpMessage } from "../gcp-kit/GcpMessage"
import { type GcpListMessage, GcpListMessage as Msg, type GcpSearch, type H } from "./def"
import { type TimeSearch, workloadHref } from "./Rows"

const ALL = "all"
const CELL = "truncate font-mono text-xs text-foreground-soft"

const columns = (h: H) => [
	ColumnHead(h, { label: "Resource", width: columnClass({ min: "56" }) }),
	ColumnHead(h, { label: "Type", width: "w-44" }),
	ColumnHead(h, { label: "Project", width: "w-52" }),
	ColumnHead(h, { label: "Location", width: "w-32" }),
	ColumnHead(h, { label: "State", width: "w-32" }),
	ColumnHead(h, { label: "Labels", width: "w-36", hidden: "hidden lg:flex" }),
]

const Loading = (h: H) =>
	DataTable(
		h,
		{ ariaLabel: "Google Cloud resources" },
		columns(h),
		SkeletonRows(h, 5, () => [
			Skeleton(h, { className: "h-4 w-0 min-w-56 flex-1" }),
			Skeleton(h, { className: "h-3 w-44" }),
			Skeleton(h, { className: "h-3 w-52" }),
			Skeleton(h, { className: "h-3 w-32" }),
			Skeleton(h, { className: "h-3 w-32" }),
			Skeleton(h, { className: "hidden h-3 w-36 lg:block" }),
		]),
	)

const FilterSelect = (
	h: H,
	options: Readonly<{
		id: string
		label: string
		allLabel: string
		entries: ReadonlyArray<{ value: string; label: string }>
		value: string | undefined
		onPick: (value: string) => GcpListMessage
	}>,
) => {
	const entries = Arr.map(
		[{ value: ALL, label: options.allLabel }, ...options.entries],
		(item): SelectEntry => ({ _tag: "Item", item }),
	)
	return Select(h, {
		key: options.id,
		props: { id: options.id, value: options.value ?? ALL, entries },
		onEmit: { ChangedValue: ({ value }) => options.onPick(value) },
		view: (select) =>
			h.div
				.class("contents")
				.children(
					...SelectView(h, select, {
						entries,
						ariaLabel: options.label,
						className: "w-auto min-w-0",
					}),
				),
	})
}

const MetaChip = (h: H, text: string) =>
	Typography(h, { size: "3xs", tone: "subtle", mono: true }).children(text)

const ResourceRow = (h: H, resource: Resources["resources"][number], timeSearch: TimeSearch) => {
	const labels = Arr.map(Rec.toEntries(resource.labels), ([key, value]) => `${key}: ${value}`)
	const type = gcpAssetTypeLabel(resource.assetType)
	const state = resource.state === null ? null : gcpStateLabel(resource.state)
	const workload = gcpResourceWorkload(resource)
	const cells = [
		h.div
			.attrs({
				class: "w-0 min-w-56 flex-1 truncate font-mono text-xs font-medium text-foreground group-hover:text-primary",
				title: resource.name,
			})
			.children(gcpResourceName(resource)),
		h.div.attrs({ class: "w-44 truncate text-xs text-foreground-soft", title: type }).children(type),
		h.div.attrs({ class: `w-52 ${CELL}`, title: resource.projectId }).children(resource.projectId),
		h.div
			.attrs({ class: `w-32 ${CELL}`, title: resource.location ?? undefined })
			.children(resource.location ?? EMPTY_VALUE),
		h.div
			.attrs({ class: "w-32 truncate text-xs text-foreground-soft", title: state ?? undefined })
			.children(state ?? EMPTY_VALUE),
		h.div
			.attrs({
				class: "hidden w-36 items-center gap-2 whitespace-nowrap lg:flex",
				title: Arr.join(labels, "\n"),
			})
			.children(
				...(labels.length === 0
					? []
					: [
							Typography(h, { truncate: true, className: "min-w-0" }).children(
								MetaChip(h, labels[0] ?? ""),
							),
						]),
				...(labels.length > 1 ? [MetaChip(h, `+${labels.length - 1}`)] : []),
			),
	]
	return workload === undefined
		? HStack(h, { gap: "4", className: stripClass("hoverRow") }).children(...cells)
		: h.a
				.attrs({
					class: ROW_LINK_CLASS,
					href: workloadHref(workload.service, workload.keys, timeSearch),
				})
				.children(...cells)
}

const ResourcesList = (
	h: H,
	search: GcpSearch,
	inventory: Resources,
	timeSearch: TimeSearch,
	isWaiting: boolean,
): ReadonlyArray<View.Content<GcpListMessage>> => {
	const { resources, total, types, projects } = inventory
	const projectCount = Arr.findFirst(types, (entry) => entry.assetType === GCP_PROJECT_ASSET_TYPE).pipe(
		Option.flatMapNullishOr((found) => found.count),
		Option.getOrElse(() => 0),
	)
	const type = search.type || undefined
	const project = search.project || undefined
	const filtered = type !== undefined || project !== undefined
	const summary =
		total > resources.length
			? `First ${resources.length} of ${countLabel(total, "resource")}`
			: countLabel(total, "resource")
	const toolbar = ListToolbar(h, {
		className: "pb-0",
		leading: HStack(h, { gap: "2", wrap: true }).children(
			FilterSelect(h, {
				id: "gcp-resource-type",
				label: "Resource type",
				allLabel: "All types",
				entries: Arr.map(types, (entry) => ({
					value: entry.assetType,
					label: `${gcpAssetTypeLabel(entry.assetType)} (${entry.count})`,
				})),
				value: type,
				onPick: (value) => Msg.SelectedResourceType({ value }),
			}),
			FilterSelect(h, {
				id: "gcp-resource-project",
				label: "Project",
				allLabel: "All projects",
				entries: Arr.map(projects, (name) => ({ value: name, label: name })),
				value: project,
				onPick: (value) => Msg.SelectedResourceProject({ value }),
			}),
		),
		trailing: [
			ToolbarCount(h).children(summary, " · ", countLabel(projectCount, "project"), " discovered"),
		],
	})
	return [
		toolbar,
		resources.length === 0 && filtered
			? FilteredEmpty(h, {
					noun: "resources",
					description: "Clear the type or project filter to see them all.",
				})
			: DataTable(
					h,
					{ ariaLabel: "Google Cloud resources", isWaiting },
					columns(h),
					resources.length === 0
						? [
								DataTableEmpty(h, [
									"No resources yet. Maple lists them with a connection's first metrics read, then every hour.",
								]),
							]
						: Arr.map(resources, (resource) => ResourceRow(h, resource, timeSearch)),
				),
	]
}

export type ResourcesRead = Readonly<{
	value: Resources | null
	isWaiting: boolean
	failure: LoadFailure | null
}>

/** The sync warning, then the inventory's toolbar and table. */
export const ResourcesView = (
	h: H,
	search: GcpSearch,
	read: ResourcesRead,
	timeSearch: TimeSearch,
	syncError: string | null,
) =>
	h.div
		.class("space-y-4")
		.children(
			...(syncError === null
				? []
				: [
						Alert(h, { variant: "warn" }).children(
							Icon(h, "CircleWarningIcon", { size: 16 }),
							AlertTitle(h).children("Not every resource is listed"),
							AlertDescription(h).children(GcpMessage(h, syncError)),
						),
					]),
			...(read.value !== null
				? ResourcesList(h, search, read.value, timeSearch, read.isWaiting)
				: read.failure !== null
					? [
							ErrorState(h, {
								failure: read.failure,
								title: "Couldn't load resources",
								onRetry: Msg.ClickedRetryResources(),
							}),
						]
					: [Loading(h)]),
		)
