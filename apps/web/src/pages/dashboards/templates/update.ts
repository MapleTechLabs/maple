// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The template gallery's update: the URL owns the selection; the preview arms after a short wait. */
import * as Policy from "@maple/domain/policy"
import { Number as Num, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../../route"
import { Navigate, ShowToast } from "../../../app-requests"
import { filledParametersOf, missingRequiredOf } from "./data"
import { grantsOf, selectedOf, TemplatesDef, type TemplatesModel } from "./def"
import {
	AwaitCreatedDashboard,
	CreateFromTemplate,
	DebounceTemplatesSearch,
	RetryTemplates,
	WaitParameterDebounce,
	WaitPreviewDelay,
} from "./messages"

type Impl = Parameters<typeof TemplatesDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
type $ = Parameters<Update["ReadClock"]>[0]

const selectionHref = (templateId: string | undefined) =>
	hrefOf(AppRoute.DashboardsTemplates({ search: templateId === undefined ? {} : { template: templateId } }))

/** What a new selection starts from: no preview, no parameters, the sheet open. */
const RESELECTED: Partial<TemplatesModel> = {
	isPreviewArmed: false,
	previewArgs: null,
	parameters: {},
	isSheetOpen: true,
}

/** A selection the catalogue resolves starts its arming delay; one it does not waits for the catalogue. */
const reselect = ($: $, routeTemplate: string | null) => {
	const previewGeneration = Num.increment($.model.previewGeneration)
	const isListed = selectedOf($.props, $.queries) !== null
	const next = {
		...RESELECTED,
		routeTemplate,
		previewGeneration,
		armingFor: isListed ? routeTemplate : null,
	}
	return isListed
		? $.evolve(next).run(WaitPreviewDelay.make({ generation: previewGeneration }))
		: $.evolve(next)
}

/** The preview request for the selection and its filled parameters; none while a required one is empty. */
const requestPreview = ($: $, parameters: TemplatesModel["parameters"]) => {
	const selected = selectedOf($.props, $.queries)
	if (selected === null) return $.evolve({ isPreviewArmed: true })
	return missingRequiredOf(selected, parameters).length > 0
		? $.evolve({ isPreviewArmed: true, previewArgs: null })
		: $.evolve({
				isPreviewArmed: true,
				previewArgs: { templateId: selected.id, parameters: filledParametersOf(parameters) },
			})
}

const dashboardHref = (id: string) =>
	hrefOf(AppRoute.Dashboard({ dashboardId: AppRoute.Dashboard.fields.dashboardId.make(id), search: {} }))

export const update: Update = {
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
	ReadSelection: ($, { templateId }) =>
		templateId === $.model.routeTemplate ? $.model : reselect($, templateId),
	// The panel mounts once the list resolves the selection; its arming delay starts then.
	ChangedTemplates: ($) =>
		$.model.routeTemplate !== null && $.model.armingFor !== $.model.routeTemplate
			? reselect($, $.model.routeTemplate)
			: $.model,
	ElapsedPreviewDelay: ($, { generation }) =>
		generation === $.model.previewGeneration ? requestPreview($, $.model.parameters) : $.model,
	ElapsedParameterDebounce: ($, { generation }) =>
		generation === $.model.previewGeneration ? requestPreview($, $.model.parameters) : $.model,
	MeasuredPreview: ($, { width }) => $.evolve({ previewWidth: width }),
	ChangedSearchDraft: ($, { value }) => {
		const searchGeneration = Num.increment($.model.searchGeneration)
		return $.evolve({ searchDraft: value, searchGeneration }).run(
			DebounceTemplatesSearch.make({ generation: searchGeneration }),
		)
	},
	ElapsedSearchDebounce: ($, { generation }) =>
		generation === $.model.searchGeneration
			? $.evolve({ query: Str.trim($.model.searchDraft) })
			: $.model,
	ChangedFilter: ($, { filter }) => $.evolve({ filter }),
	ClickedTemplate: ($, { templateId }) =>
		$.run(Navigate.make({ url: selectionHref(templateId), isReplace: true })),
	// Dismissing the sheet clears the selection.
	ClosedPanelSheet: ($) =>
		$.evolve({ isSheetOpen: false }).run(
			Navigate.make({ url: selectionHref(undefined), isReplace: true }),
		),
	ClickedRetry: ($) => $.run(RetryTemplates.make({ orgId: $.props.context.orgId })),
	// The preview asks once typing settles; a new selection's generation drops a pending one.
	ChangedParameter: ($, { key, value }) => {
		const previewGeneration = Num.increment($.model.previewGeneration)
		const parameters = { ...$.model.parameters, [key]: value }
		const selected = selectedOf($.props, $.queries)
		// A missing required value drops the old preview now, not after the debounce.
		const isMissing = selected !== null && missingRequiredOf(selected, parameters).length > 0
		const debounce = WaitParameterDebounce.make({ generation: previewGeneration })
		return isMissing
			? $.evolve({ previewGeneration, parameters, previewArgs: null }).run(debounce)
			: $.evolve({ previewGeneration, parameters }).run(debounce)
	},
	// Only filled parameters are sent.
	ClickedCreate: ($, { templateId }) =>
		$.model.isCreating || !Policy.can(grantsOf($.props, $.queries), "dashboards:edit")
			? $.model
			: $.evolve({ isCreating: true }).run(
					CreateFromTemplate.make({
						templateId,
						parameters: filledParametersOf($.model.parameters),
					}),
				),
	SucceededCreate: ($, { id, name, txid }) =>
		$.evolve({ isCreating: false }).run(
			Navigate.make({
				url: dashboardHref(id),
				isReplace: false,
				toast: { type: "success", title: `Dashboard "${name}" created`, description: "" },
			}),
			AwaitCreatedDashboard.make({ orgId: $.props.context.orgId, txid }),
		),
	FailedCreate: ($, { failure }) =>
		$.evolve({ isCreating: false }).run(
			ShowToast.make({ type: "error", title: failure.title, description: failure.message }),
		),
}
