// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Google Cloud's reads and writes on its card, as `page/infra-integrations/gcp/integration/gcp.ts`
 * and `gcp-configure.ts`: the usage band's three reads, the setup scripts, the connector writes,
 * the removed-connection list kept in localStorage and the coding-agent prompt's copy.
 */
import { Command, Query } from "@effect/ui"
import { GcpResourcesResponse } from "@maple/domain/http"
import {
	V2GcpConnector,
	V2GcpCreateConnectorRequest,
	V2GcpSetupScripts,
	V2GcpUpdateConnectorRequest,
} from "@maple/domain/http/v2"
import { GcpConnectorId, GcpLogRuntime } from "@maple/primitives"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Option, Schema } from "effect"
import { TimeWindow } from "../../../../data/time-range"
import { FleetRead, loadFleet, loadResources } from "../../../../page/infra-integrations/gcp/data"
import { readLogVolume } from "../../../../page/infra-integrations/gcp/integration/gcp"
import { LogVolume, RemovedConnector } from "../../../../page/infra-integrations/gcp/integration/gcp-schema"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { GcpStatus } from "../../../queries/integrations"

const WINDOWED = { orgId: Schema.String, window: TimeWindow }

/** The 24h log entries this integration forwarded, by severity and hour. */
export class GcpLogVolume extends Query.Service<GcpLogVolume>()("maple/IntegrationsGcpLogVolume", {
	args: WINDOWED,
	success: LogVolume,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(({ window }) =>
		Effect.mapError(readLogVolume(window), toLoadFailure),
	)
}

/** Every reporting Google Cloud service's workloads over the window. */
export class GcpFleet extends Query.Service<GcpFleet>()("maple/IntegrationsGcpFleet", {
	args: WINDOWED,
	success: Schema.Array(FleetRead),
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(({ window }) => Effect.flatMap(loadFleet(window), Effect.fromResult))
}

/** The resource inventory by asset type; a removed connection's resources leave it. */
export class GcpInventory extends Query.Service<GcpInventory>()("maple/IntegrationsGcpInventory", {
	args: { orgId: Schema.String },
	success: GcpResourcesResponse,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(() => Effect.flatMap(loadResources({}), Effect.fromResult))
}

/** A connection's scripts and files; null `applicationLogs` keeps the sink's filter (an empty payload). */
export class GcpSetupScripts extends Query.Service<GcpSetupScripts>()("maple/IntegrationsGcpSetupScripts", {
	args: {
		orgId: Schema.String,
		id: GcpConnectorId,
		applicationLogs: Schema.NullOr(Schema.Array(GcpLogRuntime)),
	},
	success: V2GcpSetupScripts,
	error: LoadFailure,
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id, applicationLogs }) =>
				client.gcpIntegration
					.setupScripts({
						params: { id },
						payload: applicationLogs === null ? {} : { application_logs: applicationLogs },
					})
					.pipe(Effect.mapError(toLoadFailure))
		}),
	)
}

/** "Try again" on a script read. */
export class RetryGcpScripts extends Command.Service<RetryGcpScripts>()("integrations/RetryGcpScripts", {
	args: {},
	invalidates: () => [GcpSetupScripts],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** After a write the status and the band's inventory are read again. */
const rereads = () => [GcpStatus, GcpInventory]

/** Deletes a connection; answers its cleanup script. */
export class DeleteGcpConnector extends Command.Service<DeleteGcpConnector>()(
	"integrations/DeleteGcpConnector",
	{
		args: { id: GcpConnectorId },
		success: Schema.String,
		error: LoadFailure,
		invalidates: rereads,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) =>
				client.gcpIntegration.deleteConnector({ params: { id } }).pipe(
					Effect.mapBoth({
						onSuccess: (response) => response.cleanup_script,
						onFailure: toLoadFailure,
					}),
				)
		}),
	)
}

/** Only what changed is sent: an omitted capability stays as it is. */
export class UpdateGcpConnector extends Command.Service<UpdateGcpConnector>()(
	"integrations/UpdateGcpConnector",
	{
		args: { id: GcpConnectorId, payload: V2GcpUpdateConnectorRequest },
		error: LoadFailure,
		invalidates: rereads,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id, payload }) =>
				client.gcpIntegration
					.updateConnector({ params: { id }, payload })
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

/** Creates the connect flow's new connection; its setup follows in Google Cloud. */
export class CreateGcpConnector extends Command.Service<CreateGcpConnector>()(
	"integrations/CreateGcpConnector",
	{
		args: { request: V2GcpCreateConnectorRequest },
		success: V2GcpConnector,
		error: LoadFailure,
		invalidates: rereads,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ request }) =>
				client.gcpIntegration
					.createConnector({ payload: request })
					.pipe(Effect.mapError(toLoadFailure))
		}),
	)
}

/** Records, on the admin's word, that what was switched off is gone. */
export class ConfirmGcpRemoval extends Command.Service<ConfirmGcpRemoval>()(
	"integrations/ConfirmGcpRemoval",
	{
		args: { id: GcpConnectorId },
		error: LoadFailure,
		invalidates: rereads,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) =>
				client.gcpIntegration
					.confirmRemoval({ params: { id } })
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

const storageKey = (orgId: string) => `maple.gcp.removed-connectors.${orgId}`
const RemovedList = Schema.fromJsonString(Schema.Array(RemovedConnector))
const decodeRemoved = Schema.decodeUnknownOption(RemovedList)
const encodeRemoved = Schema.encodeSync(RemovedList)

/** Removed connections whose cleanup was not seen to run, kept per org in this browser. */
export class ReadGcpRemoved extends Command.Service<ReadGcpRemoved>()("integrations/ReadGcpRemoved", {
	args: { orgId: Schema.String },
	success: Schema.Array(RemovedConnector),
}) {
	static readonly layer = this.toLayer(({ orgId }) =>
		Effect.sync(() =>
			Option.getOrElse(Option.flatMap(readLocalStorage(storageKey(orgId)), decodeRemoved), () => []),
		),
	)
}

/** Best effort: private mode and blocked site data refuse the write. */
export class WriteGcpRemoved extends Command.Service<WriteGcpRemoved>()("integrations/WriteGcpRemoved", {
	args: { orgId: Schema.String, removed: Schema.Array(RemovedConnector) },
}) {
	static readonly layer = this.toLayer(({ orgId, removed }) =>
		Effect.sync(() => writeLocalStorage(storageKey(orgId), encodeRemoved(removed))),
	)
}

/** The coding-agent prompt to the clipboard; answers whether the write worked. */
export class CopyGcpPrompt extends Command.Service<CopyGcpPrompt>()("integrations/CopyGcpPrompt", {
	args: { text: Schema.String },
	success: Schema.Boolean,
}) {
	static readonly layer = this.toLayer(({ text }) => writeClipboard(text))
}

/** Every layer the card's reads and writes need, beyond the status. */
export const gcpCardLayers = [
	GcpLogVolume.layer,
	GcpFleet.layer,
	GcpInventory.layer,
	GcpSetupScripts.layer,
	RetryGcpScripts.layer,
	DeleteGcpConnector.layer,
	UpdateGcpConnector.layer,
	CreateGcpConnector.layer,
	ConfirmGcpRemoval.layer,
	ReadGcpRemoved.layer,
	WriteGcpRemoved.layer,
	CopyGcpPrompt.layer,
] as const
