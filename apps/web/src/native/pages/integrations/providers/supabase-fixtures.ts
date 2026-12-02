// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Supabase's card on fixture data, for its parity and behaviour tests and the lab. */
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Layer } from "effect"
import { featureAcross } from "../../../../page/infra-integrations/supabase/integration/supabase-features"
import { ShowToast } from "../../../app-requests"
import { SupabaseMetrics, SupabaseStatus } from "../../../queries/integrations"
import type { ProviderCardProps } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { SetSupabaseSwitch, SupabaseCardDef, supabaseCardImpl, SyncSupabase } from "./supabase"
import { initSupabaseCard, type SupabaseCardModel } from "./supabase-model"
import { STOREFRONT_REF, SUPABASE_CONNECTED, type SupabaseCase } from "./supabase-states"

export const supabaseProps = (c: SupabaseCase): ProviderCardProps => ({
	integration: "supabase",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: c.grants ?? Policy.allPermissions,
	isStarting: c.isStarting === true,
	isAttemptOut: false,
	disconnect: { open: c.dialog !== undefined, isPending: c.dialog === "pending" },
	connectedVersion: 0,
})

const answer = <A, E>(slot: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	slot === undefined ? Effect.never : "ok" in slot ? Effect.succeed(slot.ok) : Effect.fail(slot.failed)

/** The status and rows reads answering as `case` has them (never, while loading); every write succeeds. */
export const supabaseLayer = (c: SupabaseCase) =>
	Layer.mergeAll(
		SupabaseStatus.toLayer(() => answer(c.status)),
		SupabaseMetrics.toLayer(() => answer(c.metrics)),
		SyncSupabase.toLayer(() => Effect.void),
		SetSupabaseSwitch.toLayer(() => Effect.never),
		ShowToast.toLayer(() => Effect.void),
		RetryStatuses.toLayer(() => Effect.void),
	)

/** The writes `case` has in flight: Storefront's Metrics turned off, or Logs flipped on every project. */
const pendingOf = (c: SupabaseCase): SupabaseCardModel["pending"] => {
	if (c.saving === "switch")
		return [{ ref: STOREFRONT_REF, kind: "metrics", enabled: false, isSaved: false }]
	if (c.saving !== "feature") return []
	const across = featureAcross([], SUPABASE_CONNECTED.projects, "logs")
	return Arr.map(across.targets, (ref) => ({
		ref,
		kind: "logs",
		enabled: !across.isChecked,
		isSaved: false,
	}))
}

/** The card's Model as `case` left it. */
export const supabaseModelOf = (c: SupabaseCase): SupabaseCardModel => ({
	...initSupabaseCard(),
	isSyncing: c.isSyncing === true,
	pending: pendingOf(c),
})

export const seededSupabaseCard = (c: SupabaseCase) =>
	SupabaseCardDef.make({ ...supabaseCardImpl, init: ($) => $.set(supabaseModelOf(c)) })
