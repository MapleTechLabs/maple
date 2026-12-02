// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The escalation chain editor's component: props, Model, reads, and what is derived from them. */
import type { EscalationChainId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Html } from "@effect/ui/html"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { chainIdFromUrl, routingTabHref } from "../../../../page/alerts/shared/escalation-chains"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { nativePageProps } from "../../../context"
import { AlertDestinationRows } from "../../../queries/alerts"
import { ListOnCallSchedules, RetrieveEscalationChain } from "../../../queries/escalation"
import { ListOrgMembers } from "../../../queries/oncall"
import { AlertRuleRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { emptyForm, Form, formFromChain, isSameChain } from "./form"
import { EscalationChainMessage as Msg } from "./messages"

/** `chainId` is the URL's raw id; `null` creates a chain. */
export const EscalationChainProps = nativePageProps({ chainId: Schema.NullOr(Schema.String) })
export type EscalationChainProps = typeof EscalationChainProps.Type

export const CHAIN_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [
	{ label: "Alerts", href: "/alerts" },
	{ label: "Routing", href: routingTabHref() },
]

const RULES_LOAD_TIMEOUT_MS = 10_000

export const DELETE_DIALOG_ID = "escalation-chain-delete"
export const LEAVE_DIALOG_ID = "escalation-chain-leave"

export type MenuKind = "targets" | "actions"
export const menuIdOf = (kind: MenuKind, key: string): string => `escalation-chain-${kind}-${key}`

/** The + on the connector above the step at `index` (or below the last one). */
export const insertButtonId = (index: number): string => `escalation-chain-insert-${index}`

/** The remove button of one target chip on a step. */
export const removeTargetButtonId = (key: string, target: string): string =>
	`escalation-chain-remove-${key}-${target}`

/** The chain the route edits; `null` creates one, or names an id that does not decode (`isBadId`). */
export const editingIdOf = (props: EscalationChainProps): EscalationChainId | null =>
	props.chainId === null ? null : Option.getOrNull(chainIdFromUrl(props.chainId))

export const isBadIdOf = (props: EscalationChainProps): boolean =>
	props.chainId !== null && editingIdOf(props) === null

export const EscalationChainDef = Html.component({
	name: "EscalationChainPage",
	props: EscalationChainProps,
	model: Schema.Struct({
		/** The form once edited; until then it reads from the edited chain, or a new one. */
		form: Schema.NullOr(Form),
		isSaving: Schema.Boolean,
		/** A save was tried: each field shows what is wrong with it. */
		isShowingErrors: Schema.Boolean,
		saveFailure: Schema.NullOr(LoadFailure),
		isDeleteOpen: Schema.Boolean,
		isDeleting: Schema.Boolean,
		deleteError: Schema.NullOr(Schema.String),
		/** "Unsaved changes": a navigation held while the form has edits, and where it was going. */
		isLeaveOpen: Schema.Boolean,
		pendingLeaveUrl: Schema.NullOr(Schema.String),
		/** Destination types whose brand image failed to load: they draw the monogram. */
		brokenLogos: Schema.Array(Schema.String),
	}),
	message: Msg,
	queries: {
		existing: {
			query: RetrieveEscalationChain,
			args: ({ props }) => {
				const chainId = editingIdOf(props)
				return chainId === null ? undefined : { orgId: props.context.orgId, chainId }
			},
		},
		members: { query: ListOrgMembers, args: ({ props }) => ({ orgId: props.context.orgId }) },
		schedules: { query: ListOnCallSchedules, args: ({ props }) => ({ orgId: props.context.orgId }) },
		destinations: { query: AlertDestinationRows, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Until they sync (or fail to in time) a "Used by" rule is counted, not named.
		rules: {
			query: AlertRuleRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: RULES_LOAD_TIMEOUT_MS }),
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
	},
})

export type Queries = Parameters<Parameters<typeof EscalationChainDef.view>[0]>[0]["queries"]
export type EscalationChainModel = Parameters<Parameters<typeof EscalationChainDef.view>[0]>[1]

export const ENTRY_MODEL: EscalationChainModel = {
	form: null,
	isSaving: false,
	isShowingErrors: false,
	saveFailure: null,
	isDeleteOpen: false,
	isDeleting: false,
	deleteError: null,
	isLeaveOpen: false,
	pendingLeaveUrl: null,
	brokenLogos: [],
}

export const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

/** The synced rules, `null` until they arrive or when sync is unavailable. */
export const rulesOf = (rules: Queries["rules"]) => {
	const live = valueOf(rules)
	return live !== null && live._tag === "Rows" ? live.rows : null
}

export type Context = Readonly<{
	model: EscalationChainModel
	props: EscalationChainProps
	queries: Pick<Queries, "existing" | "grants">
}>

/** The form as it opened: the edited chain's, or a new one; `null` while the chain loads. */
export const openedFormOf = ({ props, queries }: Omit<Context, "model">): Form | null => {
	if (editingIdOf(props) === null) return emptyForm
	const chain = valueOf(queries.existing)
	return chain === null ? null : formFromChain(chain)
}

/** The form as it stands: edited, else as it opened. */
export const formOf = ($: Context): Form | null => $.model.form ?? openedFormOf($)

/** The session answered; until then nothing says whether the viewer may edit. */
export const isSessionLoaded = (props: EscalationChainProps, grants: Queries["grants"]) =>
	!props.context.requiresSession || AsyncResult.isSuccess(grants)

/** The viewer's grants: all of them without a session, none before it answers. */
export const grantsOf = (props: EscalationChainProps, grants: Queries["grants"]) => ({
	grants: !props.context.requiresSession ? Policy.allPermissions : (valueOf(grants) ?? []),
})

export const canManage = (props: EscalationChainProps, grants: Queries["grants"]) =>
	Policy.can(grantsOf(props, grants).grants, "oncall:manage")

/** The form holds edits a save has not sent. */
export const isDirty = ($: Context): boolean => {
	const opened = openedFormOf($)
	return $.model.form !== null && opened !== null && !isSameChain($.model.form, opened)
}

/** Leaving with unsaved edits asks first; a save or delete in flight is on its way out already. */
export const isBlocking = ($: Context): boolean =>
	!$.model.isSaving && !$.model.isDeleting && canManage($.props, $.queries.grants) && isDirty($)
