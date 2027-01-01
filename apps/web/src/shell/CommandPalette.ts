import { Component, Query, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { getTracesFacetValues } from "@maple/web-data/warehouse/traces"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Combobox, type ComboboxViewParts } from "@maple/views/kit/Combobox"
import {
	type CommandGroupData,
	CommandEmpty,
	CommandFooter,
	CommandHiddenInput,
	CommandHints,
	CommandInput,
	CommandList,
	commandValues,
	MeasureCommandList,
} from "@maple/views/kit/Command"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogPortal } from "@maple/views/kit/DialogView"
import { Icon } from "@maple/views/kit/Icon"
import { ManifestGlyph } from "@maple/views/kit/ManifestGlyph"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { ServiceDot } from "@maple/views/kit/Values"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { LastApiTrace, RecordLastApiTrace } from "../platform/last-api-trace"
import { ReadPaletteResources } from "../queries/palette"
import { NavAudience } from "../root/shell/nav"
import {
	type Glyph,
	groupEntries,
	PaletteAction,
	type PaletteEntry,
	type PaletteEntryMeta,
	paletteEntries,
	traceEntryFor,
} from "../root/shell/palette-entries"
import { PALETTE_ID } from "../root/shell/palette"
import { type Context, shownFor } from "../root/shell/palette"
import { PinnedDashboardRow } from "../root/shell/dashboards-shape"

// The command palette (Effect UI), as `shell/palette`: a command dialog over an inline autocomplete of the
// pages, dashboards, services and actions, fuzzy-searched as the Foldkit palette ranks them. The root mounts
// it while open and hears `Closed`, `Navigated` and `RanAction`; every one of them closes it.

const FacetValues = Schema.Struct({
	data: Schema.Array(Schema.Struct({ name: Schema.String, count: Schema.Number })),
})
const SERVICES_INPUT = { data: { facet: "service" as const } }

/** The services facet, through the app's query cache under the Foldkit palette's key. */
const paletteServicesRead = () =>
	Effect.mapError(getTracesFacetValues(SERVICES_INPUT), toLoadFailure).pipe(
		Effect.provideService(RecordLastApiTrace, false),
	)

/** `getTracesFacetValuesResultAtom({ data: { facet: "service" } })`. */
export class ReadPaletteServices extends Query.Service<ReadPaletteServices>()("shell/ReadPaletteServices", {
	args: { orgId: Schema.String },
	success: FacetValues,
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(paletteServicesRead)
}

export const PaletteMessage = UiSchema.TaggedEnum({
	ChangedQuery: { value: Schema.String },
	PickedEntry: { id: Schema.String },
	ClickedEntry: { id: Schema.String },
	RequestedClose: {},
})
export type PaletteMessage = typeof PaletteMessage.Type

export const PaletteEvents = UiSchema.TaggedEnum({
	Closed: {},
	Navigated: { href: Schema.String },
	RanAction: { action: PaletteAction },
})

export const PaletteProps = Schema.Struct({
	orgId: Schema.String,
	dashboards: Schema.Array(PinnedDashboardRow),
	/** Set while the shell has no dashboards list to search. */
	dashboardsUnread: Schema.optional(Schema.Literals(["loading", "failed"])),
	favorites: Schema.Array(Schema.String),
	theme: Schema.Literals(["light", "dark"]),
	/** The flagged nav rows the org shows (`FLAGGED_HREFS`). */
	visibleFlagged: Schema.Array(Schema.String),
	audience: NavAudience,
	/** Most recent API request trace for this org; exposes a one-click jump to its trace detail. */
	lastApiTrace: Schema.optional(Schema.NullOr(LastApiTrace)),
	/** Starts with this query typed (a lab state). */
	initialQuery: Schema.optional(Schema.String),
})
export type PaletteProps = typeof PaletteProps.Type

const GLYPH_CLASS = "shrink-0 text-muted-foreground in-data-highlighted:text-foreground"

const GlyphView = <M>(h: Html.H<M>, value: Glyph) => {
	switch (value._tag) {
		case "Icon":
			return Icon(h, value.name, { size: 16, className: GLYPH_CLASS })
		case "Manifest":
			return ManifestGlyph(h, value.icon, 16, { className: GLYPH_CLASS, monochrome: true })
		case "Service":
			return ServiceDot(h, { serviceName: value.serviceName })
	}
}

const MetaView = <M>(h: Html.H<M>, meta: PaletteEntryMeta) =>
	HStack(h, {
		as: "span",
		gap: "1.5",
		align: "center",
		shrink: true,
		className: "ms-auto max-w-60",
	}).children(
		Typography(h, { size: "xs", tone: "muted", mono: true, truncate: true }).children(meta.path),
		Typography(h, { size: "xs", tone: "faint", className: "shrink-0" }).children("·"),
		...(meta.status !== null && meta.status >= 400
			? [
					Typography(h, {
						size: "xs",
						tone: meta.status >= 500 ? "error" : "warning",
						numeric: true,
						className: "shrink-0",
					}).children(String(meta.status)),
					Typography(h, { size: "xs", tone: "faint", className: "shrink-0" }).children("·"),
				]
			: []),
		Typography(h, {
			size: "xs",
			tone: "muted",
			numeric: true,
			className: "shrink-0",
		}).children(meta.duration),
	)

/** The shown entries as the list's groups, each row valued by its entry id. */
export const paletteGroups = <M>(
	h: Html.H<M>,
	entries: ReadonlyArray<PaletteEntry>,
): ReadonlyArray<CommandGroupData<M>> =>
	Arr.map(groupEntries(entries), (section) => ({
		label: section.group,
		items: Arr.map(section.entries, (entry) => ({
			title: entry.title,
			value: entry.id,
			leading: GlyphView(h, entry.glyph),
			...Option.match(Option.fromUndefinedOr(entry.meta), {
				onNone: () => undefined,
				onSome: (meta) => ({ trailing: MetaView(h, meta) }),
			}),
			...Option.match(Option.fromUndefinedOr(entry.shortcut), {
				onNone: () => undefined,
				onSome: (shortcut) => ({ shortcut }),
			}),
			...(entry.target._tag === "Href" && { href: entry.target.href }),
		})),
	}))

/**
 * Layout-free wrapper: group labels take the sidebar's group label style, and a short scroll
 * fade keeps the last visible row from reading as disabled.
 */
const PALETTE_LIST_CLASS =
	"contents [&_[data-slot=command-group-label]]:text-xs [&_[data-slot=command-group-label]]:font-medium [&_[data-slot=scroll-area-viewport]]:[--fade-size:0.5rem]"

const PLACEHOLDER = "Search pages, dashboards, actions…"

/** How the palette's own reads stand: a search over a list not read yet has not found nothing. */
type Reads = Readonly<{ isLoading: boolean; unread: ReadonlyArray<string> }>

const READ: Reads = { isLoading: false, unread: [] }

const namesOf = (names: ReadonlyArray<string>): string =>
	names.length < 2
		? Arr.join(names, "")
		: `${Arr.join(Arr.dropRight(names, 1), ", ")} and ${Arr.join(Arr.takeRight(names, 1), "")}`

const emptyText = (query: string, { isLoading, unread }: Reads): string =>
	isLoading
		? "Searching…"
		: unread.length > 0
			? `No results for “${query}”. Couldn't load ${namesOf(unread)}, so they are not searched.`
			: `No results for “${query}”`

/** The input, the grouped entries (or "No results"), the footer hints. */
export const PaletteBody = <M>(
	h: Html.H<M>,
	palette: ComboboxViewParts,
	groups: ReadonlyArray<CommandGroupData<M>>,
	inputs: Readonly<{ isSearch: boolean; query: string; reads: Reads; onClickItem: (id: string) => M }>,
) => [
	CommandInput(h, palette, { placeholder: PLACEHOLDER, hasDismissButton: true }),
	h.div.class(PALETTE_LIST_CLASS).children(
		CommandList(h, palette, groups, {
			isUnfiltered: true,
			itemClassName: hstackClass({ gap: "2" }),
			onClickItem: inputs.onClickItem,
			...(inputs.isSearch && { empty: CommandEmpty(h, {}, [emptyText(inputs.query, inputs.reads)]) }),
			hasMeasuredScrollbar: true,
		}).onMount(MeasureCommandList()),
	),
	CommandFooter(h, {}, CommandHints(h)),
	CommandHiddenInput(h, palette),
]

/** The dialog frame around the body, always open while mounted. */
export const PaletteDialog = <M, R = never>(
	h: Html.H<M>,
	onClose: M,
	body: (dialogOpen: true) => ReadonlyArray<View.Content<M, R>>,
) =>
	Dialog(h, {
		key: PALETTE_ID,
		props: { id: PALETTE_ID, kind: "command-dialog", open: true, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? onClose : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { ariaLabel: "Command palette" })?.children(...body(true)) ?? h.text(""),
	})

/** Enough typed to look a name up; a pasted trace ID is not a name. */
const isNameQuery = (query: string): boolean =>
	Str.trim(query).length > 1 && Option.isNone(traceEntryFor(query))

const PaletteDef = Html.component({
	name: "CommandPalette",
	props: PaletteProps,
	model: Schema.Struct({ query: Schema.String }),
	message: PaletteMessage,
	events: PaletteEvents,
	queries: {
		services: { query: ReadPaletteServices, args: ({ props }) => ({ orgId: props.orgId }) },
		// Browsing lists none of these, so nothing is read until something is typed.
		resources: {
			query: ReadPaletteResources,
			args: ({ props, model }) =>
				props.audience === "operator" && isNameQuery(model.query)
					? { orgId: props.orgId }
					: undefined,
		},
	},
})

type Queries = Parameters<Parameters<typeof PaletteDef.view>[0]>[0]["queries"]

const serviceNamesOf = (services: Queries["services"]): ReadonlyArray<string> =>
	AsyncResult.isSuccess(services) ? Arr.map(services.value.data, (item) => item.name) : []

/** Not read yet, or being read again: what is held may lack a newer name. */
const isReading = <A, E>(read: AsyncResult.AsyncResult<A, E>): boolean =>
	AsyncResult.isInitial(read) || read.waiting

/** The dashboards list, which operators and analysts search. */
const dashboardReads = ({ dashboardsUnread }: PaletteProps): Reads => ({
	isLoading: dashboardsUnread === "loading",
	unread: dashboardsUnread === "failed" ? ["dashboards"] : [],
})

const operatorReads = (props: PaletteProps, { services, resources }: Queries, query: string): Reads => {
	const dashboards = dashboardReads(props)
	return {
		isLoading:
			dashboards.isLoading || isReading(services) || (isNameQuery(query) && isReading(resources)),
		unread: [
			...dashboards.unread,
			...(AsyncResult.isFailure(services) ? ["services"] : []),
			...(AsyncResult.isSuccess(resources) ? resources.value.unread : []),
		],
	}
}

/** What the viewer's search covers and has not read: a role limited to namespaces lists none of it. */
const readsOf = (props: PaletteProps, queries: Queries, query: string): Reads =>
	props.audience === "operator"
		? operatorReads(props, queries, query)
		: props.audience === "analyst"
			? dashboardReads(props)
			: READ

const contextOf = (props: PaletteProps): Context => ({
	dashboards: props.dashboards,
	favorites: props.favorites,
	theme: props.theme,
	lastApiTrace: props.lastApiTrace ?? null,
})

const resourcesOf = (resources: Queries["resources"]) =>
	AsyncResult.isSuccess(resources) ? resources.value.items : undefined

/** The entry behind a row's id. A pasted trace ID's row comes from the query, not the list. */
const entryOf = (props: PaletteProps, queries: Queries, query: string, id: string) =>
	Arr.findFirst(
		[
			...paletteEntries({
				...contextOf(props),
				serviceNames: serviceNamesOf(queries.services),
				resources: resourcesOf(queries.resources),
			}),
			...Option.toArray(traceEntryFor(query)),
		],
		(entry) => entry.id === id,
	)

export const CommandPaletteNoDeps = PaletteDef.make({
	init: ($) => ({ query: $.props.initialQuery ?? "" }),
	update: {
		ChangedQuery: ($, { value }) => $.evolve({ query: value }),
		// A pick: links navigate, actions run; either way the palette closes.
		PickedEntry: ($, { id }) =>
			Option.match(entryOf($.props, $.queries, $.model.query, id), {
				onNone: () => $.model,
				onSome: (entry) =>
					$.emit(
						entry.target._tag === "Href"
							? PaletteEvents.Navigated({ href: entry.target.href })
							: PaletteEvents.RanAction({ action: entry.target.action }),
					),
			}),
		// A link's own click navigates (the router follows it), so only the palette closes.
		ClickedEntry: ($, { id }) =>
			Option.match(entryOf($.props, $.queries, $.model.query, id), {
				onNone: () => $.model,
				onSome: (entry) =>
					$.emit(
						entry.target._tag === "Href"
							? PaletteEvents.Closed()
							: PaletteEvents.RanAction({ action: entry.target.action }),
					),
			}),
		RequestedClose: ($) => $.emit(PaletteEvents.Closed()),
	},
	view: (h, model) => {
		const shown = shownFor({
			...contextOf(h.props),
			query: model.query,
			serviceNames: serviceNamesOf(h.queries.services),
			resources: resourcesOf(h.queries.resources),
			visibleFlagged: h.props.visibleFlagged,
			audience: h.props.audience,
		})
		const groups = paletteGroups(h, shown.entries)
		// The list's combobox wraps the dialog: its parts reach the body without a wrapper element.
		return Combobox(h, {
			key: `${PALETTE_ID}-list`,
			props: {
				id: `${PALETTE_ID}-list`,
				mode: "autocomplete",
				items: commandValues(groups),
				selected: [],
				isUnfiltered: true,
				autoHighlight: true,
				initialOpen: true,
				initialInput: h.props.initialQuery,
			},
			onEmit: (event) => {
				switch (event._tag) {
					case "ChangedInput":
						return PaletteMessage.ChangedQuery({ value: event.value })
					case "ChangedValue":
						return PaletteMessage.PickedEntry({ id: event.value })
					default:
						return undefined
				}
			},
			view: (palette) =>
				PaletteDialog(h, PaletteMessage.RequestedClose(), () =>
					PaletteBody(h, palette, groups, {
						isSearch: shown.isSearch,
						query: model.query,
						reads: readsOf(h.props, h.queries, model.query),
						onClickItem: (id) => PaletteMessage.ClickedEntry({ id }),
					}),
				),
		})
	},
})

export const CommandPalette = CommandPaletteNoDeps.pipe(
	Component.provide([ReadPaletteServices.layer, ReadPaletteResources.layer]),
)
