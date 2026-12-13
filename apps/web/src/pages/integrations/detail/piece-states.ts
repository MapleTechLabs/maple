import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Schema } from "effect"
import { RailwayIntegrationStatus } from "@maple/domain/http"
import { ABSENT, INTEGRATIONS_NOW } from "../fixture-data"

export const FAILURE = toLoadFailure(new Error("The API is down"))
export const MEMBER = Policy.grantsOf(["org:member"])

/** Railway connected, synced five minutes before the fixture clock. */
export const RAILWAY_CONNECTED = Schema.decodeSync(RailwayIntegrationStatus)({
	...Schema.encodeSync(RailwayIntegrationStatus)(ABSENT.railway),
	connected: true,
	workspaceNames: "Acme",
	connectedAt: Num.subtract(INTEGRATIONS_NOW, 86_400_000),
	lastSyncedAt: Num.subtract(INTEGRATIONS_NOW, 300_000),
})
