/** The Cost page's update: the URL's search, Reload and Try again, the dialogs and the writes. */
import * as Chart from "@maple/views/charts/chart"
import { failureMessage } from "@maple/views/data/load-failure"
import { updateFilterSections, withRemembered } from "@maple/views/kit/filters/FilterSections"
import { Number as Num, Array as Arr, Option } from "effect"
import { AppRoute, hrefOf } from "../../../route"
import { CloseRailSheet, Navigate, toast } from "../../../app-requests"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import { RefreshCostAfterLink, RefreshCostAfterWrite, RetryCostReads } from "../../../queries/cost-page"
import {
	DEFAULT_GROUP_BY,
	isUnderADay,
	onlyFilter,
	pickedDays,
	type Search,
	toggledFilter,
	withoutFilter,
	withoutFilters,
} from "../shared/derive"
import { COST_PROVIDERS } from "../shared/providers"
import { type AddStep, type CostDef, searchOf, sourcesOf } from "./def"
import { type AddOpening, CompleteCostReloadSpin, isRemovable, RemoveCostSource } from "./messages"

type Update = Parameters<typeof CostDef.make>[0]["update"]

const navigate = (search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.Cost({ search })), isReplace: false })

/** The dialog on `step`, as a new opening of it: its connection is read again. */
const onStep = (opening: number, step: AddStep) => ({ addStep: step, addOpening: Num.increment(opening) })

/** The dialog opened on `on`; refused while a write is in flight. */
const opened = (sourceWrite: string, opening: number, on: AddOpening) =>
	sourceWrite !== "Idle"
		? null
		: // A dialog opened anew starts with no search; Back from a step keeps it.
			{ addOpen: true, addOpenedOn: on, providerSearch: "", ...onStep(opening, on) }

export const costUpdate: Update = {
	ClickedReload: ($) => {
		const refreshVersion = Num.increment($.model.refreshVersion)
		// The window reads up to now, and the sources again: a first sync may have landed.
		return $.evolve({ refreshVersion, isReloading: true })
			.run(RefreshCostAfterWrite.make({}))
			.run(CompleteCostReloadSpin.make({ version: refreshVersion }))
	},
	CompletedReloadSpin: ($, { version }) =>
		version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
	ClickedResetTimeRange: ($) =>
		$.run(
			navigate({
				...searchOf($.props),
				startTime: undefined,
				endTime: undefined,
				timePreset: undefined,
			}),
		),
	// Every read asks again; one that answered keeps its data on show meanwhile.
	ClickedRetry: ($) => $.run(RetryCostReads.make({})),
	// The defaults stay out of the URL.
	PickedGroupBy: ($, { groupBy }) =>
		$.run(
			navigate({ ...searchOf($.props), groupBy: groupBy === DEFAULT_GROUP_BY ? undefined : groupBy }),
		),
	ClickedSort: ($, { sort }) =>
		$.run(navigate({ ...searchOf($.props), sort: sort === "cost" ? undefined : sort })),
	ToggledFacetValue: ($, filter) => $.run(navigate(toggledFilter(searchOf($.props), filter))),
	ClickedOnlyFacetValue: ($, filter) => $.run(navigate(onlyFilter(searchOf($.props), filter))),
	ClickedRemoveFilter: ($, filter) => $.run(navigate(withoutFilter(searchOf($.props), filter))),
	ClickedClearFilters: ($) => $.run(navigate(withoutFilters(searchOf($.props)))),
	// A typed or custom range of hours is refused the way one past the maximum is.
	PickedTimeRange: ($, { patch }) =>
		isUnderADay(patch)
			? $.run(toast("error", "Cost is read per whole day", "Pick a range of a day or more."))
			: $.run(
					navigate({
						...searchOf($.props),
						...patch,
						...pickedDays(patch, $.props.context.timeZone),
					}),
				),
	RejectedTimeRange: ($, { maxRangeSeconds }) => $.run(toast("error", rejectedRangeTitle(maxRangeSeconds))),
	GotFilterSections: ($, { message }) => {
		const next = updateFilterSections($.model.filterSections, message)
		return $.evolve({ filterSections: next.model }).run(...next.commands)
	},
	ReadRememberedSections: ($, { remembered }) =>
		$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
	GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
	PickedChartMode: ($, { mode }) =>
		$.run(
			Navigate.make({
				url: hrefOf(
					AppRoute.Cost({
						search: { ...searchOf($.props), chart: mode === "daily" ? undefined : mode },
					}),
				),
				isReplace: true,
			}),
		),

	// --- the add-source dialog ------------------------------------------------------------------
	ClickedAddSource: ($) => {
		const next = opened($.model.sourceWrite, $.model.addOpening, "pick")
		return next === null ? $.model : $.evolve(next)
	},
	ClickedReplaceCredential: ($, { provider }) => {
		const next = opened($.model.sourceWrite, $.model.addOpening, provider)
		return next === null ? $.model : $.evolve(next)
	},
	ChangedProviderSearch: ($, { value }) => $.evolve({ providerSearch: value }),
	PickedStep: ($, { step }) => $.evolve(onStep($.model.addOpening, step)),
	ClickedRequestProvider: ($) =>
		$.model.sourceWrite !== "Idle" ? $.model : $.evolve(onStep($.model.addOpening, "request")),
	ClickedBackToProviders: ($) =>
		$.model.sourceWrite !== "Idle" ? $.model : $.evolve(onStep($.model.addOpening, "pick")),
	// A save in flight keeps the dialog: its answer decides whether it closes.
	ClosedAddDialog: ($) => ($.model.sourceWrite === "Saving" ? $.model : $.evolve({ addOpen: false })),
	ChangedAddSaving: ($, { isSaving }) => $.evolve({ sourceWrite: isSaving ? "Saving" : "Idle" }),
	// The dialog closes, and the page reads what it now has, past any read sent before the write.
	AddedSource: ($, { title, description }) =>
		$.evolve({ addOpen: false, sourceWrite: "Settling" })
			.run(toast("success", title, description))
			.run(RefreshCostAfterWrite.make({})),
	SentRequest: ($) =>
		$.evolve({ addOpen: false, sourceWrite: "Idle" }).run(
			toast("success", "Request sent", "Thanks. Requests decide which source Maple reads next."),
		),

	// --- removing a source ----------------------------------------------------------------------
	ClickedRemoveSource: ($, { sourceId }) => {
		const target = Option.getOrUndefined(
			Arr.findFirst(sourcesOf($.model, $.queries.sources), (source) => source.id === sourceId),
		)
		return $.model.sourceWrite !== "Idle" || target === undefined
			? $.model
			: $.evolve({ removeTarget: target, removeOpen: true })
	},
	// A removal in flight keeps its confirm: closing it would hide whether it went through.
	ClosedRemoveDialog: ($) =>
		$.model.sourceWrite === "Removing" ? $.model : $.evolve({ removeOpen: false }),
	ClickedConfirmRemove: ($) => {
		const target = $.model.removeTarget
		return target === null || !isRemovable(target) || $.model.sourceWrite !== "Idle"
			? $.model
			: $.evolve({ sourceWrite: "Removing" }).run(RemoveCostSource.make({ source: target }))
	},
	// The row leaves at once, so no refresh, late or failed, leaves actions on a source that is gone;
	// the sources and the window's cost are read again.
	SucceededRemove: ($, { sourceId }) => {
		const target = $.model.removeTarget
		return $.evolve({
			removedIds: [...$.model.removedIds, sourceId],
			readGeneration: Num.increment($.model.readGeneration),
			removeOpen: false,
			sourceWrite: "Settling",
		})
			.run(
				toast(
					"success",
					`${target === null ? "Source" : COST_PROVIDERS[target.provider].name} removed`,
				),
			)
			.run(RefreshCostAfterWrite.make({}))
	},
	SettledSources: ($) => ($.model.sourceWrite === "Settling" ? $.evolve({ sourceWrite: "Idle" }) : $.model),
	FailedRemove: ($, { failure }) =>
		$.evolve({ removeOpen: false, sourceWrite: "Idle" }).run(
			toast("error", "Couldn't remove the source", failureMessage(failure)),
		),

	// --- service links --------------------------------------------------------------------------
	ClickedLinkRow: ($, { target }) =>
		$.evolve({ linkOpen: true, linkTarget: target, linkOpening: Num.increment($.model.linkOpening) }),
	ClosedLinkDialog: ($) => $.evolve({ linkOpen: false }),
	// A read in flight was sent before the write: the re-read supersedes it.
	ChangedLinks: ($, { toast: title }) =>
		$.evolve({ linkOpen: false }).run(toast("success", title)).run(RefreshCostAfterLink.make({})),
	ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
}
