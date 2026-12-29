/** The schedule form's component: props, Model, reads, and the form and rights read from them. */
import type { OnCallScheduleId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Html } from "effect/ui/html"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Order, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { DEFAULT_RANGE_DAYS, RangeDays } from "../model/shared/coverage-preview"
import { oncallTabHref, scheduleIdFromUrl } from "../model/shared/oncall-schedules"
import { emptyForm, Form, formFromSchedule, isSameSchedule } from "../model/shared/schedule-draft"
import { AlertsScheduleNewSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { SupportedTimeZones } from "../../../queries/alerts"
import {
	BrowserTimeZone,
	ListOrgMembers,
	ListScheduleOverrides,
	RetrieveOnCallSchedule,
} from "../../../queries/oncall"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ScheduleFormMessage as Msg } from "./messages"
import { successValueOf as valueOf } from "../../../queries/result"

export const ScheduleFormProps = nativePageProps({ search: AlertsScheduleNewSearch })
export type ScheduleFormProps = typeof ScheduleFormProps.Type

export const SCHEDULE_FORM_BREADCRUMBS = [
	{ label: "Alerts", href: "/alerts" },
	{ label: "On-call", href: oncallTabHref() },
]

export const ZONE_PICKER_ID = "schedule-form-zone"

/** Prefixes the preview's gap bar ids. */
export const PREVIEW_SCOPE = "schedule-preview"

export const participantMenuId = (layerKey: string) => `schedule-form-people-${layerKey}`

/** The schedule the route edits; `null` creates. */
export const editingIdOf = (props: ScheduleFormProps): OnCallScheduleId | null =>
	Option.getOrNull(Option.flatMap(Option.fromNullishOr(props.search.scheduleId), scheduleIdFromUrl))

const editArgs = ({ props }: { readonly props: ScheduleFormProps }) => {
	const scheduleId = editingIdOf(props)
	return scheduleId === null ? undefined : { orgId: props.context.orgId, scheduleId }
}

export const ScheduleFormDef = Html.component({
	name: "ScheduleFormPage",
	props: ScheduleFormProps,
	model: Schema.Struct({
		/** The form once edited; until then it reads from the edited schedule or the defaults. */
		form: Schema.NullOr(Form),
		/** The clock when the form opened: a new schedule's layer starts that day. */
		openedAtMs: Schema.NullOr(Schema.Number),
		/** The clock the preview's now line follows. */
		nowMs: Schema.NullOr(Schema.Number),
		isSaving: Schema.Boolean,
		/** A save was tried: each field shows what is wrong with it. */
		isShowingErrors: Schema.Boolean,
		saveFailure: Schema.NullOr(LoadFailure),
		/** The coverage preview: weeks from today, and how many days it shows. */
		previewWeekOffset: Schema.Number,
		previewRange: RangeDays,
	}),
	message: Msg,
	queries: {
		existing: { query: RetrieveOnCallSchedule, args: editArgs },
		// A new schedule has no overrides, so nothing is read for it.
		overrides: { query: ListScheduleOverrides, args: editArgs },
		members: { query: ListOrgMembers, args: ({ props }) => ({ orgId: props.context.orgId }) },
		zone: { query: BrowserTimeZone, args: () => ({}) },
		zones: { query: SupportedTimeZones, args: () => ({}) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
	},
})

export type Queries = Parameters<Parameters<typeof ScheduleFormDef.view>[0]>[0]["queries"]
export type ScheduleFormModel = Parameters<Parameters<typeof ScheduleFormDef.view>[0]>[1]

export const ENTRY_MODEL: ScheduleFormModel = {
	form: null,
	openedAtMs: null,
	nowMs: null,
	isSaving: false,
	isShowingErrors: false,
	saveFailure: null,
	previewWeekOffset: 0,
	previewRange: DEFAULT_RANGE_DAYS,
}

export { valueOf }

export type Context = Readonly<{
	model: ScheduleFormModel
	props: ScheduleFormProps
	queries: Pick<Queries, "existing" | "zone">
}>

/** The form as it stands: edited, else the edited schedule's, else a new one on the browser's zone. */
export const formOf = ({ model, props, queries }: Context): Form | null => {
	if (model.form !== null) return model.form
	if (editingIdOf(props) !== null)
		return Option.getOrNull(Option.map(Option.fromNullishOr(valueOf(queries.existing)), formFromSchedule))
	const zone = valueOf(queries.zone)
	return zone === null || model.openedAtMs === null ? null : emptyForm(zone, model.openedAtMs)
}

/** The form differs from the one it opened with. */
export const isDirty = ($: Context): boolean =>
	$.model.form !== null &&
	!Option.exists(Option.fromNullishOr(formOf({ ...$, model: { ...$.model, form: null } })), (opened) =>
		isSameSchedule(opened, $.model.form ?? opened),
	)

/** The browser's zone, the clock and the zone list arrived: a new form can start from them. */
export const isReady = (model: ScheduleFormModel, queries: Pick<Queries, "zone" | "zones">) =>
	model.nowMs !== null && AsyncResult.isSuccess(queries.zone) && AsyncResult.isSuccess(queries.zones)

/** The session answered; until then a member is not yet told the form is managers-only. */
export const isSessionLoaded = (props: ScheduleFormProps, grants: Queries["grants"]) =>
	!props.context.requiresSession || AsyncResult.isSuccess(grants)

export const canManage = (props: ScheduleFormProps, grants: Queries["grants"]) =>
	!props.context.requiresSession ||
	(AsyncResult.isSuccess(grants) && Policy.can(grants.value ?? [], "oncall:manage"))

/** The picker's zones: the browser's list, plus `UTC` (which it leaves out) and the form's own zone. */
export const zoneItems = (zones: ReadonlyArray<string>, current: string): ReadonlyArray<string> =>
	Arr.sort(Arr.dedupe(Arr.filter([...zones, "UTC", current], Str.isNonEmpty)), Order.String)

/**
 * Where the edited schedule's overrides stand: `ready` (a new schedule has none), `loading`
 * (nothing can be said about gaps yet), or `failed` / `retrying` (the preview goes on without them).
 */
export type OverridesState = "ready" | "loading" | "failed" | "retrying"

export const overridesStateOf = (isEdit: boolean, overrides: Queries["overrides"]): OverridesState =>
	!isEdit
		? "ready"
		: AsyncResult.isFailure(overrides)
			? overrides.waiting
				? "retrying"
				: "failed"
			: AsyncResult.isSuccess(overrides)
				? "ready"
				: "loading"
