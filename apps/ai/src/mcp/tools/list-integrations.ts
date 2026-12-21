import { McpQueryError, type McpToolRegistrar } from "./types"
import { truncate } from "../lib/format"
import { DateTime, Number as Num, Clock, Effect, Schema, Array as Arr, String as Str, Option } from "effect"
import { ListIntegrationsOutput } from "@maple/domain/mcp-outputs"
import { INTEGRATION_PROVIDERS, type IntegrationInventory } from "@maple/domain/integration-inventory"
import { CurrentMcpTenant } from "../tenant"
import * as P from "../lib/params"
import { doc, type NextCall } from "../lib/tool-doc"
import { IntegrationInventoryService } from "@maple/backend-integrations/IntegrationInventoryService"

const TOOL = "list_integrations"

/** Resources kept per provider in the overview: the worst ones, enough to name the problem. */
const OVERVIEW_RESOURCES = 5
/** Resources kept for one provider: a large Cloudflare account has hundreds of zones. */
const PROVIDER_RESOURCES = 200

const iso = (ms: number | null) => (ms === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ms)))

type Output = typeof ListIntegrationsOutput.Type

/** Providers whose data `list_infra` reads. */
const PLATFORM_PROVIDERS: ReadonlySet<string> = new Set(["cloudflare", "railway", "planetscale", "vercel"])

/** Where each provider's data is read next, once the integration is known to deliver it. */
const nextFor = (integration: Output["integrations"][number]): ReadonlyArray<NextCall> => {
	switch (integration.provider) {
		case "github":
			return [
				doc.next("list_source_repositories", {}, "the repositories source tools can read"),
				...(Arr.some(integration.feeds, (feed) => Str.startsWith("GitHub Actions")(feed))
					? [doc.next("ci_runs", {}, "recent workflow runs, failures and durations")]
					: []),
			]
		case "prometheus":
			return [doc.next("list_metrics", {}, "the metrics scrape targets deliver")]
		case "cloudflare":
			return [
				doc.next(
					"list_infra",
					{ kind: "cloudflare_zones" },
					"zone traffic, 5xx rate, cache hits and latency",
				),
				doc.next(
					"list_infra",
					{ kind: "cloudflare_workers" },
					"Worker invocations, errors and CPU time",
				),
			]
		case "railway":
			return [
				doc.next(
					"list_infra",
					{ kind: "railway_services" },
					"Railway services against their CPU and memory limits",
				),
			]
		case "planetscale":
			return [
				doc.next(
					"list_infra",
					{ kind: "planetscale_databases" },
					"database CPU, memory, storage and replica lag",
				),
			]
		case "vercel":
			return [
				doc.next(
					"list_infra",
					{ kind: "vercel_projects" },
					"Vercel projects' requests, 5xx rate and error logs from the log drain",
				),
			]
		case "search_console":
			return [
				doc.next("search_console_queries", {}, "search queries with clicks, CTR and position"),
				doc.next(
					"search_console_pages",
					{},
					"search landing pages with Maple sessions, bounce rate and conversions",
				),
			]
		case "gcp":
			return [
				doc.next(
					"list_infra",
					{ kind: "gcp_workloads" },
					"Cloud Run, Cloud Functions, GKE, Compute Engine, Cloud SQL, Pub/Sub and load balancer workloads with their metrics",
				),
				doc.next("list_metrics", {}, "the Cloud Monitoring metrics the connector delivers"),
			]
		case "aws":
			return [
				doc.next(
					"list_infra",
					{ kind: "aws_resources" },
					"ECS, EC2, load balancer, RDS, Lambda and SQS resources, what needs a look first",
				),
				doc.next("list_metrics", {}, "the CloudWatch metrics the metric stream delivers"),
			]
		case "supabase":
			return [
				doc.next(
					"list_infra",
					{ kind: "supabase_projects" },
					"Supabase projects' CPU, memory, data volume, connections and API errors",
				),
				doc.next("list_metrics", {}, "the project metrics the managed scrape delivers"),
			]
		// Fleet feeds the audit log and Security Center, which are admin pages with no tool.
		case "fleet":
		case "chat":
			return []
	}
}

export function registerListIntegrationsTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "List Integrations",
		description:
			"Every third-party integration connected to this Maple organization (GitHub, Cloudflare, Google Cloud, AWS, Railway, Fleet, Vercel, PlanetScale, Supabase, Google Search Console, " +
			"Prometheus scrape targets, chat workspaces), what Maple data each one feeds, and whether it is working: " +
			"revoked grants, failing or stale pollers, repositories that do not sync, scrape targets that error. Each " +
			"provider lists its resources (repositories, zones, Workers, Logpush jobs, Hyperdrive configs, Railway " +
			"environments, Vercel drains, databases, Google Cloud scopes, AWS accounts, Supabase projects, scrape targets) worst first. Answers 'what is connected' and 'why is my Cloudflare / " +
			"Railway / PlanetScale data missing'. Read from Maple's own state, so it never calls the providers. Which sender stopped sending: list_ingest_sources.",
		parameters: Schema.Struct({
			provider: P.optionalOneOf(
				INTEGRATION_PROVIDERS,
				"Only this provider, with all of its resources. Omit for every provider with its worst resources",
			),
		}),
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Checking integrations", "Listing connected integrations"],
		handler: Effect.fn("McpTool.listIntegrations")(function* ({ provider }) {
			const tenant = yield* CurrentMcpTenant
			const service = yield* IntegrationInventoryService
			const inventory = yield* service
				.list(tenant.orgId)
				.pipe(
					Effect.mapError(
						(error) =>
							new McpQueryError({ message: error.message, pipeName: TOOL, cause: error }),
					),
				)
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.integrations.connected": inventory.integrations.length,
				"maple.integrations.unhealthy": Arr.filter(
					inventory.integrations,
					(i) => i.status !== "healthy",
				).length,
			})
			const now = yield* Clock.currentTimeMillis
			return toStructured(inventory, provider, now)
		}),
		render: (output) => {
			const filter = output.providerFilter
			if (output.integrations.length === 0) {
				const available = Arr.filter(
					output.available,
					(a) => filter === undefined || a.provider === filter,
				)
				return {
					title: "Integrations",
					empty: {
						message:
							filter === undefined
								? "No integration is connected to this organization."
								: `${filter} is not connected to this organization.`,
						hints: [
							filter === undefined
								? "Connect data integrations in Sources, chat and alert connectors in Settings → Integrations. Each feeds:"
								: filter === "chat" || filter === "fleet"
									? "Connect it in Settings → Integrations. Each feeds:"
									: "Connect it in Sources. Each feeds:",
							...Arr.map(available, (a) => `${a.provider}: ${Arr.join(a.feeds, "; ")}`),
						],
					},
					blocks: [],
				}
			}
			const unhealthy = Arr.filter(output.integrations, (i) => i.status !== "healthy")
			const resourceTable = (integration: Output["integrations"][number]) =>
				doc.table(
					["Kind", "Name", "Status", "Last success", "Error / note"],
					Arr.map(integration.resources, (r) => [
						r.kind,
						r.name,
						r.status,
						r.lastSuccessAt ?? "",
						truncate(r.lastError ?? r.note ?? "", 160),
					]),
				)
			const blocks =
				filter === undefined
					? [
							doc.table(
								["Provider", "Status", "Account", "Unhealthy", "Problem"],
								Arr.map(output.integrations, (i) => [
									i.provider,
									i.status,
									i.account ?? "",
									`${i.unhealthyCount} of ${i.resourceCount}`,
									truncate(i.problem ?? "", 200),
								]),
							),
							...Arr.flatMap(unhealthy, (i) =>
								Arr.some(i.resources, (r) => r.status !== "healthy")
									? [doc.heading(`${i.provider}: worst resources`), resourceTable(i)]
									: [],
							),
							...(output.available.length === 0
								? []
								: [
										doc.text(
											`Not connected: ${Arr.join(
												Arr.map(output.available, (a) => a.provider),
												", ",
											)}.`,
										),
									]),
							doc.text(
								"Only resources with a problem are listed. `list_integrations provider=<name>` lists every resource of one provider, with the tools that read its data.",
							),
						]
					: Arr.flatMap(output.integrations, (i) => [
							doc.fields([
								["Status", i.status],
								["Account", i.account ?? undefined],
								["Connected", i.connectedAt ?? undefined],
								["Problem", i.problem ?? undefined],
								["Feeds", Arr.join(i.feeds, "; ")],
							]),
							...(i.resources.length === 0 ? [] : [resourceTable(i)]),
						])
			const shown = Arr.reduce(output.integrations, 0, (n, i) => Num.sum(n, i.resources.length))
			const total = Arr.reduce(output.integrations, 0, (n, i) => Num.sum(n, i.resourceCount))
			return {
				title: filter === undefined ? "Integrations" : `Integration: ${filter}`,
				blocks,
				...(filter !== undefined && shown < total
					? { truncation: { shown, total, noun: "resources" } }
					: undefined),
				// The overview stays short: the audit, drill-downs where problems were cut off, and one
				// way into the platform data. A single provider gets the calls that read its data.
				next:
					filter === undefined
						? [
								...(unhealthy.length > 0
									? [
											doc.next(
												"audit_setup",
												{},
												"the rest of the setup checks, with fix hints",
											),
										]
									: []),
								...Arr.map(
									Arr.filter(unhealthy, (i) => i.resources.length >= OVERVIEW_RESOURCES),
									(i) =>
										doc.next(
											TOOL,
											{ provider: i.provider },
											`every ${i.provider} resource`,
										),
								),
								...(Arr.some(output.integrations, (i) => PLATFORM_PROVIDERS.has(i.provider))
									? [
											doc.next(
												"list_infra",
												{},
												"what the connected platforms report: zones, Workers, Railway services, databases",
											),
										]
									: []),
							]
						: Arr.flatMap(output.integrations, nextFor),
			}
		},
	})
}

const toStructured = (
	inventory: IntegrationInventory,
	provider: (typeof INTEGRATION_PROVIDERS)[number] | undefined,
	now: number,
): Output => {
	const cap = provider === undefined ? OVERVIEW_RESOURCES : PROVIDER_RESOURCES
	return {
		generatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
		integrations: Arr.map(
			Arr.filter(inventory.integrations, (i) => provider === undefined || i.provider === provider),
			(i) => ({
				provider: i.provider,
				status: i.status,
				account: i.account,
				connectedAt: iso(i.connectedAt),
				problem: i.problem,
				feeds: i.feeds,
				// The overview only needs the resources that explain a problem.
				resources: Arr.map(
					Arr.filter(i.resources, (r) => provider !== undefined || r.status !== "healthy").slice(
						0,
						cap,
					),
					(r) => ({
						kind: r.kind,
						name: r.name,
						status: r.status,
						lastSuccessAt: iso(r.lastSuccessAt),
						lastError: r.lastError,
						note: r.note,
					}),
				),
				resourceCount: i.resources.length,
				unhealthyCount: Arr.filter(i.resources, (r) => r.status !== "healthy").length,
			}),
		),
		available: Arr.map(inventory.available, (a) => ({ provider: a.provider, feeds: a.feeds })),
		...Option.match(Option.fromUndefinedOr(provider), {
			onNone: () => undefined,
			onSome: (provider) => ({ providerFilter: provider }),
		}),
	}
}
