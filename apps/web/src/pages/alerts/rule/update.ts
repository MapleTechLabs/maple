/** The rule page's init, update and subscriptions. */
import { type AlertRuleId, IsoDateTimeString } from "@maple/domain/http"
import { Subscription } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { Number as Num, DateTime, Array as Arr, Clock, Duration, Effect, Option, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../data/poll"
import { alertsHref, incidentHref } from "../../../kit/alert-links"
import { AppRoute, hrefOf } from "../../../route"
import type { AlertRuleSearch } from "../../../route/search"
import { Navigate, ReconnectOrgCollections, toast } from "../../../app-requests"
import { RefreshAlertFlows } from "../../../queries/alert-flows"
import { reportBreadcrumbs } from "../../../chrome"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import { bucketSpan, investigationPayload } from "./actions"
import {
	CompleteReloadSpin,
	FetchBucketChecks,
	LoadMoreChecks,
	OpenRuleInvestigation,
	ReadClock,
	RefreshRule,
	RuleMessage as Msg,
	ToggleRuleEnabled,
} from "./messages"
import { ENTRY_MODEL, type RuleModel } from "./model"
import type { RuleDef } from "./RulePage"
import { breadcrumbsOf, DEFAULT_PRESET, isoOf, stateOf, timelineRangeOf } from "./state"

type Impl = Parameters<typeof RuleDef.make>[0]
/** The update as a record of handlers, one per message. */
type Handlers = Extract<Impl["update"], { readonly ReadClock: unknown }>
/** A handler's `$`. */
type Modelled = Parameters<Handlers["ClickedLoadMoreChecks"]>[0]

const navigateTo = (ruleId: AlertRuleId, search: typeof AlertRuleSearch.Type) =>
	Navigate.make({
		url: hrefOf(AppRoute.AlertRule({ ruleId, search })),
		isReplace: false,
	})

/** The checks panel is keyed by window and status filter: either change starts it over. */
const resetChecksPanel = (model: RuleModel): Partial<RuleModel> => ({
	extraChecks: [],
	cursorOverride: null,
	isLoadingMoreChecks: false,
	checksGeneration: Num.increment(model.checksGeneration),
})

/** The minute clock, so a silence badge starts and ends on time while the page stays open. */
const clockTicks = Subscription.make("clock", true, () =>
	pollTicks(Duration.minutes(1)).pipe(
		Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs }))),
	),
)

/** The next page of the checks `model` filters to, or `null` when there is none to ask for. */
const moreChecks = ($: Modelled, model: RuleModel) => {
	const state = stateOf($)
	// The first page must answer the current window: a previous window's page holds its cursor.
	const isCurrentPage = AsyncResult.isSuccess($.queries.checks) && !$.queries.checks.waiting
	const cursor =
		model.cursorOverride === null ? (state.page?.nextCursor ?? null) : model.cursorOverride.cursor
	return cursor === null || !isCurrentPage || model.isLoadingMoreChecks || state.window === null
		? null
		: LoadMoreChecks.make({
				ruleId: $.props.ruleId,
				since: isoOf(state.window.startTime),
				until: isoOf(state.window.endTime),
				cursor,
				status: model.checkStatusFilter,
				generation: model.checksGeneration,
			})
}

/** `model`, reading the next page when it filters to one status. */
const readOn = ($: Modelled, model: RuleModel) => {
	const more = model.checkStatusFilter === "all" ? null : moreChecks($, model)
	return more === null ? $.set(model) : $.set({ ...model, isLoadingMoreChecks: true }).run(more)
}

export const ruleInit: Impl["init"] = ($) => $.set(ENTRY_MODEL).run(ReadClock.make({}))

export const ruleUpdate: Handlers = {
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
	ChangedWindow: ($) => $.evolve(resetChecksPanel($.model)),
	// A status filter outlives a new window, and can be picked while its first page still loads.
	ChangedChecks: ($) => ($.model.cursorOverride === null ? readOn($, $.model) : $.model),
	ClickedStateFilter: ($, { filter }) => $.evolve({ stateFilter: filter }),
	// The loaded page holds every status, so a filter reads on past it for the checks it asks for.
	ClickedCheckStatusFilter: ($, { filter }) => {
		return readOn($, { ...$.model, ...resetChecksPanel($.model), checkStatusFilter: filter })
	},
	ClickedSignalSource: ($, { source }) => $.evolve({ signalSource: source }),
	ClickedRailBucket: ($, { index }) => {
		const request = Num.increment($.model.bucketRequest)
		if (index === null)
			return $.evolve({
				bucketRequest: request,
				selectedBucket: null,
				bucketChecks: [],
				isBucketLoading: false,
			})
		const bucket = bucketSpan(index, timelineRangeOf(stateOf($).window))
		return $.evolve({
			bucketRequest: request,
			selectedBucket: bucket,
			bucketChecks: [],
			isBucketLoading: true,
		}).run(
			FetchBucketChecks.make({
				request,
				ruleId: $.props.ruleId,
				since: IsoDateTimeString.make(DateTime.formatIso(DateTime.makeUnsafe(bucket.start))),
				until: IsoDateTimeString.make(DateTime.formatIso(DateTime.makeUnsafe(bucket.end))),
			}),
		)
	},
	ClickedClearBucket: ($) =>
		$.evolve({
			bucketRequest: Num.increment($.model.bucketRequest),
			selectedBucket: null,
			bucketChecks: [],
			isBucketLoading: false,
		}),
	CompletedFetchBucketChecks: ($, { request, checks }) =>
		request !== $.model.bucketRequest
			? $.model
			: checks === null
				? $.evolve({ isBucketLoading: false }).run(
						toast("error", "Couldn't load checks for that bucket"),
					)
				: $.evolve({ bucketChecks: checks, isBucketLoading: false }),
	ClickedShowAllIncidents: ($) => $.evolve({ isShowingAllIncidents: true }),
	ClickedLoadMoreChecks: ($) => {
		const more = moreChecks($, $.model)
		return more === null ? $.model : $.evolve({ isLoadingMoreChecks: true }).run(more)
	},
	CompletedLoadMoreChecks: ($, { generation, page }) =>
		generation !== $.model.checksGeneration
			? $.model
			: page === null
				? $.evolve({ isLoadingMoreChecks: false }).run(
						toast("error", "Couldn't load more alert checks"),
					)
				: $.evolve({
						isLoadingMoreChecks: false,
						extraChecks: [...$.model.extraChecks, ...page.checks],
						cursorOverride: { cursor: page.nextCursor },
					}),
	ClickedDiagnosisHeader: ($, { isOpen }) => $.evolve({ isDiagnosisExpanded: !isOpen }),
	ClickedShowAllStages: ($) => $.evolve({ isShowingAllStages: !$.model.isShowingAllStages }),
	ClickedDiagnosisGroup: ($, { groupKey }) => $.evolve({ selectedGroup: groupKey }),
	ClickedStage: ($, { stageId, isOpen }) =>
		$.evolve({ stageOpen: { ...$.model.stageOpen, [stageId]: isOpen } }),
	ClickedShowAllEvidence: ($, { stageId }) =>
		$.evolve({ stageEvidenceExpanded: [...$.model.stageEvidenceExpanded, stageId] }),
	ClickedToggleEnabled: ($) => {
		const rule = stateOf($).rule
		return rule === null || $.model.isTogglingRule
			? $.model
			: $.evolve({ isTogglingRule: true }).run(
					ToggleRuleEnabled.make({ ruleId: rule.id, isEnabled: !rule.enabled }),
				)
	},
	CompletedToggleEnabled: ($, { failure }) =>
		failure === null
			? $.evolve({ isTogglingRule: false })
			: $.evolve({ isTogglingRule: false }).run(
					toast("error", "Couldn't update rule", failure.message),
				),
	ClickedOpenInvestigation: ($, { incidentId }) => openInvestigation($, incidentId),
	PickedIncidentAction: ($, { incidentId, action }) =>
		action === "open"
			? $.run(Navigate.make({ url: incidentHref(incidentId), isReplace: false }))
			: action === "investigate"
				? openInvestigation($, incidentId)
				: action === "all"
					? $.run(Navigate.make({ url: alertsHref({}), isReplace: false }))
					: $.model,
	SucceededOpenInvestigation: ($, { id }) =>
		$.evolve({ isOpeningInvestigation: false }).run(
			Navigate.make({ url: hrefOf(AppRoute.Investigation({ id, search: {} })), isReplace: false }),
		),
	FailedOpenInvestigation: ($, { failure }) =>
		$.evolve({ isOpeningInvestigation: false }).run(
			toast("error", "Couldn't open investigation", failure.message),
		),
	// The window re-reads up to now; every windowed read and the deliveries refetch.
	ClickedReload: ($) => {
		const refreshVersion = Num.increment($.model.refreshVersion)
		return $.evolve({ refreshVersion, isReloading: true })
			.run(RefreshRule.make({}))
			.run(CompleteReloadSpin.make({ version: refreshVersion }))
	},
	CompletedReloadSpin: ($, { version }) =>
		version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
	ClickedResetTimeRange: ($) =>
		$.run(
			navigateTo($.props.ruleId, {
				...$.props.search,
				startTime: undefined,
				endTime: undefined,
				timePreset: DEFAULT_PRESET,
			}),
		),
	PickedTimeRange: ($, { patch }) => $.run(navigateTo($.props.ruleId, { ...$.props.search, ...patch })),
	RejectedTimeRange: ($, { maxRangeSeconds }) => $.run(toast("error", rejectedRangeTitle(maxRangeSeconds))),
	ClickedSilence: ($) =>
		stateOf($).rule === null
			? $.model
			: $.evolve({ silenceOpen: true, silenceOpening: (n) => Num.increment(n) }),
	ClosedSilence: ($) => $.evolve({ silenceOpen: false }),
	// The silences read again (the save invalidates them), and the clock, so the badge shows.
	CreatedSilence: ($) =>
		$.evolve({ silenceOpen: false }).run(toast("success", "Alerts silenced"), ReadClock.make({})),
	FailedSilence: ($, { message }) => $.run(toast("error", "Couldn't silence alerts", message)),
	GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
	ClickedReconnect: ($) => $.run(ReconnectOrgCollections.make({})),
	ClickedRetryRoutingFlows: ($) => $.run(RefreshAlertFlows.make({})),
}

export const ruleSubscriptions: Impl["subscriptions"] = ($) => [
	reportBreadcrumbs(breadcrumbsOf(stateOf($))),
	clockTicks,
]

type Step = Parameters<Handlers["ClickedOpenInvestigation"]>[0]

const openInvestigation = ($: Step, incidentId: string) => {
	const state = stateOf($)
	const incident = Arr.findFirst(state.incidents, (candidate) => candidate.id === incidentId)
	return state.rule === null || Option.isNone(incident) || $.model.isOpeningInvestigation
		? $.model
		: $.evolve({ isOpeningInvestigation: true }).run(
				OpenRuleInvestigation.make({ payload: investigationPayload(state.rule, incident.value) }),
			)
}
