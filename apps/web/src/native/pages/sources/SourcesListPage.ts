// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/sources`: every source the org sends from, grouped by what needs doing. */
import type { V2SourceUsageSummary } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { SourceId } from "@maple/primitives"
import { Array as Arr, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SourcesSearch } from "../../../route/search"
import { RESUME_COPY } from "../../../page/sources/kit/data"
import { appRequestsLayer, ShowToast } from "../../app-requests"
import { nativePageProps } from "../../context"
import { DashboardPage } from "../../kit/DashboardPage"
import { ListSources, ListSourcesUsage, ReadSourcesClock } from "../../queries/sources"
import { ReadSessionGrants } from "../../queries/session-grants"
import { ResumeSource, RetrySources, SourcesListMessage as Msg } from "./list-messages"
import { ConnectButton, hasNoAddedSources, SourceGroups, type UsageBySource } from "./ListView"

export const SourcesListProps = nativePageProps({ search: SourcesSearch })

export const SourcesListDef = Html.component({
	name: "SourcesListPage",
	props: SourcesListProps,
	model: Schema.Struct({
		/** Narrows every group to the sources whose name or platform matches. */
		search: Schema.String,
		/** The paused source a row's Resume is in flight for. */
		resuming: Schema.NullOr(SourceId),
	}),
	message: Msg,
	queries: {
		clock: { query: ReadSourcesClock, args: ({ props }) => ({ orgId: props.context.orgId }) },
		list: { query: ListSources, args: ({ props }) => ({ orgId: props.context.orgId }) },
		usage: { query: ListSourcesUsage, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
	},
})

type Queries = Parameters<Parameters<typeof SourcesListDef.view>[0]>[0]["queries"]

/** The viewer's grants: every permission without Clerk, else the session's once it answers. */
const grantsOf = (requiresSession: boolean, grants: Queries["grants"]): ReadonlyArray<Policy.Permission> =>
	!requiresSession ? Policy.allPermissions : AsyncResult.isSuccess(grants) ? (grants.value ?? []) : []

const usageBySource = (usage: AsyncResult.AsyncResult<V2SourceUsageSummary, LoadFailure>): UsageBySource =>
	AsyncResult.isFailure(usage)
		? new Map()
		: AsyncResult.isSuccess(usage)
			? new Map(Arr.map(usage.value.data, (entry) => [entry.source_id, entry]))
			: null

/** Mirrors the body: the empty state draws once the list loaded with no added sources. */
const showsEmptyState = (queries: Queries): boolean =>
	AsyncResult.isSuccess(queries.clock) &&
	AsyncResult.isSuccess(queries.list) &&
	hasNoAddedSources(queries.list.value)

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

/** The page's init, update and view; tests make it again over a seeded Model. */
export const sourcesListImpl: Parameters<typeof SourcesListDef.make>[0] = {
	init: ($) => $.set({ search: $.props.search.q ?? "", resuming: null }),
	update: {
		ClickedRetry: ($) => $.run(RetrySources.make({ usage: AsyncResult.isFailure($.queries.usage) })),
		ChangedSearch: ($, { value }) => $.evolve({ search: value }),
		ClickedResume: ($, { id }) =>
			$.model.resuming !== null ? $.model : $.evolve({ resuming: id }).run(ResumeSource.make({ id })),
		// `ResumeSource` invalidates the list, which reads again even while an earlier read is in flight.
		SucceededResume: ($) => $.evolve({ resuming: null }).run(toast("success", RESUME_COPY.success)),
		FailedResume: ($, { failure }) =>
			$.evolve({ resuming: null }).run(toast("error", RESUME_COPY.error, failure.message)),
	},
	view: (h, model) => {
		const { queries, props } = h
		const grants = grantsOf(props.context.requiresSession, queries.grants)
		const loading = Skeleton(h, { className: "h-48 w-full" })
		const failed = (failure: LoadFailure) =>
			ErrorState(h, { failure, title: "Couldn't load sources", onRetry: Msg.ClickedRetry() })
		const clock = queries.clock
		const body = !AsyncResult.isSuccess(clock)
			? loading
			: AsyncResult.matchWithError(queries.list, {
					onInitial: () => loading,
					onError: failed,
					onDefect: (defect) => failed(toLoadFailure(defect)),
					onSuccess: ({ value: rows }) =>
						SourceGroups(h, {
							rows,
							usage: usageBySource(queries.usage),
							isUsageUnavailable: AsyncResult.isFailure(queries.usage),
							grants,
							canManage: Policy.can(grants, "sources:manage"),
							search: model.search,
							resuming: model.resuming,
							nowMs: clock.value,
							timeZone: props.context.timeZone,
						}),
				})
		return DashboardPage(
			h,
			{
				title: "Sources",
				description: "Everything sending telemetry to this org, and when each last reported.",
				// With no source added yet, the empty state offers it instead.
				actions: showsEmptyState(queries) ? undefined : ConnectButton(h, grants),
			},
			[body],
		)
	},
}

export const SourcesListPageNoDeps = SourcesListDef.make(sourcesListImpl)

export const SourcesListPage = SourcesListPageNoDeps.pipe(
	Component.provide([
		ReadSourcesClock.layer,
		ListSources.layer,
		ListSourcesUsage.layer,
		ReadSessionGrants.layer,
		ResumeSource.layer,
		RetrySources.layer,
		...appRequestsLayer,
	]),
)
