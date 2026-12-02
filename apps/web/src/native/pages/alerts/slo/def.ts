// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SLO page's component: props, Model, reads, and what is derived from them. */
import type { SloId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { Html } from "@effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { AREA_CHART_TOKENS } from "@maple/views/kit/charts/AreaChart"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { sloIdFromUrl, slosTabHref } from "../../../../page/alerts/shared/slo-commands"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { nativePageProps } from "../../../context"
import { AlertDestinationRows, RetrieveSlo } from "../../../queries/alerts"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { RetrieveSloHistory, RetrieveSloStatus } from "../../../queries/slo"
import { SloMessage as Msg } from "./messages"

/** `sloId` is the URL segment as written. */
export const SloProps = nativePageProps({ sloId: Schema.String })
export type SloProps = typeof SloProps.Type

/** The H1 names the SLO, so the trail stops at the tab. */
export const SLO_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [
	{ label: "Alerts", href: "/alerts" },
	{ label: "SLOs", href: slosTabHref() },
]

export const DELETE_DIALOG_ID = "slo-delete"

/** The tokens the charts resolve: their series and chrome, the 0% line and the target line. */
export const CHART_TOKENS = AREA_CHART_TOKENS

/** The incidents stream's first answer, or it reads as unavailable. */
const INCIDENTS_LOAD_TIMEOUT_MS = 10_000

/** The SLO the URL names; `null` when the segment is not an SLO id. */
export const sloIdOf = (props: SloProps): SloId | null => Option.getOrNull(sloIdFromUrl(props.sloId))

const sloArgs = ({ props }: { readonly props: SloProps }) => {
	const sloId = sloIdOf(props)
	return sloId === null ? undefined : { orgId: props.context.orgId, sloId }
}

export const SloDef = Html.component({
	name: "SloPage",
	props: SloProps,
	model: Schema.Struct({
		nowMs: Schema.NullOr(Schema.Number),
		isTogglingAlerting: Schema.Boolean,
		isDeleteOpen: Schema.Boolean,
		isDeleting: Schema.Boolean,
		budgetChart: Chart.Model,
		sliChart: Chart.Model,
	}),
	message: Msg,
	queries: {
		slo: { query: RetrieveSlo, args: sloArgs },
		status: { query: RetrieveSloStatus, args: sloArgs },
		history: { query: RetrieveSloHistory, args: sloArgs },
		destinations: { query: AlertDestinationRows, args: ({ props }) => ({ orgId: props.context.orgId }) },
		incidents: {
			query: AlertIncidentRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: INCIDENTS_LOAD_TIMEOUT_MS }),
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: CHART_TOKENS }) },
	},
})

export type Queries = Parameters<Parameters<typeof SloDef.view>[0]>[0]["queries"]
export type SloModel = Parameters<Parameters<typeof SloDef.view>[0]>[1]

export const ENTRY_MODEL: SloModel = {
	nowMs: null,
	isTogglingAlerting: false,
	isDeleteOpen: false,
	isDeleting: false,
	budgetChart: Chart.init(),
	sliChart: Chart.init(),
}

export const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

/** The viewer's grants: all of them without a session, none before it answers. */
export const grantsOf = (props: SloProps, grants: Queries["grants"]): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession ? Policy.allPermissions : (valueOf(grants) ?? [])

export const canManage = (props: SloProps, grants: Queries["grants"]) =>
	Policy.can(grantsOf(props, grants), "slos:manage")

/** The synced incidents, `null` until they arrive; `isUnavailable` once the stream gave up. */
export const incidentsOf = (incidents: Queries["incidents"]) => {
	const live = valueOf(incidents)
	return {
		rows: live !== null && live._tag === "Rows" ? live.rows : null,
		isUnavailable: live !== null && live._tag === "Unavailable",
	}
}
