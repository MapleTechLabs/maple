// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Cloudflare in `/sources/new`'s flow (Effect UI), as `cloudflare/integration/flow-cloudflare` and
 * `view-flow-cloudflare`: approve on Cloudflare's consent screen, switch on what to collect, then
 * watch the poller find zones and Workers and fill in the first data.
 */
import type { Html } from "@effect/ui/html"
import type { CloudflareIntegrationStatus, CloudflareUsageResponse } from "@maple/domain/http"
import { INTEGRATION_FEATURES } from "@maple/domain/integration-features"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { OutlinedBox } from "../../../kit/ConnectFlowParts"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import {
	accountErrorOf,
	type ConnectedAccountEntry,
	connectedAccountsOf,
	workerServicesOf,
} from "../../../../page/infra-integrations/cloudflare/integration/cloudflare-derive"
import { savedCloudflareFeatures } from "../../../../page/infra-integrations/cloudflare/integration/update-cloudflare"
import { ingestPhaseOf } from "../../../../page/infra-integrations/cloudflare/ingest"
import {
	type CloudflareIngestPhase,
	describeCloudflareIngestPhase,
	FIRST_DATA_MINUTES,
} from "../../../../page/infra-integrations/cloudflare/ingest-phase"
import { catalogEntry } from "../../../../page/integrations/catalog"
import { shownSwitches } from "../../../../page/integrations/feature-switches"
import {
	CHANGE_LATER_NOTE,
	connectionTabItem,
	FlowColumns,
	FlowRail,
	StatusRow,
	StepCard,
} from "../../../kit/ConnectFlow"
import { FeatureList } from "../../../kit/FeatureList"
import { type CheckRow, LiveChecklist } from "../../../kit/LiveChecklist"
import type { FlowSpec, FlowStage, LiveHealth } from "../../sources/connect/flow"
import { manageLockOf, type ProviderCardProps } from "../detail/provider-card"
import { type CloudflareCardModel, CloudflareCardMessage as Msg } from "./cloudflare-model"
import { featureRows } from "./cloudflare-view"

type H = Html.H<Msg>

export type CloudflareFlowInputs = Readonly<{
	props: ProviderCardProps
	model: CloudflareCardModel
	status: CloudflareIntegrationStatus | null
	usage: CloudflareUsageResponse | null
	nowMs: number
}>

/** The accounts the grant reached: the one name, or how many. */
const reachOf = (status: CloudflareIntegrationStatus): string => {
	const accounts = connectedAccountsOf(status)
	const only = accounts.length === 1 ? accounts[0] : undefined
	return only !== undefined
		? (only.accountName ?? only.accountId)
		: accounts.length === 0
			? (status.accountName ?? "Cloudflare account")
			: countLabel(accounts.length, "account")
}

const phaseOf = (inputs: CloudflareFlowInputs) => ingestPhaseOf(inputs.status, inputs.usage, inputs.nowMs)

const liveOf = (
	status: CloudflareIntegrationStatus | null,
	phase: CloudflareIngestPhase | null,
): LiveHealth =>
	status === null || !status.connected
		? "pending"
		: !status.analyticsCapable || accountErrorOf(status) !== null || phase?.kind === "stalled"
			? "attention"
			: phase?.kind === "live"
				? "healthy"
				: "pending"

/** How many of the grant's features are switched on, as the card shows them. */
const featuresOn = (model: CloudflareCardModel, status: CloudflareIntegrationStatus): number => {
	const shown = shownSwitches(model.features, savedCloudflareFeatures(status))
	return Arr.filter(INTEGRATION_FEATURES.cloudflare, (spec) => shown[`${spec.id}Enabled`]).length
}

export const cloudflareFlowSpec = (inputs: CloudflareFlowInputs): FlowSpec => {
	const status = inputs.status
	const isConnected = status !== null && status.connected
	const connected = isConnected ? reachOf(status) : null
	const accounts = isConnected ? Math.max(connectedAccountsOf(status).length, 1) : 0
	const live = liveOf(status, phaseOf(inputs))
	const on = isConnected ? featuresOn(inputs.model, status) : 0
	return {
		stages: ["connect", "choose", "live"],
		connected,
		chosen: on > 0 ? `${on} of ${INTEGRATION_FEATURES.cloudflare.length} features` : null,
		live,
		hint: {
			connect:
				connected !== null
					? `${countLabel(accounts, "account")} found`
					: inputs.props.isAttemptOut
						? "Waiting for you to approve in Cloudflare."
						: "Authorize to continue.",
			choose: on > 0 ? "Saved as you switch. Next, go live." : "Turn on at least one feature.",
			live:
				live === "healthy"
					? "Cloudflare is live."
					: isConnected && !status.analyticsCapable
						? "Saved. Collection starts once access is updated."
						: "Saved. Checks keep running if you leave.",
		},
	}
}

const DOCS_HREF = catalogEntry("cloudflare").docsUrl

const ReadsRail = (h: H) =>
	FlowRail(h, {
		eyebrow: "What Maple reads",
		items: [
			{
				icon: "ChartBarIcon",
				title: "Zone analytics",
				detail: "Requests, cache hit rate and errors per zone",
			},
			{
				icon: "BracketsCurlyIcon",
				title: "Workers",
				detail: "Invocations, errors and CPU time, on the service map",
			},
			{ icon: "ShieldIcon", title: "DNS and firewall", detail: "DNS queries, WAF and firewall events" },
		],
		trust: "Read-only. No agents or Logpush setup. Maple never changes DNS, rules or Workers. Revoke any time in Cloudflare under My Profile, API Tokens.",
		timeNote: "Takes about 1 minute",
		docs: DOCS_HREF === undefined ? null : { label: "Setup docs", href: DOCS_HREF },
	})

const ShowsUpRail = (h: H) =>
	FlowRail(h, {
		eyebrow: "Where it shows up",
		items: [
			{
				icon: "ServerIcon",
				title: "Infrastructure, Cloudflare",
				detail: "One row per zone and Worker",
			},
			{
				icon: "NetworkNodesIcon",
				title: "Service map",
				detail: "Workers appear as nodes once they serve traffic",
			},
			connectionTabItem("Reconnect, Disconnect"),
		],
		trust: "Maple reads through the OAuth grant; no Logpush jobs, Workers or rules are created.",
		timeNote: `First data within ${FIRST_DATA_MINUTES} minutes`,
		docs: DOCS_HREF === undefined ? null : { label: "Docs", href: DOCS_HREF },
	})

const ConnectButton = (h: H, props: ProviderCardProps, label: string, variant?: "outline") =>
	Button(
		h,
		{
			size: variant === undefined ? undefined : "sm",
			variant,
			className: "w-fit",
			isDisabled: props.isStarting,
			isLoading: props.isStarting,
		},
		variant === undefined ? [Icon(h, "CloudflareBrandIcon"), label] : [label],
	).on("click", Msg.ClickedConnect())

const AccountList = (h: H, accounts: ReadonlyArray<ConnectedAccountEntry>) =>
	OutlinedBox(h, { as: "ul" })
		.attrs({ "aria-label": "Cloudflare accounts" })
		.children(
			Arr.map(accounts, (account) =>
				HStack(h, {
					gap: "3",
					align: "center",
					as: "li",
					className: "border-t border-border-subtle px-3.5 py-2.5 first:border-t-0",
				}).children(
					Icon(h, account.revoked ? "CircleWarningIcon" : "CircleCheckIcon", {
						size: 14,
						className: account.revoked
							? "shrink-0 text-severity-error"
							: "shrink-0 text-severity-info",
					}),
					VStack(h, { shrink: true, grow: true }).children(
						TruncatedText(h, {
							text: account.accountName ?? account.accountId,
							className: "text-sm",
						}),
						Typography(h, { size: "xs", tone: "muted" }).children(
							account.revoked
								? "Access revoked"
								: account.analyticsCapable
									? countLabel(account.zoneCount, "zone")
									: `${countLabel(account.zoneCount, "zone")}, analytics access missing`,
						),
					),
					TruncatedText(h, {
						text: account.accountId,
						mono: true,
						className: "max-w-32 text-2xs text-muted-foreground",
					}),
				),
			),
		)

/** "2 accounts, 12 zones and 7 Workers": Workers come from the usage read once it lands. */
const foundLine = (status: CloudflareIntegrationStatus, usage: CloudflareUsageResponse | null): string => {
	const accounts = Math.max(connectedAccountsOf(status).length, 1)
	const workers = workerServicesOf(usage).length
	const parts = [
		countLabel(accounts, "account"),
		countLabel(status.zones.length, "zone"),
		...(workers > 0 ? [countLabel(workers, "Worker")] : []),
	]
	return parts.length === 3 ? `${parts[0]}, ${parts[1]} and ${parts[2]}` : Arr.join(parts, " and ")
}

const Muted = (h: H, text: string) => Typography(h, { size: "sm", tone: "muted", as: "p" }).children(text)

const ConnectStep = (h: H, inputs: CloudflareFlowInputs) => {
	const { status, usage, props } = inputs
	const isConnected = status !== null && status.connected
	const isWaiting = props.isAttemptOut && !isConnected
	const discovering = isConnected && status.zones.length === 0 && status.workers === null
	return FlowColumns(
		h,
		[
			StepCard(
				h,
				{
					icon: "CloudflareBrandIcon",
					title: isConnected ? "Cloudflare authorized" : "Authorize Cloudflare",
					note: "Read-only",
				},
				isConnected
					? [
							Muted(
								h,
								"Maple can read these accounts. Zones and Workers are found on their own.",
							),
							AccountList(h, connectedAccountsOf(status)),
							HStack(h, { gap: "3", wrap: true }).children(
								ConnectButton(h, props, "Authorize again", "outline"),
								Typography(h, { size: "xs", tone: "muted" }).children(
									"Missing an account? Authorize again and tick it in Cloudflare.",
								),
							),
						]
					: [
							Muted(
								h,
								"Cloudflare opens in a new window. Sign in, pick the accounts Maple may read and approve.",
							),
							ConnectButton(h, props, "Connect Cloudflare"),
						],
			),
			isWaiting
				? StatusRow(h, { tone: "working", text: "Waiting for you to approve in Cloudflare…" })
				: !isConnected
					? StatusRow(h, {
							tone: "idle",
							text: "Not authorized yet. This step completes on its own when you approve in Cloudflare.",
						})
					: discovering
						? StatusRow(h, {
								tone: "working",
								text: `Authorized ${reachOf(status)}. Finding zones and Workers…`,
							})
						: StatusRow(h, {
								tone: "ok",
								text: `Authorized. ${foundLine(status, usage)} found.`,
							}),
		],
		ReadsRail(h),
	)
}

const accessRow = (status: CloudflareIntegrationStatus): CheckRow<Msg> => {
	const error = accountErrorOf(status)
	if (error !== null) return { state: "failed", title: "Access lost", detail: error.summary }
	if (!status.analyticsCapable)
		return {
			state: "failed",
			title: "Access works: partly",
			detail: "Cloudflare granted zone access but not analytics, so traffic numbers cannot be read yet.",
		}
	return { state: "done", title: "Access works", detail: `Read access to ${reachOf(status)}` }
}

const resourceRows = (
	status: CloudflareIntegrationStatus,
	usage: CloudflareUsageResponse | null,
	phase: CloudflareIngestPhase | null,
): ReadonlyArray<CheckRow<Msg>> => {
	if (status.zones.length === 0 && status.workers === null)
		return [
			phase?.kind === "stalled"
				? {
						state: "failed",
						title: "No zones or Workers found",
						detail: "The grant covers no zones or Workers. Authorize again and tick an account that has them.",
					}
				: {
						state: "working",
						title: "Finding zones and Workers",
						detail: describeCloudflareIngestPhase({ kind: "discovering" }).description,
					},
		]
	const enabled = Arr.filter(status.zones, (zone) => zone.enabled && zone.watched !== false).length
	const workers = workerServicesOf(usage).length
	return [
		{
			state: "done",
			title: `Zones found: ${status.zones.length}`,
			detail: enabled === status.zones.length ? "Watching all of them" : `Watching ${enabled}`,
		},
		...(status.workers === null
			? []
			: [
					{
						state: "done",
						title: workers > 0 ? `Workers found: ${workers}` : "Workers",
						detail: "Added to the service map as they serve traffic",
					} satisfies CheckRow<Msg>,
				]),
	]
}

const dataRow = (
	h: H,
	status: CloudflareIntegrationStatus,
	usage: CloudflareUsageResponse | null,
	phase: CloudflareIngestPhase | null,
): CheckRow<Msg> => {
	if (!status.analyticsCapable || accountErrorOf(status) !== null)
		return {
			state: "waiting",
			title: "Backfill and first data",
			detail: "Starts on its own within a minute of updating access",
		}
	if (phase === null || phase.kind === "discovering")
		return { state: "waiting", title: "Backfill the last 24 hours" }
	const described = describeCloudflareIngestPhase(phase)
	switch (phase.kind) {
		case "collecting":
		case "partial":
			return { state: "working", title: described.title, detail: described.description }
		case "backfilling":
			return {
				state: "working",
				title: described.title,
				detail: "Live data is already flowing. Older windows arrive a few at a time.",
				extra: Meter(h, {
					value: phase.progress,
					label: "Backfill progress",
					className: "mt-1 max-w-sm",
				}),
			}
		case "stalled":
			return { state: "failed", title: described.title, detail: described.description }
		case "live":
			return {
				state: "done",
				title: "Backfilled the last 24 hours",
				detail:
					usage === null
						? null
						: `${formatNumber(usage.totalRequests)} requests in the last 24 hours`,
			}
	}
}

const liveRow = (phase: CloudflareIngestPhase | null): CheckRow<Msg> =>
	phase?.kind === "live" || phase?.kind === "backfilling"
		? { state: "done", title: "Live", detail: "Maple polls every 5 minutes" }
		: {
				state: "waiting",
				title: "Live",
				detail: "First live batch per signal. Cloudflare publishes every 5 minutes.",
			}

/** Missing analytics scopes: the one thing left to do, with the way to do it. */
const UpdateAccess = (h: H, props: ProviderCardProps) =>
	Alert(h, { variant: "warn" }).children(
		Icon(h, "CircleWarningIcon"),
		AlertTitle(h).children("Update access to collect analytics"),
		AlertDescription(h).children(
			"Maple can see your zones and Workers, but the Cloudflare grant is missing the analytics permission, so traffic numbers cannot be read yet. This usually happens when a box was unticked on the consent screen.",
		),
		AlertAction(h).children(ConnectButton(h, props, "Update access")),
	)

const LiveStep = (h: H, inputs: CloudflareFlowInputs) => {
	const { status, usage } = inputs
	const phase = phaseOf(inputs)
	return FlowColumns(
		h,
		[
			status !== null && status.connected && !status.analyticsCapable
				? UpdateAccess(h, inputs.props)
				: null,
			LiveChecklist(h, {
				saved: "Saved as a source. Safe to leave; collection keeps running.",
				title: phase?.kind === "live" ? "Cloudflare is live" : "Going live",
				rows:
					status === null || !status.connected
						? [{ state: "waiting", title: "Waiting for Cloudflare's status" }]
						: [
								accessRow(status),
								...resourceRows(status, usage, phase),
								dataRow(h, status, usage, phase),
								liveRow(phase),
							],
			}),
		],
		ShowsUpRail(h),
	)
}

/** Choose data: the feature switches, saved as they flip. */
const ChooseStep = (h: H, inputs: CloudflareFlowInputs) => {
	const { status, model } = inputs
	const error = model.features.error
	return FlowColumns(
		h,
		[
			StepCard(h, { icon: "ChartBarIcon", title: "Choose what to collect", note: CHANGE_LATER_NOTE }, [
				Muted(
					h,
					"Each feature is its own stream. Turning one off stops it and keeps what was already collected.",
				),
				status === null || !status.connected
					? Muted(h, "Authorize Cloudflare first.")
					: FeatureList(h, {
							idPrefix: "cloudflare-choose",
							rows: featureRows(model, status),
							lockReason: manageLockOf(inputs.props),
						}),
			]),
			error === null ? null : StatusRow(h, { tone: "error", text: `Couldn't save: ${error}` }),
		],
		ReadsRail(h),
	)
}

export const CloudflareFlowView = (h: H, stage: FlowStage, inputs: CloudflareFlowInputs) =>
	stage === "live"
		? LiveStep(h, inputs)
		: stage === "choose"
			? ChooseStep(h, inputs)
			: ConnectStep(h, inputs)
