// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Variable steps. A picked or typed value rides `var-<name>` in the URL (replace), so a view is
 * shareable; the tiles re-plan from the new props. A query variable's options land in the Model.
 */
import * as AsyncData from "@maple/views/data/async-data"
import { Array as Arr, Option, Result } from "effect"
import type { WidgetFailure } from "../../../../page/dashboards/kit/widget-data"
import { optionsSourceOf } from "../../../../page/dashboards/kit/variables"
import { AppRoute, hrefOf } from "../../../../route"
import { pickDashboardControlParams, variableValuesFromSearch } from "../../../../route/dashboard-controls"
import { Navigate } from "../../../app-requests"
import { documentOf, type ViewDef, writeGateOf } from "./def"
import { planContextOf, timeRangeOf, windowOf } from "./plan"

type Impl = Parameters<typeof ViewDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
type $ = Parameters<Update["ReadClock"]>[0]

/** The board's resolved variable values now. */
const valuesOf = ($: $) => {
	const document = documentOf($.model, $.queries)
	if (document === null) return {}
	const isEditing = writeGateOf($.props, $.model, $.queries).isEditing
	return planContextOf(
		$.props,
		$.model,
		document,
		timeRangeOf($.props, document, isEditing),
		$.model.variableOptions,
	).variables.values
}

/** The navigation a new value makes; an unchanged value navigates nowhere. */
const navigationOf = ($: $, name: string, value: string) => {
	if (variableValuesFromSearch($.props.search)[name] === value) return []
	const search = {
		...pickDashboardControlParams($.props.search),
		...($.props.search.mode === "edit" ? { mode: "edit" as const } : undefined),
		[`var-${name}`]: value,
	}
	return [
		Navigate.make({
			url: hrefOf(
				AppRoute.Dashboard({
					dashboardId: AppRoute.Dashboard.fields.dashboardId.make($.props.dashboardId),
					search,
				}),
			),
			isReplace: true,
		}),
	]
}

export const variableUpdate = {
	PickedVariable: ($: $, { name, value }: { readonly name: string; readonly value: string }) =>
		$.run(...navigationOf($, name, value)),
	ChangedVariableDraft: ($: $, { name, value }: { readonly name: string; readonly value: string }) =>
		$.evolve({ variableDrafts: { ...$.model.variableDrafts, [name]: value } }),
	CommittedVariableDraft: ($: $, { name }: { readonly name: string }) => {
		const draft = $.model.variableDrafts[name]
		const { [name]: _committed, ...rest } = $.model.variableDrafts
		const current = valuesOf($)[name]?.value ?? ""
		return $.evolve({ variableDrafts: rest }).run(
			...(draft === undefined || draft === current ? [] : navigationOf($, name, draft)),
		)
	},
	ReadVariableOptions: (
		$: $,
		{
			name,
			result,
		}: { readonly name: string; readonly result: Result.Result<ReadonlyArray<string>, WidgetFailure> },
	) => {
		const document = documentOf($.model, $.queries)
		const variable = Option.getOrUndefined(
			Arr.findFirst(document?.variables ?? [], (candidate) => candidate.name === name),
		)
		if (document === null || variable === undefined) return $.model
		const isEditing = writeGateOf($.props, $.model, $.queries).isEditing
		const window = windowOf($.model, timeRangeOf($.props, document, isEditing), $.props.context.timeZone)
		const source = optionsSourceOf($.props.context.orgId, variable, window)
		if (source._tag !== "Query") return $.model
		const data = Result.match(result, {
			onSuccess: (options) => AsyncData.Success({ data: options }),
			onFailure: (error) => AsyncData.Failure({ error }),
		})
		return $.evolve({
			variableOptions: { ...$.model.variableOptions, [name]: { key: source.key, data } },
		})
	},
}
