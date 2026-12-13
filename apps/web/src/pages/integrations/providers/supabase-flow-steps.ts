// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Supabase's Choose data and Go live steps in `/sources/new` (Effect UI), as `view-flow-supabase`. */
import type { SupabaseIntegrationStatus } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { Typography } from "@maple/views/kit/Typography"
import { VStack } from "@maple/views/kit/Stack"
import { columnClass } from "@maple/views/kit/column.helpers"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { lifecycleOf } from "../../infra-integrations/model/supabase/health"
import { SUPABASE_LOGS_NOTE } from "../../infra-integrations/model/supabase/integration/view-supabase"
import { connectionTabItem, FlowColumns, FlowRail, StatusRow, StepCard } from "../../../kit/ConnectFlow"
import { ColumnHead, DataTable, DataTableEmpty } from "../../../kit/DataTable"
import { type CheckRow, LiveChecklist } from "../../../kit/LiveChecklist"
import { RelativeTime } from "../../../kit/RelativeTime"
import type { FlowStage } from "../../sources/connect/flow"
import {
	ConnectStep,
	DOCS_HREF,
	type H,
	isCollecting,
	Muted,
	orgNameOf,
	type Project,
	reachableOf,
	type SupabaseFlowInputs,
} from "./supabase-flow"
import type { SupabaseCardMessage as Msg } from "./supabase-model"
import { metricsRowOf, ProjectNotes, ProjectSwitches } from "./supabase-rows"
import { Features } from "./supabase-view"

const ChooseRow = (h: H, inputs: SupabaseFlowInputs, project: Project) => {
	const isPaused = lifecycleOf(project.status)._tag === "Paused"
	return h.div
		.key(project.ref)
		.class(
			cn(
				hstackClass({
					gap: "4",
					className: typographyClass({ size: "sm", className: stripClass("row") }),
				}),
				isPaused && "opacity-60",
			),
		)
		.children(
			VStack(h, { grow: true, as: "span", className: "w-0 min-w-48" }).children(
				Typography(h, { truncate: true }).attr("title", project.name).children(project.name),
				Typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true }).children(
					Arr.join(
						Arr.filter(
							[project.region, project.ref, isPaused ? "paused" : ""],
							(part) => part !== "",
						),
						" · ",
					),
				),
				...ProjectNotes(h, project),
			),
			...ProjectSwitches(h, inputs.model.pending, project),
		)
}

const SummaryRail = (h: H, status: SupabaseIntegrationStatus) => {
	const of = (count: number) => `${count} of ${status.projects.length}`
	const projects = status.projects
	return FlowRail(h, {
		eyebrow: "You are about to collect",
		items: [
			{ icon: "LayersIcon", title: "Projects", detail: of(Arr.filter(projects, isCollecting).length) },
			{
				icon: "MicrochipIcon",
				title: "Metrics and Postgres health",
				detail: of(Arr.filter(projects, (project) => project.metricsEnabled).length),
			},
			{
				icon: "FileIcon",
				title: "Logs, polled",
				detail: of(Arr.filter(projects, (project) => project.logsEnabled).length),
			},
			{
				icon: "DatabaseIcon",
				title: "Log drains",
				detail: of(Arr.filter(projects, (project) => project.logDrainEnabled).length),
			},
		],
		trust: "Change any of this later on the source page. Switches save as you flip them.",
		timeNote: "Metrics every minute",
		docs: DOCS_HREF === undefined ? null : { label: "Log drain docs", href: DOCS_HREF },
	})
}

const ChooseStep = (h: H, inputs: SupabaseFlowInputs) => {
	const status = reachableOf(inputs.status)
	if (status === null)
		return FlowColumns(h, [StatusRow(h, { tone: "idle", text: "Connect Supabase first." })], null)
	return FlowColumns(
		h,
		[
			StepCard(h, { title: `Which projects in ${orgNameOf(status)} should Maple watch?` }, [
				Muted(
					h,
					"Switches save as you flip them. A feature below sets every project; the table sets one.",
				),
				Features(h, inputs.props, inputs.model, status, "flow"),
				DataTable(
					h,
					{ ariaLabel: "Supabase projects" },
					[
						ColumnHead(h, { label: "Project", width: columnClass({ min: "48" }) }),
						ColumnHead(h, { label: "Metrics", width: "w-20", align: "right" }),
						ColumnHead(h, { label: "Logs", width: "w-20", align: "right" }),
						ColumnHead(h, { label: "Drain", width: "w-20", align: "right" }),
					],
					status.projects.length === 0
						? [
								DataTableEmpty(h, [
									"No projects in this organization yet. Create one in Supabase.",
								]),
							]
						: Arr.map(status.projects, (project) => ChooseRow(h, inputs, project)),
				),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(SUPABASE_LOGS_NOTE),
			]),
		],
		SummaryRail(h, status),
	)
}

const ShowsUpRail = (h: H) =>
	FlowRail(h, {
		eyebrow: "Where it shows up",
		items: [
			{
				icon: "ServerIcon",
				title: "Infrastructure, Supabase",
				detail: "One row per project with its health",
			},
			{
				icon: "DatabaseIcon",
				title: "Project pages",
				detail: "Resources, Postgres, API traffic and logs",
			},
			connectionTabItem("Switches, Sync now, Disconnect"),
		],
		timeNote: "First metrics usually within 2 minutes",
		docs: DOCS_HREF === undefined ? null : { label: "Docs", href: DOCS_HREF },
	})

type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** The newest instant as a short relative stamp, `null` when nothing has reported. */
const latestMeta = (h: H, latest: number, clock: Clock) =>
	latest > 0 ? RelativeTime(h, { value: latest, ...clock, variant: "short" }) : null

const metricsCheck = (
	h: H,
	inputs: SupabaseFlowInputs,
	projects: ReadonlyArray<Project>,
	clock: Clock,
): CheckRow<Msg> | null => {
	const watched = Arr.filter(projects, (project) => project.metricsEnabled)
	if (watched.length === 0) return null
	if (AsyncData.isFailure(inputs.metrics.data))
		return { state: "failed", title: "First metrics", detail: "Couldn't read the last hour's metrics." }
	const seen = Arr.flatMap(watched, (project) => {
		const row = metricsRowOf(inputs.metrics, project.ref)
		return row === null || row.lastSeen === "" ? [] : [toEpochMs(row.lastSeen)]
	})
	const latest = Num.ReducerMax.combineAll([0, ...seen])
	return seen.length === watched.length
		? {
				state: "done",
				title: "First metrics",
				detail: `${seen.length} of ${watched.length} projects reporting CPU, memory, disk and Postgres`,
				meta: latestMeta(h, latest, clock),
			}
		: {
				state: "working",
				title: "First metrics",
				detail: `${seen.length} of ${watched.length} projects reporting · usually under 2 minutes`,
			}
}

const logsCheck = (h: H, projects: ReadonlyArray<Project>, clock: Clock): CheckRow<Msg> | null => {
	const polled = Arr.filter(projects, (project) => project.logsEnabled)
	const drained = Arr.filter(projects, (project) => project.logDrainEnabled)
	if (polled.length === 0 && drained.length === 0) return null
	const broken = [
		...Arr.flatMap(polled, (project) =>
			project.logsError === null ? [] : [`${project.name}: ${project.logsError}`],
		),
		...Arr.flatMap(drained, (project) =>
			project.logDrainError === null ? [] : [`${project.name} drain: ${project.logDrainError}`],
		),
	]
	if (broken.length > 0) return { state: "failed", title: "First logs", detail: Arr.join(broken, " · ") }
	const waiting = Arr.filter(polled, (project) => project.logsLastPolledAt === null)
	const latest = Arr.reduce(polled, 0, (max, project) =>
		Num.ReducerMax.combine(max, project.logsLastPolledAt ?? 0),
	)
	if (waiting.length > 0)
		return {
			state: "working",
			title: "First logs",
			detail: `${Num.subtract(polled.length, waiting.length)} of ${polled.length} projects polled · polling runs every minute`,
		}
	return {
		state: "done",
		title: "Logs flowing",
		detail: Arr.join(
			Arr.filter(
				[
					polled.length > 0 ? `${countLabel(polled.length, "project")} polled every minute` : "",
					drained.length > 0
						? `drain on ${Arr.join(
								Arr.map(drained, (project) => project.name),
								", ",
							)}, sending as lines are written`
						: "",
				],
				(part) => part !== "",
			),
			" · ",
		),
		meta: latestMeta(h, latest, clock),
	}
}

const drainCheck = (drains: ReadonlyArray<Project>): ReadonlyArray<CheckRow<Msg>> => {
	if (drains.length === 0) return []
	const broken = Arr.flatMap(drains, (project) =>
		project.logDrainError === null ? [] : [`${project.name}: ${project.logDrainError}`],
	)
	return [
		broken.length > 0
			? { state: "failed", title: "Log drain", detail: Arr.join(broken, " · ") }
			: {
					state: "done",
					title: `Log drain created on ${Arr.join(
						Arr.map(drains, (project) => project.name),
						", ",
					)}`,
					detail: "Visible in Supabase under Project Settings, Log Drains",
				},
	]
}

const liveRows = (
	h: H,
	inputs: SupabaseFlowInputs,
	status: SupabaseIntegrationStatus,
): ReadonlyArray<CheckRow<Msg>> => {
	const collecting = Arr.filter(status.projects, isCollecting)
	const drains = Arr.filter(collecting, (project) => project.logDrainEnabled)
	const clock = { nowMs: inputs.nowMs, timeZone: inputs.props.timeZone }
	return [
		status.revoked
			? {
					state: "failed",
					title: "Access revoked",
					detail: "Supabase no longer accepts Maple's access. Go back to Connect and reconnect.",
				}
			: {
					state: "done",
					title: "Access works",
					detail: `Maple can read ${orgNameOf(status)} with the granted scopes`,
				},
		status.lastDiscoveryError !== null
			? { state: "failed", title: "Finding projects", detail: status.lastDiscoveryError }
			: {
					state: "done",
					title: "Projects found",
					detail: `${countLabel(status.projects.length, "project")}, ${collecting.length} collecting`,
				},
		...drainCheck(drains),
		...Arr.filter(
			[metricsCheck(h, inputs, collecting, clock), logsCheck(h, collecting, clock)],
			(row): row is CheckRow<Msg> => row !== null,
		),
	]
}

const LiveStep = (h: H, inputs: SupabaseFlowInputs) => {
	const status = inputs.status
	return FlowColumns(
		h,
		[
			LiveChecklist(h, {
				saved: "Saved as a source. Safe to leave; collection keeps running.",
				rows:
					status === null || !status.connected
						? [{ state: "waiting", title: "Waiting for Supabase's status" }]
						: liveRows(h, inputs, status),
			}),
		],
		ShowsUpRail(h),
	)
}

export const SupabaseFlowView = (h: H, stage: FlowStage, inputs: SupabaseFlowInputs) =>
	stage === "live"
		? LiveStep(h, inputs)
		: stage === "choose"
			? ChooseStep(h, inputs)
			: ConnectStep(h, inputs)
