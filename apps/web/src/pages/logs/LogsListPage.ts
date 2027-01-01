/**
 * `/logs`: the shared logs explorer pieces (rail, volume strip, stream, chips, sheet), framed by
 * the dashboard's header (time range, live tail, saved views, the advanced filter) and the
 * sheet's Infrastructure tab. One instance per org; search changes arrive as props.
 */
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { isDialogOpen, isEditableTarget } from "@maple/ui/lib/keyboard"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { isSameFailure, type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { presenceOf, type SignalPresences } from "@maple/views/data/signal-presence"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Kbd } from "@maple/views/kit/Display"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { ExcludedEmptyHint } from "@maple/views/kit/filters/ExcludedEmptyHint"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { addLogAttributeFilter } from "@maple/views/lib/log-attribute-filters"
import { parseLogsWhereClause, applyLogsWhereClause } from "@maple/views/logs/explorer/advanced-filter-sync"
import { facetsArgs, listArgs, volumeArgs } from "@maple/views/logs/explorer/input"
import { LogsFilterChips } from "@maple/views/logs/explorer/LogsFilterChips"
import { LogsRail, LogsRailEvents, RetryLogFacets } from "@maple/views/logs/explorer/LogsRail"
import {
	LogsStreamArea,
	LogsStreamAreaEvents,
	RetryLogPatterns,
} from "@maple/views/logs/explorer/LogsStreamArea"
import { LogsVolume, LogsVolumeEvents } from "@maple/views/logs/explorer/LogsVolume"
import {
	editedQuery,
	excludedValues,
	hasActiveFilters,
	LogsQuery,
	logsQueryOf,
	modeOf,
	withoutExclusions,
	withoutFilters,
} from "@maple/views/logs/explorer/query"
import {
	logQueriesLayer,
	ReadLogAttributeKeys,
	ReadLogFacets,
	ReadLogSourceFeatures,
	ReadLogVolume,
	RefreshLogs,
	SearchLogs,
} from "@maple/views/logs/queries"
import { LogSheet, LogSheetEvents } from "@maple/views/logs/sheet/LogSheet"
import { LogRecord } from "@maple/views/kit/logs/log-row-view"
import { ToastType } from "@maple/views/kit/toast.helpers"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Duration, Effect, Option, Schema, Stream, Queue } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { pollTicks } from "../../data/poll"
import { lookupField, names } from "../../kit/autocomplete-lookups"
import { docsUrl } from "../../kit/docs"
import { memoHref, readSearch, searchParamsOf } from "../../kit/saved-views/state"
import { canWidenTimeRange, searchPreset, WIDEN_TIME_PRESET } from "../../kit/time-controls"
import { PRESET_VALUES } from "../../kit/time-range-picker"
import { logAlertHref } from "./log-alert"
import { LOG_PAGE_PATH, logTraceHref } from "./log-links"
import { resolveRefreshIntervalSeconds } from "../../route/dashboard-controls"
import { AppRoute, hrefOf } from "../../route"
import { LogsSearch } from "../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { nativePageProps } from "../../context"
import {
	ADVANCED_TEXTAREA_CLASS,
	AdvancedFilterButton,
	AdvancedFilterDialog,
	AppliedWhereClause,
} from "../../kit/AdvancedFilter"
import { reportRails } from "../../chrome"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import { FILTER_RAIL } from "../../outbox"
import { InfraCorrelationPanelNoDeps } from "../../kit/InfraCorrelationPanel"
import { RefreshControls } from "../../kit/RefreshControls"
import { SavedViewsEvents, savedViewsLayers, SavedViewsNoDeps } from "../../kit/SavedViews"
import { SetupPrompt, setupPromptLayers } from "../../kit/SetupPrompt"
import { SignalEmptyState } from "../../kit/SignalEmptyState"
import { TimeControls } from "../../kit/TimeControls"
import {
	rejectedRangeTitle,
	TimeRangePicker,
	TimeRangePickerEvents,
	TimeSearchPatch,
} from "../../kit/TimeRangePicker"
import { WhereFieldEvents, WhereFieldNoDeps } from "../../kit/WhereField"
import { ReadSignalPresence } from "../../queries/users"
import { ReadCorrelationSeries, ResolveCorrelationWindow } from "../../queries/infra-correlation"
import { ReadResourceAttributeKeys, ResolveLogsWindow } from "../../queries/logs-list"
import { ReadWhereKeyValues } from "../../queries/where-values"
import {
	DEFAULT_PRESET,
	hasInfraCorrelations,
	LOG_LINKS,
	logsHref,
	type Search,
	type SearchInput,
	withPreset,
} from "./list-search"
import { copiedToast } from "./toasts"

export const LogsListProps = nativePageProps({ search: LogsSearch })
export type LogsListProps = typeof LogsListProps.Type

/** The one where field the advanced dialog holds, and its textarea. */
const ADVANCED_ID = "logs-advanced-filter"
const ADVANCED_TEXTAREA_ID = "logs-advanced-where"

export const LogsListModel = Schema.Struct({
	/** Reloads so far (non-zero stops snapping) and the 600 ms spinner. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** The stream's report: hovering, scrolled or expanding, and whether it left the top. */
	isInspecting: Schema.Boolean,
	isScrolledAway: Schema.Boolean,
	/** A new value sends the stream back to its newest rows. */
	latestKey: Schema.Number,
	/** The sheet's log, kept while the sheet animates out, and its row in the stream. */
	sheetLog: Schema.NullOr(LogRecord),
	sheetIndex: Schema.NullOr(Schema.Number),
	isSheetOpen: Schema.Boolean,
	/** One opening of the sheet from the list: a new one starts on the Attributes tab. */
	sheetSession: Schema.Number,
	isAdvancedOpen: Schema.Boolean,
	advancedDraft: Schema.String,
	/** The tab the sheet first mounts on (a lab state); Attributes when absent. */
	sheetTab: Schema.optional(Schema.String),
})
export type LogsListModel = typeof LogsListModel.Type

const AttributeFilter = {
	source: Schema.Literals(["log", "resource"]),
	key: Schema.String,
	value: Schema.String,
	negated: Schema.Boolean,
}

export const LogsListMessage = UiSchema.TaggedEnum({
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	TickedAutoRefresh: {},
	ClickedJumpToLatest: {},
	ClickedResetTimeRange: {},
	ClickedWidenRange: {},
	/** The empty state's actions. */
	ClickedClearSearch: {},
	ClickedClearFilters: {},
	ClickedClearExclusions: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	PickedRefreshInterval: { seconds: Schema.Number },
	/** A filter, the search, a column, the mode or a pattern: the URL follows `query`. */
	ChangedQuery: { query: LogsQuery },
	ChoseVolumeRange: { startTime: Schema.String, endTime: Schema.String },
	ClickedClearNamespacePin: {},
	OpenedLog: { log: LogRecord, index: Schema.Number },
	ChangedInspecting: { isInspecting: Schema.Boolean, isScrolledAway: Schema.Boolean },
	RequestedCloseSheet: {},
	SelectedSheetLog: { log: LogRecord },
	ChoseSheetAttributeFilter: AttributeFilter,
	Copied: { label: Schema.UndefinedOr(Schema.String), isOk: Schema.Boolean },
	OpenedView: { url: Schema.String },
	RequestedViewsToast: {
		type: ToastType,
		title: Schema.String,
		description: Schema.String,
	},
	/** The Advanced filter button, or `F` while nothing has focus. */
	ClickedAdvancedFilter: {},
	RequestedCloseAdvanced: {},
	ChangedAdvancedDraft: { value: Schema.String },
	SubmittedAdvanced: {},
	ClickedClearAdvanced: {},
	/** The applied clause panel's clear button. */
	ClickedClearWhereClause: {},
	/** The filter rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type LogsListMessage = typeof LogsListMessage.Type

/** How long Reload shows its spinner. */
export const CompleteLogsReloadSpin = Command.make(
	"logs/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), LogsListMessage.CompletedReloadSpin({ version })),
)

/** `F` opens the advanced filter while no field has focus and no dialog is open. */
const advancedFilterKey: Stream.Stream<LogsListMessage> = Stream.callback<LogsListMessage>((queue) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const onKeyDown = (event: KeyboardEvent) => {
				if (
					(event.key === "f" || event.key === "F") &&
					!event.metaKey &&
					!event.ctrlKey &&
					!event.altKey &&
					!event.shiftKey &&
					!isEditableTarget(event.target) &&
					!isDialogOpen()
				) {
					event.preventDefault()
					Queue.offerUnsafe(queue, LogsListMessage.ClickedAdvancedFilter())
				}
			}
			document.addEventListener("keydown", onKeyDown)
			return onKeyDown
		}),
		(onKeyDown) => Effect.sync(() => document.removeEventListener("keydown", onKeyDown)),
	),
)

const viewHref = memoHref((state) =>
	hrefOf(AppRoute.Logs({ search: readSearch(LogsSearch, state.search, {}) })),
)

/** What the explorer pieces read from the page: the URL's query, the window, the org and the pin. */
export const explorerInputOf = (
	props: LogsListProps,
	window: AsyncResult.AsyncResult<{ window: { startTime: string; endTime: string } }>,
) => ({
	scope: props.context.orgId,
	query: logsQueryOf(props.search),
	window: AsyncResult.isSuccess(window)
		? { startTime: window.value.window.startTime, endTime: window.value.window.endTime }
		: null,
	pinnedNamespace: props.context.pinnedNamespace,
	timeZone: props.context.timeZone,
})

type Features = AsyncResult.AsyncResult<{ readonly hasPatterns: boolean }>

/** Whether the main read is the list: a patterns URL waits for the source to say it mines them. */
const isListRead = (query: LogsQuery, features: Features): boolean =>
	modeOf(query) !== "patterns" || (AsyncResult.isSuccess(features) && !features.value.hasPatterns)

const LogsListDef = Html.component({
	name: "LogsListPage",
	props: LogsListProps,
	model: LogsListModel,
	message: LogsListMessage,
	queries: {
		window: {
			query: ResolveLogsWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		features: { query: ReadLogSourceFeatures, args: () => ({}) },
		// The stream's own reads, shared by args: the page reads whether they are empty or failed.
		list: {
			query: SearchLogs,
			args: ({ props, queries }) =>
				isListRead(logsQueryOf(props.search), queries.features)
					? listArgs(explorerInputOf(props, queries.window))
					: undefined,
		},
		volume: {
			query: ReadLogVolume,
			args: ({ props, queries }) => volumeArgs(explorerInputOf(props, queries.window)),
		},
		facets: {
			query: ReadLogFacets,
			args: ({ props, queries }) => facetsArgs(explorerInputOf(props, queries.window)),
		},
		attributeKeys: {
			query: ReadLogAttributeKeys,
			args: ({ props, queries }) => {
				const input = explorerInputOf(props, queries.window)
				return input.window === null ? undefined : { scope: input.scope, ...input.window }
			},
		},
		presence: { query: ReadSignalPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
		resourceKeys: {
			query: ReadResourceAttributeKeys,
			args: ({ props, model, queries }) =>
				model.isAdvancedOpen && AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							window: queries.window.value.window,
							signal: "logs" as const,
						}
					: undefined,
		},
	},
})

type Queries = Parameters<Parameters<typeof LogsListDef.view>[0]>[0]["queries"]
type H = Html.H<LogsListMessage>

const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.isFailure(result)
		? Option.getOrElse(AsyncResult.error(result), () => toLoadFailure(result.cause))
		: null

/** The list's error panel already explains a failure the volume strip shares. */
const isSharedFailure = (queries: Queries): boolean => {
	const list = failureOf(queries.list)
	const volume = failureOf(queries.volume)
	return list !== null && volume !== null && isSameFailure(list, volume)
}

const presenceData = (presence: Queries["presence"]): AsyncData.AsyncData<SignalPresences, LoadFailure> =>
	AsyncResult.matchWithError(presence, {
		onInitial: () => AsyncData.Loading(),
		onError: (error) => AsyncData.Failure({ error }),
		onDefect: (defect) => AsyncData.Failure({ error: toLoadFailure(defect) }),
		onSuccess: ({ value }) => AsyncData.Success({ data: value }),
	})

/** Unfiltered and the org never sent logs: the setup state is the answer, whatever the list says. */
const isNeverReceived = (search: Search, queries: Queries): boolean =>
	presenceOf(presenceData(queries.presence), "logs").status === "absent" &&
	!hasActiveFilters(logsQueryOf(search))

/** The tail holds while the sheet shows a row, or while the reader hovers or scrolls. */
const isInspectingOf = (model: LogsListModel, queries: Queries): boolean =>
	model.isInspecting ||
	(model.isSheetOpen && AsyncResult.isSuccess(queries.list) && queries.list.value.items.length > 0)

/** The cadence in effect: off for a custom range, which has nothing new to tail. */
const refreshSecondsOf = (search: Search): number =>
	searchPreset(search, DEFAULT_PRESET) === undefined
		? 0
		: resolveRefreshIntervalSeconds(search.refresh, undefined)

const ExclusionsHint = (h: H, search: Search) =>
	ExcludedEmptyHint(h, {
		excluded: excludedValues(logsQueryOf(search)),
		onClear: LogsListMessage.ClickedClearExclusions(),
		className: "max-w-lg",
	})

/** A search term or trace scope explains the emptiness better than presence can. */
const SearchEmpty = (h: H, search: Search) => {
	const { traceId } = search
	return VStack(h, {
		gap: "2",
		align: "center",
		justify: "center",
		className: "min-h-48 rounded-md border px-6 py-6 text-center",
	}).children(
		Typography(h, { size: "sm", tone: "muted" }).children(
			...(traceId
				? [
						"No logs on trace",
						" ",
						Typography(h, { tone: "foreground", mono: true, className: "break-all" }).children(
							traceId,
						),
						" in this window",
					]
				: [
						"No log message contains",
						" ",
						Typography(h, { tone: "foreground", mono: true, className: "break-all" }).children(
							"“",
							search.search ?? "",
							"”",
						),
						" in this window",
					]),
		),
		traceId &&
			VStack(h, {
				gap: "2",
				align: "center",
				as: "span",
				className: "max-w-md text-xs text-muted-foreground",
			}).children(
				"Logs link to a trace when your logger bridge runs inside the active span.",
				DocsLink(h, docsUrl("logs")),
			),
		HStack(h, { gap: "3" }).children(
			canWidenTimeRange(search, DEFAULT_PRESET) &&
				Button(h, { variant: "outline", size: "xs" }, ["Widen time range"]).on(
					"click",
					LogsListMessage.ClickedWidenRange(),
				),
			Button(h, { variant: "link", size: "xs" }, ["Clear search"]).on(
				"click",
				LogsListMessage.ClickedClearSearch(),
			),
		),
		ExclusionsHint(h, search),
	)
}

/** What the stream draws under its toolbar when nothing matched or the org never sent logs. */
const EmptyBody = (h: H, search: Search, queries: Queries, context: LogsListProps["context"]) =>
	search.search || search.traceId
		? SearchEmpty(h, search)
		: h.div.class("rounded-md border").children(
				SignalEmptyState(h, {
					signal: "logs",
					presence: presenceOf(presenceData(queries.presence), "logs"),
					nowMs: AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0,
					timeZone: context.timeZone,
					isFiltered: hasActiveFilters(logsQueryOf(search)),
					onClearFilters: LogsListMessage.ClickedClearFilters(),
					onWidenRange: canWidenTimeRange(search, "")
						? LogsListMessage.ClickedWidenRange()
						: undefined,
					detail: ExclusionsHint(h, search),
					prompt: SetupPrompt(h, { key: "setup-prompt", props: { orgId: context.orgId } }),
				}),
			)

/** Why the tail holds still, then the refresh split button. */
const LiveControls = (h: H, model: LogsListModel, queries: Queries, seconds: number) => {
	const isPaused = seconds > 0 && isInspectingOf(model, queries)
	return HStack(h, { gap: "2" }).children(
		h.output.class(hstackClass({ gap: "2" })).children(
			isPaused &&
				HStack(h, {
					gap: "1.5",
					as: "span",
					className: typographyClass({ size: "xs", tone: "muted" }),
				}).children(Icon(h, "MediaPauseIcon", { size: 12 }), "Paused while you inspect"),
			isPaused &&
				model.isScrolledAway &&
				Button(h, { variant: "ghost", size: "xs" }, [
					Icon(h, "ArrowUpIcon", { size: 24 }),
					"Jump to latest",
				]).on("click", LogsListMessage.ClickedJumpToLatest()),
		),
		RefreshControls(h, {
			id: "logs-refresh-menu",
			seconds,
			savedDefault: undefined,
			isReloading: model.isReloading,
			onReload: LogsListMessage.ClickedReload(),
			onPickedInterval: (picked) => LogsListMessage.PickedRefreshInterval({ seconds: picked }),
		}),
	)
}

const HeaderActions = (h: H, model: LogsListModel, props: LogsListProps, queries: Queries) => {
	const { search } = props
	// A custom range is a fixed window: nothing new to tail, so the cadence hides (the URL keeps it).
	const isCustomRange = searchPreset(search, DEFAULT_PRESET) === undefined
	const window = AsyncResult.isSuccess(queries.window) ? queries.window.value.window : null
	return HStack(h, { gap: "2", wrap: true }).children(
		SavedViewsNoDeps(h, {
			key: "logs-saved-views",
			props: {
				id: "logs-views",
				surface: "logs",
				current: { search: searchParamsOf(search) },
				hrefOf: viewHref,
			},
			onEmit: (event) =>
				SavedViewsEvents.match(event, {
					OpenedView: ({ url }) => LogsListMessage.OpenedView({ url }),
					RequestedToast: (toast) => LogsListMessage.RequestedViewsToast(toast),
				}),
		}),
		...Arr.map(Arr.fromOption(logAlertHref(logsQueryOf(search), props.context.pinnedNamespace)), (href) =>
			LinkButton(h, { variant: "outline", size: "sm", href }, [
				Icon(h, "BellIcon"),
				h.span.class("hidden sm:inline").children("Create alert"),
			])
				.key("logs-create-alert")
				.attr("aria-label", "Create alert"),
		),
		AdvancedFilterButton(h, {
			isActive: (search.whereClause ?? "") !== "",
			onClick: LogsListMessage.ClickedAdvancedFilter(),
		}),
		TimeControls(h, {
			search,
			defaultPreset: DEFAULT_PRESET,
			window,
			timeZone: props.context.timeZone,
			onReset: LogsListMessage.ClickedResetTimeRange(),
			onReload: LogsListMessage.ClickedReload(),
			isReloading: model.isReloading,
			reloadControls: isCustomRange
				? undefined
				: LiveControls(h, model, queries, refreshSecondsOf(search)),
			trigger: (label) =>
				TimeRangePicker(h, {
					key: "logs-time-range",
					props: {
						id: "logs-time-range",
						label,
						selectedPreset: searchPreset(search, DEFAULT_PRESET),
						presets: PRESET_VALUES,
						startTime: search.startTime,
						endTime: search.endTime,
					},
					onEmit: (event) =>
						TimeRangePickerEvents.match(event, {
							PickedRange: ({ patch }) => LogsListMessage.PickedTimeRange({ patch }),
							RejectedRange: ({ maxRangeSeconds }) =>
								LogsListMessage.RejectedTimeRange({ maxRangeSeconds }),
						}),
				}),
		}),
	)
}

const changed = (query: LogsQuery) => LogsListMessage.ChangedQuery({ query })

/** The advanced filter dialog: the where editor over the logs vocabulary, Apply and Clear. */
const AdvancedDialog = (h: H, model: LogsListModel, queries: Queries) => {
	const facets = AsyncResult.isSuccess(queries.facets) ? queries.facets.value : undefined
	const window = AsyncResult.isSuccess(queries.window) ? queries.window.value.window : null
	return AdvancedFilterDialog(h, {
		id: ADVANCED_ID,
		open: model.isAdvancedOpen,
		onClose: LogsListMessage.RequestedCloseAdvanced(),
		description: [
			"Write SQL-like queries to filter logs by service, severity, body or any attribute. Press ",
			Kbd(h).children("Enter"),
			" to apply.",
		],
		onSubmit: LogsListMessage.SubmittedAdvanced(),
		onClear: LogsListMessage.ClickedClearAdvanced(),
		editor: WhereFieldNoDeps(h, {
			key: ADVANCED_TEXTAREA_ID,
			props: {
				id: ADVANCED_TEXTAREA_ID,
				value: model.advancedDraft,
				ariaLabel: "Advanced logs where clause",
				placeholder: 'service.name = "checkout" AND severity != "DEBUG"',
				rows: 8,
				className: "w-full",
				textareaClassName: ADVANCED_TEXTAREA_CLASS,
				dataSource: "logs",
				scope: "log_search",
				values: {
					services: names(facets?.services),
					severities: names(facets?.severities),
					environments: names(facets?.deploymentEnvs),
					namespaces: names(facets?.namespaces),
					attributeKeys: names(
						AsyncResult.isSuccess(queries.attributeKeys)
							? queries.attributeKeys.value
							: undefined,
					),
					resourceAttributeKeys: [
						...lookupField(
							AsyncResult.isSuccess(queries.resourceKeys)
								? queries.resourceKeys.value
								: undefined,
							"keys",
						),
					],
				},
				// The logs' own resources; log attribute values have no lookup.
				lookups: {
					attr: null,
					resource: window === null ? null : { _tag: "Resource", source: "logs", ...window },
				},
				isPortaled: true,
			},
			onEmit: (event) =>
				WhereFieldEvents.match(event, {
					RequestedExpression: ({ expression }) =>
						LogsListMessage.ChangedAdvancedDraft({ value: expression }),
					PressedEnterWithoutList: () => LogsListMessage.SubmittedAdvanced(),
				}),
		}),
		warnings: parseLogsWhereClause(model.advancedDraft).warnings,
	})
}

/** The page for a Model, its props and its reads: the component's view. */
export const LogsListView = (h: H, model: LogsListModel, props: LogsListProps, queries: Queries) => {
	const { search } = props
	const { timeZone, pinnedNamespace, orgId } = props.context
	const query = logsQueryOf(search)
	const input = explorerInputOf(props, queries.window)
	const whereClause = search.whereClause ?? ""
	const log = model.sheetLog
	return h.div.class("contents").children(
		DashboardPage(
			h,
			{
				title: "Logs",
				description: "Every log line your services send, newest first.",
				filters: LogsRail(h, {
					key: "logs-explorer-rail",
					props: { ...input, mainFailure: failureOf(queries.list) },
					onEmit: (event) =>
						LogsRailEvents.match(event, {
							ChangedQuery: ({ query: next }) => changed(next),
							RequestedClearNamespacePin: () => LogsListMessage.ClickedClearNamespacePin(),
						}),
				}),
				actions: HeaderActions(h, model, props, queries),
				rails: railSheetsOf(props, LogsListMessage.ClosedRailSheet()),
				sticky: isSharedFailure(queries)
					? undefined
					: LogsVolume(h, {
							key: "logs-explorer-volume",
							props: { ...input, canSelectRange: true },
							onEmit: (event) =>
								LogsVolumeEvents.match(event, {
									ChoseTimeRange: (range) => LogsListMessage.ChoseVolumeRange(range),
								}),
						}),
				fill: true,
				isScrolled: model.isScrolledAway,
			},
			[
				VStack(h, { grow: true, className: "min-h-0 p-4" }).children(
					whereClause !== "" &&
						AppliedWhereClause(h, {
							whereClause,
							onClear: LogsListMessage.ClickedClearWhereClause(),
						}),
					LogsFilterChips(h, { query, pinnedNamespace, onChange: changed }),
					LogsStreamArea(h, {
						key: "logs-explorer-stream",
						props: {
							...input,
							id: "logs",
							links: LOG_LINKS,
							selectedIndex: model.isSheetOpen ? model.sheetIndex : null,
							latestKey: String(model.latestKey),
							// A workspace that never sent logs gets its setup state without waiting on the stream.
							showsEmpty:
								isNeverReceived(search, queries) && !AsyncResult.isSuccess(queries.list),
						},
						onEmit: (event) =>
							LogsStreamAreaEvents.match(event, {
								ChangedQuery: ({ query: next }) => changed(next),
								OpenedLog: ({ log: opened, index }) =>
									LogsListMessage.OpenedLog({ log: opened, index }),
								ChangedInspecting: (report) => LogsListMessage.ChangedInspecting(report),
								SettledMainRead: () => undefined,
							}),
						slots: { empty: EmptyBody(h, search, queries, props.context) },
					}),
				),
			],
		),
		LogSheet(h, {
			key: "logs-detail",
			props: {
				id: "logs-detail",
				log,
				open: model.isSheetOpen,
				isPage: false,
				session: String(model.sheetSession),
				scope: orgId,
				pinnedNamespace,
				hasInfra: log !== null && hasInfraCorrelations(log),
				timeZone,
				canFilter: true,
				logPagePath: LOG_PAGE_PATH,
				traceHref: logTraceHref,
				initialTab: model.sheetTab,
			},
			onEmit: (event) =>
				LogSheetEvents.match(event, {
					RequestedClose: () => LogsListMessage.RequestedCloseSheet(),
					Copied: ({ label, isOk }) => LogsListMessage.Copied({ label, isOk }),
					ChoseAttributeFilter: (filter) => LogsListMessage.ChoseSheetAttributeFilter(filter),
					SelectedLog: ({ log: picked }) => LogsListMessage.SelectedSheetLog({ log: picked }),
				}),
			slots: {
				// Keyed by the log: another log remounts the panel on its own window.
				infrastructure: InfraCorrelationPanelNoDeps(h, {
					key: `logs-detail-infra-${model.sheetSession}-${log?.timestamp ?? ""}`,
					props: {
						orgId,
						resourceAttributes: { ...log?.resourceAttributes },
						anchor: log?.timestamp ?? "",
						spanDurationMs: 0,
						timeZone,
					},
				}),
			},
		}),
		AdvancedDialog(h, model, queries),
	)
}

export const initialLogsListModel: LogsListModel = {
	refreshVersion: 0,
	isReloading: false,
	isInspecting: false,
	isScrolledAway: false,
	latestKey: 0,
	sheetLog: null,
	sheetIndex: null,
	isSheetOpen: false,
	sheetSession: 0,
	isAdvancedOpen: false,
	advancedDraft: "",
}

const navigate = (search: SearchInput, isReplace = false) =>
	Navigate.make({ url: logsHref(search), isReplace })

/** The clause's text stays only while every param it sets still holds what it says. */
const withoutStaleClause = (search: Search): Search =>
	search.whereClause === undefined ||
	logsHref(applyLogsWhereClause(search, search.whereClause)) === logsHref(search)
		? search
		: { ...search, whereClause: undefined }

export const LogsListPageNoDeps = LogsListDef.make({
	init: () => initialLogsListModel,
	update: {
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshLogs.make({}))
				.run(CompleteLogsReloadSpin.make({ version: refreshVersion }))
		},
		TickedAutoRefresh: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshLogs.make({}))
				.run(CompleteLogsReloadSpin.make({ version: refreshVersion }))
		},
		ClickedJumpToLatest: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({
				refreshVersion,
				isReloading: true,
				latestKey: Num.increment($.model.latestKey),
			})
				.run(RefreshLogs.make({}))
				.run(CompleteLogsReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) => $.run(navigate(withPreset($.props.search, DEFAULT_PRESET))),
		ClickedWidenRange: ($) => $.run(navigate(withPreset($.props.search, WIDEN_TIME_PRESET))),
		ClickedClearSearch: ($) => {
			const query = logsQueryOf($.props.search)
			const cleared = editedQuery(query, { ...query, search: undefined, traceId: undefined })
			return $.run(navigate({ ...$.props.search, ...cleared }))
		},
		ClickedClearFilters: ($) =>
			$.run(navigate({ ...$.props.search, ...withoutFilters(logsQueryOf($.props.search)) })),
		ClickedClearExclusions: ($) =>
			$.run(navigate({ ...$.props.search, ...withoutExclusions(logsQueryOf($.props.search)) })),
		PickedTimeRange: ($, { patch }) => $.run(navigate({ ...$.props.search, ...patch })),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		// The cadence lives in `?refresh=`, written in place.
		PickedRefreshInterval: ($, { seconds }) =>
			$.run(navigate({ ...$.props.search, refresh: seconds === 0 ? undefined : seconds }, true)),
		ChangedQuery: ($, { query }) => $.run(navigate(withoutStaleClause({ ...$.props.search, ...query }))),
		// Absolute bounds; a push, so Back returns to the window the drag started in.
		ChoseVolumeRange: ($, range) =>
			$.run(navigate({ ...$.props.search, ...range, timePreset: undefined })),
		ClickedClearNamespacePin: ($) => $.run(PinNamespace.make({ maybeNamespace: Option.none() })),
		OpenedLog: ($, { log, index }) =>
			$.evolve({
				sheetLog: log,
				sheetIndex: index,
				isSheetOpen: true,
				sheetSession: Num.increment($.model.sheetSession),
			}),
		ChangedInspecting: ($, { isInspecting, isScrolledAway }) =>
			$.evolve({ isInspecting, isScrolledAway }),
		RequestedCloseSheet: ($) => $.evolve({ isSheetOpen: false }),
		// A log picked from the trace or the context shows in the same sheet, on the same tab.
		SelectedSheetLog: ($, { log }) => $.evolve({ sheetLog: log, sheetIndex: null }),
		ChoseSheetAttributeFilter: ($, filter) =>
			$.run(
				navigate({
					...$.props.search,
					attrs: addLogAttributeFilter($.props.search.attrs, filter),
				}),
			),
		Copied: ($, { label, isOk }) => $.run(ShowToast.make(copiedToast(label, isOk))),
		OpenedView: ($, { url }) => $.run(Navigate.make({ url, isReplace: false })),
		// The app's toast has no default or loading tone: those read as information.
		RequestedViewsToast: ($, { type, title, description }) =>
			$.run(
				ShowToast.make({
					type: type === "default" || type === "loading" ? "info" : type,
					title,
					description,
				}),
			),
		ClickedAdvancedFilter: ($) =>
			$.model.isAdvancedOpen
				? $.model
				: $.evolve({ isAdvancedOpen: true, advancedDraft: $.props.search.whereClause ?? "" }),
		RequestedCloseAdvanced: ($) => $.evolve({ isAdvancedOpen: false }),
		ChangedAdvancedDraft: ($, { value }) => $.evolve({ advancedDraft: value }),
		// The clause (and the params it sets) into the URL; the rail's search box follows `body`.
		SubmittedAdvanced: ($) =>
			$.evolve({ isAdvancedOpen: false }).run(
				navigate(applyLogsWhereClause($.props.search, $.model.advancedDraft)),
			),
		ClickedClearAdvanced: ($) =>
			$.evolve({ isAdvancedOpen: false, advancedDraft: "" }).run(
				navigate(applyLogsWhereClause($.props.search, "")),
			),
		ClickedClearWhereClause: ($) =>
			$.evolve({ isAdvancedOpen: false }).run(navigate(applyLogsWhereClause($.props.search, ""))),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => {
		const seconds = isInspectingOf($.model, $.queries) ? 0 : refreshSecondsOf($.props.search)
		return [
			Subscription.make("logs-advanced-filter-key", $.model.isAdvancedOpen, (isOpen) =>
				isOpen ? Stream.empty : advancedFilterKey,
			),
			// Held while the reader inspects, paused while hidden or offline, off for a custom range.
			Subscription.make("logs-auto-refresh", seconds, (every) =>
				every > 0
					? Stream.map(pollTicks(Duration.seconds(every)), () =>
							LogsListMessage.TickedAutoRefresh(),
						)
					: Stream.empty,
			),
			reportRails(FILTER_RAIL),
		]
	},
	view: (h, model) => LogsListView(h, model, h.props, h.queries),
})

/** The page drawn at a given Model (a sheet or a dialog open), its reads live: tests and lab stills. */
export const logsListProbe = (model: LogsListModel) =>
	LogsListDef.make({
		init: () => model,
		update: ($) => $.model,
		view: (h, current) => LogsListView(h, current, h.props, h.queries),
	})

/** The page's own reads and its children's, each replaceable by a fixture. */
export const logsListDataLayers = [
	ResolveLogsWindow.layer,
	ReadSignalPresence.layer,
	ReadResourceAttributeKeys.layer,
	RefreshLogs.layer,
	RetryLogFacets.layer,
	RetryLogPatterns.layer,
	logQueriesLayer,
	ReadWhereKeyValues.layer,
	ResolveCorrelationWindow.layer,
	ReadCorrelationSeries.layer,
	...savedViewsLayers,
] as const

export const LogsListPage = LogsListPageNoDeps.pipe(
	Component.provide([...logsListDataLayers, ...setupPromptLayers, ...appRequestsLayer]),
)
