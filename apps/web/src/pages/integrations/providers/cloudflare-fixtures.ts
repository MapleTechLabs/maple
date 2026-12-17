// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Cloudflare's card on fixture data, for its parity and behaviour tests and the lab. */
import { CloudflareFeatureSwitches } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Layer, Option } from "effect"
import {
	CHIP_ORDER,
	zoneChoicesOf,
} from "../../infra-integrations/model/cloudflare/integration/cloudflare-derive"
import { savedCloudflareFeatures } from "../../infra-integrations/model/cloudflare/integration/update-cloudflare"
import { completedSwitches, initFeatureSwitches, toggledSwitches } from "../model/feature-switches"
import { ShowToast } from "../../../app-requests"
import { LoadChartRuntime } from "../../../queries/chart-env"
import { CloudflareStatus } from "../../../queries/integrations"
import type { ProviderCardProps } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { CloudflareCardDef, cloudflareCardImpl } from "./cloudflare"
import {
	type CloudflareCardModel,
	CloudflareUsage,
	initCloudflareCard,
	PrimeCloudflare,
	RefreshCloudflareUsage,
	SaveCloudflareFeatures,
	SaveCloudflareZones,
} from "./cloudflare-model"
import type { CloudflareCase } from "./cloudflare-states"

export const cloudflareProps = (c: CloudflareCase): ProviderCardProps => ({
	integration: "cloudflare",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: c.grants ?? Policy.allPermissions,
	isStarting: false,
	isAttemptOut: false,
	disconnect: { open: false, isPending: false },
	connectedVersion: 0,
})

const answer = <A, E>(slot: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	slot === undefined ? Effect.never : "ok" in slot ? Effect.succeed(slot.ok) : Effect.fail(slot.failed)

/** The reads answering as `case` has them (never, while loading); writes never answer. */
export const cloudflareLayer = (c: CloudflareCase) =>
	Layer.mergeAll(
		CloudflareStatus.toLayer(() => answer(c.status)),
		CloudflareUsage.toLayer(() => answer(c.usage)),
		LoadChartRuntime.toLayer(() => Effect.succeed({})),
		PrimeCloudflare.toLayer(() => Effect.never),
		RefreshCloudflareUsage.toLayer(() => Effect.void),
		SaveCloudflareZones.toLayer(() => Effect.never),
		SaveCloudflareFeatures.toLayer(() => Effect.never),
		ShowToast.toLayer(() => Effect.void),
		RetryStatuses.toLayer(() => Effect.void),
	)

/** The chip index the Foldkit baseline clicked at (it sends index 1). */
const FILTER_INDEX = 1

const toggledDns = (saved: CloudflareFeatureSwitches) =>
	toggledSwitches(
		initFeatureSwitches,
		saved,
		(switches) => new CloudflareFeatureSwitches({ ...switches, dnsEnabled: !switches.dnsEnabled }),
	).state

/** The card's Model as `case` left it: the board's controls, "Manage zones", a switch saving or refused. */
export const cloudflareModelOf = (c: CloudflareCase): CloudflareCardModel => {
	const status = c.status !== undefined && "ok" in c.status ? c.status.ok : null
	const saved = savedCloudflareFeatures(status)
	const zones = c.zones
	const untick = zones?.untick
	const draft = Arr.map(status === null ? [] : zoneChoicesOf(status), (account) =>
		untick === undefined || account.accountId !== untick.accountId
			? account
			: {
					...account,
					zones: Arr.map(account.zones, (zone) =>
						zone.id === untick.zoneId ? { ...zone, watched: !zone.watched } : zone,
					),
				},
	)
	const features =
		c.featureError !== undefined
			? { ...completedSwitches(toggledDns(saved), c.featureError), draft: null }
			: c.isFeatureSaving === true
				? toggledDns(saved)
				: initFeatureSwitches
	return {
		...initCloudflareCard(),
		...Option.match(Option.fromUndefinedOr(c.zoneFilter), {
			onNone: () => undefined,
			onSome: (zoneFilter) => ({
				zoneFilter: Arr.contains(CHIP_ORDER, zoneFilter) ? zoneFilter : "all",
				zoneFilterIndex: FILTER_INDEX,
			}),
		}),
		...Option.match(Option.fromUndefinedOr(c.zoneSearch), {
			onNone: () => undefined,
			onSome: (zoneSearch) => ({ zoneSearch }),
		}),
		...Option.match(Option.fromUndefinedOr(c.zoneSort), {
			onNone: () => undefined,
			onSome: (zoneSort) => ({
				// One click from the default (requests, high to low): a new column starts low to high, requests flips.
				zoneSort: { key: zoneSort, dir: "asc" as const },
			}),
		}),
		workersExpanded: c.workersExpanded === true,
		...Option.match(Option.fromUndefinedOr(zones), {
			onNone: () => undefined,
			onSome: (zones) => ({
				isZonesOpen: true,
				zoneDraft: draft,
				zoneDraftSearch: zones.search ?? "",
				isSavingZones: zones.isSaving === true,
				zoneSaveError: zones.error ?? null,
			}),
		}),
		features,
	}
}

export const seededCloudflareCard = (c: CloudflareCase) =>
	CloudflareCardDef.make({ ...cloudflareCardImpl, init: ($) => $.set(cloudflareModelOf(c)) })
