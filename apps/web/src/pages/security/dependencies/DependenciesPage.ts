/**
 * `/security/dependencies` (Effect UI), in the Security frame: lockfile scans of the connected
 * repositories, so no code-audit plan gates it. A switcher scopes it to one repository or all of them.
 */
import type { View } from "effect/ui"
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { VStack } from "@maple/views/kit/Stack"
import { Clock, Duration, Effect, Stream } from "effect"
import { pollTicks } from "../../../data/poll"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { railSheetsOf } from "../../../kit/DashboardPage"
import {
	ListDependencyFindings,
	ListDependencyRepositories,
	PollDependencyRepositories,
	ReadDependenciesClock,
	RefreshDependencyFindings,
	RetryDependencies,
	ScanRepository,
	TriageDependencyFinding,
} from "../../../queries/security-dependencies"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { runningKeyOf } from "../kit/running-scans"
import { SECURITY_RAIL, SecurityLayout } from "../SecurityLayout"
import { breadcrumbsOf, securityRailFlags } from "../sources"
import { focusedRepositoryOf, settlePendingScans } from "./derive"
import { DependenciesMessage as Msg } from "./messages"
import { DependenciesModel, DependenciesProps, type ViewState } from "./model"
import { initialModel, pageStateOf, type Reads, viewStateOf } from "./state"
import { dependenciesUpdate } from "./update"
import { allRepositoriesPane } from "./view-matrix"
import { repositoryPane } from "./view-repository"
import { findingSheet } from "./view-sheet"
import { dependenciesLoading, footnote, notConnected } from "./view-states"

export const DependenciesDef = Html.component({
	name: "SecurityDependenciesPage",
	props: DependenciesProps,
	model: DependenciesModel,
	message: Msg,
	queries: {
		clock: { query: ReadDependenciesClock, args: ({ props }) => ({ orgId: props.context.orgId }) },
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		repositories: {
			query: ListDependencyRepositories,
			args: ({ props }) => ({ orgId: props.context.orgId }),
		},
		findings: { query: ListDependencyFindings, args: ({ props }) => ({ orgId: props.context.orgId }) },
	},
})

type Impl = Parameters<typeof DependenciesDef.make>[0]
type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** While a scan is pending or running, the repositories are read every 5 s. */
const SCAN_POLL = Duration.seconds(5)

const body = (
	h: Html.H<Msg>,
	reads: Reads,
	state: ViewState,
	clock: Clock,
): ReadonlyArray<View.Content<Msg>> => {
	const page = pageStateOf(reads)
	switch (page._tag) {
		case "Loading":
			return dependenciesLoading(h)
		case "Failed":
			return [
				ErrorState(h, {
					failure: page.failure,
					title: "Couldn't load dependency scans",
					onRetry: Msg.ClickedRetry(),
				}),
			]
		case "NotConnected":
			return [notConnected(h)]
		case "Ready": {
			const focused = focusedRepositoryOf(state)
			return [
				VStack(h, { gap: "4" }).children(
					...(focused === null
						? allRepositoriesPane(h, state, page, clock)
						: repositoryPane(h, state, { ...page, repository: focused }, clock)),
					footnote(h),
				),
			]
		}
	}
}

export const view: Impl["view"] = (h, model) => {
	const { props, queries } = h
	const state = viewStateOf(model, props, queries)
	const clock: Clock = { nowMs: state.nowMs, timeZone: props.context.timeZone }
	return SecurityLayout(
		h,
		{
			...securityRailFlags(props.context),
			source: "dependencies",
			rails: railSheetsOf(props, Msg.ClosedRailSheet()),
			overlay: [findingSheet(h, state, clock)],
		},
		body(h, queries, state, clock),
	)
}

/** Which pending scans the repositories now show finished; empty while none has. */
const settledKey = (state: ViewState): string => {
	if (state.pendingScans.length === 0) return ""
	const { pending, hasSettled } = settlePendingScans(state.pendingScans, state.repositories)
	return hasSettled ? `${state.pendingScans.length}:${pending.length}` : ""
}

export const subscriptions: Impl["subscriptions"] = ($) => {
	const state = viewStateOf($.model, $.props, $.queries)
	const running = runningKeyOf(state.repositories, state.nowMs)
	const isUnknownScope =
		state.scope !== "all" && state.repositories.length > 0 && focusedRepositoryOf(state) === null
	return [
		reportBreadcrumbs(breadcrumbsOf("dependencies")),
		reportRails(SECURITY_RAIL),
		Subscription.make("scan-poll", $.model.pendingScans.length > 0 || running !== "", (isScanning) =>
			isScanning
				? pollTicks(SCAN_POLL).pipe(
						Stream.mapEffect(() =>
							Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.TickedScanPoll({ nowMs })),
						),
					)
				: Stream.empty,
		),
		Subscription.make("scan-settled", settledKey(state), (key) =>
			key === "" ? Stream.empty : Stream.make(Msg.SettledScans()),
		),
		Subscription.make("running-scans", running, () => Stream.make(Msg.SawRunningScans())),
		Subscription.make("unknown-repository", isUnknownScope ? state.scope : "", (scope) =>
			scope === "" ? Stream.empty : Stream.make(Msg.FoundUnknownRepository()),
		),
	]
}

export const DependenciesPageNoDeps = DependenciesDef.make({
	init: ($) => $.set(initialModel),
	update: dependenciesUpdate,
	subscriptions,
	view,
})

/** Every service the page runs, besides its reads. */
export const dependenciesCommandLayers = [
	ScanRepository.layer,
	TriageDependencyFinding.layer,
	RetryDependencies.layer,
	PollDependencyRepositories.layer,
	RefreshDependencyFindings.layer,
] as const

/** The page with its reads and writes. */
export const DependenciesPage = DependenciesPageNoDeps.pipe(
	Component.provide([
		ReadDependenciesClock.layer,
		ReadSessionGrants.layer,
		ListDependencyRepositories.layer,
		ListDependencyFindings.layer,
		...dependenciesCommandLayers,
		...appRequestsLayer,
	]),
)
