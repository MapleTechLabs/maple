// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/sources/$sourceId`'s component definition: props, Model, queries and what the view derives. */
import { Html } from "@effect/ui/html"
import type { V2Source } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { SourceId } from "@maple/primitives"
import * as Chart from "@maple/views/charts/chart"
import { BAR_CHART_TOKENS } from "@maple/views/charts/bar-chart"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SourceSearch, type SourceTab } from "../../../../route/search"
import { effectiveTab, fromPublicSourceId, tabsOf } from "../../../../page/sources/kit/shared"
import { nativePageProps } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AwsStatus, GcpStatus } from "../../../queries/integrations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListSources } from "../../../queries/sources"
import { SourceDetailMessage, SourceUsage } from "./messages"
import { BusyAction } from "./settings-model"

export const SourceDetailProps = nativePageProps({ sourceId: Schema.String, search: SourceSearch })
export type SourceDetailProps = typeof SourceDetailProps.Type

export const SourceDetailModel = Schema.Struct({
	/** `Date.now()` for the relative times: on entry, and again after the source is read again. */
	nowMs: Schema.NullOr(Schema.Number),
	busy: BusyAction,
	rollOpen: Schema.Boolean,
	deleteOpen: Schema.Boolean,
	/** The one-time token from a roll, held while this page is open. */
	revealed: Schema.NullOr(Schema.Struct({ sourceId: SourceId, secret: Schema.String })),
	chart: Chart.Model,
	/** The source's Delete asked its card for the integration's own removal (Google Cloud, AWS). */
	removing: Schema.Boolean,
})
export type SourceDetailModel = typeof SourceDetailModel.Type

type Args = { readonly props: SourceDetailProps }
const org = ({ props }: Args) => ({ orgId: props.context.orgId })

/** The route's source id in its API form; `None` for an id that does not decode (not found, no request). */
export const sourceIdOf = (props: SourceDetailProps) => fromPublicSourceId(props.sourceId)

export const SourceDetailDef = Html.component({
	name: "SourceDetailPage",
	props: SourceDetailProps,
	model: SourceDetailModel,
	message: SourceDetailMessage,
	queries: {
		list: {
			query: ListSources,
			args: ({ props }) => (Option.isSome(sourceIdOf(props)) ? org({ props }) : undefined),
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? org({ props }) : undefined),
		},
		usage: {
			query: SourceUsage,
			args: ({ props, queries }) => {
				const source = foundOf(props, queries.list)
				return source === null || tabOf(props, source, queries.grants) !== "overview"
					? undefined
					: { orgId: props.context.orgId, id: source.id }
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: BAR_CHART_TOKENS }) },
		// The Delete of a Google Cloud or AWS source opens its connection's own removal, once it is known.
		aws: {
			query: AwsStatus,
			args: ({ props, queries }) =>
				foundOf(props, queries.list)?.platform === "aws" ? org({ props }) : undefined,
		},
		gcp: {
			query: GcpStatus,
			args: ({ props, queries }) =>
				foundOf(props, queries.list)?.platform === "gcp" ? org({ props }) : undefined,
		},
	},
})

type ListResult = AsyncResult.AsyncResult<ReadonlyArray<V2Source>, unknown>
type GrantsResult = AsyncResult.AsyncResult<ReadonlyArray<Policy.Permission> | null, unknown>

/** The route's source from the list, once it has loaded. */
export const foundOf = (props: SourceDetailProps, list: ListResult): V2Source | null => {
	const id = Option.getOrNull(sourceIdOf(props))
	return id === null || !AsyncResult.isSuccess(list)
		? null
		: Option.getOrNull(Arr.findFirst(list.value, (row) => row.id === id))
}

/** The viewer's grants: every permission without a session; `null` until the session's answer. */
export const grantsOf = (
	props: SourceDetailProps,
	grants: GrantsResult,
): ReadonlyArray<Policy.Permission> | null =>
	!props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(grants)
			? (grants.value ?? [])
			: null

export const canManageOf = (grants: ReadonlyArray<Policy.Permission> | null) =>
	grants !== null && Policy.can(grants, "sources:manage")

/** The tabs this viewer gets: Settings only changes the source, so it needs `sources:manage`. */
export const shownTabsOf = (grants: ReadonlyArray<Policy.Permission> | null, source: V2Source) =>
	canManageOf(grants) ? tabsOf(source) : Arr.filter(tabsOf(source), (tab) => tab !== "settings")

/** `?tab=` for this viewer; Settings waits for the grants before falling back to the overview. */
export const tabOf = (props: SourceDetailProps, source: V2Source, grants: GrantsResult): SourceTab => {
	const tab = effectiveTab(source, props.search.tab ?? "overview")
	const known = grantsOf(props, grants)
	return tab === "settings" && known !== null && !canManageOf(known) ? "overview" : tab
}
