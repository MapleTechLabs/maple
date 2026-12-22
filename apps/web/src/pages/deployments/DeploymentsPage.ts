/** `/code-review/deployments` (Effect UI): deploys recorded from CI, and one deploy's changes and runtime wiring. */
import type { V2Deployment } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { DeploymentId } from "@maple/primitives"
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { appRequestsLayer, CloseRailSheet } from "../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../chrome"
import { nativePageProps } from "../../context"
import { NO_RAILS, type PageRails } from "../../outbox"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import { breadcrumbsOf, codeReviewHeader } from "../code-review/kit/Layout"
import { RolloutPanel } from "./RolloutPanel"
import { rolloutTargets, rolloutWindow } from "./rollout"
import { ListDeployments, ReadDeployment, ReadRollout } from "../../queries/deployments"
import { ReadSessionGrants } from "../../queries/session-grants"
import { DeploymentsSearch } from "../../route/search"
import { DeploymentsMessage as Msg, ReadClock, RetryDeployments } from "./messages"
import {
	ChangesPanel,
	DeploymentHeader,
	DeploymentList,
	NotAllowed,
	OnRamp,
	ServicesPanel,
	WiringPanel,
} from "./view"

export const DeploymentsProps = nativePageProps({ search: DeploymentsSearch })
type DeploymentsProps = typeof DeploymentsProps.Type

type Grants = AsyncResult.AsyncResult<ReadonlyArray<Policy.Permission> | null>

/**
 * What the session says: `denied` only when it answered without the requested permission. A session that
 * could not answer leaves the API the last word; self-hosted has one role and reads at once.
 */
const accessOf = (
	requiresSession: boolean,
	grants: Grants,
	permission: Policy.Permission = "deployments:read",
): "unknown" | "ask" | "denied" => {
	if (!requiresSession) return "ask"
	if (AsyncResult.isInitial(grants)) return "unknown"
	if (!AsyncResult.isSuccess(grants) || grants.value === null) return "ask"
	return grants.value.length === 0 || Policy.can(grants.value, permission) ? "ask" : "denied"
}

const canReadTraffic = (session: boolean, grants: Grants) =>
	accessOf(session, grants, "telemetry:read") === "ask"

const DEPLOYMENTS_RAIL: PageRails = { filters: { label: "Deployments" }, right: false }

const decodeId = Schema.decodeUnknownOption(DeploymentId)

const DeploymentsDef = Html.component({
	name: "DeploymentsPage",
	props: DeploymentsProps,
	model: Schema.Struct({ nowMs: Schema.NullOr(Schema.Number) }),
	message: Msg,
	queries: {
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		list: {
			query: ListDeployments,
			args: ({ props, queries }) =>
				accessOf(props.context.requiresSession, queries.grants) === "ask"
					? { orgId: props.context.orgId }
					: undefined,
		},
		// The URL's deploy, else the newest once the list is in.
		detail: {
			query: ReadDeployment,
			args: ({ props, queries }): { readonly orgId: string; readonly id: DeploymentId } | undefined =>
				!AsyncResult.isSuccess(queries.list) ||
				accessOf(props.context.requiresSession, queries.grants) !== "ask"
					? undefined
					: Option.getOrUndefined(
							Option.map(selectedIdOf(props, queries.list), (id) => ({
								orgId: props.context.orgId,
								id,
							})),
						),
		},
		traffic: {
			query: ReadRollout,
			args: ({ props, model, queries }) => {
				if (
					!AsyncResult.isSuccess(queries.detail) ||
					!canReadTraffic(props.context.requiresSession, queries.grants) ||
					model.nowMs === null
				)
					return undefined
				const d = queries.detail.value
				const targets = rolloutTargets(d)
				const window = rolloutWindow(d, rowsOf(queries.list), model.nowMs)
				if (
					!d.environment ||
					targets.length === 0 ||
					targets.length > 200 ||
					window.end <= window.finish
				)
					return undefined
				return {
					orgId: props.context.orgId,
					id: d.id,
					targets,
					environment: d.environment,
					...window,
					...(d.snapshot?.region ? { region: d.snapshot.region } : undefined),
				}
			},
		},
	},
})

/** The list query's answer, named apart from the component so `detail`'s args can read it. */
type ListResult = AsyncResult.AsyncResult<ReadonlyArray<V2Deployment>, LoadFailure>

const rowsOf = (list: ListResult): ReadonlyArray<V2Deployment> =>
	AsyncResult.isSuccess(list) ? list.value : []

/** The deploy the detail shows: the URL's `id` when it decodes, else the newest recorded. */
function selectedIdOf(props: DeploymentsProps, list: ListResult): Option.Option<DeploymentId> {
	const fromUrl = Option.flatMap(Option.fromNullishOr(props.search.id), decodeId)
	return Option.isSome(fromUrl) ? fromUrl : Option.map(Arr.head(rowsOf(list)), (d) => d.id)
}

export const DeploymentsPageNoDeps = DeploymentsDef.make({
	init: ($) => $.set({ nowMs: null }).run(ReadClock.make({})),
	update: {
		ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
		ClickedRetry: ($) => $.run(ReadClock.make({}), RetryDeployments.make({})),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		reportBreadcrumbs(breadcrumbsOf("deployments")),
		reportRails(rowsOf($.queries.list).length > 0 ? DEPLOYMENTS_RAIL : NO_RAILS),
	],
	view: (h, model) => {
		const nowMs = model.nowMs ?? 0
		const timeZone = h.props.context.timeZone
		const rails = railSheetsOf(h.props, Msg.ClosedRailSheet())
		const column = {
			width: "wide",
			gap: "lg",
			...codeReviewHeader("deployments"),
		} as const
		const loading = () =>
			DashboardPage(h, { ...column, rails }, [Skeleton(h, { className: "h-40 w-full" })])
		const failed = (failure: LoadFailure) =>
			DashboardPage(h, { ...column, rails }, [
				ErrorState(h, { failure, title: "Couldn't load deployments", onRetry: Msg.ClickedRetry() }),
			])
		const access = accessOf(h.props.context.requiresSession, h.queries.grants)
		if (access === "unknown") return loading()
		if (access === "denied") return DashboardPage(h, { ...column, rails }, [NotAllowed(h)])
		return AsyncResult.matchWithError(h.queries.list, {
			onInitial: loading,
			// A session that could not say (or said nothing) leaves the API the last word: its 403 is the denial.
			onError: (failure) =>
				failure.code === "insufficient_permissions"
					? DashboardPage(h, { ...column, rails }, [NotAllowed(h)])
					: failed(failure),
			onDefect: (defect) => failed(toLoadFailure(defect)),
			onSuccess: ({ value }) => {
				if (value.length === 0) return DashboardPage(h, { ...column, rails }, [OnRamp(h)])
				const selected = Option.getOrNull(selectedIdOf(h.props, h.queries.list))
				const detail = AsyncResult.matchWithError(h.queries.detail, {
					onInitial: () => [
						Skeleton(h, { className: "h-16 w-full" }),
						Skeleton(h, { className: "h-64 w-full" }),
					],
					onError: (failure) => [
						ErrorState(h, {
							failure,
							title: "Couldn't load this deployment",
							onRetry: Msg.ClickedRetry(),
						}),
					],
					onDefect: (defect) => [
						ErrorState(h, {
							failure: toLoadFailure(defect),
							title: "Couldn't load this deployment",
							onRetry: Msg.ClickedRetry(),
						}),
					],
					onSuccess: ({ value: d }) => [
						DeploymentHeader(h, d, { nowMs, timeZone }),
						RolloutPanel(
							h,
							d,
							rolloutWindow(d, value, nowMs),
							h.queries.traffic,
							canReadTraffic(h.props.context.requiresSession, h.queries.grants),
							h.props.media.isMobile,
						),
						ChangesPanel(h, d),
						...(d.snapshot === null ? [] : [ServicesPanel(h, d), WiringPanel(h, d)]),
					],
				})
				return DashboardPage(
					h,
					{
						...column,
						rails,
						filters: DeploymentList(h, {
							deployments: value,
							selectedId: selected,
							nowMs,
							timeZone,
							onPick: Msg.ClosedRailSheet(),
						}),
						filtersLabel: "Deployments",
						filtersWidth: "w-64",
					},
					detail,
				)
			},
		})
	},
})

/** The page with its queries. */
export const DeploymentsPage = DeploymentsPageNoDeps.pipe(
	Component.provide([
		ListDeployments.layer,
		ReadDeployment.layer,
		ReadRollout.layer,
		ReadSessionGrants.layer,
		RetryDeployments.layer,
		...appRequestsLayer,
	]),
)
