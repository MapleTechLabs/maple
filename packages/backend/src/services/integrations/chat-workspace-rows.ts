/**
 * The two chat-workspace rows a connector's host Worker touches, as queries over `Database` alone.
 *
 * Apart from `ChatWorkspaceService` because the Worker that answers mentions is not the dashboard:
 * it links nothing, so it needs neither OAuth state, nor an HTTP client, nor the connector config
 * the service acquires — and taking the service would put the api's whole environment on a Worker
 * that reads one row per mention. The service calls these same functions, so there is one query
 * per question rather than two.
 */
import * as PG from "@maple-dev/effect-orm/postgres"
import { ChatWorkspaces } from "@maple/db/tables"
import type { ChatWorkspaceSettings } from "@maple/chat-platform"
import { ChatConnectorId, ChatWorkspaceId, IntegrationsPersistenceError, OrgId } from "@maple/domain/http"
import { Context, Effect, Option } from "effect"
import { Database, type DatabaseApi, type DatabaseError } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import type { SecretKeyring } from "@maple/backend/platform/SecretBox"
import {
	openChatWorkspaceCredentials,
	storedCredentials,
} from "@maple/backend/services/integrations/chat-workspace-credentials"

/** What the bot Worker needs to act on an inbound event. */
export interface ChatWorkspaceResolution {
	readonly orgId: OrgId
	readonly workspaceId: ChatWorkspaceId
	readonly settings: ChatWorkspaceSettings
	/** Whether the bot answers here; off, the workspace stays linked for alerts. */
	readonly assistantEnabled: boolean
	/**
	 * The connector's own per-workspace secret, decrypted, or `undefined` for a connector that
	 * stored none. The host puts it in `ConnectorCredentials` under `WORKSPACE_CREDENTIALS`; it is
	 * the connector's encoding and nothing here reads it.
	 */
	readonly credentials: string | undefined
}

const persistenceError = (error: DatabaseError) =>
	new IntegrationsPersistenceError({ message: `${error._tag}: ${error.message}` })

const dbExecute = (database: DatabaseApi) => makeDbExecute(database, "chat-workspace-rows", persistenceError)

const unreadable = (message: string) => new IntegrationsPersistenceError({ message })

/**
 * The org a workspace belongs to, or `None` when nothing has linked it.
 *
 * The stored columns are decoded by the table codecs rather than trusted: an unreadable row is
 * this function's failure rather than a bad org id reaching a session id.
 */
const resolveChatWorkspace = Effect.fn("ChatWorkspaceRows.resolveChatWorkspace")(function* (
	database: DatabaseApi,
	connectorId: ChatConnectorId,
	externalWorkspaceId: string,
	/**
	 * The keys the credential envelope opens with, or `null` on a deployment that has none.
	 * A row that carries a credential no key can open fails the resolution rather than resolving to
	 * a workspace whose connector then cannot post — the second is a bot that answers nothing and
	 * says why nowhere. No default: both callers hold a key or know they do not, and a forgotten
	 * argument would read every credential row as unopenable.
	 */
	keyring: SecretKeyring | null,
) {
	yield* Effect.annotateCurrentSpan({ "maple.chat.connector": connectorId })
	const rows = yield* dbExecute(database)((db) =>
		db.run(
			PG.from(ChatWorkspaces)
				.select()
				.where(($) => [$.connector.eq(connectorId), $.externalWorkspaceId.eq(externalWorkspaceId)])
				.limit(1),
		),
	)
	const row = rows[0]
	if (row === undefined) return Option.none<ChatWorkspaceResolution>()
	const sealed = storedCredentials(row)
	if (sealed === null) {
		return Option.some({
			orgId: row.orgId,
			workspaceId: row.id,
			settings: row.settings,
			assistantEnabled: row.assistantEnabled,
			credentials: undefined,
		})
	}
	if (keyring === null) {
		return yield* unreadable(
			"This chat workspace stores a credential and this deployment has no key for it",
		)
	}
	const credentials = yield* openChatWorkspaceCredentials(
		sealed,
		keyring,
		{ orgId: row.orgId, connector: connectorId, externalWorkspaceId },
		// The message never carries the cause: everything below it is key material and ciphertext.
		(message) => unreadable(`Stored chat workspace credential is unreadable: ${message}`),
	)
	return Option.some({
		orgId: row.orgId,
		workspaceId: row.id,
		settings: row.settings,
		assistantEnabled: row.assistantEnabled,
		credentials,
	})
})

/**
 * Drop the link for a workspace the bot was removed from, and answer whether there was one.
 *
 * By the platform's own id rather than by org: the event says a workspace no longer has the bot in
 * it, and which org had linked it is exactly what this deletes.
 */
const forgetChatWorkspace = (
	database: DatabaseApi,
	connectorId: ChatConnectorId,
	externalWorkspaceId: string,
): Effect.Effect<boolean, IntegrationsPersistenceError> =>
	Effect.gen(function* () {
		const deleted = yield* dbExecute(database)((db) =>
			db.run(
				PG.deleteFrom(ChatWorkspaces)
					.where(($) => [
						$.connector.eq(connectorId),
						$.externalWorkspaceId.eq(externalWorkspaceId),
					])
					.returning("id"),
			),
		)
		return deleted.length > 0
	})

/** The relay can look up a workspace and handle uninstall without loading the OAuth installation graph. */
export class ChatWorkspaceRows extends Context.Service<ChatWorkspaceRows>()(
	"@maple/backend/services/integrations/ChatWorkspaceRows",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			return {
				resolve: (connector: ChatConnectorId, workspace: string, keyring: SecretKeyring | null) =>
					resolveChatWorkspace(database, connector, workspace, keyring),
				forget: (connector: ChatConnectorId, workspace: string) =>
					forgetChatWorkspace(database, connector, workspace),
			}
		}),
	},
) {}
