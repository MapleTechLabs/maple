import type { SupabaseIntegrationStatus } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr } from "effect"
import { AsyncData } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { AppRoute, hrefOf } from "../../../../route/index"
import { button, linkButton } from "@maple/views/ui/button"
import { badge } from "@maple/views/ui/display"
import { icon } from "@maple/views/ui/icon"
import { switchControl } from "@maple/views/ui/switch"
import { columnHead, dataTable, dataTableEmpty } from "../../../kit/data-table"
import { relativeTime } from "../../../kit/relative-time"
import { healthPill, isReadPending, lifecycleOf, projectHealth } from "../health"
import type { SupabaseProjectRow } from "../model"
import { SUPABASE_BRAND, SUPABASE_NOT_CONFIGURED } from "../connect"
import { integrationNotice } from "../../../integrations/kit/notice"
import { Message } from "../../../integrations/message"
import { manageLock, type Model } from "../../../integrations/model"
import { SupabaseMessage, type SupabaseSwitchKind } from "./supabase"
import { featureAcross, projectSwitches } from "./supabase-features"
import { INTEGRATION_FEATURES, type IntegrationFeatureId } from "@maple/domain/integration-features"
import { type FeatureRow, featureList, featurePanel } from "../../../kit/feature-list"
import {
	connectedIntegrationCard,
	disconnectButton,
	integrationActions,
	integrationAlertNotice,
	integrationErrorNotice,
	integrationStatusCard,
} from "../../../integrations/view-integration-card"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack, hstackClass, vstack } from "@maple/views/ui/stack"
import { stripClass } from "@maple/views/ui/rule"
import { columnClass } from "@maple/views/ui/column"

// The Supabase card: connect, then the organization's projects and their switches.

type H = HtmlBuilder<Message>
type Project = SupabaseIntegrationStatus["projects"][number]
type Drain = Project["logDrains"][number]

type Metrics = Model["supabaseCard"]["metrics"]

/** A Supabase message, as the hub carries it. */
export const toHub = (message: SupabaseMessage): Message => Message.GotSupabaseMessage({ message })

/** The project's metrics row, or `null` while the rows load, failed, or hold none for it. */
export const metricsRowOf = (metrics: Metrics, ref: string): SupabaseProjectRow | null =>
	Option.getOrNull(
		Option.flatMap(AsyncData.getData(metrics.data), (rows) =>
			Arr.findFirst(rows, (row) => row.projectRef === ref),
		),
	)

/** "metrics 23s · logs 41s": each switched-on source's freshness, or why it has none yet. */
export const lastDataLabel = (
	h: H,
	project: Project,
	metrics: Metrics,
	row: SupabaseProjectRow | null,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
): ReadonlyArray<Html | string> => {
	if (lifecycleOf(project.status)._tag === "Paused") return ["resumes when unpaused"]
	const metricsPart: ReadonlyArray<Html | string> = !project.metricsEnabled
		? []
		: row !== null && row.lastSeen !== ""
			? [relativeTime(h, { value: row.lastSeen, ...clock, variant: "short", prefix: "metrics" })]
			: AsyncData.isSuccess(metrics.data)
				? ["waiting for first scrape"]
				: AsyncData.isFailure(metrics.data)
					? ["metrics unavailable"]
					: []
	const logsPart: ReadonlyArray<Html | string> = project.logDrainEnabled
		? [project.logDrainError === null ? "logs via drain" : "drain broken"]
		: !project.logsEnabled
			? []
			: project.logsLastPolledAt === null
				? ["logs waiting for first poll"]
				: [
						relativeTime(h, {
							value: project.logsLastPolledAt,
							...clock,
							variant: "short",
							prefix: "logs",
						}),
					]
	const parts = [...metricsPart, ...logsPart]
	if (parts.length === 0) return project.metricsEnabled ? [] : ["not collected"]
	return Arr.flatMap(parts, (part, index) => (index === 0 ? [part] : [" · ", part]))
}

const projectSwitch = (
	h: H,
	options: Readonly<{
		id: string
		isChecked: boolean
		isDisabled: boolean
		label: string
		onToggle: Message
	}>,
): Html =>
	hstack(
		h,
		{ align: "stretch", justify: "end", as: "span", className: "w-20 shrink-0" },
		switchControl(h, {
			id: options.id,
			inputId: `${options.id}-input`,
			isChecked: options.isChecked,
			isDisabled: options.isDisabled,
			ariaLabel: options.label,
			onToggle: options.onToggle,
		}),
	)

/** "soc2-archive (datadog, US1)"; a drain to Maple says so instead of naming our host. */
const drainLabel = (project: Project, drain: Drain): string =>
	drain.managedByMaple
		? project.logDrainEnabled
			? "Maple (managed here)"
			: "Maple (left over; turning the drain on replaces it)"
		: drain.toMaple
			? `${drain.name} (already sends to Maple)`
			: `${drain.name} (${drain.destination === null ? drain.backendType : `${drain.backendType}, ${drain.destination}`})`

/** A drain to Maple set up in Supabase: it already delivers, and a managed one would double it. */
const manualMapleDrain = (project: Project): Drain | undefined =>
	Option.getOrUndefined(Arr.findFirst(project.logDrains, (drain) => drain.toMaple && !drain.managedByMaple))

const noteLine = (h: H, text: string, tone: "muted" | "error"): Html =>
	h.span(
		[
			h.Class(
				cn(
					"line-clamp-1 text-2xs [overflow-wrap:anywhere]",
					tone === "error" ? "text-severity-error" : "text-muted-foreground",
				),
			),
			h.Title(text),
		],
		[text],
	)

/** The project's Metrics, Logs and Drain switches, shared by the card and the flow's Choose data. */
export const supabaseProjectSwitches = (h: H, model: Model, project: Project): ReadonlyArray<Html> => {
	const { isLocked, values } = projectSwitches(model.supabaseCard.pending, project)
	const { metrics: metricsEnabled, logs: logsEnabled, drain: drainEnabled } = values
	const manual = manualMapleDrain(project)
	return [
		projectSwitch(h, {
			id: `supabase-metrics-${project.ref}`,
			isChecked: metricsEnabled,
			isDisabled: isLocked,
			label: `Collect metrics for ${project.name}`,
			onToggle: toHub(
				SupabaseMessage.ToggledSwitch({
					ref: project.ref,
					kind: "metrics",
					enabled: !metricsEnabled,
				}),
			),
		}),
		projectSwitch(h, {
			id: `supabase-logs-${project.ref}`,
			isChecked: logsEnabled,
			// A drain already delivers the project's logs; polling too would store them twice.
			// Polling already on can always be turned off.
			isDisabled: isLocked || (!logsEnabled && (drainEnabled || manual !== undefined)),
			label: `Collect logs for ${project.name}`,
			onToggle: toHub(
				SupabaseMessage.ToggledSwitch({ ref: project.ref, kind: "logs", enabled: !logsEnabled }),
			),
		}),
		projectSwitch(h, {
			id: `supabase-drain-${project.ref}`,
			isChecked: drainEnabled,
			isDisabled: isLocked || (manual !== undefined && !drainEnabled),
			label:
				manual === undefined
					? `Send ${project.name}'s logs through a Supabase log drain`
					: `${project.name} already sends logs to Maple through the drain ${manual.name}`,
			onToggle: toHub(
				SupabaseMessage.ToggledSwitch({ ref: project.ref, kind: "drain", enabled: !drainEnabled }),
			),
		}),
	]
}

/** The drains Supabase lists and the last drain or logs error, under the project's name. */
export const supabaseProjectNotes = (h: H, project: Project): ReadonlyArray<Html> => [
	...(project.logDrains.length > 0
		? [
				noteLine(
					h,
					`Drains: ${Arr.join(
						Arr.map(project.logDrains, (drain) => drainLabel(project, drain)),
						", ",
					)}`,
					"muted",
				),
			]
		: []),
	...(project.logDrainEnabled && project.logDrainError !== null
		? [noteLine(h, `Drain: ${project.logDrainError}`, "error")]
		: []),
	...(project.logsEnabled && project.logsError !== null
		? [noteLine(h, `Logs: ${project.logsError}`, "error")]
		: []),
]

const projectRow = (h: H, model: Model, project: Project, timeZone: string): Html => {
	const row = metricsRowOf(model.supabaseCard.metrics, project.ref)
	const isPaused = lifecycleOf(project.status)._tag === "Paused"
	return h.div(
		[
			h.Key(project.ref),
			h.Class(
				cn(
					hstackClass({
						gap: "4",
						className: typographyClass({
							size: "sm",
							className: stripClass("row"),
						}),
					}),
					isPaused && "opacity-60",
				),
			),
		],
		[
			vstack(h, { grow: true, as: "span", className: "w-0 min-w-48" }, [
				typography(h, { truncate: true, attributes: [h.Title(project.name)] }, [project.name]),
				typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true }, [
					project.region === "" ? project.ref : `${project.ref} · ${project.region}`,
				]),
				...supabaseProjectNotes(h, project),
			]),
			hstack(h, { align: "stretch", as: "span", className: "w-24 shrink-0" }, [
				healthPill(
					h,
					projectHealth(project.status, row, isReadPending(model.supabaseCard.metrics.data)),
				),
			]),
			h.span(
				[h.Class("w-48 shrink-0 truncate font-mono text-2xs text-muted-foreground")],
				lastDataLabel(h, project, model.supabaseCard.metrics, row, { nowMs: model.nowMs, timeZone }),
			),
			...supabaseProjectSwitches(h, model, project),
		],
	)
}

const projectsTable = (h: H, model: Model, status: SupabaseIntegrationStatus, timeZone: string): Html =>
	dataTable(
		h,
		{ ariaLabel: "Supabase projects" },
		[
			columnHead(h, { label: "Project", width: columnClass({ min: "48" }) }),
			columnHead(h, { label: "Status", width: "w-24" }),
			columnHead(h, { label: "Last data", width: "w-48" }),
			columnHead(h, { label: "Metrics", width: "w-20", align: "right" }),
			columnHead(h, { label: "Logs", width: "w-20", align: "right" }),
			columnHead(h, { label: "Drain", width: "w-20", align: "right" }),
		],
		status.projects.length === 0
			? [
					dataTableEmpty(h, ["No projects in this organization yet"], {
						description: "Sync after creating one.",
					}),
				]
			: Arr.map(status.projects, (project) => projectRow(h, model, project, timeZone)),
	)

/** The Features row's switch kind, by catalog id. */
const FEATURE_KIND = {
	metrics: "metrics",
	logs: "logs",
	logDrain: "drain",
} as const satisfies Record<IntegrationFeatureId<"supabase">, SupabaseSwitchKind>

/** Each feature across the organization's projects: a switch sets it on every project. */
export const supabaseFeatures = (
	h: H,
	model: Model,
	status: SupabaseIntegrationStatus,
	place: "card" | "flow" = "card",
): Html => {
	const rows: ReadonlyArray<FeatureRow<Message>> = Arr.map(INTEGRATION_FEATURES.supabase, (spec) => {
		const kind = FEATURE_KIND[spec.id]
		const across = featureAcross(model.supabaseCard.pending, status.projects, kind)
		return {
			spec,
			isChecked: across.isChecked,
			isDisabled: across.isSaving || across.targets.length === 0,
			onToggle: toHub(SupabaseMessage.ToggledFeature({ kind })),
			note: across.isSaving
				? { _tag: "Pending", text: "Saving" }
				: {
						_tag: "Info",
						text:
							across.blockedReason ??
							`${across.onCount} of ${countLabel(across.total, "project")}`,
					},
		}
	})
	const lockReason = manageLock(model)
	return place === "card"
		? featurePanel(h, { idPrefix: "supabase-feature", rows, error: null, lockReason })
		: featureList(h, { idPrefix: "supabase-feature", rows, lockReason })
}

export const SUPABASE_LOGS_NOTE =
	"Logs are pulled every minute through your grant and count toward ingest. A log drain has Supabase push them instead: it needs a Pro plan and Supabase bills it per drain."

const footer = (h: H): Html =>
	hstack(
		h,
		{
			align: "center",
			justify: "between",
			wrap: true,
			className: "gap-x-4 gap-y-1 px-4 text-2xs text-muted-foreground",
		},
		[
			h.p([], [SUPABASE_LOGS_NOTE]),
			h.a(
				[
					h.Href(hrefOf(AppRoute.InfraSupabase({ search: {} }))),
					h.Class(typographyClass({ hoverTone: "foreground", className: "shrink-0" })),
				],
				["View in Infrastructure"],
			),
		],
	)

const statusBadge = (h: H, status: SupabaseIntegrationStatus): Html =>
	status.revoked
		? badge(h, { variant: "crit" }, ["Access revoked"])
		: status.lastDiscoveryError !== null
			? badge(h, { variant: "warn" }, ["Needs attention"])
			: badge(h, { variant: "ok" }, ["Connected"])

const summaryLine = (
	h: H,
	model: Model,
	status: SupabaseIntegrationStatus,
	timeZone: string,
): ReadonlyArray<Html | string> => {
	return [
		status.organization === null ? "" : `${status.organization.name} · `,
		countLabel(status.projects.length, "project"),
		...(status.lastDiscoveryAt !== null
			? [
					" · ",
					relativeTime(h, {
						value: status.lastDiscoveryAt,
						nowMs: model.nowMs,
						timeZone,
						prefix: "synced",
					}),
				]
			: []),
	]
}

const notice = (h: H, status: SupabaseIntegrationStatus): Html | null =>
	status.revoked
		? integrationAlertNotice(
				h,
				"Supabase no longer accepts Maple's access, so discovery and metrics are paused. Reconnect to resume.",
			)
		: status.lastDiscoveryError !== null
			? integrationErrorNotice(h, "Last discovery failed: ", status.lastDiscoveryError)
			: null

const actions = (h: H, model: Model, status: SupabaseIntegrationStatus): Html =>
	integrationActions(h, [
		status.revoked
			? button(
					h,
					{
						size: "sm",
						isLoading: model.connect.isStarting,
						attributes: [h.OnClick(Message.ClickedConnect())],
					},
					["Reconnect"],
				)
			: button(
					h,
					{
						size: "sm",
						variant: "outline",
						isLoading: model.supabaseCard.isSyncing,
						attributes: [h.OnClick(toHub(SupabaseMessage.ClickedSync()))],
					},
					[icon(h, "ArrowRotateAnticlockwiseIcon"), "Sync now"],
				),
		disconnectButton(h, model),
	])

const byStatus = (h: H, model: Model, status: SupabaseIntegrationStatus, timeZone: string): Html => {
	if (!status.connected) return supabaseReconnect(h, status.configured)
	return connectedIntegrationCard(h, model, {
		integration: "supabase",
		brand: SUPABASE_BRAND,
		title: "Supabase",
		badge: statusBadge(h, status),
		summary: summaryLine(h, model, status, timeZone),
		notice: notice(h, status),
		actions: actions(h, model, status),
		table: vstack(h, { gap: "4" }, [
			supabaseFeatures(h, model, status),
			projectsTable(h, model, status, timeZone),
		]),
		actionsAtEnd: true,
		footer: footer(h),
	})
}

export const supabaseCard = (h: H, model: Model, timeZone: string): Html =>
	integrationStatusCard(h, model.statuses.supabase, {
		name: "supabase",
		failureTitle: "Couldn't load the Supabase integration",
		render: (status) => byStatus(h, model, status, timeZone),
	})

/** A source page whose organization was disconnected: the way back is the connect flow. */
const supabaseReconnect = (h: H, isConfigured: boolean): Html =>
	integrationNotice(h, {
		message: isConfigured ? "Supabase is not connected." : SUPABASE_NOT_CONFIGURED,
		action: isConfigured
			? linkButton(
					h,
					{
						size: "sm",
						href: hrefOf(AppRoute.SourcesNew({ search: { integration: "supabase" } })),
					},
					["Reconnect"],
				)
			: undefined,
	})
