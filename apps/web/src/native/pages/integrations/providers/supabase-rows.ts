// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Supabase's projects table: each project's health, freshness and switches, as `view-supabase`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { SupabaseIntegrationStatus } from "@maple/domain/http"
import { cn } from "@maple/ui/lib/utils"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Badge } from "@maple/views/kit/Display"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/ui/column.helpers"
import { stripClass } from "@maple/views/ui/rule.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import {
	isReadPending,
	lifecycleOf,
	pillOf,
	type ProjectHealth,
	projectHealth,
} from "../../../../page/infra-integrations/supabase/health"
import type { PendingSupabaseSwitch } from "../../../../page/infra-integrations/supabase/integration/supabase"
import { projectSwitches } from "../../../../page/infra-integrations/supabase/integration/supabase-features"
import type { SupabaseProjectRow } from "../../../../page/infra-integrations/supabase/model"
import { ColumnHead, DataTable, DataTableEmpty } from "../../../kit/DataTable"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SupabaseCardMessage as Msg } from "./supabase-model"

type H = Html.H<Msg>
type Content = View.Content<Msg>
type Project = SupabaseIntegrationStatus["projects"][number]
type Drain = Project["logDrains"][number]
export type SupabaseMetricsSlot = Keyed<ReadonlyArray<SupabaseProjectRow>, LoadFailure>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** The project's metrics row, or `null` while the rows load, failed, or hold none for it. */
export const metricsRowOf = (metrics: SupabaseMetricsSlot, ref: string): SupabaseProjectRow | null =>
	Option.getOrNull(
		Option.flatMap(AsyncData.getData(metrics.data), (rows) =>
			Arr.findFirst(rows, (row) => row.projectRef === ref),
		),
	)

/** "metrics 23s · logs 41s": each switched-on source's freshness, or why it has none yet. */
const lastDataLabel = (
	h: H,
	project: Project,
	metrics: SupabaseMetricsSlot,
	row: SupabaseProjectRow | null,
	clock: Clock,
): ReadonlyArray<Content | string> => {
	if (lifecycleOf(project.status)._tag === "Paused") return ["resumes when unpaused"]
	const metricsPart: ReadonlyArray<Content | string> = !project.metricsEnabled
		? []
		: row !== null && row.lastSeen !== ""
			? [RelativeTime(h, { value: row.lastSeen, ...clock, variant: "short", prefix: "metrics" })]
			: AsyncData.isSuccess(metrics.data)
				? ["waiting for first scrape"]
				: AsyncData.isFailure(metrics.data)
					? ["metrics unavailable"]
					: []
	const logsPart: ReadonlyArray<Content | string> = project.logDrainEnabled
		? [project.logDrainError === null ? "logs via drain" : "drain broken"]
		: !project.logsEnabled
			? []
			: project.logsLastPolledAt === null
				? ["logs waiting for first poll"]
				: [
						RelativeTime(h, {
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

const HealthPill = (h: H, health: ProjectHealth) => {
	const pill = pillOf(health)
	const badge = Badge(h, { variant: pill.variant, className: "shrink-0" }).children(pill.label)
	return health._tag === "Degraded" ? badge.attr("title", health.reason) : badge
}

const ProjectSwitch = (
	h: H,
	options: Readonly<{ id: string; isChecked: boolean; isDisabled: boolean; label: string; onToggle: Msg }>,
) =>
	HStack(h, { align: "stretch", justify: "end", as: "span", className: "w-20 shrink-0" }).children(
		...SwitchControl(h, {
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

const manualMapleDrain = (project: Project): Drain | undefined =>
	Option.getOrUndefined(Arr.findFirst(project.logDrains, (drain) => drain.toMaple && !drain.managedByMaple))

const NoteLine = (h: H, text: string, tone: "muted" | "error") =>
	h.span
		.class(
			cn(
				"line-clamp-1 text-2xs [overflow-wrap:anywhere]",
				tone === "error" ? "text-severity-error" : "text-muted-foreground",
			),
		)
		.attr("title", text)
		.children(text)

/** The project's Metrics, Logs and Drain switches. */
export const ProjectSwitches = (h: H, pending: ReadonlyArray<PendingSupabaseSwitch>, project: Project) => {
	const { isLocked, values } = projectSwitches(pending, project)
	const manual = manualMapleDrain(project)
	const toggle = (kind: "metrics" | "logs" | "drain", enabled: boolean) =>
		Msg.ToggledSwitch({ ref: project.ref, kind, enabled })
	return [
		ProjectSwitch(h, {
			id: `supabase-metrics-${project.ref}`,
			isChecked: values.metrics,
			isDisabled: isLocked,
			label: `Collect metrics for ${project.name}`,
			onToggle: toggle("metrics", !values.metrics),
		}),
		// A drain already delivers the project's logs; polling too would store them twice.
		ProjectSwitch(h, {
			id: `supabase-logs-${project.ref}`,
			isChecked: values.logs,
			isDisabled: isLocked || (!values.logs && (values.drain || manual !== undefined)),
			label: `Collect logs for ${project.name}`,
			onToggle: toggle("logs", !values.logs),
		}),
		ProjectSwitch(h, {
			id: `supabase-drain-${project.ref}`,
			isChecked: values.drain,
			isDisabled: isLocked || (manual !== undefined && !values.drain),
			label:
				manual === undefined
					? `Send ${project.name}'s logs through a Supabase log drain`
					: `${project.name} already sends logs to Maple through the drain ${manual.name}`,
			onToggle: toggle("drain", !values.drain),
		}),
	]
}

/** The drains Supabase lists and the last drain or logs error, under the project's name. */
export const ProjectNotes = (h: H, project: Project) => [
	project.logDrains.length > 0 &&
		NoteLine(
			h,
			`Drains: ${Arr.join(
				Arr.map(project.logDrains, (drain) => drainLabel(project, drain)),
				", ",
			)}`,
			"muted",
		),
	project.logDrainEnabled &&
		project.logDrainError !== null &&
		NoteLine(h, `Drain: ${project.logDrainError}`, "error"),
	project.logsEnabled && project.logsError !== null && NoteLine(h, `Logs: ${project.logsError}`, "error"),
]

const ProjectRow = (
	h: H,
	pending: ReadonlyArray<PendingSupabaseSwitch>,
	metrics: SupabaseMetricsSlot,
	project: Project,
	clock: Clock,
) => {
	const row = metricsRowOf(metrics, project.ref)
	const isPaused = lifecycleOf(project.status)._tag === "Paused"
	return HStack(h, {
		gap: "4",
		className: cn(
			typographyClass({ size: "sm", className: stripClass("row") }),
			isPaused && "opacity-60",
		),
	})
		.key(project.ref)
		.children(
			VStack(h, { grow: true, as: "span", className: "w-0 min-w-48" }).children(
				Typography(h, { truncate: true }).attr("title", project.name).children(project.name),
				Typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true }).children(
					project.region === "" ? project.ref : `${project.ref} · ${project.region}`,
				),
				...ProjectNotes(h, project),
			),
			HStack(h, { align: "stretch", as: "span", className: "w-24 shrink-0" }).children(
				HealthPill(h, projectHealth(project.status, row, isReadPending(metrics.data))),
			),
			h.span
				.class("w-48 shrink-0 truncate font-mono text-2xs text-muted-foreground")
				.children(...lastDataLabel(h, project, metrics, row, clock)),
			...ProjectSwitches(h, pending, project),
		)
}

export const ProjectsTable = (
	h: H,
	pending: ReadonlyArray<PendingSupabaseSwitch>,
	metrics: SupabaseMetricsSlot,
	status: SupabaseIntegrationStatus,
	clock: Clock,
) =>
	DataTable(
		h,
		{ ariaLabel: "Supabase projects" },
		[
			ColumnHead(h, { label: "Project", width: columnClass({ min: "48" }) }),
			ColumnHead(h, { label: "Status", width: "w-24" }),
			ColumnHead(h, { label: "Last data", width: "w-48" }),
			ColumnHead(h, { label: "Metrics", width: "w-20", align: "right" }),
			ColumnHead(h, { label: "Logs", width: "w-20", align: "right" }),
			ColumnHead(h, { label: "Drain", width: "w-20", align: "right" }),
		],
		status.projects.length === 0
			? [
					DataTableEmpty(h, ["No projects in this organization yet"], {
						description: "Sync after creating one.",
					}),
				]
			: Arr.map(status.projects, (project) => ProjectRow(h, pending, metrics, project, clock)),
	)
