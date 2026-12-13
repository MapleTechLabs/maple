// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** PlanetScale's card on fixture data, for its parity and behaviour tests and the lab. */
import * as Policy from "@maple/domain/policy"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr, Effect, Layer, Option } from "effect"
import { initFeatureSwitches, toggledSwitches } from "../model/feature-switches"
import { savedPlanetscaleFeatures } from "../../infra-integrations/model/planetscale/integration/planetscale"
import { ShowToast } from "../../../app-requests"
import { PlanetscaleDatabases, PlanetscaleStatus } from "../../../queries/integrations"
import type { ProviderCardProps } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { PlanetscaleCardDef, planetscaleCardImpl } from "./planetscale"
import {
	initPlanetscaleCard,
	type PlanetscaleCardModel,
	PlanetscaleOrganizations,
	SavePlanetscaleFeatures,
	SelectPlanetscaleOrganization,
	SetPlanetscaleMetricsToken,
} from "./planetscale-model"
import { EXPIRED_WATCH_START, type PlanetscaleCase } from "./planetscale-states"

export const planetscaleProps = (c: PlanetscaleCase): ProviderCardProps => ({
	integration: "planetscale",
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

/** The reads answering as `case` has them (never, while loading); writes never answer. */
export const planetscaleLayer = (c: PlanetscaleCase) =>
	Layer.mergeAll(
		PlanetscaleStatus.toLayer(() => answer(c.status)),
		PlanetscaleDatabases.toLayer(() => answer(c.databases)),
		PlanetscaleOrganizations.toLayer(() => answer(c.picker?.organizations)),
		SelectPlanetscaleOrganization.toLayer(() => Effect.never),
		SavePlanetscaleFeatures.toLayer(() => Effect.never),
		SetPlanetscaleMetricsToken.toLayer(() => Effect.never),
		ShowToast.toLayer(() => Effect.void),
		RetryStatuses.toLayer(() => Effect.void),
	)

/** The card's Model as `case` left it: the picker open and seeded, a switch saving, the watch run out. */
export const planetscaleModelOf = (c: PlanetscaleCase): PlanetscaleCardModel => {
	const status = c.status !== undefined && "ok" in c.status ? c.status.ok : null
	const saved = savedPlanetscaleFeatures(status)
	const target = status?.scrape_target ?? null
	return {
		...initPlanetscaleCard(),
		...Option.match(Option.fromUndefinedOr(c.picker), {
			onNone: () => undefined,
			onSome: (picker) => ({
				isPickerOpen: true,
				selectedOrg: status?.organization ?? null,
				includeBranches: Field.init(picker.include ?? Arr.join(target?.include_branches ?? [], ", ")),
				excludeBranches: Field.init(picker.exclude ?? Arr.join(target?.exclude_branches ?? [], ", ")),
				isSelecting: picker.isSaving === true,
			}),
		}),
		watchStartedAt: c.isWatchExpired === true ? EXPIRED_WATCH_START : null,
		features:
			c.isFeatureSaving === true
				? toggledSwitches(initFeatureSwitches, saved, (switches) => ({
						...switches,
						metricsEnabled: !switches.metricsEnabled,
					})).state
				: initFeatureSwitches,
	}
}

export const seededPlanetscaleCard = (c: PlanetscaleCase) =>
	PlanetscaleCardDef.make({ ...planetscaleCardImpl, init: ($) => $.set(planetscaleModelOf(c)) })
