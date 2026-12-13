// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra`: every source's health, what needs a look first (Effect UI). One instance per org. */
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import type { InfraSurfaceLiteral } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pickTimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { InfraSearch } from "../../../route/search"
import { appRequestsLayer, Navigate, ReadInfraSurfaces, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import {
	type InfraWindow,
	ReadInstallIngestKey,
	RefreshInfra,
	ResolveInfraWindow,
} from "../../../queries/infra"
import { ReadInfraPresence, ReadInfraSource, RetryInfraOverview } from "../../../queries/infra-overview"
import {
	FrameControls,
	FrameFields,
	initFrame,
	pickedSearch,
	reloadSpin,
	resetSearch,
	windowArgs,
	windowOf,
} from "../kit/Frame"
import { InstallModal } from "../kit/InstallModal"
import { presentSources, probeOf, sourceStateOf, surfacesOf } from "./derive"
import { NeedsAttention, sharedFailure } from "./Findings"
import { SourcesTable } from "./SourcesTable"
import { SOURCE_IDS, type SourceId } from "./sources"
import { AddSource } from "./view"

export const DEFAULT_PRESET = "1h"

export const OverviewProps = nativePageProps({ search: InfraSearch })
export type OverviewProps = typeof OverviewProps.Type

export const OverviewMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedOpenInstall: {},
	ClosedInstall: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
const Msg = OverviewMessage

const OverviewModel = Schema.Struct({ isInstallOpen: Schema.Boolean, ...FrameFields })

export const CompleteOverviewReloadSpin = reloadSpin("infra-overview/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

type SourceArgsInput = Readonly<{
	props: OverviewProps
	queries: Readonly<{
		window: AsyncResult.AsyncResult<InfraWindow>
		presence: AsyncResult.AsyncResult<ReadonlyArray<InfraSurfaceLiteral>, LoadFailure>
	}>
}>

/** A source's read args, once the org is known to have it; `undefined` until then or without it. */
export const sourceArgs = (source: SourceId, { props, queries }: SourceArgsInput) => {
	const window = windowOf(queries.window)
	const present = presentSources(surfacesOf(probeOf(queries.presence), props.context.infra))
	return window === null || present === null || !present.includes(source)
		? undefined
		: { orgId: props.context.orgId, source, ...window.window }
}

/** A source's read, asked once the org is known to have it. */
const sourceRead = (source: SourceId) => ({
	query: ReadInfraSource,
	args: (input: SourceArgsInput) => sourceArgs(source, input),
})

const OverviewDef = Html.component({
	name: "InfraOverviewPage",
	props: OverviewProps,
	model: OverviewModel,
	message: OverviewMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		presence: {
			query: ReadInfraPresence,
			args: ({ props, queries }) => {
				const window = windowOf(queries.window)
				return window === null ? undefined : { orgId: props.context.orgId, ...window.window }
			},
		},
		hosts: sourceRead("hosts"),
		containers: sourceRead("containers"),
		kubernetes: sourceRead("kubernetes"),
		cloudflare: sourceRead("cloudflare"),
		railway: sourceRead("railway"),
		vercel: sourceRead("vercel"),
		supabase: sourceRead("supabase"),
		planetscale: sourceRead("planetscale"),
		gcp: sourceRead("gcp"),
		aws: sourceRead("aws"),
	},
})

const navigate = (search: OverviewProps["search"]) =>
	Navigate.make({ url: hrefOf(AppRoute.Infra({ search })), isReplace: false })

export const OverviewPageNoDeps = OverviewDef.make({
	// The sidebar's statuses (and its last-hour probe, below `md` too); the page probes its own window.
	init: ($) => $.set({ isInstallOpen: false, ...initFrame() }).run(ReadInfraSurfaces.make({})),
	update: {
		ClickedRetry: ($) => $.run(RetryInfraOverview.make({})),
		ClickedOpenInstall: ($) => $.evolve({ isInstallOpen: true }),
		ClosedInstall: ($) => $.evolve({ isInstallOpen: false }),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshInfra.make({}))
				.run(CompleteOverviewReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) => $.run(navigate(resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) => $.run(navigate(pickedSearch($.props.search, patch))),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
	},
	subscriptions: () => [reportBreadcrumbs([{ label: "Infrastructure", isPageHeading: true }])],
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const search = props.search
		const sources = presentSources(surfacesOf(probeOf(queries.presence), props.context.infra))
		const missing = sources === null ? [] : Arr.filter(SOURCE_IDS, (id) => !sources.includes(id))
		const states =
			sources === null ? null : Arr.map(sources, (id) => ({ id, state: sourceStateOf(queries[id]) }))
		const time = pickTimeSearch(search)
		// "Needs attention" states a failure every source shares once, so the rows need not repeat it.
		const isFailureExplained = states !== null && sharedFailure(states) !== undefined
		// "connected", not "reporting": presence says a source exists, not that its read just succeeded.
		const description =
			sources === null
				? "Checking which sources report. What needs a look comes first."
				: sources.length > 0
					? isFailureExplained
						? `${countLabel(sources.length, "source")} configured. Status unavailable right now.`
						: `${countLabel(sources.length, "source")} connected. What needs a look comes first.`
					: "Nothing is reporting yet. Install a collector or connect a provider to get started."
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					title: "Infrastructure",
					description,
					gap: "lg",
					actions: FrameControls(h, {
						id: "infra-overview-time-range",
						search,
						defaultPreset: DEFAULT_PRESET,
						window: windowOf(queries.window),
						isReloading: model.isReloading,
						isFailed: false,
						onReset: Msg.ClickedResetTimeRange(),
						onReload: Msg.ClickedReload(),
						onPick: (patch) => Msg.PickedTimeRange({ patch }),
						onReject: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
					}),
				},
				[
					sources === null || sources.length > 0
						? NeedsAttention(h, states, time, Msg.ClickedRetry())
						: null,
					sources === null || sources.length > 0
						? SourcesTable(h, states, time, isFailureExplained)
						: null,
					missing.length > 0 ? AddSource(h, missing, Msg.ClickedOpenInstall()) : null,
					InstallModal(h, {
						key: "infra-overview-install",
						props: {
							id: "infra-overview-install",
							orgId: props.context.orgId,
							defaultTab: "hosts",
							open: model.isInstallOpen,
						},
						onEmit: { RequestedClose: () => Msg.ClosedInstall() },
					}),
				],
			),
		)
	},
})

export const OverviewPage = OverviewPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ReadInfraPresence.layer,
		ReadInfraSource.layer,
		ReadInstallIngestKey.layer,
		RefreshInfra.layer,
		RetryInfraOverview.layer,
		...appRequestsLayer,
	]),
)
