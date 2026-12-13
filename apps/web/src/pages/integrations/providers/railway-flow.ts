// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Railway in `/sources/new`'s flow (Effect UI), as `railway/integration/flow-railway` and
 * `view-flow-railway`: paste a token, then watch the first sync land. No project filter yet.
 */
import type { Html } from "effect/ui/html"
import type { RailwayIntegrationStatus } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { Number as Num, Array as Arr, Option, Record as Rec } from "effect"
import { catalogEntry } from "../model/catalog"
import { unsyncedEnvironments } from "../../infra-integrations/model/railway/integration/railway"
import {
	connectionTabItem,
	FlowColumns,
	FlowRail,
	FoundChips,
	StatusRow,
	StepCard,
} from "../../../kit/ConnectFlow"
import { type CheckRow, LiveChecklist } from "../../../kit/LiveChecklist"
import { RelativeTime } from "../../../kit/RelativeTime"
import type { FlowSpec, FlowStage } from "../../sources/connect/flow"
import { RailwayCardMessage as Msg, type RailwayCardModel } from "./railway-model"
import { RailwayTokenForm } from "./railway-view"

type H = Html.H<Msg>

/** The token's reach once it works: its workspace, else how much it sees. */
const railwayReach = (status: RailwayIntegrationStatus): string =>
	status.workspaceNames !== null && status.workspaceNames !== ""
		? `Workspace ${status.workspaceNames}`
		: countLabel(status.environments.length, "environment")

const failingOf = (status: RailwayIntegrationStatus) =>
	Arr.filter(status.environments, (environment) => environment.lastError !== null).length

export const railwayFlowSpec = (
	status: RailwayIntegrationStatus | null,
	model: RailwayCardModel,
): FlowSpec => {
	const connected = status !== null && status.connected && !status.authFailed ? railwayReach(status) : null
	const live =
		status === null || !status.connected
			? "pending"
			: status.authFailed || failingOf(status) > 0
				? "attention"
				: unsyncedEnvironments(status) > 0 || status.lastSyncedAt === null
					? "pending"
					: "healthy"
	return {
		stages: ["connect", "live"],
		connected,
		chosen: null,
		live,
		hint: {
			connect: model.connect.isSubmitting
				? "Waiting for the check to finish."
				: connected === null
					? "Paste a token to continue."
					: "Token checked. Next, go live.",
			choose: "",
			live:
				live === "healthy"
					? "Live. Maple syncs every 5 minutes."
					: live === "attention"
						? "Saved, but Railway is failing. Fix the token or the environment below."
						: "Saved. Safe to leave while the backfill runs.",
		},
	}
}

const DOCS_HREF = catalogEntry("railway").docsUrl

const ReadsRail = (h: H) =>
	FlowRail(h, {
		eyebrow: "What Maple reads",
		items: [
			{
				icon: "LayersIcon",
				title: "Projects, environments, services",
				detail: "Each service is tracked per environment",
			},
			{ icon: "MicrochipIcon", title: "Resources", detail: "CPU and memory per replica" },
			{
				icon: "NetworkNodesIcon",
				title: "Network and disk",
				detail: "Traffic in and out, volume and ephemeral disk",
			},
			{
				icon: "ClockIcon",
				title: "Last hour, then every 5 minutes",
				detail: "Sampled each minute, so charts start full",
			},
		],
		trust: "Maple only reads metrics with this token and never changes anything in Railway. Delete the token in Railway to revoke access.",
		timeNote: "Takes about 1 minute",
		docs: DOCS_HREF === undefined ? null : { label: "Railway setup docs", href: DOCS_HREF },
	})

const ShowsUpRail = (h: H) =>
	FlowRail(h, {
		eyebrow: "Where it shows up",
		items: [
			{
				icon: "ServerIcon",
				title: "Infrastructure, Railway",
				detail: "One row per environment and service",
			},
			{
				icon: "ChartLineIcon",
				title: "Next to your traces",
				detail: "Matched on the Railway service name",
			},
			connectionTabItem("Sync now, Update credential, Disconnect"),
		],
		timeNote: "First live sample within 5 minutes",
		docs: DOCS_HREF === undefined ? null : { label: "Docs", href: DOCS_HREF },
	})

/** Each project the token sees, with how many services it has. */
const ProjectChips = (h: H, status: RailwayIntegrationStatus) => {
	const services = Arr.reduce<(typeof status.environments)[number], Record<string, number>>(
		status.environments,
		{},
		(acc, environment) => ({
			...acc,
			[environment.projectName]: Num.sum(acc[environment.projectName] ?? 0, environment.serviceCount),
		}),
	)
	return FoundChips(
		h,
		Arr.map(Rec.toEntries(services), ([project, count]) => ({
			label: project,
			detail: countLabel(count, "service"),
		})),
	)
}

/** "Workspace Acme, 2 environments", or just the count when the token has no workspace name. */
const statusLine = (status: RailwayIntegrationStatus): string => {
	const count = countLabel(status.environments.length, "environment")
	const reach = railwayReach(status)
	return reach === count ? count : `${reach}, ${count}`
}

const ConnectStep = (h: H, model: RailwayCardModel, status: RailwayIntegrationStatus | null) => {
	const isConnected = status !== null && status.connected && !status.authFailed
	const showsForm = !isConnected || model.isRotating
	return FlowColumns(
		h,
		[
			StepCard(h, { icon: "KeyIcon", title: "Paste a Railway API token", note: "Encrypted at rest" }, [
				showsForm
					? RailwayTokenForm(h, model.connect, {
							mode: isConnected ? "rotate" : "connect",
							canCancel: isConnected,
						})
					: Button(h, { variant: "outline", size: "sm", className: "w-fit" }, [
							"Use a different token",
						]).on("click", Msg.ClickedRotate()),
			]),
			model.connect.isSubmitting
				? StatusRow(h, {
						tone: "working",
						text: "Checking the token and pulling the last hour of metrics…",
					})
				: isConnected && status !== null
					? StatusRow(
							h,
							{ tone: "ok", text: `Token works. ${statusLine(status)}.` },
							status.environments.length === 0 ? [] : [ProjectChips(h, status)],
						)
					: StatusRow(h, {
							tone: "idle",
							text: "Paste a token. Maple checks it and pulls the last hour right away.",
						}),
		],
		ReadsRail(h),
	)
}

const liveRows = (
	h: H,
	status: RailwayIntegrationStatus,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
): ReadonlyArray<CheckRow<Msg>> => {
	const total = status.environments.length
	const failing = failingOf(status)
	const queued = unsyncedEnvironments(status)
	const synced = Num.subtract(Num.subtract(total, queued), failing)
	const services = Arr.reduce(status.environments, 0, (sum, environment) =>
		Num.sum(sum, environment.serviceCount),
	)
	const firstError = Arr.findFirst(
		status.environments,
		(environment) => environment.lastError !== null,
	).pipe(
		Option.flatMapNullishOr((found) => found.lastError),
		Option.getOrElse(() => ""),
	)
	return [
		status.authFailed
			? {
					state: "failed",
					title: "Token rejected",
					detail: "Railway rejected the saved token, so polling is paused. Go back and paste a new one.",
				}
			: { state: "done", title: "Token works", detail: railwayReach(status) },
		total === 0
			? {
					state: "failed",
					title: "No environments found",
					detail: "This token can't see any projects yet.",
				}
			: {
					state: "done",
					title: `${countLabel(total, "environment")} found`,
					detail: `${countLabel(services, "service")}. PR environments are skipped.`,
				},
		failing > 0
			? {
					state: "failed",
					title: "Backfilling the last hour",
					detail: `${countLabel(failing, "environment")} failed: ${firstError}`,
				}
			: queued > 0
				? {
						state: "working",
						title: "Backfilling the last hour",
						detail: `${synced} of ${total} environments synced`,
					}
				: {
						state: "done",
						title: "Backfilled the last hour",
						detail: countLabel(total, "environment"),
					},
		status.lastSyncedAt === null
			? { state: "waiting", title: "First live sample", detail: "Next sync within 5 minutes" }
			: {
					state: "done",
					title: "Syncing every 5 minutes",
					meta: RelativeTime(h, {
						value: status.lastSyncedAt,
						nowMs: clock.nowMs,
						timeZone: clock.timeZone,
						prefix: "synced",
					}),
				},
	]
}

const LiveStep = (
	h: H,
	status: RailwayIntegrationStatus | null,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
) =>
	FlowColumns(
		h,
		[
			LiveChecklist(h, {
				saved: "Saved as a source. Safe to leave; syncing keeps running.",
				rows:
					status === null || !status.connected
						? [{ state: "waiting", title: "Waiting for Railway's status" }]
						: liveRows(h, status, clock),
			}),
		],
		ShowsUpRail(h),
	)

export const RailwayFlowView = (
	h: H,
	inputs: Readonly<{
		stage: FlowStage
		model: RailwayCardModel
		status: RailwayIntegrationStatus | null
		nowMs: number
		timeZone: string
	}>,
) =>
	inputs.stage === "live"
		? LiveStep(h, inputs.status, { nowMs: inputs.nowMs, timeZone: inputs.timeZone })
		: ConnectStep(h, inputs.model, inputs.status)
