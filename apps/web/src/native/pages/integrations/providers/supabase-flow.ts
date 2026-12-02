// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Supabase in `/sources/new`'s flow (Effect UI), as `supabase/integration/flow-supabase` and the
 * Connect step of `view-flow-supabase`: authorize an organization, pick projects, watch data land.
 */
import type { Html } from "@effect/ui/html"
import type { SupabaseIntegrationStatus } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { AsyncData } from "foldkit"
import { SUPABASE_NOT_CONFIGURED } from "../../../../page/infra-integrations/supabase/connect"
import type { SupabaseProjectRow } from "../../../../page/infra-integrations/supabase/model"
import { catalogEntry } from "../../../../page/integrations/catalog"
import { AppRoute, hrefOf } from "../../../../route/index"
import { FlowColumns, FlowRail, FoundChips, StatusRow, StepCard } from "../../../kit/ConnectFlow"
import type { FlowSpec, LiveHealth } from "../../sources/connect/flow"
import type { ProviderCardProps } from "../detail/provider-card"
import { SupabaseCardMessage as Msg, type SupabaseCardModel } from "./supabase-model"
import type { SupabaseMetricsSlot } from "./supabase-rows"

export type H = Html.H<Msg>
export type Project = SupabaseIntegrationStatus["projects"][number]

export type SupabaseFlowInputs = Readonly<{
	props: ProviderCardProps
	model: SupabaseCardModel
	status: SupabaseIntegrationStatus | null
	metrics: SupabaseMetricsSlot
	nowMs: number
}>

/** The status while connected and the grant is still accepted, else null. */
export const reachableOf = (status: SupabaseIntegrationStatus | null): SupabaseIntegrationStatus | null =>
	status !== null && status.connected && !status.revoked ? status : null

export const orgNameOf = (status: SupabaseIntegrationStatus): string =>
	status.organization?.name ?? "Supabase"

/** A project collects something: metrics, polled logs or a drain. */
export const isCollecting = (project: Project): boolean =>
	project.metricsEnabled || project.logsEnabled || project.logDrainEnabled

/** Whether the switched-on signals have all reported, from the status and the last hour's metrics rows. */
const liveOf = (inputs: SupabaseFlowInputs): LiveHealth => {
	const status = inputs.status
	if (status === null || !status.connected) return "pending"
	const collecting = Arr.filter(status.projects, isCollecting)
	const broken = Arr.some(
		collecting,
		(project) =>
			(project.logDrainEnabled && project.logDrainError !== null) ||
			(project.logsEnabled && project.logsError !== null),
	)
	if (status.revoked || status.lastDiscoveryError !== null || broken) return "attention"
	const rows = AsyncData.getOrElse(
		inputs.metrics.data,
		(): ReadonlyArray<SupabaseProjectRow> | null => null,
	)
	const metricsIn =
		rows !== null &&
		Arr.every(
			Arr.filter(collecting, (project) => project.metricsEnabled),
			(project) => Arr.some(rows, (row) => row.projectRef === project.ref && row.lastSeen !== ""),
		)
	const logsIn = Arr.every(
		collecting,
		(project) => !project.logsEnabled || project.logsLastPolledAt !== null,
	)
	return collecting.length > 0 && metricsIn && logsIn ? "healthy" : "pending"
}

export const supabaseFlowSpec = (inputs: SupabaseFlowInputs): FlowSpec => {
	const { status, props, model } = inputs
	const reachable = reachableOf(status)
	const connected = reachable === null ? null : orgNameOf(reachable)
	const collecting = reachable === null ? 0 : Arr.filter(reachable.projects, isCollecting).length
	const chosen = collecting > 0 ? countLabel(collecting, "project") : null
	const live = liveOf(inputs)
	return {
		stages: ["connect", "choose", "live"],
		connected,
		chosen,
		live,
		hint: {
			connect: props.isAttemptOut
				? "Waiting for Supabase."
				: reachable !== null
					? `${orgNameOf(reachable)} · ${countLabel(reachable.projects.length, "project")}`
					: status?.revoked === true
						? "Reconnect to continue."
						: "Authorize to continue.",
			choose:
				model.pending.length > 0
					? "Saving the switch."
					: chosen === null
						? "Turn on at least one project to continue."
						: `${chosen} collecting.`,
			live:
				live === "healthy"
					? "Live. Metrics arrive every minute."
					: "Saved. Safe to leave while the first data arrives.",
		},
	}
}

export const DOCS_HREF = catalogEntry("supabase").docsUrl
const PROMETHEUS_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "prometheus" } }))

const ReadsRail = (h: H) =>
	FlowRail(h, {
		eyebrow: "What Maple reads",
		items: [
			{ icon: "LayersIcon", title: "Projects", detail: "Names, regions and status, kept current" },
			{
				icon: "MicrochipIcon",
				title: "CPU, memory and disk",
				detail: "Scraped every minute from each project",
			},
			{
				icon: "DatabaseIcon",
				title: "Postgres health",
				detail: "Connections, commits, cache hit ratio, size",
			},
			{
				icon: "FileIcon",
				title: "Logs",
				detail: "Polled every minute, or through a log drain per project",
			},
		],
		trust: "Read-only. Maple only writes to Supabase when you turn on a log drain. Revoke any time in Supabase under Organization, OAuth Apps.",
		timeNote: "Takes about 1 minute",
		docs: DOCS_HREF === undefined ? null : { label: "Setup docs", href: DOCS_HREF },
	})

export const Muted = (h: H, text: string) =>
	Typography(h, { size: "sm", tone: "muted", as: "p" }).children(text)

/** What happens in the Supabase window, before it opens. */
const WindowSteps = (h: H) =>
	VStack(h, { gap: "2", className: "rounded-md bg-surface-sunken p-4" }).children(
		Eyebrow(h, { variant: "mono" }, ["In the Supabase window"]),
		VStack(h, { gap: "1.5", as: "ul", className: typographyClass({ size: "sm" }) }).children(
			h.li.children("Pick the organization that owns your projects"),
			h.li.children("Review the read scopes: projects, analytics, database"),
			h.li.children("Click Authorize. This tab picks it up on its own"),
		),
	)

const WaitingBlock = (h: H) =>
	HStack(h, { gap: "3", align: "center", className: "rounded-md bg-surface-sunken p-4" }).children(
		Icon(h, "ClockIcon", { size: 16, className: "shrink-0 text-muted-foreground" }),
		VStack(h, { gap: "0.5" }).children(
			Typography(h, { size: "sm", weight: "medium" }).children(
				"Waiting for you to approve in Supabase",
			),
			Typography(h, { size: "xs", tone: "muted" }).children(
				"Pick an organization in that window, then click Authorize.",
			),
		),
	)

const AuthorizeButton = (h: H, props: ProviderCardProps, label: string, variant: "default" | "outline") =>
	Button(
		h,
		{
			variant,
			className: "w-fit",
			isDisabled: props.isStarting || props.disconnect.isPending,
			isLoading: props.isStarting,
		},
		[label, Icon(h, "ExternalLinkIcon", { size: 14 })],
	).on("click", Msg.ClickedConnect())

const SelfHostedLine = (h: H) =>
	HStack(h, {
		gap: "2",
		align: "center",
		justify: "between",
		wrap: true,
		className: "border-t border-border pt-4 text-xs text-muted-foreground",
	}).children(
		h.span.children("Self-hosted Supabase? Scrape its metrics endpoint as a Prometheus source."),
		TextLink(h, { href: PROMETHEUS_HREF, tone: "foreground" }).children(
			"Use Prometheus",
			Icon(h, "ArrowRightIcon", { size: 12 }),
		),
	)

const RevokedNotice = (h: H, status: SupabaseIntegrationStatus) =>
	HStack(h, {
		gap: "3",
		align: "stretch",
		className: "rounded-md border border-severity-warn-a4 bg-card p-4",
	})
		.attrs({ role: "alert" })
		.children(
			Icon(h, "CircleWarningIcon", { size: 14, className: "mt-0.5 shrink-0 text-severity-warn" }),
			VStack(h, { gap: "1" }).children(
				Typography(h, { size: "sm", weight: "medium" }).children("Access revoked"),
				Typography(h, { size: "xs", tone: "muted" }).children(
					`Supabase no longer accepts Maple's access to ${orgNameOf(status)}, so discovery, metrics and log polling are paused. Log drains live in Supabase and keep sending.`,
				),
			),
		)

const connectBody = (h: H, props: ProviderCardProps, status: SupabaseIntegrationStatus | null) => {
	if (status !== null && !status.configured) return [Muted(h, SUPABASE_NOT_CONFIGURED)]
	if (props.isAttemptOut)
		return [
			Muted(
				h,
				"The Supabase window is open. Approve access there and this page moves on by itself. Closing that window without approving cancels the attempt.",
			),
			WaitingBlock(h),
			SelfHostedLine(h),
		]
	const reached = reachableOf(status)
	if (reached !== null)
		return [
			Muted(
				h,
				`Maple has access to ${orgNameOf(reached)}. To watch a different organization, authorize again and pick it in the Supabase window.`,
			),
			AuthorizeButton(h, props, "Authorize again", "outline"),
			SelfHostedLine(h),
		]
	return [
		Muted(
			h,
			"Supabase opens in a new window. Approve access for one organization there and come back. Nothing is collected yet: you pick projects and signals on the next step.",
		),
		WindowSteps(h),
		AuthorizeButton(
			h,
			props,
			status?.revoked === true ? "Reconnect with Supabase" : "Continue with Supabase",
			"default",
		),
		SelfHostedLine(h),
	]
}

const ConnectStatus = (h: H, props: ProviderCardProps, status: SupabaseIntegrationStatus | null) => {
	if (props.isAttemptOut)
		return StatusRow(h, {
			tone: "working",
			text: "Waiting for Supabase. This step completes on its own as soon as you approve.",
		})
	const reached = reachableOf(status)
	if (reached !== null)
		return StatusRow(
			h,
			{
				tone: "ok",
				text: `Connected to ${orgNameOf(reached)}. Maple can list its ${countLabel(reached.projects.length, "project")}.`,
			},
			reached.projects.length === 0
				? []
				: [
						FoundChips(
							h,
							Arr.map(reached.projects, (project) => ({ label: project.name })),
						),
					],
		)
	if (status?.revoked === true)
		return StatusRow(h, {
			tone: "error",
			text: "Supabase rejected the saved grant. Reconnect to resume; this step completes on its own once you approve.",
		})
	return StatusRow(h, {
		tone: "idle",
		text: "Not authorized yet. This step completes on its own when you approve in Supabase.",
	})
}

export const ConnectStep = (h: H, { props, status }: SupabaseFlowInputs) =>
	FlowColumns(
		h,
		[
			status?.revoked === true ? RevokedNotice(h, status) : null,
			StepCard(
				h,
				{ icon: "SupabaseIcon", title: "Sign in with Supabase", note: "Read-only" },
				connectBody(h, props, status),
			),
			ConnectStatus(h, props, status),
		],
		ReadsRail(h),
	)
