/**
 * The integration changes an agent may make: poll Railway or Vercel now, and manage plain Prometheus scrape
 * targets. Both need a permission, like their HTTP routes. Connecting a provider stays in Settings:
 * it needs an OAuth consent or a pasted token. Scrape credentials stay there too, so no secret
 * passes through a model.
 */
import { DateTime, Number as Num, Clock, Effect, Schema, Array as Arr, String as Str, Option } from "effect"
import { ScrapeTargetMutationOutput } from "@maple/domain/mcp-outputs"
import { CreateScrapeTargetRequest, UpdateScrapeTargetRequest } from "@maple/domain/http"
import { decodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import { ScrapeIntervalSeconds } from "@maple/primitives"
import { redactUrlSecrets } from "@maple/domain/url-redaction"
import { RailwayMetricsService } from "@maple/backend-integrations/RailwayMetricsService"
import { ScrapeTargetsService } from "@maple/backend-integrations/ScrapeTargetsService"
import {
	ScrapeTargetRuntimeService,
	createAndProbeScrapeTarget,
} from "@maple/backend-integrations/ScrapeTargetRuntimeService"
import { VercelIntegrationService } from "@maple/backend-integrations/VercelIntegrationService"
import { McpInvalidInputError, McpQueryError, McpUnavailableError, type McpToolRegistrar } from "./types"
import { CurrentMcpTenant } from "../tenant"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const iso = (ms: number | null) => (ms === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ms)))

/** The Railway poller ticks every 5 minutes; this long without a success after a sync is not a blip. */
const RAILWAY_STALE_MS = Num.multiply(Num.multiply(30, 60), 1000)

const queryError = (tool: string) => (error: { readonly _tag: string; readonly message: string }) =>
	new McpQueryError({ message: error.message, pipeName: tool, cause: error })

const INTERVAL = Schema.Int.check(Schema.isGreaterThanOrEqualTo(5), Schema.isLessThanOrEqualTo(300))
const decodeInterval = Schema.decodeUnknownEffect(ScrapeIntervalSeconds)

const intervalParam = (description: string) =>
	Schema.optional(INTERVAL).annotate({ description: `${description} (5 to 300 seconds)` })

type TargetRow = typeof ScrapeTargetMutationOutput.Type.target

const toRow = (target: {
	readonly id: string
	readonly name: string
	readonly url: string
	readonly serviceName: string | null
	readonly scrapeIntervalSeconds: number
	readonly enabled: boolean
	readonly authType: string
	readonly lastScrapeAt: string | null
	readonly lastScrapeError: string | null
}): TargetRow => ({
	id: target.id,
	name: target.name,
	// Scheme, host and path only: a Settings-created URL may carry a token in its userinfo or query.
	url: redactUrlSecrets(target.url),
	serviceName: target.serviceName,
	scrapeIntervalSeconds: target.scrapeIntervalSeconds,
	enabled: target.enabled,
	authType: target.authType,
	lastScrapeAt: target.lastScrapeAt,
	lastScrapeError: target.lastScrapeError,
})

/** A user-created target by id or exact name. Integration-managed targets are edited by their integration. */
const resolveTarget = (
	tool: string,
	orgId: Parameters<ScrapeTargetsService["Service"]["list"]>[0],
	ref: string,
) =>
	Effect.gen(function* () {
		const targets = yield* ScrapeTargetsService.pipe(
			Effect.flatMap((service) => service.list(orgId)),
			Effect.mapError(queryError(tool)),
		)
		// The REST id (scrp_…) names the same target as its UUID.
		const id = decodePublicId(PublicIdPrefixes.scrapeTarget, ref) ?? ref
		const matches = Arr.filter(targets.targets, (target) => target.id === id || target.name === ref)
		const [target] = matches
		if (target === undefined) {
			return yield* new McpInvalidInputError({
				message: `No scrape target named "${ref}". list_integrations provider=prometheus lists them.`,
				parameter: "target",
			})
		}
		if (matches.length > 1) {
			return yield* new McpInvalidInputError({
				message: `${matches.length} scrape targets are named "${ref}"; pass one's id instead: ${Arr.join(
					Arr.map(matches, (m) => m.id),
					", ",
				)}.`,
				parameter: "target",
			})
		}
		if (target.managedBy !== null) {
			return yield* new McpInvalidInputError({
				message: `"${target.name}" is managed by the ${Str.split(":")(target.managedBy)[0]} integration; change it from that integration in Sources.`,
				parameter: "target",
			})
		}
		return target
	})

const renderTarget = (title: string, target: TargetRow) => ({
	title,
	notices: target.enabled
		? []
		: [
				"Scraping is paused: nothing is scraped and no new errors are recorded. Its stored metrics stay; manage_scrape_target action=update enabled=true resumes it.",
			],
	blocks: [
		doc.fields([
			["Name", target.name],
			["Id", target.id],
			["URL", target.url],
			["Service", target.serviceName ?? undefined],
			["Interval", `${target.scrapeIntervalSeconds}s`],
			["Enabled", target.enabled ? "yes" : "no"],
			["Auth", target.authType],
			["Last scrape", target.lastScrapeAt ?? "not yet"],
			[
				target.enabled ? "Last error" : "Last error (before the pause)",
				target.lastScrapeError ?? undefined,
			],
		]),
	],
	next: target.enabled
		? [
				doc.next(
					"list_integrations",
					{ provider: "prometheus" },
					"every scrape target's status after the next scrape",
				),
			]
		: [],
})

export function registerIntegrationWriteTools(server: McpToolRegistrar) {
	server.define({
		name: "sync_vercel",
		title: "Sync Vercel",
		description:
			"Sync Vercel now instead of waiting for the next 5-minute tick: refresh the team's deployments, check that Maple's drains (logs, traces, AI Gateway, and the opt-in Speed Insights, Web Analytics and audit log) still exist (re-creating a deleted one, re-keying them after an ingest key change), then report each drain's state and each project's latest deployment. Use after fixing a Vercel token or drain, to confirm the data flows again. Org admins and engineers only.",
		parameters: Schema.Struct({}),
		hints: { readOnly: false, destructive: false, idempotent: true, openWorld: true },
		permission: "integrations:manage",
		phrases: ["Syncing Vercel"],
		handler: Effect.fn("McpTool.syncVercel")(function* () {
			const tenant = yield* CurrentMcpTenant
			const vercel = yield* VercelIntegrationService
			const status = yield* vercel.sync(tenant.orgId).pipe(Effect.mapError(queryError("sync_vercel")))
			const drain = (
				enabled: boolean,
				state: { readonly status: string; readonly lastError: string | null } | null,
			) =>
				enabled
					? { status: state?.status ?? "not created", lastError: state?.lastError ?? null }
					: null
			return {
				connected: status.connected,
				team: status.team?.name ?? null,
				authFailed: status.authFailed,
				lastSyncedAt: iso(status.lastSuccessAt),
				lastError: status.lastError,
				logDrain: drain(status.logsEnabled, status.drains.logs),
				traceDrain: drain(status.tracesEnabled, status.drains.traces),
				aiGatewayDrain: drain(status.aiGatewayEnabled, status.drains.aiGateway),
				speedInsightsDrain: drain(status.speedInsightsEnabled, status.drains.speedInsights),
				webAnalyticsDrain: drain(status.webAnalyticsEnabled, status.drains.webAnalytics),
				auditLogDrain: drain(status.auditLogEnabled, status.drains.auditLog),
				projects: status.projects.map((project) => ({
					name: project.name,
					forwarded: project.forwarded,
					latestDeploymentState: project.latestDeployment?.state ?? null,
					latestDeploymentAt: iso(project.latestDeployment?.createdAt ?? null),
				})),
			}
		}),
		render: (output) =>
			!output.connected
				? {
						title: "Sync Vercel",
						empty: {
							message:
								"Vercel is not connected. Connect it with an access token in Settings → Integrations.",
						},
						blocks: [],
					}
				: {
						title: `Sync Vercel${output.team === null ? "" : `: ${output.team}`}`,
						notices: [
							...(output.authFailed
								? [
										"Vercel rejected the stored token, so nothing was synced. Save a new token in Settings → Integrations.",
									]
								: []),
							...[
								{ label: "Log drain", drain: output.logDrain },
								{ label: "Trace drain", drain: output.traceDrain },
								{ label: "AI Gateway drain", drain: output.aiGatewayDrain },
								{ label: "Speed Insights drain", drain: output.speedInsightsDrain },
								{ label: "Web Analytics drain", drain: output.webAnalyticsDrain },
								{ label: "Audit log drain", drain: output.auditLogDrain },
							].flatMap(({ label, drain }) =>
								drain === null || drain.status === "enabled"
									? []
									: [
											`${label} is ${drain.status}${drain.lastError === null ? "" : ` (${drain.lastError})`}: its data is not arriving. Drains need a Pro or Enterprise team (Speed Insights also Speed Insights Plus, the audit log Enterprise); the next sync re-creates a deleted one.`,
										],
							),
						],
						blocks: [
							doc.fields([
								["Last sync", output.lastSyncedAt ?? "never"],
								["Last error", output.lastError ?? undefined],
								["Log drain", output.logDrain?.status ?? "off"],
								["Trace drain", output.traceDrain?.status ?? "off"],
								["AI Gateway drain", output.aiGatewayDrain?.status ?? "off"],
								["Speed Insights drain", output.speedInsightsDrain?.status ?? "off"],
								["Web Analytics drain", output.webAnalyticsDrain?.status ?? "off"],
								["Audit log drain", output.auditLogDrain?.status ?? "off"],
							]),
							doc.table(
								["Project", "Forwarded", "Latest deployment", "Created"],
								output.projects.map((project) => [
									project.name,
									project.forwarded ? "yes" : "no",
									project.latestDeploymentState ?? "—",
									project.latestDeploymentAt ?? "—",
								]),
							),
						],
						next: [
							doc.next(
								"list_infra",
								{ kind: "vercel_projects" },
								"each project's requests, 5xx rate and error logs from the log drain",
							),
						],
					},
	})
	server.define({
		name: "sync_railway",
		title: "Sync Railway",
		description:
			"Poll Railway now instead of waiting for the next 5-minute tick, then report each environment's last sync and error. Use after fixing a Railway token or project access, to confirm metrics flow again. Org admins and engineers only. Environments already caught up cost no Railway call.",
		parameters: Schema.Struct({}),
		hints: { readOnly: false, destructive: false, idempotent: true, openWorld: true },
		permission: "integrations:manage",
		phrases: ["Syncing Railway"],
		handler: Effect.fn("McpTool.syncRailway")(function* () {
			const tenant = yield* CurrentMcpTenant
			const railway = yield* RailwayMetricsService
			const status = yield* railway.sync(tenant.orgId).pipe(Effect.mapError(queryError("sync_railway")))
			const now = yield* Clock.currentTimeMillis
			return {
				connected: status.connected,
				authFailed: status.authFailed,
				lastSyncedAt: iso(status.lastSyncedAt),
				lastError: status.lastError,
				environments: Arr.map(
					Arr.filter(status.environments, (env) => env.enabled),
					(env) => ({
						project: env.projectName,
						environment: env.environmentName,
						services: env.serviceCount,
						lastSyncedAt: iso(env.lastSyncedAt),
						lastError: env.lastError,
						stale:
							env.lastSyncedAt === null ||
							Num.subtract(now, env.lastSyncedAt) > RAILWAY_STALE_MS,
					}),
				),
			}
		}),
		render: (output) =>
			!output.connected
				? {
						title: "Sync Railway",
						empty: {
							message: "Railway is not connected. Connect it with an API token in Sources.",
						},
						blocks: [],
					}
				: {
						title: "Sync Railway",
						notices: [
							...(output.authFailed
								? [
										"Railway rejected the stored token, so nothing was polled. Save a new token in Sources.",
									]
								: []),
							...Arr.map(
								Arr.filter(output.environments, (env) => env.stale && env.lastError === null),
								(env) =>
									`The poll ran, but ${env.project} / ${env.environment} still has no new data: Railway returned nothing for it. The token most likely lost access to that project or environment, or its services stopped. Check it in Railway, then save a token with access in Sources.`,
							),
						],
						blocks: [
							doc.fields([
								["Last sync", output.lastSyncedAt ?? "never"],
								["Last error", output.lastError ?? undefined],
							]),
							doc.table(
								["Project / environment", "Services", "Status", "Last success", "Error"],
								Arr.map(output.environments, (env) => [
									`${env.project} / ${env.environment}`,
									String(env.services),
									env.lastError !== null
										? "failing"
										: env.stale
											? "stale after sync"
											: "fresh",
									env.lastSyncedAt ?? "never",
									env.lastError ?? "—",
								]),
							),
						],
						next: [
							doc.next(
								"list_infra",
								{ kind: "railway_services" },
								"the services' CPU and memory once the poll lands",
							),
						],
					},
	})

	server
		.family({
			name: "manage_scrape_target",
			title: "Manage Scrape Target",
			description:
				"Create, change or delete a Prometheus scrape target: an endpoint Maple polls for metrics. Org admins and engineers only.",
			phrases: ["Managing a scrape target"],
			scopeFamily: "scrape_targets",
		})
		.action("create", {
			description:
				"Start scraping a Prometheus metrics endpoint: Maple's scraper pulls `url` every interval and stores the samples as metrics, tagged with `service` when given. The endpoint must be reachable from the internet without credentials; to add a bearer or basic credential, create it in Sources → Prometheus instead.",
			parameters: Schema.Struct({
				name: P.text("A label for the target, e.g. `node-exporter`"),
				url: P.text("The full metrics URL, e.g. `https://metrics.example.com/metrics`"),
				service: P.service("The `service.name` its metrics belong to"),
				interval_seconds: intervalParam("How often to scrape, default 15"),
			}),
			aliases: P.SERVICE_ALIASES,
			hints: { readOnly: false, destructive: false, idempotent: false, openWorld: true },
			permission: "scrape_targets:manage",
			handler: Effect.fn("McpTool.createScrapeTarget")(function* (params) {
				const tenant = yield* CurrentMcpTenant
				const targets = yield* ScrapeTargetsService
				const runtime = yield* ScrapeTargetRuntimeService
				const interval =
					params.interval_seconds === undefined
						? undefined
						: yield* decodeInterval(params.interval_seconds).pipe(
								Effect.mapError(
									() =>
										new McpInvalidInputError({
											message: "interval_seconds must be 5 to 300.",
											parameter: "interval_seconds",
										}),
								),
							)
				const created = yield* createAndProbeScrapeTarget(
					targets,
					runtime,
					tenant.orgId,
					new CreateScrapeTargetRequest({
						name: params.name,
						url: params.url,
						targetType: "prometheus",
						authType: "none",
						...Option.match(Option.fromUndefinedOr(params.service), {
							onNone: () => undefined,
							onSome: (service) => ({ serviceName: service }),
						}),
						...Option.match(Option.fromUndefinedOr(interval), {
							onNone: () => undefined,
							onSome: (interval) => ({ scrapeIntervalSeconds: interval }),
						}),
					}),
				).pipe(
					Effect.catchTags({
						"@maple/http/errors/ScrapeTargetValidationError": (error) =>
							Effect.fail(
								new McpInvalidInputError({ message: error.message, parameter: "url" }),
							),
						"@maple/http/errors/ScrapeTargetLimitReachedError": (error) =>
							Effect.fail(
								new McpUnavailableError({
									message: error.message,
									capability: "scrape_target_limit",
								}),
							),
					}),
					Effect.mapError((error) =>
						Schema.is(McpInvalidInputError)(error) || Schema.is(McpUnavailableError)(error)
							? error
							: queryError("manage_scrape_target")(error),
					),
				)
				return { action: "created" as const, target: toRow(created) }
			}),
			render: (output) => renderTarget(`Scrape target ${output.action}`, output.target),
		})
		.action("update", {
			description:
				"Change a Prometheus scrape target: pause or resume it, or change its URL, name, service or interval. Fields left out keep their value, and a stored credential is kept. Targets managed by an integration (PlanetScale) are changed from that integration in Settings.",
			parameters: Schema.Struct({
				target: P.text("The target's name or id (list_integrations provider=prometheus lists them)"),
				enabled: P.optionalFlag("false pauses scraping, true resumes it"),
				url: P.optionalText("A new metrics URL"),
				name: P.optionalText("A new name"),
				service: P.service("A new `service.name` for its metrics"),
				interval_seconds: intervalParam("A new scrape interval"),
			}),
			aliases: P.SERVICE_ALIASES,
			hints: { readOnly: false, destructive: false, idempotent: true, openWorld: true },
			permission: "scrape_targets:manage",
			handler: Effect.fn("McpTool.updateScrapeTarget")(function* (params) {
				const tenant = yield* CurrentMcpTenant
				const targets = yield* ScrapeTargetsService
				const target = yield* resolveTarget("manage_scrape_target", tenant.orgId, params.target)
				const interval =
					params.interval_seconds === undefined
						? undefined
						: yield* decodeInterval(params.interval_seconds).pipe(
								Effect.mapError(
									() =>
										new McpInvalidInputError({
											message: "interval_seconds must be 5 to 300.",
											parameter: "interval_seconds",
										}),
								),
							)
				const updated = yield* targets
					.update(
						tenant.orgId,
						target.id,
						new UpdateScrapeTargetRequest({
							...Option.match(Option.fromUndefinedOr(params.enabled), {
								onNone: () => undefined,
								onSome: (enabled) => ({ enabled }),
							}),
							...Option.match(Option.fromUndefinedOr(params.url), {
								onNone: () => undefined,
								onSome: (url) => ({ url }),
							}),
							...Option.match(Option.fromUndefinedOr(params.name), {
								onNone: () => undefined,
								onSome: (name) => ({ name }),
							}),
							...Option.match(Option.fromUndefinedOr(params.service), {
								onNone: () => undefined,
								onSome: (service) => ({ serviceName: service }),
							}),
							...Option.match(Option.fromUndefinedOr(interval), {
								onNone: () => undefined,
								onSome: (interval) => ({ scrapeIntervalSeconds: interval }),
							}),
						}),
					)
					.pipe(
						Effect.catchTag("@maple/http/errors/ScrapeTargetValidationError", (error) =>
							Effect.fail(new McpInvalidInputError({ message: error.message })),
						),
						Effect.mapError((error) =>
							Schema.is(McpInvalidInputError)(error)
								? error
								: queryError("manage_scrape_target")(error),
						),
					)
				return { action: "updated" as const, target: toRow(updated) }
			}),
			render: (output) => renderTarget(`Scrape target ${output.action}`, output.target),
		})
		.action("delete", {
			description:
				"Stop scraping a Prometheus target and delete it with its check history; metrics already stored stay. Irreversible; requires confirm=true. To stop it for a while, manage_scrape_target action=update enabled=false instead.",
			parameters: Schema.Struct({
				target: P.text("The target's name or id"),
				confirm: P.flag("Must be true. There is no undo."),
			}),
			hints: { readOnly: false, destructive: true, idempotent: false },
			permission: "scrape_targets:manage",
			handler: Effect.fn("McpTool.deleteScrapeTarget")(function* (params) {
				if (params.confirm !== true) {
					return yield* new McpInvalidInputError({
						message: `Deletion not confirmed. Re-call manage_scrape_target action=delete with confirm=true to delete "${params.target}", or pause it with manage_scrape_target action=update enabled=false.`,
						parameter: "confirm",
					})
				}
				const tenant = yield* CurrentMcpTenant
				const targets = yield* ScrapeTargetsService
				const target = yield* resolveTarget("manage_scrape_target", tenant.orgId, params.target)
				yield* targets
					.delete(tenant.orgId, target.id)
					.pipe(Effect.mapError(queryError("manage_scrape_target")))
				return { deleted: true, id: target.id, name: target.name }
			}),
			render: (output) => ({
				title: "Scrape target deleted",
				blocks: [doc.text(`Deleted "${output.name}" (${output.id}). Its stored metrics remain.`)],
			}),
		})
}
