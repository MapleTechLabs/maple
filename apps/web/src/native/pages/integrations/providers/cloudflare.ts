// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Cloudflare's card on `/integrations?integration=cloudflare`, as `page/infra-integrations/cloudflare/integration`:
 * the OAuth grant and its accounts, the prime after a connect, the zone board and Workers card,
 * "Manage zones", the feature switches, and the 30 s re-reads while a fresh connection settles.
 */
import { Command, Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { CloudflareFeatureSwitches } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { focusToggleGroupItem, toggledValues } from "@maple/views/kit/ToggleGroup"
import { Array as Arr, Clock, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	changedZoneChoices,
	zoneChoicesOf,
} from "../../../../page/infra-integrations/cloudflare/integration/cloudflare-derive"
import type { ZoneChoice } from "../../../../page/infra-integrations/cloudflare/integration/cloudflare"
import { savedCloudflareFeatures } from "../../../../page/infra-integrations/cloudflare/integration/update-cloudflare"
import { ingestPhaseOf } from "../../../../page/infra-integrations/cloudflare/ingest"
import { successOf } from "../../../../page/infra-integrations/kit/success-of"
import { completedSwitches, toggledSwitches } from "../../../../page/integrations/feature-switches"
import { LoadChartRuntime } from "../../../queries/chart-env"
import { CloudflareStatus } from "../../../queries/integrations"
import { type ProviderCardEvent, ProviderCardEvents, ProviderCardProps } from "../detail/provider-card"
import { RetryStatuses } from "../hub-messages"
import { keyedOf } from "../statuses"
import {
	CloudflareCardMessage as Msg,
	CloudflareCardModel,
	CloudflareUsage,
	initCloudflareCard,
	PrimeCloudflare,
	RefreshCloudflareUsage,
	SaveCloudflareFeatures,
	SaveCloudflareZones,
} from "./cloudflare-model"
import { cloudflareCardView } from "./cloudflare-view"
import { CloudflareFlowView, cloudflareFlowSpec } from "./cloudflare-flow"
import { reportFlow } from "../../sources/connect/flow"

export { CloudflareCardMessage } from "./cloudflare-model"

const ZONE_FILTER_LABEL = "Filter zones by status"

export const CloudflareCardDef = Html.component({
	name: "CloudflareCard",
	props: ProviderCardProps,
	model: CloudflareCardModel,
	message: Msg,
	events: ProviderCardEvents,
	queries: {
		status: { query: CloudflareStatus, args: ({ props }) => ({ orgId: props.orgId }) },
		usage: { query: CloudflareUsage, args: ({ props }) => ({ orgId: props.orgId }) },
		// The chart host the sparklines draw with.
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
	},
})

type Impl = Parameters<typeof CloudflareCardDef.make>[0]
type Queries = Parameters<Parameters<typeof CloudflareCardDef.view>[0]>[0]["queries"]

const statusOf = (queries: Queries) => successOf(keyedOf(queries.status).data)
const usageOf = (queries: Queries) => successOf(keyedOf(queries.usage).data)
const canManage = (props: ProviderCardProps) => Policy.can(props.grants, "integrations:manage")

/** The card's clock: its own once a settling tick read one, else the page's. */
const nowOf = (model: CloudflareCardModel, props: ProviderCardProps) => model.clockMs ?? props.nowMs

const reread = RetryStatuses.make({ names: ["cloudflare"] })
const refreshUsage = RefreshCloudflareUsage.make({})
const primeCommand = PrimeCloudflare.make({}).pipe(Command.map((answer) => Msg.CompletedPrime(answer)))

/** Prime once per attempt, unless the last prime found no grant yet. */
const canPrime = (model: CloudflareCardModel) => !model.isPrimed && !model.isPriming
const PRIMING = { isPrimed: true, isPriming: true } as const

/** The stored zone choice per account, as "Manage zones" opens on it. */
const storedZoneChoices = (queries: Queries): ReadonlyArray<ZoneChoice> => {
	const status = statusOf(queries)
	return status === null ? [] : zoneChoicesOf(status)
}

const editAccount = (
	draft: ReadonlyArray<ZoneChoice>,
	accountId: string,
	edit: (account: ZoneChoice) => ZoneChoice,
) => Arr.map(draft, (account) => (account.accountId === accountId ? edit(account) : account))

const saveFeatures = (flag: Parameters<typeof SaveCloudflareFeatures.make>[0]["flag"], enabled: boolean) =>
	SaveCloudflareFeatures.make({ flag, enabled }).pipe(
		Command.match({
			onSuccess: () => Msg.CompletedFeatures({ failure: null }),
			onFailure: (failure) => Msg.CompletedFeatures({ failure }),
		}),
		Command.afterRefetch("10 seconds"),
	)

const saveZones = (accounts: ReadonlyArray<ZoneChoice>) =>
	SaveCloudflareZones.make({ accounts }).pipe(
		Command.match({
			onSuccess: () => Msg.CompletedZones({ failure: null }),
			onFailure: (failure) => Msg.CompletedZones({ failure }),
		}),
	)

const update: Impl["update"] = {
	// Single-select chips: unpressing the active one falls back to All.
	ClickedZoneFilter: ($, { value, index }) =>
		$.evolve({
			zoneFilter: toggledValues([$.model.zoneFilter], value, false)[0] ?? "all",
			zoneFilterIndex: index,
		}),
	ArrowedZoneFilter: ($, { index }) =>
		$.evolve({ zoneFilterIndex: index }).run(
			focusToggleGroupItem(ZONE_FILTER_LABEL, index, Msg.CompletedFocusZoneFilter()),
		),
	CompletedFocusZoneFilter: ($) => $,
	ChangedZoneSearch: ($, { value }) => $.evolve({ zoneSearch: value }),
	// The active column flips; a new one starts high-to-low for traffic, else low-to-high.
	ClickedZoneSort: ($, { key }) => {
		const sort = $.model.zoneSort
		return $.evolve({
			zoneSort:
				key === sort.key
					? { key, dir: sort.dir === "asc" ? "desc" : "asc" }
					: { key, dir: key === "requests" ? "desc" : "asc" },
		})
	},
	ClickedWorkersExpand: ($) => $.evolve({ workersExpanded: !$.model.workersExpanded }),
	// Opening starts the draft from what is stored, so a dismissed edit leaves nothing behind.
	ClickedManageZones: ($) =>
		canManage($.props)
			? $.evolve({
					isZonesOpen: true,
					zoneDraft: storedZoneChoices($.queries),
					zoneDraftSearch: "",
					zoneSaveError: null,
				})
			: $,
	ClosedZones: ($) => ($.model.isSavingZones ? $ : $.evolve({ isZonesOpen: false })),
	ToggledManagedZone: ($, { accountId, zoneId }) =>
		$.evolve({
			zoneDraft: editAccount($.model.zoneDraft, accountId, (account) => ({
				...account,
				zones: Arr.map(account.zones, (zone) =>
					zone.id === zoneId ? { ...zone, watched: !zone.watched } : zone,
				),
			})),
		}),
	ToggledWatchNewZones: ($, { accountId }) =>
		$.evolve({
			zoneDraft: editAccount($.model.zoneDraft, accountId, (account) => ({
				...account,
				watchNewZones: !account.watchNewZones,
			})),
		}),
	// Applies to the zones the name filter shows, so "Select none" then a search picks a few.
	ClickedSetAccountZones: ($, { accountId, watched }) => {
		const query = Str.toLowerCase(Str.trim($.model.zoneDraftSearch))
		return $.evolve({
			zoneDraft: editAccount($.model.zoneDraft, accountId, (account) => ({
				...account,
				zones: Arr.map(account.zones, (zone) =>
					query === "" || Str.includes(query)(Str.toLowerCase(zone.name))
						? { ...zone, watched }
						: zone,
				),
			})),
		})
	},
	ChangedManagedZoneSearch: ($, { value }) => $.evolve({ zoneDraftSearch: value }),
	// Only the accounts whose draft differs are saved; no change just closes.
	SubmittedZoneSettings: ($) => {
		if ($.model.isSavingZones || !canManage($.props)) return $
		const changed = changedZoneChoices(storedZoneChoices($.queries), $.model.zoneDraft)
		return changed.length === 0
			? $.evolve({ isZonesOpen: false })
			: $.evolve({ isSavingZones: true, zoneSaveError: null }).run(saveZones(changed))
	},
	// Success closes (the save re-reads the status and usage); a failure keeps the draft open with
	// its error and re-reads the status, since an earlier account of the save may have landed.
	CompletedZones: ($, { failure }) =>
		failure === null
			? $.evolve({ isSavingZones: false, isZonesOpen: false })
			: $.evolve({ isSavingZones: false, zoneSaveError: failure.message }).run(reread),
	// A switch flips on screen at once and saves; a second toggle waits for the first save.
	ToggledFeature: ($, { flag }) => {
		if (!canManage($.props)) return $
		const saved = savedCloudflareFeatures(statusOf($.queries))
		const step = toggledSwitches(
			$.model.features,
			saved,
			(switches) => new CloudflareFeatureSwitches({ ...switches, [flag]: !switches[flag] }),
		)
		const next = $.evolve({ features: step.state })
		return step.save === null ? next : next.run(saveFeatures(flag, step.save[flag]))
	},
	// The re-read already landed on success; a failure puts the switch back, says why and re-reads.
	CompletedFeatures: ($, { failure }) => {
		const next = $.evolve({
			features: (features) => ({
				...completedSwitches(features, failure?.message ?? null),
				draft: null,
			}),
		})
		return failure === null ? next : next.run(reread)
	},
	// The prime re-reads the status and usage itself.
	CompletedPrime: ($, { isConnected, isOk }) =>
		$.evolve({ isPriming: false, isPrimed: isOk && isConnected }),
	TickedIngest: ($, { nowMs }) => $.evolve({ clockMs: nowMs }).run(reread, refreshUsage),
	// A new attempt primes again.
	StartedAttempt: ($, { attempt }) =>
		attempt <= $.model.seenAttempt ? $ : $.evolve({ seenAttempt: attempt, isPrimed: false }),
	// A closed popup re-reads the usage (the page re-reads the status), then primes in case the grant landed.
	ClosedPopup: ($, { attempt }) => {
		if (attempt <= $.model.seenClosed) return $
		return canPrime($.model)
			? $.evolve({ seenClosed: attempt, ...PRIMING }).run(refreshUsage, primeCommand)
			: $.evolve({ seenClosed: attempt }).run(refreshUsage)
	},
	// The prime runs discovery and a first poll now, then re-reads the status and usage.
	Connected: ($, { version }) => {
		if (version <= $.model.seenConnects) return $
		return canPrime($.model)
			? $.evolve({ seenConnects: version, ...PRIMING }).run(primeCommand)
			: $.evolve({ seenConnects: version })
	},
	// A disconnect (here or elsewhere) re-reads the usage.
	ReadConnection: ($, { isConnected }) => {
		const next = $.evolve({ wasConnected: isConnected })
		return $.model.wasConnected === true && !isConnected ? next.run(refreshUsage) : next
	},
	SparklineEvent: ($) => $,
	ClickedConnect: ($) => $.emit(ProviderCardEvents.ClickedConnect()),
	ClickedDisconnect: ($) => $.emit(ProviderCardEvents.ClickedDisconnect()),
	ClosedDisconnect: ($) => $.emit(ProviderCardEvents.ClosedDisconnect()),
	ConfirmedDisconnect: ($) => $.emit(ProviderCardEvents.ConfirmedDisconnect()),
	ClickedRetry: ($) => $.emit(ProviderCardEvents.ClickedRetryStatus({ name: "cloudflare" })),
	ReportedFlow: ($, { spec }) => $.emit(ProviderCardEvents.ReportedFlow({ spec })),
}

/** A fresh connection still discovering or collecting: its status and usage are re-read. */
export const isSettling = (queries: Queries, nowMs: number): boolean => {
	const phase = ingestPhaseOf(statusOf(queries), usageOf(queries), nowMs)
	return phase !== null && phase.kind !== "live"
}

/** A clock read every 30 s. */
export const settleTicks: Stream.Stream<Msg> = Stream.tick("30 seconds").pipe(
	Stream.drop(1),
	Stream.mapEffect(() => Clock.currentTimeMillis),
	Stream.map((nowMs) => Msg.TickedIngest({ nowMs })),
)

const once = <A>(key: A, isActive: (key: A) => boolean, message: (key: A) => Msg) =>
	isActive(key) ? Stream.make(message(key)) : Stream.empty

const flowInputsOf = (props: ProviderCardProps, model: CloudflareCardModel, queries: Queries) => ({
	props,
	model,
	status: statusOf(queries),
	usage: usageOf(queries),
	nowMs: nowOf(model, props),
})

export const cloudflareCardImpl: Impl = {
	init: ($) =>
		$.set(
			initCloudflareCard({
				connects: $.props.connectedVersion,
				attempt: $.props.connectAttempt ?? 0,
				closed: $.props.closedAttempt ?? 0,
			}),
		),
	update,
	subscriptions: ($) => {
		const status = statusOf($.queries)
		return [
			reportFlow(
				$.props.flow === undefined
					? null
					: cloudflareFlowSpec(flowInputsOf($.props, $.model, $.queries)),
				(spec) => Msg.ReportedFlow({ spec }),
			),
			Subscription.make(
				"cloudflare-settling",
				isSettling($.queries, nowOf($.model, $.props)),
				(active) => (active ? settleTicks : Stream.empty),
			),
			Subscription.make("cloudflare-attempt", $.props.connectAttempt ?? 0, (attempt) =>
				once(
					attempt,
					(n) => n > 0,
					(n) => Msg.StartedAttempt({ attempt: n }),
				),
			),
			Subscription.make("cloudflare-closed", $.props.closedAttempt ?? 0, (attempt) =>
				once(
					attempt,
					(n) => n > 0,
					(n) => Msg.ClosedPopup({ attempt: n }),
				),
			),
			Subscription.make("cloudflare-connected", $.props.connectedVersion, (version) =>
				once(
					version,
					(n) => n > 0,
					(n) => Msg.Connected({ version: n }),
				),
			),
			Subscription.make(
				"cloudflare-connection",
				status === null ? "" : String(status.connected),
				(key) =>
					once(
						key,
						(k) => k !== "",
						(k) => Msg.ReadConnection({ isConnected: k === "true" }),
					),
			),
		]
	},
	view: (h, model) =>
		h.props.flow !== undefined
			? CloudflareFlowView(h, h.props.flow.stage, flowInputsOf(h.props, model, h.queries))
			: cloudflareCardView(h, {
					props: h.props,
					model,
					nowMs: nowOf(model, h.props),
					status: keyedOf(h.queries.status),
					usage: keyedOf(h.queries.usage),
					hasCharts: AsyncResult.isSuccess(h.queries.chartRuntime),
				}),
}

export const CloudflareCard = CloudflareCardDef.make(cloudflareCardImpl)

export const mountCloudflareCard = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => CloudflareCard(h, { key: "cloudflare-card", props, onEmit: onEvent })
