// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/security/detections` (Effect UI): the alert rules that count audit events, for org admins. */
import { AlertRuleId, type AuditDetection } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Command, Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Panel } from "@maple/views/kit/Panel"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isForbidden } from "../../../../page/security/kit/detection-format"
import { detectionFormHref } from "../../../../page/security/kit/detection-format"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { railSheetsOf } from "../../../kit/DashboardPage"
import { ListDetections } from "../../../queries/security-detections"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { PlaceholderRows } from "../Parts"
import { SECURITY_RAIL, SecurityLayout } from "../SecurityLayout"
import { breadcrumbsOf, securityRailFlags } from "../sources"
import { DeleteDetection, DetectionsMessage as Msg, RetryDetections, SaveDetectionEnabled } from "./messages"
import { AdminsOnly, DetectionsTable, Footnote, NewDetectionButton, OnRamp } from "./view"

export const DetectionsProps = nativePageProps({})
type DetectionsProps = typeof DetectionsProps.Type

/** The ids that answer the list's read, so a write or a dialog never acts on a guess. */
const DetectionsModel = Schema.Struct({
	/** The detections whose switch has a save in flight. */
	togglingIds: Schema.Array(AlertRuleId),
	/** The detection the delete dialog asks about; the dialog is open while it is set. */
	confirmDeleteId: Schema.NullOr(AlertRuleId),
	deletingId: Schema.NullOr(AlertRuleId),
})

type Grants = AsyncResult.AsyncResult<ReadonlyArray<Policy.Permission> | null>

/**
 * What the session says: `denied` only when it answered and `audit_log:read` is missing. A session
 * that could not answer leaves the API the last word. Self-hosted has one role and reads at once.
 */
const accessOf = (requiresSession: boolean, grants: Grants): "unknown" | "ask" | "denied" => {
	if (!requiresSession) return "ask"
	if (AsyncResult.isInitial(grants)) return "unknown"
	if (!AsyncResult.isSuccess(grants) || grants.value === null) return "ask"
	return grants.value.length === 0 || Policy.can(grants.value, "audit_log:read") ? "ask" : "denied"
}

const DetectionsDef = Html.component({
	name: "SecurityDetectionsPage",
	props: DetectionsProps,
	model: DetectionsModel,
	message: Msg,
	queries: {
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		// Nothing is asked before the session says the viewer may read it.
		list: {
			query: ListDetections,
			args: ({ props, queries }) =>
				accessOf(props.context.requiresSession, queries.grants) === "ask"
					? { orgId: props.context.orgId }
					: undefined,
		},
	},
})

type Queries = Parameters<Parameters<typeof DetectionsDef.view>[0]>[0]["queries"]

const rowsOf = (list: Queries["list"]): ReadonlyArray<AuditDetection> =>
	AsyncResult.isSuccess(list) ? list.value.detections : []

const byId = (list: Queries["list"], id: AlertRuleId | null): Option.Option<AuditDetection> =>
	Arr.findFirst(rowsOf(list), (detection) => detection.id === id)

const without = (ids: ReadonlyArray<AlertRuleId>, id: AlertRuleId) => Arr.filter(ids, (each) => each !== id)

/** A write settles once the list it invalidated has read again, so a row never flips back for a frame. */
const REFETCH_BUDGET = "10 seconds"

const errorToast = (title: string, failure: LoadFailure) =>
	ShowToast.make({ type: "error", title, description: failure.message })

/** The session, or the API when the session could not say, refused the viewer. */
const isRefused = (props: DetectionsProps, queries: Queries): boolean =>
	accessOf(props.context.requiresSession, queries.grants) === "denied" ||
	(AsyncResult.isFailure(queries.list) &&
		AsyncResult.matchWithError(queries.list, {
			onInitial: () => false,
			onSuccess: () => false,
			onError: isForbidden,
			onDefect: () => false,
		}))

export const DetectionsPageNoDeps = DetectionsDef.make({
	init: ($) => $.set({ togglingIds: [], confirmDeleteId: null, deletingId: null }),
	update: {
		ClickedRetry: ($) => $.run(RetryDetections.make({})),
		ClickedEdit: ($, { id }) =>
			$.run(Navigate.make({ url: detectionFormHref({ detectionId: id }), isReplace: false })),
		// The switch saves at once; it stays where it was until the refetched list says what is stored.
		ToggledDetection: ($, { id }) =>
			Option.match(byId($.queries.list, id), {
				onNone: () => $.model,
				onSome: (detection) =>
					Arr.contains($.model.togglingIds, id)
						? $.model
						: $.evolve({ togglingIds: [...$.model.togglingIds, id] }).run(
								SaveDetectionEnabled.make({ id, enabled: !detection.enabled }).pipe(
									Command.match({
										onSuccess: () => Msg.SucceededToggle({ id }),
										onFailure: (failure) => Msg.FailedToggle({ id, failure }),
									}),
									Command.afterRefetch(REFETCH_BUDGET),
								),
							),
			}),
		SucceededToggle: ($, { id }) => $.evolve({ togglingIds: without($.model.togglingIds, id) }),
		FailedToggle: ($, { id, failure }) =>
			$.evolve({ togglingIds: without($.model.togglingIds, id) }).run(
				errorToast("Couldn't update the detection", failure),
			),
		ClickedDelete: ($, { id }) =>
			Option.isNone(byId($.queries.list, id)) ? $.model : $.evolve({ confirmDeleteId: id }),
		// A delete in flight keeps its dialog: closing it would hide whether it went through.
		ClosedDeleteDialog: ($) =>
			$.model.deletingId !== null ? $.model : $.evolve({ confirmDeleteId: null }),
		ClickedConfirmDelete: ($) =>
			$.model.confirmDeleteId === null || $.model.deletingId !== null
				? $.model
				: $.evolve({ deletingId: $.model.confirmDeleteId }).run(
						DeleteDetection.make({ id: $.model.confirmDeleteId }).pipe(
							Command.match({
								onSuccess: () => Msg.SucceededDelete(),
								onFailure: (failure) => Msg.FailedDelete({ failure }),
							}),
							Command.afterRefetch(REFETCH_BUDGET),
						),
					),
		SucceededDelete: ($) =>
			$.evolve({ deletingId: null, confirmDeleteId: null }).run(
				ShowToast.make({ type: "success", title: "Detection deleted", description: "" }),
			),
		FailedDelete: ($, { failure }) =>
			$.evolve({ deletingId: null }).run(errorToast("Couldn't delete the detection", failure)),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: () => [reportBreadcrumbs(breadcrumbsOf("detections")), reportRails(SECURITY_RAIL)],
	view: (h, model) => {
		const frame = {
			...securityRailFlags(h.props.context),
			source: "detections",
			rails: railSheetsOf(h.props, Msg.ClosedRailSheet()),
		} as const
		if (accessOf(h.props.context.requiresSession, h.queries.grants) === "unknown")
			return SecurityLayout(h, frame, [PlaceholderRows(h, 4)])
		if (isRefused(h.props, h.queries)) return SecurityLayout(h, frame, [AdminsOnly(h)])
		const failed = (failure: LoadFailure) =>
			ErrorState(h, { failure, title: "Couldn't load detections", onRetry: Msg.ClickedRetry() })
		const list = h.queries.list
		const name = Option.match(byId(list, model.confirmDeleteId), {
			onNone: () => "this detection",
			onSome: (detection) => detection.name,
		})
		return SecurityLayout(
			h,
			{
				...frame,
				actions: NewDetectionButton(h),
				overlay: [
					ConfirmDialog(h, {
						id: "security-detection-delete",
						open: model.confirmDeleteId !== null,
						onClose: Msg.ClosedDeleteDialog(),
						title: `Delete ${name}?`,
						description:
							"It stops counting audit events, and the incidents it opened are deleted with it. This cannot be undone.",
						confirmLabel: "Delete detection",
						isPending: model.deletingId !== null,
						onConfirm: Msg.ClickedConfirmDelete(),
					}),
				],
			},
			AsyncResult.matchWithError(list, {
				onInitial: () => [PlaceholderRows(h, 4)],
				onError: (failure) => [failed(failure)],
				onDefect: (defect) => [failed(toLoadFailure(defect))],
				onSuccess: ({ value, waiting }) =>
					value.detections.length === 0
						? [OnRamp(h), Footnote(h)]
						: [
								Panel(h, { className: `overflow-hidden ${refreshingClass(waiting)}` })
									.attr("aria-busy", waiting ? "true" : "false")
									.children(
										DetectionsTable(h, value.detections, (detection) => ({
											isBusy:
												Arr.contains(model.togglingIds, detection.id) ||
												model.deletingId === detection.id,
										})),
									),
								Footnote(h),
							],
			}),
		)
	},
})

/** The page with its queries and writes. */
export const DetectionsPage = DetectionsPageNoDeps.pipe(
	Component.provide([
		ListDetections.layer,
		ReadSessionGrants.layer,
		RetryDetections.layer,
		SaveDetectionEnabled.layer,
		DeleteDetection.layer,
		...appRequestsLayer,
	]),
)
