// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/recommendations/$recommendationKey`: one instrumentation recommendation, its fix and triage. */
import type { V2Recommendation } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Command, Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { BreadcrumbEntry } from "../../breadcrumb"
import { appRequestsLayer, CloseRailSheet, ShowToast } from "../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../chrome"
import { CONTEXT_RAIL, NO_RAILS } from "../../outbox"
import { nativePageProps } from "../../context"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import { DetailTitleSkeleton } from "../../kit/DetailHeader"
import { ResourceNotFound } from "../../kit/ResourceNotFound"
import { ListRecommendations, RecommendationsTag } from "../../queries/recommendations"
import { ReadSessionGrants } from "../../queries/session-grants"
import {
	CreateMapping,
	DismissRecommendation,
	ReadClock,
	RecommendationMessage,
	ReopenRecommendation,
} from "./messages"
import { Body, INGESTION_HREF, Sidebar, TitleContent } from "./view"

export const RecommendationProps = nativePageProps({ recommendationKey: Schema.String })
type RecommendationProps = typeof RecommendationProps.Type

/** Try again: the list refetches. */
export class RetryRecommendations extends Command.Service<RetryRecommendations>()("recommendations/Retry", {
	invalidates: () => [RecommendationsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const RecommendationDef = Html.component({
	name: "RecommendationPage",
	props: RecommendationProps,
	model: Schema.Struct({
		busy: Schema.NullOr(Schema.Literals(["apply", "dismiss", "reopen"])),
		/** `Date.now()`, read once on entry for the rail's relative time. */
		nowMs: Schema.NullOr(Schema.Number),
	}),
	message: RecommendationMessage,
	queries: {
		list: { query: ListRecommendations, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
	},
})

type Queries = Parameters<Parameters<typeof RecommendationDef.view>[0]>[0]["queries"]

/** The recommendation the route names, once the list has loaded. */
const selectedOf = (list: Queries["list"], key: string): Option.Option<V2Recommendation> =>
	AsyncResult.isSuccess(list) ? Arr.findFirst(list.value, (row) => String(row.id) === key) : Option.none()

/** The viewer's grants: every permission without Clerk, else the session's once it answers. */
const grantsOf = (requiresSession: boolean, grants: Queries["grants"]): ReadonlyArray<Policy.Permission> =>
	!requiresSession ? Policy.allPermissions : AsyncResult.isSuccess(grants) ? (grants.value ?? []) : []

const breadcrumbsOf = (list: Queries["list"], key: string): ReadonlyArray<BreadcrumbEntry> => [
	{ label: "Ingestion", href: INGESTION_HREF },
	{
		label: AsyncResult.isSuccess(list)
			? Option.match(selectedOf(list, key), {
					onNone: () => "Not found",
					onSome: (issue) => `Recommendation #${issue.number}`,
				})
			: AsyncResult.isFailure(list)
				? "Error"
				: "Loading…",
	},
]

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const failedWrite = (title: string) => (failure: LoadFailure) => toast("error", title, failure.message)

const column = { width: "narrow", gap: "lg" } as const

export const RecommendationPageNoDeps = RecommendationDef.make({
	init: ($) => $.set({ busy: null, nowMs: null }).run(ReadClock.make({})),
	update: {
		ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
		ClickedRetry: ($) => $.run(RetryRecommendations.make({})),
		ClickedApply: ($) =>
			Option.match(selectedOf($.queries.list, $.props.recommendationKey), {
				onNone: () => $.model,
				onSome: (issue) =>
					$.model.busy !== null || issue.kind !== "rename" || issue.canonical_key === null
						? $.model
						: $.evolve({ busy: "apply" }).run(
								CreateMapping.make({
									payload: {
										name: `Rename ${issue.source_key} → ${issue.canonical_key}`,
										source_context: "span",
										source_key: issue.source_key,
										target_key: issue.canonical_key,
										operation: "copy",
									},
								}),
							),
			}),
		ClickedDismiss: ($) =>
			Option.match(selectedOf($.queries.list, $.props.recommendationKey), {
				onNone: () => $.model,
				onSome: (issue) =>
					$.model.busy !== null
						? $.model
						: $.evolve({ busy: "dismiss" }).run(DismissRecommendation.make({ id: issue.id })),
			}),
		ClickedReopen: ($) =>
			Option.match(selectedOf($.queries.list, $.props.recommendationKey), {
				onNone: () => $.model,
				onSome: (issue) =>
					$.model.busy !== null
						? $.model
						: $.evolve({ busy: "reopen" }).run(ReopenRecommendation.make({ id: issue.id })),
			}),
		// A write's `invalidates` refetches what it changed; the page only clears its busy state.
		SucceededApply: ($, { mapping }) =>
			$.evolve({ busy: null }).run(
				toast("success", `Mapping created: ${mapping.source_key} → ${mapping.target_key}`),
			),
		FailedApply: ($, { failure }) =>
			$.evolve({ busy: null }).run(failedWrite("Couldn't create mapping")(failure)),
		SucceededDismiss: ($) => $.evolve({ busy: null }),
		FailedDismiss: ($, { failure }) =>
			$.evolve({ busy: null }).run(failedWrite("Couldn't dismiss recommendation")(failure)),
		SucceededReopen: ($) => $.evolve({ busy: null }),
		FailedReopen: ($, { failure }) =>
			$.evolve({ busy: null }).run(failedWrite("Couldn't reopen recommendation")(failure)),
		CopiedMapping: ($) => $.run(toast("success", "Mapping copied")),
		FailedCopyMapping: ($) => $.run(toast("error", "Couldn't copy mapping")),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		reportBreadcrumbs(breadcrumbsOf($.queries.list, $.props.recommendationKey)),
		// The context rail is drawn once the recommendation is found.
		reportRails(
			Option.isSome(selectedOf($.queries.list, $.props.recommendationKey)) ? CONTEXT_RAIL : NO_RAILS,
		),
	],
	view: (h, model) => {
		const failed = (failure: LoadFailure) =>
			DashboardPage(h, column, [
				ErrorState(h, {
					failure,
					title: "Couldn't load recommendation",
					onRetry: RecommendationMessage.ClickedRetry(),
				}),
			])
		return AsyncResult.matchWithError(h.queries.list, {
			onInitial: () =>
				DashboardPage(h, { ...column, titleContent: DetailTitleSkeleton(h) }, [
					Skeleton(h, { className: "h-12 w-full" }),
					Skeleton(h, { className: "h-28 w-full" }),
					Skeleton(h, { className: "h-24 w-full" }),
				]),
			onError: failed,
			onDefect: (defect) => failed(toLoadFailure(defect)),
			onSuccess: () =>
				Option.match(selectedOf(h.queries.list, h.props.recommendationKey), {
					onNone: () =>
						DashboardPage(h, column, [
							ResourceNotFound(h, {
								icon: Icon(h, "PulseIcon", { className: "text-muted-foreground" }),
								title: "Recommendation not found",
								description:
									"This recommendation isn't in your list anymore. It may have resolved on its own.",
								back: { href: INGESTION_HREF, label: "Back to recommendations" },
							}),
						]),
					onSome: (issue) =>
						DashboardPage(
							h,
							{
								...column,
								titleContent: TitleContent(h, issue),
								rightPanel: Sidebar(h, {
									issue,
									grants: grantsOf(h.props.context.requiresSession, h.queries.grants),
									busy: model.busy,
									nowMs: model.nowMs,
									timeZone: h.props.context.timeZone,
								}),
								rightPanelWidth: "w-80",
								rails: railSheetsOf(h.props, RecommendationMessage.ClosedRailSheet()),
							},
							Body(h, issue),
						),
				}),
		})
	},
})

export const RecommendationPage = RecommendationPageNoDeps.pipe(
	Component.provide([
		ListRecommendations.layer,
		ReadSessionGrants.layer,
		CreateMapping.layer,
		DismissRecommendation.layer,
		ReopenRecommendation.layer,
		RetryRecommendations.layer,
		...appRequestsLayer,
	]),
)
