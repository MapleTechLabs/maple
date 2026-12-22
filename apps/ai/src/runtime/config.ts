import { CredentialLookupKey } from "@maple/backend-platform/CredentialLookupKey"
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
