/** The uptime form's component: props, Model, reads, and how the form and the viewer's rights are read from them. */
import type { UptimeMonitorId } from "@maple/domain"
import { AlertDestinationId } from "@maple/domain/http"
import { V2UptimeMonitorTestResult } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Html } from "effect/ui/html"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Option, Record as Rec, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { monitorIdFromUrl, uptimeTabHref } from "../../../kit/uptime/commands"
import { formFromMonitor } from "../../../kit/uptime/form-derive"
import { emptyForm, Form, isSameMonitor } from "../../../kit/uptime/form"
import { AlertsUptimeNewSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import {
	AlertDestinationRows,
	ReadMonitorAllowance,
	RecentServiceNames,
	RetrieveUptimeMonitor,
	SupportedTimeZones,
} from "../../../queries/alerts"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { configKey, kindOf, named } from "./edit"
import { UptimeFormMessage as Msg } from "./messages"
import { successValueOf as valueOf } from "../../../queries/result"

export const UptimeFormProps = nativePageProps({ search: AlertsUptimeNewSearch })
export type UptimeFormProps = typeof UptimeFormProps.Type

export const UPTIME_FORM_BREADCRUMBS = [
	{ label: "Alerts", href: "/alerts" },
	{ label: "Uptime", href: uptimeTabHref() },
]

/** The monitor the route edits; `null` creates. */
export const editingIdOf = (props: UptimeFormProps): UptimeMonitorId | null =>
	Option.getOrNull(Option.flatMap(Option.fromNullishOr(props.search.monitorId), monitorIdFromUrl))

export const UptimeFormDef = Html.component({
	name: "UptimeFormPage",
	props: UptimeFormProps,
	model: Schema.Struct({
		/** The form once edited; until then it reads from the route or the edited monitor. */
		form: Schema.NullOr(Form),
		isSaving: Schema.Boolean,
		/** The last save's failure, shown beside the action bar: the plan's limit (402) or any other. */
		saveFailure: Schema.NullOr(LoadFailure),
		isTesting: Schema.Boolean,
		testResult: Schema.NullOr(V2UptimeMonitorTestResult),
		testFailure: Schema.NullOr(LoadFailure),
		/** The config the shown or in-flight test ran on; `null` once an edit makes it stale. */
		testedConfig: Schema.NullOr(Schema.String),
	}),
	message: Msg,
	queries: {
		existing: {
			query: RetrieveUptimeMonitor,
			args: ({ props }) => {
				const monitorId = editingIdOf(props)
				return monitorId === null ? undefined : { orgId: props.context.orgId, monitorId }
			},
		},
		services: { query: RecentServiceNames, args: ({ props }) => ({ orgId: props.context.orgId }) },
		timeZones: { query: SupportedTimeZones, args: () => ({}) },
		destinations: { query: AlertDestinationRows, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Creating only: the form says what one more monitor costs.
		allowance: {
			query: ReadMonitorAllowance,
			args: ({ props }) => (editingIdOf(props) === null ? { orgId: props.context.orgId } : undefined),
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
	},
})

export type Queries = Parameters<Parameters<typeof UptimeFormDef.view>[0]>[0]["queries"]
export type UptimeFormModel = Parameters<Parameters<typeof UptimeFormDef.view>[0]>[1]

export const ENTRY_MODEL: UptimeFormModel = {
	form: null,
	isSaving: false,
	saveFailure: null,
	isTesting: false,
	testResult: null,
	testFailure: null,
	testedConfig: null,
}

export { valueOf }

/** The form as it stands: edited, else the edited monitor's once it loads, else a new one. */
const currentForm = (form: Form | null, props: UptimeFormProps, existing: Queries["existing"]): Form => {
	if (form !== null) return form
	const loaded = valueOf(existing)
	return loaded !== null
		? formFromMonitor(loaded)
		: emptyForm({ kind: kindOf(props.search.kind), serviceName: props.search.serviceName ?? "" })
}

/** The session answered; until then a member is not yet told the form is admin-only. */
export const isSessionLoaded = (props: UptimeFormProps, grants: Queries["grants"]) =>
	!props.context.requiresSession || AsyncResult.isSuccess(grants)

export const canManage = (props: UptimeFormProps, grants: Queries["grants"]) =>
	!props.context.requiresSession ||
	(AsyncResult.isSuccess(grants) && Policy.can(grants.value ?? [], "uptime_monitors:manage"))

export type Context = Readonly<{
	model: UptimeFormModel
	props: UptimeFormProps
	queries: Readonly<{ existing: Queries["existing"] }>
}>

export const formOf = ($: Context) => currentForm($.model.form, $.props, $.queries.existing)

/** The form differs from the one it opened with, but for the kind: picking one is no work to lose. */
export const isDirty = ({ model, props, queries }: Context): boolean =>
	model.form !== null &&
	!isSameMonitor(
		model.form,
		named({ ...currentForm(null, props, queries.existing), kind: model.form.kind }),
	)

/** The model with `form`; a shown or running test of another config is dropped. */
export const withForm = (model: UptimeFormModel, form: Form): UptimeFormModel =>
	model.testedConfig === null || configKey(form) === model.testedConfig
		? { ...model, form }
		: { ...model, form, testResult: null, testFailure: null, testedConfig: null }

export const edited = ($: Context, edit: (form: Form) => Form) => withForm($.model, edit(formOf($)))

export const decodeDestinationId = Schema.decodeUnknownOption(AlertDestinationId)

/**
 * The edited monitor's saved headers or body open the disclosure. Read from the saved monitor, not
 * the live fields, so clearing a header while typing never collapses it.
 */
export const hasSavedRequestExtras = (existing: Queries["existing"]): boolean => {
	const monitor = valueOf(existing)
	return (
		monitor !== null &&
		monitor.config.type === "http" &&
		(Rec.keys(monitor.config.headers ?? {}).length > 0 || (monitor.config.body ?? "") !== "")
	)
}
