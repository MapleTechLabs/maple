// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/security/code/findings/$targetId/$fingerprint` (Effect UI): the record on the left, triage and facts on the right. */
import type { SecurityAuditFinding, SecurityAuditTarget } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { SecurityAuditTargetId } from "@maple/domain/security-audit"
import { Command, Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import * as Field from "@maple/views/kit/Field"
import { focusToggleGroupItem } from "@maple/views/kit/ToggleGroup"
import { VStack } from "@maple/views/kit/Stack"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { FINDING_STATUS_LABEL, gateOf } from "../../../../page/security/kit/format"
import { AppRoute, hrefOf } from "../../../../route"
import type { BreadcrumbEntry } from "../../../../shell"
import { appRequestsLayer, CloseRailSheet, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { CONTEXT_RAIL, NO_RAILS } from "../../../outbox"
import { ListSecurityFindings, ListSecurityTargets } from "../../../queries/security-code"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { FindingBody } from "../kit/FindingBody"
import { GateState } from "../kit/CodeParts"
import { Placeholder } from "../Parts"
import { SecurityStack } from "../SecurityLayout"
import { codeCrumbs } from "../sources"
import {
	currentTriageOf,
	FindingMessage as Msg,
	FindingModel,
	pickedTriageOf,
	ReadFindingClock,
	reasonErrorOf,
	RetryFinding,
	triageAt,
	UpdateFindingStatus,
} from "./messages"
import { DetailsPanel, FindingTitle, TriagePanel } from "./view"

export const FindingProps = nativePageProps({ targetId: SecurityAuditTargetId, fingerprint: Schema.String })
type FindingProps = typeof FindingProps.Type

const FindingDef = Html.component({
	name: "SecurityFindingPage",
	props: FindingProps,
	model: FindingModel,
	message: Msg,
	queries: {
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		findings: {
			query: ListSecurityFindings,
			args: ({ props }) => ({ orgId: props.context.orgId, targetId: props.targetId }),
		},
		targets: { query: ListSecurityTargets, args: ({ props }) => ({ orgId: props.context.orgId }) },
	},
})

type Queries = Parameters<Parameters<typeof FindingDef.view>[0]>[0]["queries"]

const findingOf = (props: FindingProps, queries: Pick<Queries, "findings">): SecurityAuditFinding | null =>
	AsyncResult.isSuccess(queries.findings)
		? Option.getOrNull(
				Arr.findFirst(
					queries.findings.value.findings,
					(finding) => finding.fingerprint === props.fingerprint,
				),
			)
		: null

const targetOf = (props: FindingProps, queries: Queries): SecurityAuditTarget | null =>
	AsyncResult.isSuccess(queries.targets)
		? Option.getOrNull(
				Arr.findFirst(queries.targets.value.targets, (target) => target.id === props.targetId),
			)
		: null

/** The viewer may triage (`security:manage`): every grant in self-hosted mode, none until the session answers. */
const canManage = (props: FindingProps, queries: Queries): boolean =>
	!props.context.requiresSession ||
	(AsyncResult.isSuccess(queries.grants) && Policy.can(queries.grants.value ?? [], "security:manage"))

export const breadcrumbsOf = (title: string | null): ReadonlyArray<BreadcrumbEntry> => [
	...codeCrumbs({ label: "Findings", href: hrefOf(AppRoute.SecurityCodeFindings({ search: {} })) }),
	{ label: title ?? "Finding" },
]

/** The target or the finding does not exist: the same way back either way. */
const NOT_FOUND_CODES: ReadonlySet<string> = new Set([
	"security_audit_finding_not_found",
	"security_audit_target_not_found",
])

const errorToast = (failure: LoadFailure) =>
	ShowToast.make({ type: "error", title: failure.title, description: failure.message })

/** The page entered with `seed` over a fresh form, for tests and labs. */
export const makeFindingPage = (seed: Partial<FindingModel> = {}, isClockFixed = false) =>
	FindingDef.make({
		init: ($) =>
			$.set({
				nowMs: 0,
				picked: null,
				highlightedIndex: 0,
				reason: Field.init(),
				isTriageSubmitted: false,
				isSaving: false,
				...seed,
			}).run(...(isClockFixed ? [] : [ReadFindingClock.make({})])),
		update: {
			ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
			ClickedRetry: ($) => $.run(RetryFinding.make({})),
			// The control shows the finding's status until someone picks another; a second click keeps it.
			PickedTriage: ($, { status, index }) =>
				$.evolve({ picked: status, highlightedIndex: index, isTriageSubmitted: false }),
			MovedTriage: ($, { index }) =>
				Option.match(triageAt(index), {
					onNone: () => $.model,
					onSome: (status) =>
						$.evolve({ picked: status, highlightedIndex: index, isTriageSubmitted: false }).run(
							focusToggleGroupItem("Status", index, Msg.CompletedFocusTriage()),
						),
				}),
			ChangedReason: ($, { value }) => $.evolve({ reason: Field.changedValue($.model.reason, value) }),
			BlurredReason: ($) => $.evolve({ reason: Field.blurredControl($.model.reason) }),
			SubmittedTriage: ($) => {
				const finding = findingOf($.props, $.queries)
				if (finding === null || $.model.isSaving) return $.model
				const status = pickedTriageOf($.model, finding)
				const reason = Str.trim($.model.reason.value)
				if (status === currentTriageOf(finding) && finding.status !== "fixed") return $.model
				if (reasonErrorOf(reason) !== null) return $.evolve({ isTriageSubmitted: true })
				return $.evolve({ isTriageSubmitted: true, isSaving: true }).run(
					UpdateFindingStatus.make({
						targetId: $.props.targetId,
						fingerprint: $.props.fingerprint,
						status,
						reason,
					}).pipe(
						Command.match({
							onSuccess: (triage) => Msg.SucceededTriage({ triage }),
							onFailure: (failure) => Msg.FailedTriage({ failure }),
						}),
					),
				)
			},
			SucceededTriage: ($, { triage }) =>
				$.evolve({
					isSaving: false,
					isTriageSubmitted: false,
					picked: null,
					reason: Field.init(),
				}).run(
					ShowToast.make({
						type: "success",
						title: `Marked ${Str.toLowerCase(FINDING_STATUS_LABEL[triage.status])}`,
						description: "",
					}),
				),
			FailedTriage: ($, { failure }) => $.evolve({ isSaving: false }).run(errorToast(failure)),
			CompletedFocusTriage: ($) => $.model,
			ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
		},
		subscriptions: ($) => {
			const finding = findingOf($.props, $.queries)
			return [
				reportBreadcrumbs(breadcrumbsOf(finding?.record.title ?? null)),
				reportRails(finding === null ? NO_RAILS : CONTEXT_RAIL),
			]
		},
		view: (h, model) => {
			const props = h.props
			const queries = h.queries
			const rails = railSheetsOf(props, Msg.ClosedRailSheet())
			const notFound = () =>
				ResourceNotFound(h, {
					title: "Finding not found",
					description: "It may belong to another target or organization, or the link is stale.",
					back: {
						href: hrefOf(AppRoute.SecurityCodeFindings({ search: {} })),
						label: "Back to findings",
					},
				})
			const failed = (failure: LoadFailure, title: string) => {
				const gate = gateOf(failure)
				return DashboardPage(h, { rails }, [
					NOT_FOUND_CODES.has(failure.code)
						? notFound()
						: gate === null
							? ErrorState(h, { failure, title, onRetry: Msg.ClickedRetry() })
							: SecurityStack(h).children(GateState(h, gate)),
				])
			}
			return AsyncResult.matchWithError(queries.findings, {
				onInitial: () =>
					DashboardPage(h, { titleContent: DetailTitleSkeleton(h), rails }, [
						Placeholder(h, "h-40 w-full"),
						Placeholder(h, "h-64 w-full"),
					]),
				onError: (failure) => failed(failure, "Couldn't load the finding"),
				onDefect: (defect) => failed(toLoadFailure(defect), "Couldn't load the finding"),
				onSuccess: () => {
					const finding = findingOf(props, queries)
					if (finding === null) return DashboardPage(h, { rails }, [notFound()])
					// A failed targets read is not a removed target: show it, with a retry.
					const targetsFailure = AsyncResult.isFailure(queries.targets)
						? Option.getOrNull(AsyncResult.error(queries.targets))
						: null
					if (targetsFailure !== null)
						return failed(targetsFailure, "Couldn't load the finding's target")
					const target = targetOf(props, queries)
					const timeZone = props.context.timeZone
					return DashboardPage(
						h,
						{
							titleContent: FindingTitle(h, model, finding, target, timeZone),
							rightPanel: VStack(h).children(
								TriagePanel(h, model, finding, canManage(props, queries)),
								DetailsPanel(h, model, finding, target, timeZone),
							),
							scrollClassName: "pb-8",
							rails,
						},
						[SecurityStack(h).children(...FindingBody(h, finding))],
					)
				},
			})
		},
	})

export const FindingPageNoDeps = makeFindingPage()

/** The page with its queries and its write. */
export const FindingPage = FindingPageNoDeps.pipe(
	Component.provide([
		ReadSessionGrants.layer,
		ListSecurityFindings.layer,
		ListSecurityTargets.layer,
		RetryFinding.layer,
		UpdateFindingStatus.layer,
		...appRequestsLayer,
	]),
)
