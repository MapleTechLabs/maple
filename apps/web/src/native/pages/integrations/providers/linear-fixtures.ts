// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Linear's card on fixture data, for its parity and behaviour tests and the lab. */
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import { initFeatureSwitches } from "../../../../page/integrations/feature-switches"
import { savedLinearFeatures } from "../../../../page/integrations/linear"
import { LinearStatus } from "../../../queries/integrations"
import { INTEGRATIONS_NOW } from "../fixture-data"
import type { ProviderCardProps } from "../detail/provider-card"
import { LinearCardDef, linearCardImpl, SaveLinearFeatures } from "./linear"
import { type LinearCase, SAVE_ERROR } from "./linear-states"

/** The card's props in `case`: its grants, a start in flight, the shared dialog's state. */
export const linearProps = (c: LinearCase): ProviderCardProps => ({
	integration: "linear",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: c.grants ?? Policy.allPermissions,
	isStarting: c.isStarting === true,
	isAttemptOut: false,
	disconnect: { open: c.dialog !== undefined, isPending: c.dialog === "pending" },
	connectedVersion: 0,
})

/** The status read answering as `case` has it (never, while loading), and a save that succeeds. */
export const linearLayer = (c: LinearCase) =>
	Layer.mergeAll(
		LinearStatus.toLayer(() =>
			c.status === undefined
				? Effect.never
				: "ok" in c.status
					? Effect.succeed(c.status.ok)
					: Effect.fail(c.status.failed),
		),
		SaveLinearFeatures.toLayer(() => Effect.void),
	)

/** The switches as `case` left them: reopening toggled off and saving, or that save failed. */
const featuresOf = (c: LinearCase) => {
	if (c.save === undefined || c.status === undefined || !("ok" in c.status)) return initFeatureSwitches
	const saved = savedLinearFeatures(c.status.ok)
	return c.save === "saving"
		? {
				draft: { ...saved, reopenIssuesEnabled: !saved.reopenIssuesEnabled },
				isSaving: true,
				error: null,
			}
		: { draft: null, isSaving: false, error: toLoadFailure(new Error(SAVE_ERROR)).message }
}

/** The card entered in `case`'s switch state. */
export const seededLinearCard = (c: LinearCase) =>
	LinearCardDef.make({ ...linearCardImpl, init: ($) => $.set({ features: featuresOf(c) }) })
