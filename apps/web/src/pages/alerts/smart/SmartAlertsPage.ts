/** `/alerts/smart`: where Smart Alerts sends pages and warnings for the org, and what it decided. */
import type { V2SmartAlertsShadowDecision } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { Component, Subscription, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { VStack } from "@maple/views/kit/Stack"
import { Array as Arr, Clock, Duration, Effect, Number as Num, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { appRequestsLayer, Navigate, ReconnectOrgCollections, toast } from "../../../app-requests"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { reportBreadcrumbs } from "../../../chrome"
import { isClerkAuthEnabled } from "../../../platform/auth-mode"
import { nativePageProps } from "../../../context"
import { pollTicks } from "../../../data/poll"
import { AiCardNotice } from "../../../kit/AiCardGate"
import { DashboardPage } from "../../../kit/DashboardPage"
import { destinationDataLayers } from "../../../kit/destination-dialog/data"
import { DestinationDialogNoDeps } from "../../../kit/destination-dialog/DestinationDialog"
import { destinationWriteLayers } from "../../../kit/destination-dialog/messages"
import { defaultDestinationForm } from "@maple/web-data/alerts/form-utils"
import { latestValueOf } from "../../../queries/result"
import { AlertIncidentRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { WatchEscalationDestinations } from "../../../queries/settings-automation"
import { rowsToAlertIncidentDocuments } from "@maple/web-data/collections/alerts"
import {
	GetSmartAlertsShadow,
	ListSmartAlertsDecisionsPage,
	ReadSmartAlertsSettings,
	RefreshSmartAlerts,
	SaveSmartAlertsSettings,
} from "../../../queries/smart-alerts"
import { SmartAlertsSearch } from "../../../route/search"
import { smartAlertsHref } from "../model/smart/data"
import { uniqueDecisions } from "../model/smart/decisions"
import {
	draftOfSettings,
	isSameDraft,
	paramsOfDraft,
	SettingsDraft,
	SettingsRow,
	withDestination,
	withoutDestination,
} from "../model/smart/settings"
import { ReadSmartAlertsClock, SmartAlertsMessage } from "./messages"
import {
	DecisionFilter,
	DECISIONS_HEADING_ID,
	DecisionsEmpty,
	DecisionsHeading,
	DecisionsSkeleton,
	DecisionsTable,
	kindOfFilter,
	Legend,
	LoadMore,
	OpenIncidentsCard,
	type OpenIncidentsStatus,
	type Paging,
	StatusLine,
	StatusLineSkeleton,
} from "./view"
import { Notifications, type SettingsAccess, type SettingsState } from "./view-settings"

export const SmartAlertsProps = nativePageProps({ search: SmartAlertsSearch })
export type SmartAlertsProps = typeof SmartAlertsProps.Type

export const SMART_ALERTS_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [
	{ label: "Alerts", href: "/alerts" },
	{ label: "Rules", href: "/alerts/rules" },
	{ label: "Maple AI Alerts" },
]

export const SmartAlertsModel = Schema.Struct({
	/** `Date.now()`, read on entry and on each live tick; 0 until then. */
	nowMs: Schema.Number,
	/** Later pages asked for by "Load more", and the filter they were asked under. */
	more: Schema.Struct({
		decision: Schema.NullOr(SmartAlertsShadowDecisionKind),
		cursors: Schema.Array(Schema.String),
	}),
	/** The destinations as edited, `null` while the form follows what is stored. */
	edits: Schema.NullOr(SettingsDraft),
	isSaving: Schema.Boolean,
	/** Why the last save failed; the next edit, save or discard clears it. */
	saveError: Schema.NullOr(Schema.String),
	brokenLogos: Schema.Array(Schema.String),
	/** Whether the inline "Add destination" dialog is open, and which list to assign it to on create. */
	destinationDialog: Schema.NullOr(
		Schema.Struct({
			target: Schema.NullOr(SettingsRow),
			opening: Schema.Number,
		}),
	),
	dialogOpenings: Schema.Number,
})
export type SmartAlertsModel = typeof SmartAlertsModel.Type

export const ENTRY_MODEL: SmartAlertsModel = {
	nowMs: 0,
	more: { decision: null, cursors: [] },
	edits: null,
	isSaving: false,
	saveError: null,
	brokenLogos: [],
	destinationDialog: null,
	dialogOpenings: 0,
}

const selectedOf = (props: SmartAlertsProps) => props.search.decision ?? null

/** The cursors that belong to the filter shown: another filter starts again from page one. */
const cursorsOf = (props: SmartAlertsProps, model: SmartAlertsModel): ReadonlyArray<string> =>
	model.more.decision === selectedOf(props) ? model.more.cursors : []

export const SmartAlertsDef = Html.component({
	name: "SmartAlertsPage",
	props: SmartAlertsProps,
	model: SmartAlertsModel,
	message: SmartAlertsMessage,
	queries: {
		status: { query: GetSmartAlertsShadow, args: ({ props }) => ({ orgId: props.context.orgId }) },
		/** Page one of the filter shown, then each "Load more" cursor. */
		pages: {
			queryMany: ListSmartAlertsDecisionsPage,
			args: ({ props, model }) => {
				const page = { orgId: props.context.orgId, decision: selectedOf(props) }
				return [
					{ ...page, cursor: null },
					...Arr.map(cursorsOf(props, model), (cursor) => ({ ...page, cursor })),
				]
			},
		},
		settings: { query: ReadSmartAlertsSettings, args: ({ props }) => ({ orgId: props.context.orgId }) },
		/** The org's alert destinations, the same ones alert rules send to. */
		destinations: {
			query: WatchEscalationDestinations,
			args: ({ props }) => ({
				orgId: props.context.orgId,
				loadTimeoutMs: DESTINATIONS_LOAD_TIMEOUT_MS,
			}),
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		incidents: {
			query: AlertIncidentRows,
			args: ({ props }) => ({
				orgId: props.context.orgId,
				loadTimeoutMs: DESTINATIONS_LOAD_TIMEOUT_MS,
			}),
		},
	},
})

type Queries = Parameters<Parameters<typeof SmartAlertsDef.view>[0]>[0]["queries"]
type PagesRead = Queries["pages"]

/** How long the destinations' live sync may load before the card says it is unavailable. */
const DESTINATIONS_LOAD_TIMEOUT_MS = 10_000

const READ_FAILURE = toLoadFailure("Maple AI Alerts couldn't be loaded.")

/** A read's failure, whether it failed or died. */
const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure =>
	AsyncResult.matchWithError(result, {
		onInitial: () => READ_FAILURE,
		onError: (failure) => failure,
		onDefect: (defect) => toLoadFailure(defect),
		onSuccess: () => READ_FAILURE,
	})

type FirstPage =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Ready" }>

const firstPageOf = (pages: PagesRead): FirstPage => {
	const first = pages[0]
	if (first === undefined) return { _tag: "Loading" }
	if (AsyncResult.isFailure(first.result)) return { _tag: "Failed", failure: failureOf(first.result) }
	return AsyncResult.isSuccess(first.result) ? { _tag: "Ready" } : { _tag: "Loading" }
}

/** The pages read in a row from the first: rows past one that failed or is loading would hide a gap. */
const readOf = (pages: PagesRead): ReadonlyArray<PagesRead[number]> =>
	Arr.takeWhile(pages, (entry) => AsyncResult.isSuccess(entry.result))

const rowsOf = (pages: PagesRead): ReadonlyArray<V2SmartAlertsShadowDecision> =>
	uniqueDecisions(
		Arr.flatMap(readOf(pages), (entry) =>
			AsyncResult.isSuccess(entry.result) ? entry.result.value.data : [],
		),
	)

/** The first later page that is not read yet, whichever page that is: it failed or is loading. */
const stoppedAtOf = (pages: PagesRead): PagesRead[number] | undefined => {
	const index = readOf(pages).length
	return index > 0 ? pages[index] : undefined
}

/** The last page's cursor while every page is read and it says there is more. */
const pagingOf = (pages: PagesRead): Paging => {
	const stopped = stoppedAtOf(pages)
	if (stopped !== undefined) return { cursor: null, isLoadingMore: !AsyncResult.isFailure(stopped.result) }
	const last = pages[Num.decrement(pages.length)]
	return last !== undefined && AsyncResult.isSuccess(last.result) && last.result.value.hasMore
		? { cursor: last.result.value.nextCursor, isLoadingMore: false }
		: { cursor: null, isLoadingMore: false }
}

/** A later page that failed, so the rows above it stay and the read can be tried again. */
const failedMoreOf = (pages: PagesRead): LoadFailure | null => {
	const stopped = stoppedAtOf(pages)
	return stopped !== undefined && AsyncResult.isFailure(stopped.result) ? failureOf(stopped.result) : null
}

type Source = Readonly<{ props: SmartAlertsProps; queries: Pick<Queries, "grants"> }>

/**
 * Whether the viewer may change the destinations (`alerts:manage`); `locked` until the grants
 * answer. A session that could not be read is not a denial: the controls show and the API decides.
 */
export const accessOf = ({ props, queries }: Source): SettingsAccess => {
	if (!props.context.requiresSession) return "manage"
	if (!AsyncResult.isSuccess(queries.grants))
		return AsyncResult.isFailure(queries.grants) ? "manage" : "locked"
	const grants = queries.grants.value
	return grants === null || Policy.can(grants, "alerts:manage") ? "manage" : "read"
}

/** The stored lists as the form edits them; `null` until the settings are read. */
const storedDraftOf = (queries: Pick<Queries, "settings">): SettingsDraft | null => {
	const stored = latestValueOf(queries.settings)
	return stored === null ? null : draftOfSettings(stored)
}

/** The destinations the live sync has delivered; none before its first answer or once it is unavailable. */
const destinationsOf = (queries: Pick<Queries, "destinations">) => {
	const destinations = latestValueOf(queries.destinations)
	return destinations?._tag === "Rows" ? destinations.rows : []
}

/** The Notifications card: the edits over what is stored, once the settings and the destinations are read. */
const settingsStateOf = (
	props: SmartAlertsProps,
	model: SmartAlertsModel,
	queries: Queries,
): SettingsState => {
	const stored = storedDraftOf(queries)
	if (stored === null)
		return AsyncResult.isFailure(queries.settings)
			? { _tag: "Failed", failure: failureOf(queries.settings) }
			: { _tag: "Loading" }
	const destinations = latestValueOf(queries.destinations)
	// A sync that died or stalled answers nothing more: say so, where a skeleton would wait forever.
	if (destinations?._tag === "Unavailable" || AsyncResult.isFailure(queries.destinations))
		return { _tag: "SyncFailed" }
	if (destinations === null) return { _tag: "Loading" }
	return {
		_tag: "Ready",
		form: {
			draft: model.edits ?? stored,
			destinations: destinations.rows,
			access: accessOf({ props, queries }),
			isDirty: model.edits !== null && !isSameDraft(model.edits, stored),
			isSaving: model.isSaving,
			saveError: model.saveError,
			brokenLogos: model.brokenLogos,
		},
	}
}

const HEADER = {
	title: "Maple AI Alerts",
	description:
		"Auto-detects issues across every service and alerts you when something goes wrong in production. Choose where to send critical alerts and warnings. Without a destination, Maple only records decisions.",
	gap: "lg",
} as const

/** The worker reports every minute: a tick each minute reads the clock and every read again. */
const liveRefresh = Subscription.make("smart-alerts-live", true, () =>
	pollTicks(Duration.minutes(1)).pipe(
		Stream.mapEffect(() =>
			Effect.map(Clock.currentTimeMillis, (nowMs) => SmartAlertsMessage.TickedLive({ nowMs })),
		),
	),
)

type SmartAlertsImpl = Parameters<typeof SmartAlertsDef.make>[0]
type Update = Extract<SmartAlertsImpl["update"], { readonly ClickedSaveSettings: unknown }>
type Step = Parameters<Update["ClickedSaveSettings"]>[0]

/** An edit to the lists; one that lands back on what is stored is no edit. A viewer without the grant makes none. */
const edit = ($: Step, change: (draft: SettingsDraft) => SettingsDraft) => {
	const stored = storedDraftOf($.queries)
	if (stored === null || accessOf($) !== "manage" || $.model.isSaving) return $.model
	const next = change($.model.edits ?? stored)
	return $.evolve({ edits: isSameDraft(next, stored) ? null : next, saveError: null })
}

/** The page's init, update, subscriptions and view; tests and the lab make it again over a seeded Model. */
export const smartAlertsPageImpl: SmartAlertsImpl = {
	init: ($) => $.set(ENTRY_MODEL).run(ReadSmartAlertsClock.make({})),
	update: {
		ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
		TickedLive: ($, { nowMs }) => $.evolve({ nowMs }).run(RefreshSmartAlerts.make({})),
		ClickedRetry: ($) => $.run(RefreshSmartAlerts.make({})),
		ClickedReconnect: ($) => $.run(ReconnectOrgCollections.make({})),
		ClickedLoadMore: ($, { cursor }) => {
			const cursors = cursorsOf($.props, $.model)
			return cursors.includes(cursor)
				? $.model
				: $.evolve({ more: { decision: selectedOf($.props), cursors: [...cursors, cursor] } })
		},
		SelectedDecision: ($, { value }) => {
			const decision = kindOfFilter(value)
			return decision === selectedOf($.props)
				? $.model
				: $.run(Navigate.make({ url: smartAlertsHref(decision), isReplace: false }))
		},
		ClickedClearFilter: ($) => $.run(Navigate.make({ url: smartAlertsHref(), isReplace: false })),
		FailedLoadProviderLogo: ($, { type }) =>
			$.model.brokenLogos.includes(type)
				? $.model
				: $.evolve({ brokenLogos: [...$.model.brokenLogos, type] }),
		PickedDestination: ($, { row, value }) =>
			Option.match(
				Arr.findFirst(destinationsOf($.queries), (entry) => entry.id === value),
				{
					onNone: () => $.model,
					onSome: (destination) => edit($, (draft) => withDestination(draft, row, destination.id)),
				},
			),
		ClickedRemoveDestination: ($, { row, id }) => edit($, (draft) => withoutDestination(draft, row, id)),
		ClickedNewDestination: ($, { target }) => {
			if (accessOf($) !== "manage" || $.model.isSaving) return $.model
			const opening = Num.increment($.model.dialogOpenings)
			return $.evolve({
				destinationDialog: { target, opening },
				dialogOpenings: opening,
			})
		},
		ClosedDestinationDialog: ($) => $.evolve({ destinationDialog: null }),
		ToastedFromDialog: ($, { type, title, description }) =>
			$.run(toast(type, title, description === "" ? undefined : description)),
		CreatedDestination: ($, { id }) => {
			const dialog = $.model.destinationDialog
			const stored = storedDraftOf($.queries)
			const base = $.model.edits ?? stored ?? { pages: [], warnings: [] }
			// If opened from a specific row, assign there; if opened from the zero-setup state
			// (or with both lists empty), assign straight to Critical and Warnings and save immediately.
			const withDefaultTarget = (): SettingsDraft => {
				if (base.pages.length === 0 && base.warnings.length === 0) {
					return withDestination(withDestination(base, "pages", id), "warnings", id)
				}
				const triedPages = withDestination(base, "pages", id)
				if (triedPages !== base) return triedPages
				return withDestination(base, "warnings", id)
			}
			const next: SettingsDraft =
				dialog?.target === "pages"
					? withDestination(base, "pages", id)
					: dialog?.target === "warnings"
						? withDestination(base, "warnings", id)
						: withDefaultTarget()
			if (accessOf($) !== "manage" || $.model.isSaving) {
				return $.evolve({ destinationDialog: null })
			}
			if (next === base) {
				return $.evolve({ destinationDialog: null }).run(
					toast(
						"success",
						"Destination created",
						"Maple AI Alerts already has the maximum destinations attached — remove one to add this destination.",
					),
				)
			}
			return $.evolve({
				destinationDialog: null,
				edits: next,
				isSaving: true,
				saveError: null,
			}).run(
				SaveSmartAlertsSettings.make({
					orgId: $.props.context.orgId,
					params: paramsOfDraft(next),
				}),
			)
		},
		ClickedDiscardSettings: ($) =>
			$.model.isSaving ? $.model : $.evolve({ edits: null, saveError: null }),
		ClickedSaveSettings: ($) => {
			const edits = $.model.edits
			return edits === null || $.model.isSaving || accessOf($) !== "manage"
				? $.model
				: $.evolve({ isSaving: true, saveError: null }).run(
						SaveSmartAlertsSettings.make({
							orgId: $.props.context.orgId,
							params: paramsOfDraft(edits),
						}),
					)
		},
		// The saved lists are what is stored now: the form follows them again.
		SavedSettings: ($) =>
			$.evolve({ isSaving: false, edits: null, saveError: null }).run(
				toast("success", "Maple AI Alerts destinations saved"),
			),
		// The edits stay, so Save sends them again.
		FailedSaveSettings: ($, { error }) => $.evolve({ isSaving: false, saveError: error }),
	},
	subscriptions: () => [reportBreadcrumbs(SMART_ALERTS_BREADCRUMBS), liveRefresh],
	view: (h, model) => {
		// Only paying orgs are scored: for the others every status below would read as a fault.
		const gate = h.props.context.aiCardGate
		if (gate !== null) return DashboardPage(h, HEADER, [AiCardNotice(h, gate)])
		const selected = selectedOf(h.props)
		const clock = { nowMs: model.nowMs, timeZone: h.props.context.timeZone }
		const { status, pages } = h.queries
		const retry = SmartAlertsMessage.ClickedRetry()
		if (AsyncResult.isFailure(status))
			return DashboardPage(h, HEADER, [
				ErrorState(h, {
					failure: failureOf(status),
					title: "Couldn't load Maple AI Alerts",
					onRetry: retry,
				}),
			])
		const shadow = AsyncResult.isSuccess(status) ? status.value : null
		const first = firstPageOf(pages)
		const liveIncidents = latestValueOf(h.queries.incidents)
		const isIncidentsUnavailable =
			AsyncResult.isFailure(h.queries.incidents) || liveIncidents?._tag === "Unavailable"
		const openAiIncidents =
			!isIncidentsUnavailable && liveIncidents?._tag === "Rows"
				? Arr.filter(
						rowsToAlertIncidentDocuments(liveIncidents.rows),
						(incident) => incident.signalType === "smart_alert" && incident.status === "open",
					)
				: null
		const openIncidentsStatus: OpenIncidentsStatus = isIncidentsUnavailable
			? { _tag: "Unavailable" }
			: openAiIncidents !== null
				? { _tag: "Ready", count: openAiIncidents.length }
				: { _tag: "Loading" }
		const filter = VStack(h, { gap: "2" }).children(
			DecisionsHeading(h),
			DecisionFilter(h, selected, shadow?.decision_counts ?? null),
			Legend(h, selected),
		)
		const dialog = model.destinationDialog
		const grants = !h.props.context.requiresSession
			? Policy.allPermissions
			: AsyncResult.isSuccess(h.queries.grants)
				? (h.queries.grants.value ?? [])
				: []
		const destinationDialogView =
			dialog !== null &&
			DestinationDialogNoDeps(h, {
				key: `smart-alerts-destination-dialog-${dialog.opening}`,
				props: {
					id: "smart-alerts-destination-dialog",
					open: true,
					orgId: h.props.context.orgId,
					grants: [...grants],
					isEmailAvailable: isClerkAuthEnabled,
					form: defaultDestinationForm(),
					editingId: null,
					isProviderLocked: false,
				},
				onEmit: (event) =>
					event._tag === "Closed"
						? SmartAlertsMessage.ClosedDestinationDialog()
						: event._tag === "Created"
							? SmartAlertsMessage.CreatedDestination({ id: event.id })
							: SmartAlertsMessage.ToastedFromDialog({
									type: event.type,
									title: event.title,
									description: event.description,
								}),
			})
		const head = [
			shadow === null ? StatusLineSkeleton(h) : StatusLine(h, shadow, clock, openIncidentsStatus),
			...(openAiIncidents !== null && openAiIncidents.length > 0
				? [OpenIncidentsCard(h, openAiIncidents, clock)]
				: []),
			Notifications(h, settingsStateOf(h.props, model, h.queries)),
			destinationDialogView,
		]
		/** The list under its heading and filter, as one section below the destinations. */
		const decisions = (list: View.Content<SmartAlertsMessage>) =>
			VStack(h, { gap: "4", as: "section", className: "min-w-0" })
				.attr("aria-labelledby", DECISIONS_HEADING_ID)
				.children(filter, list)
		if (first._tag === "Failed")
			return DashboardPage(h, HEADER, [
				...head,
				decisions(
					ErrorState(h, {
						failure: first.failure,
						title: "Couldn't load decisions",
						onRetry: retry,
					}),
				),
			])
		if (shadow === null || first._tag === "Loading")
			return DashboardPage(h, HEADER, [...head, decisions(DecisionsSkeleton(h))])
		const rows = rowsOf(pages)
		const paging = pagingOf(pages)
		const failedMore = failedMoreOf(pages)
		return DashboardPage(h, HEADER, [
			...head,
			decisions(
				BorderedBox(h, { overflow: "hidden" }).children(
					rows.length === 0
						? DecisionsEmpty(h, shadow, selected)
						: DecisionsTable(h, rows, clock.timeZone),
					(paging.cursor !== null || paging.isLoadingMore) && LoadMore(h, paging),
					failedMore !== null &&
						ErrorState(h, {
							failure: failedMore,
							title: "Couldn't load more decisions",
							variant: "row",
							onRetry: retry,
						}),
				),
			),
		])
	},
}

/** The page's subscriptions and view; tests and the lab make it again over fixture layers. */
export const SmartAlertsPageNoDeps = SmartAlertsDef.make(smartAlertsPageImpl)

export const SmartAlertsPage = SmartAlertsPageNoDeps.pipe(
	Component.provide([
		GetSmartAlertsShadow.layer,
		ListSmartAlertsDecisionsPage.layer,
		ReadSmartAlertsSettings.layer,
		WatchEscalationDestinations.layer,
		AlertIncidentRows.layer,
		ReadSessionGrants.layer,
		RefreshSmartAlerts.layer,
		SaveSmartAlertsSettings.layer,
		...destinationDataLayers,
		...destinationWriteLayers,
		...appRequestsLayer,
	]),
)
