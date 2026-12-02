// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2CatalogEntry, V2DataSource, V2DataSourceCatalog } from "@maple/domain/http/v2"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Option } from "effect"
import { formatNumber } from "@maple/ui/lib/format"
import { SectionNote, SettingsSection } from "../../../kit/SettingsSection"
import { catalogOf, type DsCtx, isSavingEntry, DataSourcesTabMessage as Msg } from "./model"
import { entryEditor } from "./view-catalog-entry"
import { gatedSourceControl, HIDING_IS_BY_NAME, type Inputs } from "./view-parts"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { DividedList } from "@maple/views/kit/Rule"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Msg>

const exposedControl = (
	h: H,
	ctx: DsCtx,
	entry: V2CatalogEntry,
	inputs: Inputs,
): ReadonlyArray<View.Content<Msg>> => [
	HStack(h, { gap: "2" }).children(
		gatedSourceControl(h, inputs.canManage, (isLocked) =>
			HStack(h, { inline: true, as: "span" }).children(
				SwitchControl(h, {
					id: `catalog-${entry.name}-exposed`,
					inputId: `catalog-${entry.name}-exposed-input`,
					isChecked: entry.exposed,
					isDisabled: isLocked || isSavingEntry(ctx, entry.name),
					ariaLabel: `Show ${entry.name} to agents`,
					onToggle: Msg.ToggledEntryExposed({ name: entry.name }),
				}),
			),
		),
		Typography(h, { size: "xs", tone: "muted", className: "whitespace-nowrap" }).children(
			entry.exposed ? "Shown to agents" : "Hidden from agents",
		),
	),
]

const entryRow = (h: H, ctx: DsCtx, entry: V2CatalogEntry, inputs: Inputs) => {
	const isOpen = ctx.model.entryDraft?.name === entry.name
	// One draft at a time: another row's edit would drop its unsaved notes.
	const isLocked = ctx.model.entryDraft !== null && !isOpen
	return VStack(h, { gap: "2", className: "px-4 py-3" }).children(
		HStack(h, { gap: "3", justify: "between", wrap: true }).children(
			VStack(h, { gap: "1", align: "start", className: "min-w-0" }).children(
				HStack(h, { gap: "2", wrap: true }).children(
					Typography(h, { mono: true, weight: "medium", className: "break-all" }).children(
						entry.name,
					),
					Badge(h, { variant: "meta", size: "sm" }).children(entry.kind),
				),
				Typography(h, { size: "xs", tone: "muted" }).children(
					`${entry.fields.length} fields`,
					entry.row_estimate === null ? [] : [` · ~${formatNumber(entry.row_estimate)} rows`],
					entry.time_field === null ? [] : [` · time field ${entry.time_field}`],
				),
				entry.note === null
					? []
					: [
							Typography(h, { size: "xs", tone: "muted", className: "font-prose" }).children(
								entry.note,
							),
						],
			),
			HStack(h, {
				gap: "2",
				justify: "between",
				className: "w-full sm:w-auto sm:justify-end",
			}).children(
				exposedControl(h, ctx, entry, inputs),
				Button(h, { variant: "ghost", size: "sm", isDisabled: isLocked }, [
					isOpen ? "Close" : inputs.canManage ? "Fields and notes" : "Fields",
				]).on(
					"click",
					isOpen ? Msg.ClickedCancelEntry() : Msg.ClickedEditEntry({ name: entry.name }),
				),
			),
		),
		isOpen && ctx.model.entryDraft !== null
			? [entryEditor(h, ctx, entry, ctx.model.entryDraft, inputs)]
			: [],
	)
}

const entriesBody = (h: H, ctx: DsCtx, catalog: V2DataSourceCatalog, inputs: Inputs) =>
	catalog.entries.length === 0
		? SectionNote(
				h,
				inputs.canManage
					? "No tables or resources found yet. Refresh the catalog once the source has data."
					: "No tables or resources found yet",
			)
		: DividedList(h, { as: "div" }).children(
				Arr.map(catalog.entries, (entry) => entryRow(h, ctx, entry, inputs)),
			)

const entriesView = (h: H, ctx: DsCtx, inputs: Inputs) => {
	const catalog = catalogOf(ctx.queries)
	if (catalog !== null) return entriesBody(h, ctx, catalog, inputs)
	const result = ctx.queries.catalog
	return AsyncResult.isFailure(result)
		? ErrorState(h, { failure: Option.getOrThrow(AsyncResult.error(result)), variant: "inline" })
		: SkeletonList(h, { rows: 3, className: "p-4" })
}

export const catalogSection = (h: H, ctx: DsCtx, source: V2DataSource, inputs: Inputs) =>
	SettingsSection(
		h,
		{
			id: "data-source-catalog",
			title: "Catalog",
			description: [
				"The tables and resources Maple found on this source. Notes and time fields help assistants write correct queries; hidden entries are not shown to agents.",
				// An API source serves only its listed resources, so hiding one there is complete.
				...(source.query_language === "resource" ? [] : [` ${HIDING_IS_BY_NAME}`]),
			],
			framed: false,
			actions: gatedSourceControl(h, inputs.canManage, (isLocked) =>
				RefreshButton(h, {
					onRefresh: Msg.ClickedRefreshCatalog(),
					isPending: ctx.model.refreshingId === source.id,
					isDisabled: isLocked,
					label: "Refresh catalog",
					size: "sm",
					variant: "outline",
				}),
			),
		},
		[
			...(source.catalog_error === null
				? []
				: [
						Alert(h, { variant: "crit" }).children(
							Icon(h, "CircleWarningIcon"),
							AlertTitle(h).children("The last refresh failed"),
							AlertDescription(h).children(source.catalog_error),
						),
					]),
			Panel(h, { className: "overflow-hidden" }).children(entriesView(h, ctx, inputs)),
		],
	)
