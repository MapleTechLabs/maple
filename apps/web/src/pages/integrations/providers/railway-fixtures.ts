// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Railway's card on fixture data, for its parity and behaviour tests and the lab. */
import * as Policy from "@maple/domain/policy"
import * as Field from "@maple/views/kit/Field"
import { Effect, Layer } from "effect"
import { ShowToast } from "../../../app-requests"
import { RailwayStatus } from "../../../queries/integrations"
import type { ProviderCardProps } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { ConnectRailway, RailwayCardDef, railwayCardImpl, SyncRailway } from "./railway"
import { initRailwayCard, type RailwayCardModel } from "./railway-model"
import { RAILWAY_REFUSAL, RAILWAY_TOKEN, type RailwayCase } from "./railway-states"

export const railwayProps = (c: RailwayCase): ProviderCardProps => ({
	integration: "railway",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: Policy.allPermissions,
	isStarting: false,
	isAttemptOut: false,
	disconnect: { open: c.dialog !== undefined, isPending: c.dialog === "pending" },
	connectedVersion: 0,
})

/** The status read answering as `case` has it (never, while loading); every write succeeds. */
export const railwayLayer = (c: RailwayCase) =>
	Layer.mergeAll(
		RailwayStatus.toLayer(() =>
			c.status === undefined
				? Effect.never
				: "ok" in c.status
					? Effect.succeed(c.status.ok)
					: Effect.fail(c.status.failed),
		),
		ConnectRailway.toLayer(() => Effect.never),
		SyncRailway.toLayer(() => Effect.void),
		ShowToast.toLayer(() => Effect.void),
		RetryStatuses.toLayer(() => Effect.void),
	)

/** The card's Model as `case` left it. */
export const railwayModelOf = (c: RailwayCase): RailwayCardModel => {
	const initial = initRailwayCard()
	const value = c.typed === undefined ? "" : c.typed === "valid" ? RAILWAY_TOKEN : "rw_1"
	return {
		...initial,
		connect: {
			token:
				c.typed === undefined
					? initial.connect.token
					: Field.changedValue(initial.connect.token, value),
			isSubmitting: c.submit === "pending",
			error: c.submit === "refused" ? RAILWAY_REFUSAL : null,
		},
		isRotating: c.isRotating === true,
		isSyncing: c.isSyncing === true,
	}
}

export const seededRailwayCard = (c: RailwayCase) =>
	RailwayCardDef.make({ ...railwayCardImpl, init: ($) => $.set(railwayModelOf(c)) })
