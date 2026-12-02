import { AwsMetricStream, awsModuleGranted } from "@maple/domain/aws"
import {
	V2AwsConnection,
	V2AwsCreateConnectionRequest,
	V2AwsIngest,
	type V2AwsIntegration,
	V2AwsSetup,
} from "@maple/domain/http/v2"
import { AWS_METRIC_NAMESPACES, AwsConnectionId, AwsMetricNamespace, AwsModule } from "@maple/primitives"
import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { displayError, isUnexpectedError } from "@maple/web-data/lib/error-messages"
import { Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import { Command } from "foldkit"
import * as AsyncData from "@maple/views/data/async-data"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure, toLoadFailure, settleTo } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import * as CopyButton from "@maple/views/ui/copy-button"
import * as Dialog from "@maple/views/ui/dialog"
import * as Field from "@maple/views/ui/field"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { defineTaggedUnion } from "@maple/views/data/tagged-union"
import { AwsRemovedStack, AwsSetupMethod, AwsSetupPart } from "./aws-schema"

export { AwsRemovedStack, AwsSetupMethod, AwsSetupPart } from "./aws-schema"

const result = <A, AI>(schema: Schema.Codec<A, AI>) => ({
	key: Schema.String,
	result: Schema.Result(schema, LoadFailure),
})

/** The AWS module's messages, carried in `GotAwsMessage`. */
export const AwsMessage = defineMessageUnion({
	GotAwsAccountIdMessage: { message: Field.Message },
	SubmittedAwsAccount: {},
	SucceededAwsCreate: { connection: V2AwsConnection },
	FailedAwsCreate: { error: Schema.String },
	ClickedAwsAdd: {},
	ClickedAwsAddCancel: {},
	ClickedAwsSetup: { id: AwsConnectionId },
	ClickedAwsSetupClose: {},
	CompletedLoadAwsSetup: result(V2AwsSetup),
	CompletedLoadAwsIngest: { id: AwsConnectionId, ...result(V2AwsIngest) },
	ClickedAwsSetupMethod: { part: AwsSetupPart, method: AwsSetupMethod },
	ClickedAwsCheck: { id: AwsConnectionId },
	/** The background re-check of connections still waiting for their stack. */
	TickedAwsPending: {},
	/** A streaming connection's status and ingest are read again. */
	TickedAwsWatch: {},
	CompletedAwsCheck: {
		id: AwsConnectionId,
		quiet: Schema.Boolean,
		connection: Schema.NullOr(V2AwsConnection),
		failure: Schema.NullOr(LoadFailure),
	},
	GotAwsCopyMessage: { id: Schema.String, message: CopyButton.Message },
	ClickedAwsDisconnect: { id: AwsConnectionId },
	GotAwsDisconnectDialogMessage: { message: Dialog.Message },
	ConfirmedAwsDisconnect: {},
	CompletedAwsDisconnect: {
		id: AwsConnectionId,
		removed: Schema.NullOr(AwsRemovedStack),
		error: Schema.NullOr(Schema.String),
	},
	DismissedAwsRemoved: { connectionId: Schema.String },
	CompletedReadAwsRemoved: { removed: Schema.Array(AwsRemovedStack) },
	CompletedWriteAwsRemoved: {},
	ClickedAwsMetrics: { id: AwsConnectionId },
	ClickedAwsMetricsCancel: {},
	ToggledAwsRegion: { id: AwsConnectionId, region: Schema.String },
	ToggledAwsNamespace: { id: AwsConnectionId, namespace: AwsMetricNamespace },
	SubmittedAwsMetrics: { id: AwsConnectionId },
	/** `id`: the connection the save was for, which the editor may have moved on from. */
	CompletedAwsMetricStream: {
		id: AwsConnectionId,
		connection: Schema.NullOr(V2AwsConnection),
		error: Schema.NullOr(Schema.String),
	},
	ToggledAwsModule: { id: AwsConnectionId, module: AwsModule },
	CompletedAwsModules: {
		id: AwsConnectionId,
		connection: Schema.NullOr(V2AwsConnection),
		error: Schema.NullOr(Schema.String),
	},
	/** The connect flow's opt-in for a module on the account about to be connected. */
	ToggledAwsNewModule: { module: AwsModule },
})
export type AwsMessage = typeof AwsMessage.Type

/** The hub's AWS status read: the offer, the modules and every connection. */
export const AWS_STATUS_READ = {
	name: "LoadIntegrationsAwsStatus",
	read: (_refresh: boolean) => Effect.flatMap(MapleApiV2Client, (client) => client.awsIntegration.status()),
}

/** The regions and namespaces picked for one connection's metric stream, before it is saved. */
export const AwsSelection = Schema.Struct({
	id: AwsConnectionId,
	regions: Schema.Array(Schema.String),
	namespaces: Schema.Array(AwsMetricNamespace),
})
export type AwsSelection = typeof AwsSelection.Type

/**
 * One connection's metric stream pick: `Editing` while picked (in the Edit data panel or the
 * connect flow), `Saving` while its write runs. A result for another connection leaves it alone.
 */
export const AwsMetricsEdit = Schema.Union([
	Schema.TaggedStruct("Idle", {}),
	Schema.TaggedStruct("Editing", {
		id: AwsConnectionId,
		/** `null` until a toggle: the connection's own stream, or the default. */
		selection: Schema.NullOr(AwsSelection),
		isPanelOpen: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	Schema.TaggedStruct("Saving", {
		id: AwsConnectionId,
		selection: AwsSelection,
		isPanelOpen: Schema.Boolean,
	}),
])
export type AwsMetricsEdit = typeof AwsMetricsEdit.Type

/** One module change on one connection: `Saving` while its write runs, `Refused` with why it failed. */
export const AwsModuleSave = Schema.Union([
	Schema.TaggedStruct("Idle", {}),
	Schema.TaggedStruct("Saving", { id: AwsConnectionId, module: AwsModule }),
	Schema.TaggedStruct("Refused", { id: AwsConnectionId, module: AwsModule, error: Schema.String }),
])
export type AwsModuleSave = typeof AwsModuleSave.Type

/** The account the disconnect dialog names; while its delete is out the dialog stays open. */
export const AwsDisconnect = defineTaggedUnion({
	Confirming: { id: AwsConnectionId },
	Disconnecting: { id: AwsConnectionId },
})
export type AwsDisconnect = typeof AwsDisconnect.Type

export const AwsCardModel = Schema.Struct({
	accountId: Field.Model,
	isCreating: Schema.Boolean,
	createError: Schema.NullOr(Schema.String),
	/** The connect flow's account form, over the connection it would otherwise resume. */
	isAdding: Schema.Boolean,
	/** The connection the connect flow works on: the one made or set up in this visit. */
	flowId: Schema.NullOr(AwsConnectionId),
	/** The connection whose setup is open, and its setup read. */
	setupId: Schema.NullOr(AwsConnectionId),
	setup: KeyedSchema(V2AwsSetup, LoadFailure),
	method: AwsSetupMethod,
	/** The metric stream's own method: Terraform covers only the role. */
	streamMethod: AwsSetupMethod,
	/** Checks in flight, by connection; a quiet one raises no toast unless the user asks meanwhile. */
	checking: Schema.Array(Schema.Struct({ id: AwsConnectionId, quiet: Schema.Boolean })),
	copies: Schema.Record(Schema.String, CopyButton.Model),
	disconnect: Schema.NullOr(AwsDisconnect),
	disconnectDialog: Dialog.Model,
	removed: Schema.Array(AwsRemovedStack),
	metrics: AwsMetricsEdit,
	moduleSave: AwsModuleSave,
	/** The modules ticked for the account the connect flow is about to connect. */
	newModules: Schema.Array(AwsModule),
	/** What each streaming connection stored in the last hour, by connection id. */
	ingest: Schema.Record(Schema.String, KeyedSchema(V2AwsIngest, LoadFailure)),
})
export type AwsCardModel = typeof AwsCardModel.Type

export const DEFAULT_METRIC_REGIONS: ReadonlyArray<string> = ["us-east-1"]

export const initAwsCard = (): AwsCardModel => ({
	accountId: Field.init(),
	isCreating: false,
	createError: null,
	isAdding: false,
	flowId: null,
	setupId: null,
	setup: { key: null, data: AsyncData.Idle() },
	method: "cloudshell",
	streamMethod: "cloudshell",
	checking: [],
	copies: {},
	disconnect: null,
	disconnectDialog: Dialog.init("aws-disconnect", "alert-dialog"),
	removed: [],
	metrics: { _tag: "Idle" },
	moduleSave: { _tag: "Idle" },
	newModules: [],
	ingest: {},
})

export const decodeCreateRequest = Schema.decodeUnknownOption(V2AwsCreateConnectionRequest)

const decodeMetricStream = Schema.decodeUnknownOption(AwsMetricStream)

/** What a connection streams, else the default: one region, every namespace Maple reads. */
export const selectionOf = (connection: V2AwsConnection, edit: AwsMetricsEdit): AwsSelection =>
	edit._tag !== "Idle" && edit.id === connection.id && edit.selection !== null
		? edit.selection
		: {
				id: connection.id,
				regions: connection.metric_stream?.regions ?? DEFAULT_METRIC_REGIONS,
				namespaces: connection.metric_stream?.namespaces ?? AWS_METRIC_NAMESPACES,
			}

/** Why this connection's last save or pick was refused, if it was. */
export const metricsErrorOf = (edit: AwsMetricsEdit, id: AwsConnectionId): string | null =>
	edit._tag === "Editing" && edit.id === id ? edit.error : null

export const isSavingMetricsOf = (edit: AwsMetricsEdit, id: AwsConnectionId): boolean =>
	edit._tag === "Saving" && edit.id === id

/** The connection's Edit data panel is open. */
export const isMetricsPanelOpen = (edit: AwsMetricsEdit, id: AwsConnectionId): boolean =>
	edit._tag !== "Idle" && edit.id === id && edit.isPanelOpen

/** The picked regions and namespaces as a stream; None without a region or a namespace. */
export const metricStreamOf = (selection: AwsSelection) =>
	decodeMetricStream({ regions: selection.regions, namespaces: selection.namespaces })

/** The connection already streams exactly what is picked: nothing to save. */
export const isSelectionSaved = (connection: V2AwsConnection, selection: AwsSelection): boolean => {
	const stream = connection.metric_stream
	const same = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
		a.length === b.length && Arr.every(a, (value) => b.includes(value))
	return (
		stream !== null &&
		same(stream.regions, selection.regions) &&
		same(stream.namespaces, selection.namespaces)
	)
}

export type AwsModuleInfo = V2AwsIntegration["modules"][number]

/** The modules the dashboard lets a person turn on, in the order the connect form and the card list them. */
export const AWS_OPT_IN_MODULES = ["cost", "audit", "security"] as const satisfies ReadonlyArray<AwsModule>
export type AwsOptInModule = (typeof AWS_OPT_IN_MODULES)[number]

/** The module as the status offers it to this org; none for one the org cannot turn on. */
export const offeredModule = (
	status: V2AwsIntegration | null,
	module: AwsModule,
): Option.Option<AwsModuleInfo> =>
	Arr.findFirst(status?.modules ?? [], (info) => info.module === module && info.available)

/** `ungranted`: asked for, and the last check did not find its policy on the role. */
export type AwsModuleState = "off" | "ungranted" | "granted"

export const moduleStateOf = (connection: V2AwsConnection, module: AwsModule): AwsModuleState =>
	!connection.modules.includes(module)
		? "off"
		: awsModuleGranted(connection.granted_modules, module)
			? "granted"
			: "ungranted"

/** Why this module's last change on this connection was refused, if it was. */
export const moduleErrorOf = (save: AwsModuleSave, id: AwsConnectionId, module: AwsModule): string | null =>
	save._tag === "Refused" && save.id === id && save.module === module ? save.error : null

export const METRIC_SELECTION_HINT = "Pick at least one region and one service."

/** Account ids are often pasted with the console's dashes: `1234-5678-9012`. */
export const normalizeAccountId = (value: string) => Str.replaceAll(/[\s-]/gu, "")(value)

/** Connections whose stack Maple has not assumed yet: the card shows their setup and keeps checking. */
export const pendingConnections = (status: V2AwsIntegration): ReadonlyArray<V2AwsConnection> =>
	Arr.filter(status.connections, (connection) => connection.verified_at === null)

const messageOf = (error: unknown, fallback: string) => {
	const presentation = displayError(error)
	return isUnexpectedError(presentation) ? fallback : presentation.message
}

export const CreateAwsConnection = Command.define("CreateAwsConnection", {
	args: { request: V2AwsCreateConnectionRequest },
	messages: [AwsMessage.SucceededAwsCreate, AwsMessage.FailedAwsCreate],
	execute: ({ request }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			const connection = yield* client.awsIntegration.createConnection({ payload: request })
			return AwsMessage.SucceededAwsCreate({ connection })
		}).pipe(
			Effect.catch((error) =>
				Effect.succeed(
					AwsMessage.FailedAwsCreate({ error: messageOf(error, "Couldn't connect AWS.") }),
				),
			),
		),
})

export const UpdateAwsMetricStream = Command.define("UpdateAwsMetricStream", {
	args: { id: AwsConnectionId, metricStream: AwsMetricStream },
	messages: [AwsMessage.CompletedAwsMetricStream],
	execute: ({ id, metricStream }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return yield* client.awsIntegration.updateConnection({
				params: { id },
				payload: { metric_stream: metricStream },
			})
		}).pipe(
			Effect.match({
				onFailure: (error) =>
					AwsMessage.CompletedAwsMetricStream({
						id,
						connection: null,
						error: messageOf(error, "Couldn't turn on the metric stream."),
					}),
				onSuccess: (connection) =>
					AwsMessage.CompletedAwsMetricStream({ id, connection, error: null }),
			}),
		),
})

export const UpdateAwsModules = Command.define("UpdateAwsModules", {
	args: { id: AwsConnectionId, modules: Schema.Array(AwsModule) },
	messages: [AwsMessage.CompletedAwsModules],
	execute: ({ id, modules }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return yield* client.awsIntegration.updateConnection({ params: { id }, payload: { modules } })
		}).pipe(
			Effect.match({
				onFailure: (error) =>
					AwsMessage.CompletedAwsModules({
						id,
						connection: null,
						error: messageOf(error, "Couldn't change what Maple reads."),
					}),
				onSuccess: (connection) => AwsMessage.CompletedAwsModules({ id, connection, error: null }),
			}),
		),
})

export const LoadAwsSetup = Command.define("LoadAwsSetup", {
	args: { key: Schema.String, id: AwsConnectionId },
	messages: [AwsMessage.CompletedLoadAwsSetup],
	execute: ({ key, id }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return yield* client.awsIntegration.setup({ params: { id } })
		}).pipe(settleTo((result) => AwsMessage.CompletedLoadAwsSetup({ key, result }))),
})

export const LoadAwsIngest = Command.define("LoadAwsIngest", {
	args: { key: Schema.String, id: AwsConnectionId },
	messages: [AwsMessage.CompletedLoadAwsIngest],
	execute: ({ key, id }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return yield* client.awsIntegration.ingest({ params: { id } })
		}).pipe(settleTo((result) => AwsMessage.CompletedLoadAwsIngest({ id, key, result }))),
})

/** `quiet`: the background re-check while a setup is open, which raises no toast. */
export const CheckAwsConnection = Command.define("CheckAwsConnection", {
	args: { id: AwsConnectionId, quiet: Schema.Boolean },
	messages: [AwsMessage.CompletedAwsCheck],
	execute: ({ id, quiet }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return yield* client.awsIntegration.checkConnection({ params: { id } })
		}).pipe(
			Effect.match({
				onFailure: (error) =>
					AwsMessage.CompletedAwsCheck({
						id,
						quiet,
						connection: null,
						failure: toLoadFailure(error),
					}),
				onSuccess: (connection) =>
					AwsMessage.CompletedAwsCheck({ id, quiet, connection, failure: null }),
			}),
		),
})

export const DeleteAwsConnection = Command.define("DeleteAwsConnection", {
	args: { id: AwsConnectionId, accountId: Schema.String },
	messages: [AwsMessage.CompletedAwsDisconnect],
	execute: ({ id, accountId }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return yield* client.awsIntegration.deleteConnection({ params: { id } })
		}).pipe(
			Effect.match({
				onFailure: (error) =>
					AwsMessage.CompletedAwsDisconnect({
						id,
						removed: null,
						error: messageOf(error, "Couldn't disconnect AWS."),
					}),
				onSuccess: (response) =>
					AwsMessage.CompletedAwsDisconnect({
						id,
						removed: { connectionId: id, accountId, cleanupScript: response.cleanup_script },
						error: null,
					}),
			}),
		),
})

// The org's removed stacks survive a reload: the role exists until someone runs the cleanup.
const storageKey = (orgId: string) => `maple.aws.removed-stacks.${orgId}`
const decodeRemoved = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(AwsRemovedStack)))
const encodeRemoved = Schema.encodeSync(Schema.fromJsonString(Schema.Array(AwsRemovedStack)))

export const ReadAwsRemoved = Command.define("ReadAwsRemovedStacks", {
	args: { orgId: Schema.String },
	messages: [AwsMessage.CompletedReadAwsRemoved],
	execute: ({ orgId }) =>
		Effect.sync(() =>
			AwsMessage.CompletedReadAwsRemoved({
				removed: Option.getOrElse(
					Option.flatMap(readLocalStorage(storageKey(orgId)), decodeRemoved),
					() => [],
				),
			}),
		),
})

export const WriteAwsRemoved = Command.define("WriteAwsRemovedStacks", {
	args: { orgId: Schema.String, removed: Schema.Array(AwsRemovedStack) },
	messages: [AwsMessage.CompletedWriteAwsRemoved],
	execute: ({ orgId, removed }) =>
		Effect.sync(() => {
			// Best effort: private mode and blocked site data throw here.
			writeLocalStorage(storageKey(orgId), encodeRemoved(removed))
			return AwsMessage.CompletedWriteAwsRemoved()
		}),
})
