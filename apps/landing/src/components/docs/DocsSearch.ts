// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, Mount, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { isDialogOpen, isEditableTarget } from "@maple/ui/lib/keyboard"
import { cn } from "@maple/ui/lib/utils"
import { Combobox, type ComboboxViewParts } from "@maple/views/kit/Combobox"
import {
	type CommandEntry,
	type CommandGroupData,
	CommandEmpty,
	CommandFooter,
	CommandHiddenInput,
	CommandInput,
	CommandList,
	commandValues,
	MeasureCommandList,
} from "@maple/views/kit/Command"
import { Dialog, popupId } from "@maple/views/kit/Dialog"
import { DialogPortal } from "@maple/views/kit/DialogView"
import { IconTree } from "@maple/views/kit/IconTree"
import { MagnifierIcon } from "@maple/views/kit/control-icons"
import {
	Number as Num,
	Array as Arr,
	Effect,
	Option,
	Order,
	Queue,
	Schema,
	Stream,
	Record as Rec,
	String as Str,
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"
import { makeIsland } from "../../effect-island/island"
import { groupRank } from "../../lib/docs-nav"
import {
	fuzzyRecords,
	queryTerms,
	SearchIndexPayload,
	searchRecords,
	termPattern,
	toRecords,
	type SearchDoc,
	type SearchHit,
	type SearchRecord,
} from "../../lib/docs-search"
import { trackLanding } from "../../lib/telemetry"

/**
 * The docs ⌘K palette: the dashboard kit's command dialog over the prebuilt docs index, fetched
 * once the island starts. An empty query browses every page by group; a query ranks page and
 * section rows, with a fuzzy match as the typo fallback.
 */

const PALETTE_ID = "docs-search"
const LIST_ID = `${PALETTE_ID}-list`
const MAX_RESULTS = 10

// MODEL

const DocsSearchModel = Schema.Struct({
	isOpen: Schema.Boolean,
	/** Counts opens: the palette's list is keyed by it, so each open starts from an empty query. */
	opening: Schema.Finite,
	query: Schema.String,
	index: Schema.Option(SearchIndexPayload),
	isLoading: Schema.Boolean,
})
type Model = typeof DocsSearchModel.Type

// MESSAGE

const DocsSearchMessage = UiSchema.TaggedEnum({
	StartedShortcuts: {},
	PressedToggleShortcut: {},
	PressedSlash: {},
	RequestedOpen: {},
	RequestedClose: {},
	ChangedQuery: { query: Schema.String },
	PickedHit: { url: Schema.String },
	ClickedHit: {},
	SucceededLoadIndex: { index: SearchIndexPayload },
	FailedLoadIndex: {},
})
type Message = typeof DocsSearchMessage.Type

// COMMANDS

const LoadIndex = Command.make("LoadDocsSearchIndex", { args: {} }, () =>
	Effect.gen(function* () {
		const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
		const response = yield* client.get("/docs/search-index.json")
		const index = yield* HttpClientResponse.schemaBodyJson(SearchIndexPayload)(response)
		return DocsSearchMessage.SucceededLoadIndex({ index })
	}).pipe(
		// An island runtime takes no resources, so its one request is its own entry point.
		// oxlint-disable-next-line effecttsgo/strict-effect-provide
		Effect.provide(FetchHttpClient.layer),
		// The palette stays usable without it; the next open retries.
		Effect.orElseSucceed(() => DocsSearchMessage.FailedLoadIndex()),
	),
)

/** Reported on close, not per keystroke: what someone searched for, not each prefix on the way. */
const ReportSearch = Command.make("ReportDocsSearch", { args: { query: Schema.String } }, ({ query }) =>
	Effect.sync(() => {
		trackLanding("docs_search", { query: Str.slice(0, 120)(query) })
		return Component.noop
	}),
)

const Navigate = Command.make("NavigateToDocsHit", { args: { url: Schema.String } }, ({ url }) =>
	Effect.sync(() => {
		window.location.assign(url)
		return Component.noop
	}),
)

// MOUNTS

/** ⌘K / Ctrl+K toggles the palette from anywhere; `/` opens it outside a text field. */
const ListenForShortcuts = Mount.makeStream("ListenForDocsSearchShortcuts", {}, () =>
	Stream.callback<Message>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onKeyDown = (event: KeyboardEvent) => {
					// Another dialog (the screenshot viewer) owns the keyboard while it is open.
					const isPaletteOpen = document.getElementById(popupId(PALETTE_ID)) !== null
					if (isDialogOpen() && !isPaletteOpen) return
					if ((event.key === "k" || event.key === "K") && (event.metaKey || event.ctrlKey)) {
						event.preventDefault()
						Queue.offerUnsafe(queue, DocsSearchMessage.PressedToggleShortcut())
					} else if (event.key === "/" && !isEditableTarget(event.target) && !isPaletteOpen) {
						event.preventDefault()
						Queue.offerUnsafe(queue, DocsSearchMessage.PressedSlash())
					}
				}
				// Capture phase, so ⌘K still toggles while focus is trapped in the open dialog.
				document.addEventListener("keydown", onKeyDown, true)
				Queue.offerUnsafe(queue, DocsSearchMessage.StartedShortcuts())
				return onKeyDown
			}),
			(onKeyDown) => Effect.sync(() => document.removeEventListener("keydown", onKeyDown, true)),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

/** The highlighted row stays in view as the arrows move it (`scrollIntoView` nearest). */
const RevealHighlighted = Mount.make("RevealDocsSearchHighlight", {}, (viewport: HTMLElement) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const reveal = () => {
				const list = viewport.querySelector('[role="listbox"]')
				const active = list?.getAttribute("aria-activedescendant") ?? null
				if (active !== null) document.getElementById(active)?.scrollIntoView({ block: "nearest" })
			}
			const observer = new MutationObserver(reveal)
			observer.observe(viewport, {
				subtree: true,
				attributes: true,
				attributeFilter: ["aria-activedescendant"],
			})
			return observer
		}),
		(observer) => Effect.sync(() => observer.disconnect()),
	).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.as(Component.noop)),
)

/** A build-time SVG string (`search-index.json.ts`) as the element's markup: our own icons, client-only. */
const SetMarkup = Mount.make(
	"SetDocsSearchIconMarkup",
	{ args: { markup: Schema.String } },
	(element: HTMLElement, { markup }) =>
		Effect.sync(() => {
			element.innerHTML = markup
			return Component.noop
		}),
)

// SEARCH

type Searchable = Readonly<{
	records: ReadonlyArray<SearchRecord>
	fuzzy: (query: string, limit?: number) => ReadonlyArray<{ readonly item: SearchRecord }>
}>

// Built once per fetched index, the way the React palette kept it beside its promise.
const searchables = new WeakMap<object, Searchable>()

const searchableOf = (index: SearchIndexPayload): Searchable => {
	const cached = searchables.get(index.docs)
	if (cached !== undefined) return cached
	const records = toRecords(index.docs)
	const built = { records, fuzzy: fuzzyRecords(records) }
	searchables.set(index.docs, built)
	return built
}

/** `None` browses every page (empty query); otherwise the ranked page and section hits. */
const hitsOf = (model: Model): Option.Option<ReadonlyArray<SearchHit>> => {
	const query = Str.trim(model.query)
	if (query === "") return Option.none()
	return Option.some(
		Option.match(model.index, {
			onNone: () => [],
			onSome: (index) => {
				const { records, fuzzy } = searchableOf(index)
				const exact = searchRecords(records, query, MAX_RESULTS)
				if (exact.length > 0) return exact
				return Arr.map(fuzzy(query, MAX_RESULTS), (result) => ({
					record: result.item,
					snippet: "",
				}))
			},
		}),
	)
}

// UPDATE

type Step = Readonly<{
	model: Model
	commands?: ReadonlyArray<Command.Command<Message | Component.Noop>>
}>

/** Fetched at most once per page; a failed fetch is retried on the next open. */
const loadIfMissing = (model: Model): Step =>
	Option.isSome(model.index) || model.isLoading
		? { model }
		: { model: { ...model, isLoading: true }, commands: [LoadIndex.make({})] }

/** Each open starts from an empty query. */
const open = (model: Model): Step =>
	model.isOpen
		? { model }
		: loadIfMissing({ ...model, isOpen: true, opening: Num.increment(model.opening), query: "" })

/** A dismissal (not a pick) reports what was searched. */
const close = (model: Model, isDismissal: boolean): Step => {
	if (!model.isOpen) return { model }
	const closed = { ...model, isOpen: false }
	const query = Str.trim(model.query)
	return isDismissal && query !== ""
		? { model: closed, commands: [ReportSearch.make({ query })] }
		: { model: closed }
}

const step = (model: Model, message: Message): Step =>
	DocsSearchMessage.match(message, {
		StartedShortcuts: () => loadIfMissing(model),
		PressedToggleShortcut: () => (model.isOpen ? close(model, true) : open(model)),
		PressedSlash: () => open(model),
		RequestedOpen: () => open(model),
		RequestedClose: () => close(model, true),
		ChangedQuery: ({ query }) => ({ model: { ...model, query } }),
		// Enter on a row: the palette closes around it and the page goes there.
		PickedHit: ({ url }) => {
			const closed = close(model, false)
			return { model: closed.model, commands: [Navigate.make({ url })] }
		},
		// The row is a link and navigates on its own; the palette just closes.
		ClickedHit: () => close(model, false),
		SucceededLoadIndex: ({ index }) => ({
			model: { ...model, index: Option.some(index), isLoading: false },
		}),
		FailedLoadIndex: () => ({ model: { ...model, isLoading: false } }),
	})

// VIEW

type H = Html.H<Message>
type Content = View.Content<Message>
type Child = Content | string
type Icons = SearchIndexPayload["icons"]
type DialogParts = Parameters<typeof DialogPortal>[1]

/** Emphasize each query term where it starts a word. */
const highlight = (h: H, text: string, terms: ReadonlyArray<string>): ReadonlyArray<Child> => {
	const best = Arr.reduce(terms, Option.none<Readonly<{ at: number; length: number }>>(), (found, term) => {
		const match = termPattern(term).exec(text)
		if (match === null) return found
		const at = Num.sum(match.index, (match[1] ?? "").length)
		return Option.isSome(found) && found.value.at <= at ? found : Option.some({ at, length: term.length })
	})
	return Option.match(best, {
		onNone: () => [text],
		onSome: ({ at, length }) => [
			Str.slice(0, at)(text),
			h.mark
				.class("bg-transparent font-semibold text-current")
				.children(Str.slice(at, Num.sum(at, length))(text)),
			...highlight(h, Str.slice(Num.sum(at, length))(text), terms),
		],
	})
}

// Build-time SVG from our own icon components (see search-index.json.ts).
// Category glyphs paint in currentColor, so they follow the highlighted row.
const svgIcon = (h: H, svg: string | undefined, className: string): Option.Option<Content> =>
	Option.map(Option.fromUndefinedOr(svg), (markup) =>
		h.span
			.attrs({ "aria-hidden": "true", class: cn("flex shrink-0", className) })
			.onMount(SetMarkup({ markup })),
	)

// Only on ranked hits: browse mode already groups rows under their section.
const tag = (h: H, doc: SearchDoc) =>
	h.span
		.class(
			"ms-auto shrink-0 whitespace-nowrap border border-current/25 px-1.5 py-0.5 font-medium text-[9px] text-current/70 uppercase leading-none tracking-caption",
		)
		.children(doc.sdk ?? doc.group)

// The highlighted row: a light neutral tint and a thin primary left edge. Text keeps the foreground color and leans on opacity for hierarchy.
const ITEM_CLASS =
	"flex items-center gap-3 rounded-none data-highlighted:bg-fg/[0.06] data-highlighted:text-fg data-highlighted:shadow-[inset_2px_0_0_var(--primary)]"

/** The row's page glyph, when the index has one. */
const leadingOf = (h: H, icons: Icons, doc: SearchDoc): Content | undefined =>
	Option.getOrUndefined(svgIcon(h, doc.icon === undefined ? undefined : icons[doc.icon], "opacity-80"))

const pageItem = (h: H, doc: SearchDoc, icons: Icons): CommandEntry<Message> => ({
	title: doc.title,
	value: doc.url,
	href: doc.url,
	leading: leadingOf(h, icons, doc),
	body: [
		h.span
			.class("flex min-w-0 flex-col")
			.children(
				h.span.class("truncate text-sm").children(doc.title),
				h.span.class("truncate text-xs opacity-65").children(doc.description),
			),
	],
})

const hitItem = (h: H, hit: SearchHit, terms: ReadonlyArray<string>, icons: Icons): CommandEntry<Message> => {
	const { record, snippet } = hit
	const detail = snippet !== "" ? snippet : record.section === undefined ? record.doc.description : ""
	return {
		title: record.heading,
		value: record.url,
		href: record.url,
		leading: leadingOf(h, icons, record.doc),
		body: [
			h.span
				.class("flex min-w-0 flex-col")
				.children(
					record.section !== undefined &&
						h.span.class("truncate text-[11px] opacity-55").children(record.doc.title),
					h.span.class("truncate text-sm").children(highlight(h, record.heading, terms)),
					detail !== "" &&
						h.span.class("line-clamp-2 text-xs opacity-65").children(highlight(h, detail, terms)),
				),
		],
		trailing: tag(h, record.doc),
	}
}

const byGroupRank = Order.mapInput(Order.Number, ([group]: readonly [string, unknown]) => groupRank(group))

const groupsOf = (
	h: H,
	model: Model,
	hits: Option.Option<ReadonlyArray<SearchHit>>,
): ReadonlyArray<CommandGroupData<Message>> => {
	const icons: Icons = Option.match(model.index, { onNone: () => ({}), onSome: (index) => index.icons })
	return Option.match(hits, {
		onSome: (hits) => {
			const terms = queryTerms(model.query)
			return [{ items: Arr.map(hits, (hit) => hitItem(h, hit, terms, icons)) }]
		},
		onNone: () =>
			Option.match(model.index, {
				onNone: () => [],
				onSome: (index) =>
					Arr.map(
						Arr.sort(Rec.toEntries(Arr.groupBy(index.docs, (doc) => doc.group)), byGroupRank),
						([group, docs]) => ({
							label: group,
							labelClassName: "flex items-center gap-1.5",
							labelLeading: Option.getOrUndefined(
								svgIcon(h, index.icons[`group:${group}`], "text-primary/80 [&_svg]:size-3"),
							),
							items: Arr.map(docs, (doc) => pageItem(h, doc, index.icons)),
						}),
					),
			}),
	})
}

const QUICKSTART_LINK = "underline underline-offset-2 hover:text-fg"

const noResults = (h: H, query: string) =>
	CommandEmpty(h, {}, [
		h.p.children("No results for “", query, "”."),
		h.p
			.class("mt-1.5 text-xs opacity-70")
			.children(
				"Try a framework or signal name, or open the ",
				h.a
					.attrs({ href: "/docs/getting-started/quickstart", class: QUICKSTART_LINK })
					.children("quickstart"),
				" or the ",
				h.a
					.attrs({ href: "/docs/instrumentation", class: QUICKSTART_LINK })
					.children("instrumentation guides"),
				".",
			),
	])

/** The empty list before the index is there: a missing index says nothing about the docs. */
const noIndex = (h: H, isLoading: boolean) =>
	CommandEmpty(h, {}, [
		h.p.children(
			isLoading
				? "Loading the docs index…"
				: "Search could not load. Close it and open it again to retry.",
		),
	])

const TOUCH_HIDDEN = "flex items-center gap-1.5 [@media(hover:none)]:hidden"

const palette = (
	h: H,
	list: ComboboxViewParts,
	dialog: DialogParts,
	model: Model,
	groups: ReadonlyArray<CommandGroupData<Message>>,
	isEmpty: boolean,
): ReadonlyArray<Content> => [
	CommandInput(h, list, { placeholder: "Search the docs…", hasDismissButton: true }),
	CommandList(h, list, groups, {
		isUnfiltered: true,
		itemClassName: ITEM_CLASS,
		listClassName: "not-empty:pb-3",
		onClickItem: () => DocsSearchMessage.ClickedHit(),
		hasMeasuredScrollbar: true,
		empty: Option.isNone(model.index)
			? noIndex(h, model.isLoading)
			: isEmpty
				? noResults(h, model.query)
				: undefined,
	}).onMount(MeasureCommandList({})),
	// Key hints on a keyboard; on touch a slim footer with a close button.
	CommandFooter(h, { className: "py-2.5 text-fg/75" }, [
		h.span
			.class(cn(TOUCH_HIDDEN, isEmpty && "invisible"))
			.children(h.kbd.class("font-medium text-fg").children("↵"), " to open"),
		h.span.class(TOUCH_HIDDEN).children(h.kbd.class("font-medium text-fg").children("esc"), " to close"),
		dialog.close(
			h.button
				.attrs({
					type: "button",
					class: "ms-auto hidden rounded-md px-2 py-1 text-fg/75 hover:text-fg [@media(hover:none)]:inline-flex",
				})
				.children("Close"),
		),
	]),
	CommandHiddenInput(h, list),
]

// Focus ring as the kit's buttons draw it (`buttonStyles`), shown for keyboard focus only.
const TRIGGER_CLASS =
	"flex h-7 items-center gap-2 rounded-lg border border-border px-2 text-fg-muted text-xs outline-none hover:border-fg-muted/40 hover:text-fg focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background sm:w-56"

/** The dialog's popup inside its list's Combobox, keyed per open so each starts from an empty query. */
const palettePopup = (h: H, dialog: DialogParts, model: Model) => {
	const hits = hitsOf(model)
	const groups = groupsOf(h, model, hits)
	const isEmpty = Option.isSome(hits) && hits.value.length === 0
	return Combobox(h, {
		key: `${LIST_ID}-${model.opening}`,
		props: {
			id: LIST_ID,
			mode: "autocomplete",
			items: commandValues(groups),
			selected: [],
			isUnfiltered: true,
			autoHighlight: true,
			initialOpen: true,
		},
		onEmit: (event) =>
			event._tag === "ChangedInput"
				? DocsSearchMessage.ChangedQuery({ query: event.value })
				: event._tag === "ChangedValue"
					? DocsSearchMessage.PickedHit({ url: event.value })
					: undefined,
		view: (list) =>
			DialogPortal(h, dialog, {
				ariaLabel: "Search the docs",
				className: "max-h-[calc(100dvh-6rem)] sm:max-h-105",
			})
				?.onMount(RevealHighlighted({}))
				.children(palette(h, list, dialog, model, groups, isEmpty)) ?? h.text(""),
	})
}

const DocsSearchView = (h: H, model: Model) =>
	Dialog(h, {
		key: PALETTE_ID,
		props: { id: PALETTE_ID, kind: "command-dialog", open: model.isOpen },
		onEmit: (event) =>
			event._tag === "RequestedOpen"
				? DocsSearchMessage.RequestedOpen()
				: DocsSearchMessage.RequestedClose(),
		view: (dialog) =>
			h.div.class("contents").children(
				dialog
					.trigger(h.button)
					.attrs({ type: "button", "aria-label": "Search docs", class: TRIGGER_CLASS })
					.onMount(ListenForShortcuts({}))
					.children(
						IconTree(h, MagnifierIcon, "MagnifierIcon", { className: "size-3.5 shrink-0" }),
						h.span.class("hidden sm:inline").children("Search docs"),
						h.kbd
							.class(
								"ml-auto hidden font-mono font-medium text-[10px] text-fg-muted/70 sm:inline",
							)
							.children("⌘K"),
					),
				palettePopup(h, dialog, model),
			),
	})

const DocsSearchProps = Schema.Struct({})

const DocsSearchRoot = Html.component({
	name: "DocsSearch",
	props: DocsSearchProps,
	model: DocsSearchModel,
	message: DocsSearchMessage,
}).make({
	init: () => ({ isOpen: false, opening: 0, query: "", index: Option.none(), isLoading: false }),
	update: ($, message) => {
		const next = step($.model, message)
		return $.set(next.model).run(...(next.commands ?? []))
	},
	view: (h, model) => DocsSearchView(h, model),
})

export const DocsSearch = makeIsland({ component: DocsSearchRoot, Props: DocsSearchProps })
