// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Fleet's card on fixture data, for its parity and behaviour tests and the lab. */
import * as Policy from "@maple/domain/policy"
import * as Field from "@maple/views/kit/Field"
import { Effect, Layer } from "effect"
import { ShowToast } from "../../../app-requests"
import { FleetStatus } from "../../../queries/integrations"
import type { ProviderCardProps } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { ConnectFleet, FleetCardDef, type FleetCardModel, fleetCardImpl, initFleetCard } from "./fleet"
import { FLEET_ERROR, FLEET_TOKEN, FLEET_URL, type FleetCase } from "./fleet-states"

export const fleetProps = (c: FleetCase): ProviderCardProps => ({
	integration: "fleet",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: c.grants ?? Policy.allPermissions,
	isStarting: false,
	isAttemptOut: false,
	disconnect: { open: c.dialog !== undefined, isPending: false },
	connectedVersion: 0,
})

/** The status read answering as `case` has it (never, while loading); a connect that never answers. */
export const fleetLayer = (c: FleetCase) =>
	Layer.mergeAll(
		FleetStatus.toLayer(() =>
			c.status === undefined
				? Effect.never
				: "ok" in c.status
					? Effect.succeed(c.status.ok)
					: Effect.fail(c.status.failed),
		),
		ConnectFleet.toLayer(() => Effect.never),
		ShowToast.toLayer(() => Effect.void),
		RetryStatuses.toLayer(() => Effect.void),
	)

/** The form as `case` left it: typed in, submitted, refused; Update token open. */
const modelOf = (c: FleetCase): FleetCardModel => {
	const base = initFleetCard()
	const form = c.isReplacing === true ? { ...base.form, url: Field.init(FLEET_URL) } : base.form
	const typed =
		c.typed === undefined
			? form
			: {
					...form,
					url: Field.changedValue(form.url, FLEET_URL),
					token: c.typed === "both" ? Field.changedValue(form.token, FLEET_TOKEN) : form.token,
				}
	const submitted =
		c.submit === undefined
			? typed
			: {
					...typed,
					isSubmitting: c.submit === "pending",
					error: c.submit === "failed" ? FLEET_ERROR : null,
				}
	return { form: submitted, isReplacing: c.isReplacing === true }
}

export const seededFleetCard = (c: FleetCase) =>
	FleetCardDef.make({ ...fleetCardImpl, init: ($) => $.set(modelOf(c)) })
