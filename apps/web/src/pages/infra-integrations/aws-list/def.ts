// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The AWS list's component definition: props, Model, messages and the reads. */
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { chartBucketSeconds } from "@maple/views/charts/infra-metric-series"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { FleetRead } from "../model/aws/data"
import { InfraAwsSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { ReadAwsFleet, ReadAwsSparks, ReadTracedServices } from "../../../queries/aws-infra"
import { type InfraWindow, ResolveInfraWindow } from "../../../queries/infra"
import { AwsStatus } from "../../../queries/integrations"
import { FrameFields, reloadSpin, windowArgs } from "../../infra/kit/Frame"

export const DEFAULT_PRESET = "6h"

export const AwsListProps = nativePageProps({ search: InfraAwsSearch })
export type AwsListProps = typeof AwsListProps.Type
export type AwsSearch = AwsListProps["search"]

export const AwsListMessage = UiSchema.TaggedEnum({
	ChangedSearch: { value: Schema.String },
	ClickedClearSearch: {},
	/** `undefined`: every region, or no scope. */
	ClickedRegion: { region: Schema.optional(Schema.String) },
	ClickedScope: { scope: Schema.optional(Schema.String) },
	ClickedRetryFleet: {},
	ClickedRetryStatus: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
export type AwsListMessage = typeof AwsListMessage.Type

export const AwsListModel = Schema.Struct({ ...FrameFields })
export type AwsListModel = typeof AwsListModel.Type

export const CompleteAwsReloadSpin = reloadSpin("infra-aws/CompleteReloadSpin", (version) =>
	AwsListMessage.CompletedReloadSpin({ version }),
)

const windowFields = <E>(window: AsyncResult.AsyncResult<InfraWindow, E>) =>
	AsyncResult.isSuccess(window) ? window.value.window : undefined

/** The kinds that reported, in tab order; empty before the fleet read lands. */
export const reportedKinds = (reads: ReadonlyArray<FleetRead> | null): ReadonlyArray<FleetRead["kind"]> =>
	Arr.map(reads ?? [], (read) => read.kind)

/** The tab in the URL when it reported, else the first that did. */
export const activeKind = (
	search: AwsSearch,
	reads: ReadonlyArray<FleetRead> | null,
): FleetRead["kind"] | undefined => {
	const kinds = reportedKinds(reads)
	return Option.getOrElse(
		Arr.findFirst(kinds, (kind) => kind === search.tab),
		() => kinds[0],
	)
}

export const AwsListDef = Html.component({
	name: "AwsListPage",
	props: AwsListProps,
	model: AwsListModel,
	message: AwsListMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		status: { query: AwsStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		fleet: {
			query: ReadAwsFleet,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(window), (window) => ({
						orgId: props.context.orgId,
						...window,
					})),
				)
			},
		},
		traced: {
			query: ReadTracedServices,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(window), (window) => ({
						orgId: props.context.orgId,
						...window,
					})),
				)
			},
		},
		// Sparklines follow the shown tab, so they wait for the fleet to name it.
		sparks: {
			query: ReadAwsSparks,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				const reads = Option.getOrNull(AsyncResult.value(queries.fleet))
				const kind = activeKind(props.search, reads)
				return window === undefined || kind === undefined
					? undefined
					: {
							orgId: props.context.orgId,
							...window,
							bucketSeconds: chartBucketSeconds(window.startTime, window.endTime),
							kinds: [kind],
						}
			},
		},
	},
})

export type H = Html.H<AwsListMessage>
