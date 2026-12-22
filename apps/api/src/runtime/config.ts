import { CredentialLookupKey } from "@maple/backend-platform/CredentialLookupKey"
import { DatabasePgLive } from "@maple/backend-platform/DatabasePgLive"
import { Env } from "@maple/backend-platform/Env"
import { SessionAuthConfig } from "@maple/backend-platform/SessionAuthConfig"
import { WarehouseConfig } from "@maple/backend-platform/WarehouseConfig"
import { Layer } from "effect"

/** Every config service this Worker's graphs read; its env binds each one (`resources/env.ts`). */
export const ConfigLive = Layer.mergeAll(
	Env.layer,
	SessionAuthConfig.layer,
	WarehouseConfig.layer,
	CredentialLookupKey.layer,
)

/** What every background event's graph starts from: the config and the database. */
export const EventBaseLive = Layer.mergeAll(ConfigLive, DatabasePgLive)
