// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * AWS's card state, messages, reads and writes, as `page/infra-integrations/aws/integration`: each
 * connection's setup (one open at a time) and its checks, Edit data, modules, its own disconnect
 * dialog and the stacks a disconnect left behind. The setup and each stream's ingest are queries.
 */
import { Command, Query, UiSchema } from "@effect/ui"
import { AwsMetricStream } from "@maple/domain/aws"
import { V2AwsConnection, V2AwsCreateConnectionRequest, V2AwsIngest, V2AwsSetup } from "@maple/domain/http/v2"
import * as Field from "@maple/views/kit/Field"
import { FlowSpec } from "../../sources/connect/flow"
import { AwsConnectionId, AwsMetricNamespace, AwsModule } from "@maple/primitives"
import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { displayError, isUnexpectedError } from "@maple/web-data/lib/error-messages"
import { Array as Arr, Clock, Effect, Option, Record as Rec, Schema } from "effect"
import {
	AwsMetricsEdit,
	AwsModuleSave,
	AwsRemovedStack,
	AwsSetupMethod,
} from "../../../../page/infra-integrations/aws/integration/aws"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { AwsStatus } from "../../../queries/integrations"

/** The account the disconnect dialog names; while its delete is out the dialog stays open. */
export const AwsDisconnectState = Schema.Struct({
	id: AwsConnectionId,
	isOpen: Schema.Boolean,
	isPending: Schema.Boolean,
})

export const AwsCardModel = Schema.Struct({
	/** The connection whose setup is open. */
	setupId: Schema.NullOr(AwsConnectionId),
	/** The open setup's connection was waiting for its stack: a status that finds it verified closes it. */
	setupWaiting: Schema.Boolean,
	method: AwsSetupMethod,
	/** The metric stream's own method: Terraform covers only the role. */
	streamMethod: AwsSetupMethod,
	/** Checks in flight, by connection; a quiet one raises no toast unless the user asks meanwhile. */
	checking: Schema.Array(Schema.Struct({ id: AwsConnectionId, quiet: Schema.Boolean })),
	/** Kept after the dialog closes, so it names its account while it closes. */
	disconnect: Schema.NullOr(AwsDisconnectState),
	removed: Schema.Array(AwsRemovedStack),
	metrics: AwsMetricsEdit,
	moduleSave: AwsModuleSave,
	/** The card's clock once a tick or a check has read one; null follows the page's. */
	clockMs: Schema.NullOr(Schema.Number),
	/** `/sources/new`'s account form: the ID typed, the create out or refused, the modules ticked. */
	accountId: Field.Model,
	isCreating: Schema.Boolean,
	createError: Schema.NullOr(Schema.String),
	/** The account form, over the connection the flow would otherwise resume. */
	isAdding: Schema.Boolean,
	/** The connection the flow works on: the one made or set up in this visit. */
	flowId: Schema.NullOr(AwsConnectionId),
	newModules: Schema.Array(AwsModule),
})
export type AwsCardModel = typeof AwsCardModel.Type

export const initAwsCard = (): AwsCardModel => ({
	setupId: null,
	setupWaiting: false,
	method: "cloudshell",
	streamMethod: "cloudshell",
	checking: [],
	disconnect: null,
	removed: [],
	metrics: { _tag: "Idle" },
	moduleSave: { _tag: "Idle" },
	clockMs: null,
	accountId: Field.init(),
	isCreating: false,
	createError: null,
	isAdding: false,
	flowId: null,
	newModules: [],
})

export const AwsCardMessage = UiSchema.TaggedEnum({
	ClickedSetup: { id: AwsConnectionId },
	ClickedSetupClose: {},
	PickedMethod: { method: AwsSetupMethod },
	PickedStreamMethod: { method: AwsSetupMethod },
	/** `/sources/new`: the account form, the create, the modules ticked, and where the flow stands. */
	ChangedAccountId: { value: Schema.String },
	FocusedAccountId: {},
	BlurredAccountId: {},
	SubmittedAccount: {},
	CompletedCreate: { connection: Schema.NullOr(V2AwsConnection), error: Schema.NullOr(Schema.String) },
	ClickedAdd: {},
	ClickedAddCancel: {},
	ToggledNewModule: { module: AwsModule },
	ReportedFlow: { spec: FlowSpec },
	ClickedCheck: { id: AwsConnectionId },
	/** The background re-check of the open setup's connection, while it waits for its stack. */
	TickedPending: {},
	/** A status read found the open setup's connection verified. */
	SetupVerified: { id: AwsConnectionId },
	/** A streaming connection's status and ingest are read again. */
	TickedWatch: { nowMs: Schema.Number },
	CompletedCheck: {
		id: AwsConnectionId,
		quiet: Schema.Boolean,
		nowMs: Schema.Number,
		connection: Schema.NullOr(V2AwsConnection),
		failure: Schema.NullOr(LoadFailure),
	},
	ClickedDisconnect: { id: AwsConnectionId },
	/** The source page's Delete asked for the focused connection's removal. */
	RequestedRemoval: {},
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	CompletedDisconnect: {
		id: AwsConnectionId,
		removed: Schema.NullOr(AwsRemovedStack),
		error: Schema.NullOr(Schema.String),
	},
	DismissedRemoved: { connectionId: Schema.String },
	CompletedReadRemoved: { removed: Schema.Array(AwsRemovedStack) },
	ClickedMetrics: { id: AwsConnectionId },
	ClickedMetricsCancel: {},
	ToggledRegion: { id: AwsConnectionId, region: Schema.String },
	ToggledNamespace: { id: AwsConnectionId, namespace: AwsMetricNamespace },
	SubmittedMetrics: { id: AwsConnectionId },
	CompletedMetricStream: {
		id: AwsConnectionId,
		connection: Schema.NullOr(V2AwsConnection),
		error: Schema.NullOr(Schema.String),
	},
	ToggledModule: { id: AwsConnectionId, module: AwsModule },
	CompletedModules: {
		id: AwsConnectionId,
		connection: Schema.NullOr(V2AwsConnection),
		error: Schema.NullOr(Schema.String),
	},
	/** Try again on the status, a setup or an ingest read. */
	ClickedRetry: {},
	ClickedRetrySetup: {},
})
export type AwsCardMessage = typeof AwsCardMessage.Type

/** The open setup's files, read once per connection and again after a change to its stack. */
export class AwsSetupRead extends Query.Service<AwsSetupRead>()("maple/IntegrationsAwsSetup", {
	args: { orgId: Schema.String, id: AwsConnectionId },
	success: V2AwsSetup,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) => Effect.mapError(client.awsIntegration.setup({ params: { id } }), toLoadFailure)
		}),
	)
}

/** One connection's last hour, or why it could not be read; each connection's read stands alone. */
export const AwsIngestAnswer = Schema.Union([
	Schema.TaggedStruct("Read", { ingest: V2AwsIngest }),
	Schema.TaggedStruct("Failed", { failure: LoadFailure }),
])
export type AwsIngestAnswer = typeof AwsIngestAnswer.Type

/** What each verified streaming connection stored in the last hour, by connection id. */
export class AwsIngests extends Query.Service<AwsIngests>()("maple/IntegrationsAwsIngests", {
	args: { orgId: Schema.String, ids: Schema.Array(AwsConnectionId) },
	success: Schema.Record(Schema.String, AwsIngestAnswer),
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ ids }) =>
				Effect.map(
					Effect.forEach(
						ids,
						(id) =>
							client.awsIntegration.ingest({ params: { id } }).pipe(
								Effect.match({
									onFailure: (error): AwsIngestAnswer => ({
										_tag: "Failed",
										failure: toLoadFailure(error),
									}),
									onSuccess: (ingest): AwsIngestAnswer => ({ _tag: "Read", ingest }),
								}),
								Effect.map((answer) => [id, answer] as const),
							),
						{ concurrency: "unbounded" },
					),
					(entries) => Rec.fromEntries(entries),
				)
		}),
	)
}

/** The status and every ingest read again (a watch tick, Try again, a settled write). */
export class RereadAws extends Command.Service<RereadAws>()("integrations/RereadAws", {
	invalidates: () => [AwsStatus, AwsIngests],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The open setup's files read again: a change to the stack makes the stored script stale. */
export class RereadAwsSetup extends Command.Service<RereadAwsSetup>()("integrations/RereadAwsSetup", {
	invalidates: () => [AwsSetupRead],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The API's own words, or the fallback for an unexpected failure. */
const errorText = (fallback: string) => (error: unknown) => {
	const presentation = displayError(error)
	return isUnexpectedError(presentation) ? fallback : presentation.message
}

/** Assumes the role now; answers the checked connection and the clock it was read at. */
export class CheckAwsConnection extends Command.Service<CheckAwsConnection>()("integrations/CheckAws", {
	args: { id: AwsConnectionId },
	success: Schema.Struct({ connection: V2AwsConnection, nowMs: Schema.Number }),
	error: Schema.Struct({ failure: LoadFailure, nowMs: Schema.Number }),
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) =>
				client.awsIntegration.checkConnection({ params: { id } }).pipe(
					Effect.matchEffect({
						onFailure: (error) =>
							Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
								Effect.fail({ failure: toLoadFailure(error), nowMs }),
							),
						onSuccess: (connection) =>
							Effect.map(Clock.currentTimeMillis, (nowMs) => ({ connection, nowMs })),
					}),
				)
		}),
	)
}

export class UpdateAwsMetricStream extends Command.Service<UpdateAwsMetricStream>()(
	"integrations/UpdateAwsMetricStream",
	{
		args: { id: AwsConnectionId, metricStream: AwsMetricStream },
		success: V2AwsConnection,
		error: Schema.String,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id, metricStream }) =>
				client.awsIntegration
					.updateConnection({ params: { id }, payload: { metric_stream: metricStream } })
					.pipe(Effect.mapError(errorText("Couldn't turn on the metric stream.")))
		}),
	)
}

/** Answers once the status re-read it invalidates lands, so the switch never flips back meanwhile. */
export class UpdateAwsModules extends Command.Service<UpdateAwsModules>()("integrations/UpdateAwsModules", {
	args: { id: AwsConnectionId, modules: Schema.Array(AwsModule) },
	success: V2AwsConnection,
	error: Schema.String,
	invalidates: () => [AwsStatus],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id, modules }) =>
				client.awsIntegration
					.updateConnection({ params: { id }, payload: { modules } })
					.pipe(Effect.mapError(errorText("Couldn't change what Maple reads.")))
		}),
	)
}

/** Makes the connect flow's connection; its role stack follows in AWS. */
export class CreateAwsConnection extends Command.Service<CreateAwsConnection>()(
	"integrations/CreateAwsConnection",
	{
		args: { request: V2AwsCreateConnectionRequest },
		success: V2AwsConnection,
		error: Schema.String,
		invalidates: () => [AwsStatus],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ request }) =>
				client.awsIntegration
					.createConnection({ payload: request })
					.pipe(Effect.mapError(errorText("Couldn't connect AWS.")))
		}),
	)
}

/** Deletes the connection; answers the script that deletes its stack in AWS. */
export class DeleteAwsConnection extends Command.Service<DeleteAwsConnection>()(
	"integrations/DeleteAwsConnection",
	{ args: { id: AwsConnectionId }, success: Schema.String, error: Schema.String },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) =>
				client.awsIntegration.deleteConnection({ params: { id } }).pipe(
					Effect.mapBoth({
						onSuccess: (response) => response.cleanup_script,
						onFailure: errorText("Couldn't disconnect AWS."),
					}),
				)
		}),
	)
}

// The org's removed stacks survive a reload: the role exists until someone runs the cleanup.
const storageKey = (orgId: string) => `maple.aws.removed-stacks.${orgId}`
const RemovedJson = Schema.fromJsonString(Schema.Array(AwsRemovedStack))
const decodeRemoved = Schema.decodeUnknownOption(RemovedJson)
const encodeRemoved = Schema.encodeSync(RemovedJson)

/** The stacks this browser kept for the org. */
export const readAwsRemoved = (orgId: string) =>
	Effect.sync(() =>
		Option.getOrElse(Option.flatMap(readLocalStorage(storageKey(orgId)), decodeRemoved), () => []),
	)

/** Best effort: private mode and blocked site data drop the write. */
export class WriteAwsRemoved extends Command.Service<WriteAwsRemoved>()("integrations/WriteAwsRemoved", {
	args: { orgId: Schema.String, removed: Schema.Array(AwsRemovedStack) },
}) {
	static readonly layer = this.toLayer(({ orgId, removed }) =>
		Effect.sync(() => writeLocalStorage(storageKey(orgId), encodeRemoved(removed))),
	)
}

/** Every layer the card's own reads and writes need. */
export const awsCardLayers = [
	AwsSetupRead.layer,
	AwsIngests.layer,
	RereadAws.layer,
	RereadAwsSetup.layer,
	CheckAwsConnection.layer,
	UpdateAwsMetricStream.layer,
	UpdateAwsModules.layer,
	CreateAwsConnection.layer,
	DeleteAwsConnection.layer,
	WriteAwsRemoved.layer,
] as const

export const flip = <A>(values: ReadonlyArray<A>, value: A): ReadonlyArray<A> =>
	values.includes(value) ? Arr.filter(values, (entry) => entry !== value) : [...values, value]
