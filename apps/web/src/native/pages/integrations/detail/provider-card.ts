// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One provider's part of `/integrations?integration=<id>` as a component: the page hands every card
 * the same props and hears the same events, and mounts each from `PROVIDER_CARDS` by module id, so
 * adding a provider stays one module. A card reads its own status query (shared with the page's).
 */
import { UiSchema, type View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { GithubInstallationSelection } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Schema } from "effect"
import { StatusName } from "../../../../page/integrations/message"
import type { Statuses } from "../../../../page/integrations/model"
import { FlowProps, FlowSpec } from "../../sources/connect/flow"
import type { DisconnectState } from "./IntegrationCard"

export const ProviderCardProps = Schema.Struct({
	/** The page's integration id (a module may own several: every chat connector). */
	integration: Schema.String,
	orgId: Schema.String,
	timeZone: Schema.String,
	/** The page's clock, for relative times. */
	nowMs: Schema.Number,
	/** The viewer's grants: every permission without a session. */
	grants: Schema.Array(Policy.PermissionName),
	/** A connect start is in flight. */
	isStarting: Schema.Boolean,
	/** The page's popup attempt is out for this card's integration. */
	isAttemptOut: Schema.Boolean,
	/** The shared disconnect confirmation. */
	disconnect: Schema.Struct({ open: Schema.Boolean, isPending: Schema.Boolean }),
	/** Successful connects of this provider seen by the page: a change is a fresh connection. */
	connectedVersion: Schema.Number,
	/** GitHub's account picker as the page holds it (absent: closed); only GitHub's card reads it. */
	picker: Schema.optionalKey(
		Schema.Struct({
			selection: Schema.NullOr(GithubInstallationSelection),
			selecting: Schema.NullOr(Schema.String),
		}),
	),
	/** The page's popup attempt for this card's provider (0 when none): a new one is a connect start. */
	connectAttempt: Schema.optionalKey(Schema.Number),
	/** The attempt whose popup closed (0 when none): a change is a closed popup. */
	closedAttempt: Schema.optionalKey(Schema.Number),
	/** The record a source page stands for (`/sources/$id`): the card shows only that one. */
	focusId: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** The source page's Delete: the card opens its own removal for `focusId` (it answers `OpenedRemoval`). */
	requestsRemoval: Schema.optionalKey(Schema.Boolean),
	/** `/sources/new`: the card draws its connect flow's current step instead, and reports where it stands. */
	flow: Schema.optionalKey(FlowProps),
})
export type ProviderCardProps = typeof ProviderCardProps.Type

/** What a card asks of the page. */
export const ProviderCardEvents = UiSchema.TaggedEnum({
	/** Connect or Reconnect: a new popup attempt. */
	ClickedConnect: {},
	/** GitHub: a new attempt on the App's install page instead of authorization. */
	ClickedInstallApp: {},
	/** GitHub: a picker account's Connect. */
	ClickedSelectInstallation: { installationId: Schema.String },
	/** Opens the shared disconnect dialog. */
	ClickedDisconnect: {},
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	/** Try again on a failed status read. */
	ClickedRetryStatus: { name: StatusName },
	RequestedToast: {
		type: Schema.Literals(["success", "error", "warning"]),
		title: Schema.String,
		description: Schema.String,
	},
	/** A write that changes what a source shows (a toggle, an edit, a check): a source page reads it again. */
	WroteSource: {},
	/** A write that added a record (a new scrape target): the connect flow counts it as this visit's. */
	AddedTarget: {},
	/** The focused record was removed: a source page standing for it is gone. */
	RemovedFocus: {},
	/** The removal `requestsRemoval` asked for is open. */
	OpenedRemoval: {},
	/** `/sources/new`: where the flow stands, each time it changes. */
	ReportedFlow: { spec: FlowSpec },
})
export type ProviderCardEvent = typeof ProviderCardEvents.Type

/** The viewer may connect, disconnect and change integrations. */
export const canManageOf = (props: Pick<ProviderCardProps, "grants">): boolean =>
	Policy.can(props.grants, "integrations:manage")

/** Why the viewer's switches are locked; undefined when they may flip them. */
export const manageLockOf = (props: Pick<ProviderCardProps, "grants">): string | undefined =>
	canManageOf(props) ? undefined : Policy.denialFor("integrations:manage").message

/** The shared disconnect dialog's state as a card draws it, its messages the card's own. */
export const disconnectStateOf = <M>(
	props: ProviderCardProps,
	messages: Readonly<{ onClose: M; onConfirm: M }>,
): DisconnectState<M> => ({ ...props.disconnect, ...messages })

/** A provider card as the page mounts it; `R` is what its component needs provided. */
export type ProviderCardMount<R> = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => View.Content<M, R>

/** What a provider's header actions read: the page's statuses, the connect start and the shared disconnect. */
export type HeaderActionsInputs<M> = Readonly<{
	statuses: Statuses
	isStarting: boolean
	onConnect: M
	onDisconnect: M
	disconnect: DisconnectState<M>
}>
