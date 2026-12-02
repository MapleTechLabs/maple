// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * AWS's card on `/integrations?integration=aws`, as `page/infra-integrations/aws/integration`: one
 * card per connection with its setup, checks, Edit data and modules, and the stacks a disconnect
 * left behind. While an open setup waits for its stack every waiting connection is checked each
 * 10 s; while a connection streams, its status and ingest are read again every minute.
 */
import { Command, Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import type { V2AwsConnection } from "@maple/domain/http/v2"
import type { AwsConnectionId } from "@maple/primitives"
import { Array as Arr, Clock, Option, Stream } from "effect"
import { successOf } from "../../../../page/infra-integrations/kit/success-of"
import {
	decodeCreateRequest,
	METRIC_SELECTION_HINT,
	metricStreamOf,
	normalizeAccountId,
	offeredModule,
	pendingConnections,
	selectionOf,
} from "../../../../page/infra-integrations/aws/integration/aws"
import * as Field from "@maple/views/kit/Field"
import { isAwsStreaming } from "../../../../page/infra-integrations/aws/integration/update-aws"
import { disconnectSpec } from "../../../../page/integrations/disconnect"
import { ShowToast } from "../../../app-requests"
import { AwsStatus } from "../../../queries/integrations"
import { TrackIntegration } from "../detail/detail-commands"
import {
	canManageOf,
	manageLockOf,
	type ProviderCardEvent,
	ProviderCardEvents,
	ProviderCardProps,
} from "../detail/provider-card"
import { RetryStatuses } from "../hub-messages"
import { keyedOf } from "../statuses"
import {
	AwsCardMessage as Msg,
	AwsCardModel,
	AwsIngests,
	AwsSetupRead,
	CheckAwsConnection,
	CreateAwsConnection,
	DeleteAwsConnection,
	flip,
	initAwsCard,
	readAwsRemoved,
	RereadAws,
	RereadAwsSetup,
	UpdateAwsMetricStream,
	UpdateAwsModules,
	WriteAwsRemoved,
} from "./aws-model"
import { ingestSlotOf } from "./aws-ingest"
import { awsCardView } from "./aws-view"
import { awsFlowSpec } from "./aws-flow"
import { AwsFlowView } from "./aws-flow-view"
import { reportFlow } from "../../sources/connect/flow"

export { AwsCardMessage } from "./aws-model"

/** The connections whose ingest the card shows: verified, with a stream asked for. */
const streamingIds = (connections: ReadonlyArray<V2AwsConnection>) =>
	Arr.map(
		Arr.filter(connections, (entry) => entry.verified_at !== null && entry.metric_stream !== null),
		(entry) => entry.id,
	)

export const AwsCardDef = Html.component({
	name: "AwsCard",
	props: ProviderCardProps,
	model: AwsCardModel,
	message: Msg,
	events: ProviderCardEvents,
	queries: {
		status: { query: AwsStatus, args: ({ props }) => ({ orgId: props.orgId }) },
		setup: {
			query: AwsSetupRead,
			args: ({ props, model }) =>
				model.setupId === null ? undefined : { orgId: props.orgId, id: model.setupId },
		},
		ingests: {
			query: AwsIngests,
			args: ({ props, queries }) => {
				const ids = streamingIds(successOf(keyedOf(queries.status).data)?.connections ?? [])
				return ids.length === 0 ? undefined : { orgId: props.orgId, ids }
			},
		},
	},
})

type Impl = Parameters<typeof AwsCardDef.make>[0]
type Queries = Parameters<Parameters<typeof AwsCardDef.view>[0]>[0]["queries"]
type Step = Parameters<
	Extract<Impl["update"], { readonly ClickedSetupClose: unknown }>["ClickedSetupClose"]
>[0]

const statusOf = (queries: Queries) => successOf(keyedOf(queries.status).data) ?? null

const connectionsOf = (queries: Queries) => statusOf(queries)?.connections ?? []

const findConnection = (queries: Queries, id: AwsConnectionId) =>
	Arr.findFirst(connectionsOf(queries), (entry) => entry.id === id)

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const rereadStatus = RetryStatuses.make({ names: ["aws"] })

/** A connection's setup opened; another connection's script is never shown while this one loads. */
const setupOf = ($: Step, id: AwsConnectionId) => ({
	setupId: id,
	setupWaiting: Option.exists(findConnection($.queries, id), (entry) => entry.verified_at === null),
})

const check = (id: AwsConnectionId, quiet: boolean) =>
	CheckAwsConnection.make({ id }).pipe(
		Command.match({
			onSuccess: ({ connection, nowMs }) =>
				Msg.CompletedCheck({ id, quiet, nowMs, connection, failure: null }),
			onFailure: ({ failure, nowMs }) =>
				Msg.CompletedCheck({ id, quiet, nowMs, connection: null, failure }),
		}),
	)

type Checking = AwsCardModel["checking"]
type CheckStart = Readonly<{ checking: Checking; ids: ReadonlyArray<AwsConnectionId> }>

/** A check started, unless one is out; a click during a background check makes it the user's. */
const startCheck = (start: CheckStart, id: AwsConnectionId, quiet: boolean): CheckStart => {
	const { checking } = start
	if (!Arr.some(checking, (entry) => entry.id === id))
		return { checking: [...checking, { id, quiet }], ids: [...start.ids, id] }
	return quiet
		? start
		: {
				...start,
				checking: Arr.map(checking, (entry) => (entry.id === id ? { id, quiet: false } : entry)),
			}
}

const runChecks = ($: Step, start: CheckStart, quiet: boolean) =>
	$.evolve({ checking: start.checking }).run(...Arr.map(start.ids, (id) => check(id, quiet)))

type Selection = ReturnType<typeof selectionOf>

/** One region or namespace in or out of what the connection would stream; held while it saves. */
const toggled = ($: Step, id: AwsConnectionId, change: (selection: Selection) => Selection) => {
	const edit = $.model.metrics
	const found = findConnection($.queries, id)
	if (Option.isNone(found) || edit._tag === "Saving") return $
	return $.evolve({
		metrics: {
			_tag: "Editing",
			id,
			selection: change(selectionOf(found.value, edit)),
			isPanelOpen: edit._tag === "Editing" && edit.id === id && edit.isPanelOpen,
			error: null,
		},
	})
}

const update: Impl["update"] = {
	ClickedSetup: ($, { id }) => $.evolve(setupOf($, id)),
	ClickedSetupClose: ($) => $.evolve({ setupId: null, setupWaiting: false }),
	ClickedRetrySetup: ($) => $.run(RereadAwsSetup.make({})),
	PickedMethod: ($, { method }) => $.evolve({ method }),
	PickedStreamMethod: ($, { method }) => $.evolve({ streamMethod: method }),
	ChangedAccountId: ($, { value }) => $.evolve({ accountId: Field.changedValue($.model.accountId, value) }),
	FocusedAccountId: ($) => $.evolve({ accountId: Field.focusedControl($.model.accountId) }),
	BlurredAccountId: ($) => $.evolve({ accountId: Field.blurredControl($.model.accountId) }),
	// Only what the org is offered is asked for: the API refuses a module it is not.
	SubmittedAccount: ($) => {
		if ($.model.isCreating || !canManageOf($.props)) return $
		const status = statusOf($.queries)
		const modules = Arr.filter($.model.newModules, (module) =>
			Option.isSome(offeredModule(status, module)),
		)
		const request = {
			account_id: normalizeAccountId($.model.accountId.value),
			...(modules.length > 0 && { modules }),
		}
		return Option.match(decodeCreateRequest(request), {
			onNone: () => $.evolve({ createError: "An AWS account ID is 12 digits." }),
			onSome: (decoded) =>
				$.evolve({ isCreating: true, createError: null }).run(
					CreateAwsConnection.make({ request: decoded }).pipe(
						Command.match({
							onSuccess: (connection) => Msg.CompletedCreate({ connection, error: null }),
							onFailure: (error) => Msg.CompletedCreate({ connection: null, error }),
						}),
					),
				),
		})
	},
	// The new connection's setup opens right away: deploying the stack is the next step.
	CompletedCreate: ($, { connection, error }) =>
		connection === null
			? $.evolve({ isCreating: false, createError: error })
			: $.evolve({
					accountId: Field.init(),
					isCreating: false,
					isAdding: false,
					flowId: connection.id,
					setupId: connection.id,
					setupWaiting: connection.verified_at === null,
				}).emit(ProviderCardEvents.WroteSource()),
	ClickedAdd: ($) => $.evolve({ isAdding: true, createError: null, newModules: [] }),
	ClickedAddCancel: ($) => $.evolve({ isAdding: false, createError: null, newModules: [] }),
	ToggledNewModule: ($, { module }) =>
		$.model.isCreating ? $ : $.evolve({ newModules: flip($.model.newModules, module) }),
	ReportedFlow: ($, { spec }) => $.emit(ProviderCardEvents.ReportedFlow({ spec })),
	ClickedCheck: ($, { id }) =>
		runChecks($, startCheck({ checking: $.model.checking, ids: [] }, id, false), false),
	// Every connection still waiting for its stack is checked again, without a toast.
	TickedPending: ($) => {
		const status = statusOf($.queries)
		const start = Arr.reduce(
			status === null ? [] : pendingConnections(status),
			{ checking: $.model.checking, ids: [] } satisfies CheckStart,
			(next: CheckStart, connection) => startCheck(next, connection.id, true),
		)
		return runChecks($, start, true)
	},
	// The clock moves "last delivery" along; the status and every ingest are read again.
	TickedWatch: ($, { nowMs }) => $.evolve({ clockMs: nowMs }).run(RereadAws.make({})),
	CompletedCheck: ($, { id, quiet: sentQuiet, nowMs, connection, failure }) => {
		const quiet = Option.match(
			Arr.findFirst($.model.checking, (entry) => entry.id === id),
			{ onNone: () => sentQuiet, onSome: (entry) => entry.quiet },
		)
		const settled = $.evolve({
			checking: Arr.filter($.model.checking, (entry) => entry.id !== id),
			// A check lands after the page read its clock: "checked" would read as in the future.
			clockMs: nowMs,
		})
		if (failure !== null)
			return quiet
				? settled
				: settled.run(toast("error", "Couldn't check the AWS connection", failure.message))
		const justVerified =
			Option.exists(findConnection($.queries, id), (before) => before.verified_at === null) &&
			connection !== null &&
			connection.verified_at !== null
		// Only the open setup's own connection closes it: a background check may verify another.
		const isOpen = $.model.setupId === id
		// A check rewrites a source's health; a background one only matters once it verifies.
		const checked = settled.run(rereadStatus)
		const reread =
			connection?.verified_at != null || !quiet
				? checked.emit(ProviderCardEvents.WroteSource())
				: checked
		if (justVerified && (isOpen || !quiet))
			return (isOpen ? reread.evolve({ setupId: null, setupWaiting: false }) : reread).run(
				toast("success", "AWS connected", `Maple can read account ${connection.account_id}.`),
			)
		if (quiet || connection === null) return reread
		return reread.run(
			connection.last_check_error === null
				? toast("success", "Connection works")
				: toast("error", "The check failed", connection.last_check_error),
		)
	},
	SetupVerified: ($, { id }) =>
		$.model.setupId !== id
			? $
			: $.evolve({ setupId: null, setupWaiting: false }).run(
					toast(
						"success",
						"AWS connected",
						`Maple can read account ${Option.match(findConnection($.queries, id), {
							onNone: () => "",
							onSome: (entry) => entry.account_id,
						})}.`,
					),
				),
	// The source page's Delete: its own connection's removal, if it is still connected.
	RequestedRemoval: ($) => {
		const focusId = $.props.focusId ?? null
		const found =
			focusId === null
				? Option.none()
				: Arr.findFirst(statusOf($.queries)?.connections ?? [], (entry) => entry.id === focusId)
		const opened = $.emit(ProviderCardEvents.OpenedRemoval())
		return Option.match(found, {
			onNone: () => opened,
			onSome: ({ id }) =>
				$.model.disconnect?.isPending === true
					? opened
					: opened.evolve({ disconnect: { id, isOpen: true, isPending: false } }),
		})
	},
	ClickedDisconnect: ($, { id }) =>
		$.model.disconnect?.isPending === true
			? $
			: $.evolve({ disconnect: { id, isOpen: true, isPending: false } }),
	ClosedDisconnect: ($) => {
		const disconnect = $.model.disconnect
		return disconnect === null || disconnect.isPending
			? $
			: $.evolve({ disconnect: { ...disconnect, isOpen: false } })
	},
	ConfirmedDisconnect: ($) => {
		const disconnect = $.model.disconnect
		if (disconnect === null || !disconnect.isOpen || disconnect.isPending) return $
		const { id } = disconnect
		return Option.match(findConnection($.queries, id), {
			onNone: () => $,
			onSome: ({ account_id: accountId }) =>
				$.evolve({ disconnect: { ...disconnect, isPending: true } }).run(
					DeleteAwsConnection.make({ id }).pipe(
						Command.match({
							onSuccess: (cleanupScript) =>
								Msg.CompletedDisconnect({
									id,
									removed: { connectionId: id, accountId, cleanupScript },
									error: null,
								}),
							onFailure: (error) => Msg.CompletedDisconnect({ id, removed: null, error }),
						}),
					),
				),
		})
	},
	// The stack stays in AWS until someone deletes it: its cleanup script takes the connection's place.
	CompletedDisconnect: ($, { id, removed, error }) => {
		const disconnect = $.model.disconnect
		const isOwn = disconnect !== null && disconnect.isPending && disconnect.id === id
		// The dialog keeps naming the account: open for a retry, or closing on success.
		const settled = isOwn ? $.evolve({ disconnect: { id, isOpen: true, isPending: false } }) : $
		if (removed === null) return settled.run(toast("error", disconnectSpec("aws").error, error ?? ""))
		const stacks = [
			removed,
			...Arr.filter($.model.removed, (stack) => stack.connectionId !== removed.connectionId),
		]
		return settled
			.evolve({
				removed: stacks,
				disconnect: isOwn ? { id, isOpen: false, isPending: false } : settled.model.disconnect,
				...($.model.setupId === id && { setupId: null, setupWaiting: false }),
			})
			.run(
				WriteAwsRemoved.make({ orgId: $.props.orgId, removed: stacks }),
				toast(
					"success",
					disconnectSpec("aws").success,
					"Delete the stack in AWS to remove the role.",
				),
				rereadStatus,
				TrackIntegration.make({ event: "integration_disconnected", provider: "aws" }),
			)
			.emit(
				id === ($.props.focusId ?? null)
					? ProviderCardEvents.RemovedFocus()
					: ProviderCardEvents.WroteSource(),
			)
	},
	DismissedRemoved: ($, { connectionId }) => {
		const removed = Arr.filter($.model.removed, (stack) => stack.connectionId !== connectionId)
		return $.evolve({ removed }).run(WriteAwsRemoved.make({ orgId: $.props.orgId, removed }))
	},
	// The stored stacks join any the card already lists (a disconnect that answered first).
	CompletedReadRemoved: ($, { removed }) =>
		$.evolve({
			removed: [
				...$.model.removed,
				...Arr.filter(
					removed,
					(stack) => !Arr.some($.model.removed, (own) => own.connectionId === stack.connectionId),
				),
			],
		}),
	ClickedMetrics: ($, { id }) => {
		const edit = $.model.metrics
		const selection = edit._tag === "Editing" && edit.id === id ? edit.selection : null
		return $.evolve({ metrics: { _tag: "Editing", id, selection, isPanelOpen: true, error: null } })
	},
	// Closes the panel; a save in flight still answers, as a toast.
	ClickedMetricsCancel: ($) => $.evolve({ metrics: { _tag: "Idle" } }),
	ToggledRegion: ($, { id, region }) =>
		toggled($, id, (selection) => ({ ...selection, regions: flip(selection.regions, region) })),
	ToggledNamespace: ($, { id, namespace }) =>
		toggled($, id, (selection) => ({ ...selection, namespaces: flip(selection.namespaces, namespace) })),
	SubmittedMetrics: ($, { id }) => {
		const edit = $.model.metrics
		const found = findConnection($.queries, id)
		if (Option.isNone(found) || edit._tag === "Saving") return $
		const selection = selectionOf(found.value, edit)
		const isPanelOpen = edit._tag === "Editing" && edit.id === id && edit.isPanelOpen
		return Option.match(metricStreamOf(selection), {
			onNone: () =>
				$.evolve({
					metrics: { _tag: "Editing", id, selection, isPanelOpen, error: METRIC_SELECTION_HINT },
				}),
			onSome: (metricStream) =>
				$.evolve({ metrics: { _tag: "Saving", id, selection, isPanelOpen } }).run(
					UpdateAwsMetricStream.make({ id, metricStream }).pipe(
						Command.match({
							onSuccess: (connection) =>
								Msg.CompletedMetricStream({ id, connection, error: null }),
							onFailure: (error) => Msg.CompletedMetricStream({ id, connection: null, error }),
						}),
					),
				),
		})
	},
	// AWS only streams once the stack is deployed again, so its setup opens with the new script. A
	// result for a save the editor moved on from only reports, as a toast.
	CompletedMetricStream: ($, { id, connection, error }) => {
		const done = toast("success", "Metric stream added", "Run the setup again in AWS to start streaming.")
		const edit = $.model.metrics
		if (edit._tag !== "Saving" || edit.id !== id)
			return connection === null
				? $.run(toast("error", "Couldn't turn on the metric stream", error ?? ""))
				: $.run(rereadStatus, done)
		const { selection, isPanelOpen } = edit
		if (connection === null)
			return $.evolve({ metrics: { _tag: "Editing", id, selection, isPanelOpen, error } })
		// The pick stays, panel closed, until the status read brings the stream back.
		return $.evolve({
			metrics: { _tag: "Editing", id, selection, isPanelOpen: false, error: null },
			...setupOf($, connection.id),
		}).run(RereadAwsSetup.make({}), rereadStatus, done)
	},
	ToggledModule: ($, { id, module }) => {
		const found = findConnection($.queries, id)
		if (Option.isNone(found) || !canManageOf($.props) || $.model.moduleSave._tag === "Saving") return $
		return $.evolve({ moduleSave: { _tag: "Saving", id, module } }).run(
			UpdateAwsModules.make({ id, modules: flip(found.value.modules, module) }).pipe(
				Command.match({
					onSuccess: (connection) => Msg.CompletedModules({ id, connection, error: null }),
					onFailure: (error) => Msg.CompletedModules({ id, connection: null, error }),
				}),
				Command.afterRefetch("10 seconds"),
			),
		)
	},
	// The role follows only once the stack is deployed again, so its setup opens with the new
	// script. A refusal stays on the row and leaves the switch as it was.
	CompletedModules: ($, { id, connection, error }) => {
		const save = $.model.moduleSave
		const module = save._tag === "Saving" && save.id === id ? save.module : null
		if (connection === null)
			return $.evolve({
				moduleSave:
					module === null
						? { _tag: "Idle" }
						: {
								_tag: "Refused",
								id,
								module,
								error: error ?? "Couldn't change what Maple reads.",
							},
			})
		const info = Arr.findFirst(statusOf($.queries)?.modules ?? [], (entry) => entry.module === module)
		const opened = $.evolve({ moduleSave: { _tag: "Idle" }, ...setupOf($, connection.id) }).run(
			RereadAwsSetup.make({}),
		)
		return Option.match(info, {
			onNone: () => opened,
			onSome: ({ title, module: changed }) =>
				opened.run(
					connection.modules.includes(changed)
						? toast("success", `${title} turned on`, "Run the setup again in AWS to grant it.")
						: toast(
								"success",
								`${title} turned off`,
								"Run the setup again in AWS to remove its policy.",
							),
				),
		})
	},
	ClickedRetry: ($) =>
		$.emit(ProviderCardEvents.ClickedRetryStatus({ name: "aws" })).run(RereadAws.make({})),
}

const PENDING_MS = 10_000
/** A metric stream delivers about every minute. */
const WATCH_MS = 60_000

const ticks = <A>(ms: number, message: (nowMs: number) => A) =>
	Stream.tick(`${ms} millis`).pipe(
		Stream.drop(1),
		Stream.mapEffect(() => Clock.currentTimeMillis),
		Stream.map(message),
	)

export const awsCardImpl: Impl = {
	init: ($) => $.set(initAwsCard()),
	update,
	subscriptions: ($) => {
		const status = statusOf($.queries)
		const flowReport = reportFlow(
			$.props.flow === undefined
				? null
				: awsFlowSpec($.model, status, $.model.clockMs ?? $.props.nowMs),
			(spec) => Msg.ReportedFlow({ spec }),
		)
		const connections = status?.connections ?? []
		const setupId = $.model.setupId
		const open =
			setupId === null ? Option.none() : Arr.findFirst(connections, (entry) => entry.id === setupId)
		const isPending = Option.exists(open, (entry) => entry.verified_at === null)
		const verifiedId =
			$.model.setupWaiting && Option.exists(open, (entry) => entry.verified_at !== null)
				? setupId
				: null
		return [
			flowReport,
			Subscription.make("aws-removed", $.props.orgId, (orgId) =>
				Stream.fromEffect(readAwsRemoved(orgId)).pipe(
					Stream.map((removed) => Msg.CompletedReadRemoved({ removed })),
				),
			),
			Subscription.make("aws-pending", isPending, (active) =>
				active ? ticks(PENDING_MS, () => Msg.TickedPending()) : Stream.empty,
			),
			Subscription.make("aws-watch", isAwsStreaming(keyedOf($.queries.status)), (active) =>
				active ? ticks(WATCH_MS, (nowMs) => Msg.TickedWatch({ nowMs })) : Stream.empty,
			),
			Subscription.make("aws-setup-verified", verifiedId, (id) =>
				id === null ? Stream.empty : Stream.make(Msg.SetupVerified({ id })),
			),
			// Once the status has loaded, so the removal can name the connection.
			Subscription.make(
				"aws-requested-removal",
				$.props.requestsRemoval === true && status !== undefined,
				(requested) => (requested ? Stream.make(Msg.RequestedRemoval()) : Stream.empty),
			),
		]
	},
	view: (h, model) =>
		h.props.flow !== undefined
			? AwsFlowView(h, {
					stage: h.props.flow.stage,
					model,
					status: statusOf(h.queries),
					setup: keyedOf(h.queries.setup),
					clock: { nowMs: model.clockMs ?? h.props.nowMs, timeZone: h.props.timeZone },
					lockReason: manageLockOf(h.props),
					ingestOf: (connection) => ingestSlotOf(h.queries.ingests, connection),
				})
			: awsCardView(h, model, keyedOf(h.queries.status), {
					setup: keyedOf(h.queries.setup),
					ingestOf: (connection) => ingestSlotOf(h.queries.ingests, connection),
					clock: { nowMs: model.clockMs ?? h.props.nowMs, timeZone: h.props.timeZone },
					lockReason: manageLockOf(h.props),
					focusId: h.props.focusId ?? null,
				}),
}

export const AwsCard = AwsCardDef.make(awsCardImpl)

export const mountAwsCard = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => AwsCard(h, { key: "aws-card", props, onEmit: onEvent })
