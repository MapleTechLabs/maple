import { randomBytes, randomUUID } from "node:crypto"
import {
	IntegrationsConfigurationError,
	IntegrationsNotConnectedError,
	IntegrationsPersistenceError,
	IntegrationsRevokedError,
	IntegrationsUpstreamError,
	IntegrationsValidationError,
	PlanetScaleApiMetricsStatus,
	type PlanetScaleFeaturesRequest,
	PlanetScaleIntegrationStatus,
	PlanetScaleScrapeTargetSummary,
	ScrapeTargetId,
	ScrapeTargetNotFoundError,
	ScrapeTargetStoredConfigInvalidError,
	UpdateScrapeTargetRequest,
	CreateScrapeTargetRequest,
	UserId,
	type ScrapeTargetPersistenceError,
	type OrgId,
	type PlanetScaleMetricsTokenRequest,
	type PlanetScaleSelectOrganizationRequest,
} from "@maple/domain/http"
import type { MapleDb } from "@maple/db/client"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	PlanetscaleConnections,
	PlanetscaleDatabases,
	PlanetscalePollState,
	ScrapeTargets,
	type PlanetScaleConnectionRow,
	type ScrapeTargetRow,
} from "@maple/db/tables"
import {
	Number as Num,
	Clock,
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Schema,
	String as Str,
	Array as Arr,
	Record as Rec,
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { openSecret, sealSecret, secretKeyringFromEnv } from "@maple/backend-platform/SecretBox"
import { planetScaleWebhookSecretSlot } from "@maple/backend-platform/secret-slots"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { encodePlainJson } from "@maple/backend-platform/json"
import { Env } from "@maple/backend-platform/Env"
import { readPlanetScaleApiBaseUrl } from "./planetscale/config"
import { DiscoveryConfigSchema } from "./planetscale/discovery-config"
import { PlanetScaleDiscoveryCache } from "./PlanetScaleDiscoveryService"
import { PLANETSCALE_DEPLOY_REQUESTS_DATASET, PLANETSCALE_METRICS_DATASET } from "./planetscale/poll-state"
import { scrapesWithToken } from "./PlanetScaleMetricsService"
import {
	PlanetScaleOAuthService,
	planetScaleBearerHeader,
} from "@maple/backend-integrations/oauth/PlanetScaleOAuthService"
import { ScrapeTargetsService, type ScrapeTargetsServiceApi } from "./ScrapeTargetsService"
import { ScrapeTargetRuntimeService, createAndProbeScrapeTarget } from "./ScrapeTargetRuntimeService"
import { planetScaleWebhookStatus, PlanetScaleWebhookService } from "./PlanetScaleWebhookService"
import { IntegrationCostLifecycle } from "./integration-lifecycle-hooks"
import {
	deleteSourcesOf,
	createIntegrationSource,
	integrationSourceName,
} from "@maple/backend-core/org/integration-sources"

/**
 * First-class PlanetScale integration: one OAuth-backed connection per org.
 * The OAuth grant itself (tokens, refresh) lives in `oauth_connections` via
 * PlanetScaleOAuthService; this service owns the org binding on top of it.
 * `finalizeOrgSelection` validates the chosen PlanetScale organization against
 * the grant, probes API permissions, persists the binding, and auto-provisions
 * (or adopts) the `planetscale`-type scrape target that feeds branch metrics
 * through the existing scraper pipeline. The managed target is marked
 * `managedBy = "planetscale:{connectionId}"` and torn down on disconnect.
 */

const managedByForConnection = (connectionId: string): string => `planetscale:${connectionId}`

const PROBE_TIMEOUT = Duration.seconds(10)

/** Permission keys stored in `detectedPermissionsJson` / surfaced in status. */
export interface PlanetScaleDetectedPermissions {
	readonly readOrganization: boolean
	readonly readDatabases: boolean
}

type ScrapeTargetMutationError =
	| Effect.Error<ReturnType<ScrapeTargetsServiceApi["create"]>>
	| Effect.Error<ReturnType<ScrapeTargetsServiceApi["update"]>>

export interface PlanetScaleConnectionServiceApi {
	readonly getStatus: (
		orgId: OrgId,
	) => Effect.Effect<
		PlanetScaleIntegrationStatus,
		IntegrationsPersistenceError | ScrapeTargetStoredConfigInvalidError
	>
	/**
	 * Bind the org's stored OAuth grant to one PlanetScale organization. Called
	 * from the OAuth callback (single-org auto-bind) and the org-picker endpoint;
	 * re-binding (changing org / editing filters) is an upsert.
	 */
	readonly finalizeOrgSelection: (
		orgId: OrgId,
		request: Pick<
			PlanetScaleSelectOrganizationRequest,
			"organization" | "includeBranches" | "excludeBranches"
		>,
	) => Effect.Effect<
		PlanetScaleIntegrationStatus,
		| IntegrationsNotConnectedError
		| IntegrationsRevokedError
		| IntegrationsValidationError
		| IntegrationsConfigurationError
		| IntegrationsUpstreamError
		| IntegrationsPersistenceError
		| ScrapeTargetMutationError
	>
	/**
	 * Attach (or rotate) the service token that authenticates branch-metrics
	 * scraping — PlanetScale's metrics endpoints only accept service tokens, so
	 * this is the one credential the OAuth grant can't replace. Validates the
	 * token against the metrics discovery endpoint before storing it on the
	 * managed scrape target and re-enabling scraping.
	 */
	readonly setMetricsToken: (
		orgId: OrgId,
		request: PlanetScaleMetricsTokenRequest,
	) => Effect.Effect<
		PlanetScaleIntegrationStatus,
		| IntegrationsNotConnectedError
		| IntegrationsValidationError
		| IntegrationsUpstreamError
		| IntegrationsPersistenceError
		| ScrapeTargetMutationError
	>
	/**
	 * Turn metrics or events on or off. Events off deletes the webhooks Maple registered; on
	 * registers them again. Data already collected stays.
	 */
	readonly setFeatures: (
		orgId: OrgId,
		request: PlanetScaleFeaturesRequest,
	) => Effect.Effect<
		PlanetScaleIntegrationStatus,
		IntegrationsNotConnectedError | IntegrationsPersistenceError | ScrapeTargetStoredConfigInvalidError
	>
	/** Drop the org binding, the managed scrape target, and the OAuth grant. */
	readonly disconnect: (orgId: OrgId) => Effect.Effect<
		{
			readonly disconnected: boolean
			/** False when a webhook Maple registered could not be deleted at PlanetScale. */
			readonly webhooksRemoved: boolean
		},
		IntegrationsPersistenceError | ScrapeTargetPersistenceError
	>
	/** Load the org's connection row (null when not connected) — for pollers/webhooks. */
	readonly loadConnection: (
		orgId: OrgId,
	) => Effect.Effect<PlanetScaleConnectionRow | null, IntegrationsPersistenceError>
	/**
	 * Load a connection by its own id, unscoped: the public webhook receiver only has the id
	 * from its path, and the org is derived from the row it finds.
	 */
	readonly loadConnectionById: (
		connectionId: string,
	) => Effect.Effect<PlanetScaleConnectionRow | null, IntegrationsPersistenceError>
	/** Webhook endpoint path + decrypted HMAC secret for manual setup (admin-gated at the route). */
	readonly webhookConfig: (
		orgId: OrgId,
	) => Effect.Effect<
		{ readonly configured: boolean; readonly path: string | null; readonly secret: string | null },
		IntegrationsPersistenceError
	>
}

const toPersistenceError = makePersistenceErrorMapper(
	IntegrationsPersistenceError,
	"PlanetScale connection persistence failed",
)

const decodeUserIdSync = Schema.decodeUnknownSync(UserId)

const decodeStoredDiscoveryConfig = (row: ScrapeTargetRow) =>
	Schema.decodeUnknownEffect(DiscoveryConfigSchema)(row.discoveryConfigJson).pipe(
		Effect.mapError(
			(cause) =>
				new ScrapeTargetStoredConfigInvalidError({
					rawTargetId: row.id,
					component: "discovery_config",
					message: "Stored PlanetScale discovery configuration is invalid",
					cause,
				}),
		),
	)

export class PlanetScaleConnectionService extends Context.Service<
	PlanetScaleConnectionService,
	PlanetScaleConnectionServiceApi
>()("@maple/backend/services/PlanetScaleConnectionService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const costLifecycle = yield* Effect.serviceOption(IntegrationCostLifecycle)
		const dbExecute = makeDbExecute(database, "PlanetScaleConnectionService", toPersistenceError)
		const env = yield* Env
		const planetScaleApiBaseUrl = yield* readPlanetScaleApiBaseUrl
		const scrapeTargetsService = yield* ScrapeTargetsService
		const scrapeTargetRuntime = yield* ScrapeTargetRuntimeService
		const psOAuth = yield* PlanetScaleOAuthService
		const discovery = yield* PlanetScaleDiscoveryCache
		const webhooks = yield* PlanetScaleWebhookService
		const httpClient = yield* HttpClient.HttpClient
		const keyring = yield* secretKeyringFromEnv(
			env,
			(message) => new IntegrationsPersistenceError({ message }),
		)
		const apiBase = Str.replace(/\/$/, "")(planetScaleApiBaseUrl)

		/**
		 * GET an absolute URL with the given Authorization header (an OAuth bearer
		 * or a service-token scheme). Returns the HTTP status and body text;
		 * network-level failures surface as IntegrationsUpstreamError.
		 */
		const probeUrl = Effect.fn("PlanetScaleConnectionService.probeUrl")(function* (
			url: string,
			authorization: string,
		) {
			return yield* Effect.gen(function* () {
				const request = HttpClientRequest.get(url).pipe(
					HttpClientRequest.setHeaders({
						Authorization: authorization,
						Accept: "application/json",
					}),
				)
				const res = yield* httpClient.execute(request)
				// Read (and thereby drain) the body so the connection is released.
				const text = yield* res.text
				return { status: res.status, text }
			}).pipe(
				Effect.mapError(
					(error) =>
						new IntegrationsUpstreamError({
							message: `PlanetScale API request failed: ${error.message}`,
						}),
				),
				Effect.timeoutOrElse({
					duration: PROBE_TIMEOUT,
					orElse: () =>
						Effect.fail(
							new IntegrationsUpstreamError({
								message: "PlanetScale API request timed out after 10s",
							}),
						),
				}),
			)
		})

		/** GET a management-API path; returns only the HTTP status. */
		const probeStatus = Effect.fn("PlanetScaleConnectionService.probeStatus")(function* (
			path: string,
			authorization: string,
		) {
			const response = yield* probeUrl(`${apiBase}${path}`, authorization)
			return response.status
		})

		const probePermissions = Effect.fn("PlanetScaleConnectionService.probePermissions")(function* (
			organization: string,
			accessToken: string,
		) {
			const org = encodeURIComponent(organization)
			const bearer = planetScaleBearerHeader(accessToken)
			const [orgStatus, databasesStatus] = yield* Effect.all(
				[
					probeStatus(`/v1/organizations/${org}`, bearer),
					probeStatus(`/v1/organizations/${org}/databases?per_page=1`, bearer),
				],
				{ concurrency: 2 },
			)
			const ok = (status: number) => status >= 200 && status < 300
			const permissions: PlanetScaleDetectedPermissions = {
				readOrganization: ok(orgStatus),
				readDatabases: ok(databasesStatus),
			}
			return { permissions, orgStatus }
		})

		const selectConnection = Effect.fn("PlanetScaleConnectionService.selectConnection")(function* (
			orgId: OrgId,
		) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(PlanetscaleConnections)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.limit(1),
				),
			)
			return rows[0] ?? null
		})

		const selectManagedTarget = Effect.fn("PlanetScaleConnectionService.selectManagedTarget")(function* (
			connection: PlanetScaleConnectionRow,
		) {
			const scrapeTargetId = connection.scrapeTargetId
			if (scrapeTargetId === null) return null
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(ScrapeTargets)
						.select()
						.where(($) => [$.orgId.eq(connection.orgId), $.id.eq(scrapeTargetId)])
						.limit(1),
				),
			)
			return rows[0] ?? null
		})

		const statusForConnection = Effect.fn("PlanetScaleConnectionService.statusForConnection")(function* (
			orgId: OrgId,
			connection: PlanetScaleConnectionRow | null,
		) {
			const grant = yield* psOAuth.grantStatus(orgId)
			if (connection === null) {
				// A stored grant with no org binding is the pending-picker state.
				const pendingOrgSelection = yield* psOAuth.hasConnection(orgId)
				return new PlanetScaleIntegrationStatus({
					connected: false,
					pendingOrgSelection,
					metricsAuth: "api",
					apiMetrics: null,
					organization: null,
					connectedByUserId: null,
					detectedPermissions: null,
					scrapeTarget: null,
					webhooks: null,
					metricsEnabled: true,
					eventsEnabled: true,
					lastInventoryAt: null,
					lastInventoryError: null,
					revokedAt: grant.revokedAt,
					expiresAt: grant.expiresAt,
				})
			}
			const target = yield* selectManagedTarget(connection)
			const discoveryConfig = target ? yield* decodeStoredDiscoveryConfig(target) : null
			const databases = yield* dbExecute((db) =>
				db.run(
					PG.from(PlanetscaleDatabases)
						.select("webhookId", "webhookError")
						.where(($) => [$.orgId.eq(orgId), $.deletedAt.isNull()]),
				),
			)
			// A stored service token keeps Prometheus scraping; everything else is polled
			// from the metrics API (PlanetScaleMetricsService, which skips the former).
			const metricsAuth = scrapesWithToken(target) ? ("service_token" as const) : ("api" as const)
			// Branch rows carry each branch's last ingest; the org row ("") the last tick's failures.
			const metricsPoll =
				metricsAuth === "api"
					? yield* dbExecute((db) =>
							db.run(
								PG.from(PlanetscalePollState)
									.select("databaseId", "lastSuccessAt", "lastError")
									.where(($) => [
										$.orgId.eq(orgId),
										$.dataset.eq(PLANETSCALE_METRICS_DATASET),
									]),
							),
						)
					: []
			const lastPolledAt = Arr.reduce<(typeof metricsPoll)[number], number | null>(
				metricsPoll,
				null,
				(latest, row) =>
					row.databaseId === "" || row.lastSuccessAt === null
						? latest
						: Num.ReducerMax.combine(latest ?? 0, row.lastSuccessAt),
			)
			return new PlanetScaleIntegrationStatus({
				connected: true,
				pendingOrgSelection: false,
				metricsAuth,
				apiMetrics:
					metricsAuth === "api"
						? new PlanetScaleApiMetricsStatus({
								lastPolledAt,
								lastError:
									Option.getOrUndefined(
										Arr.findFirst(metricsPoll, (row) => row.databaseId === ""),
									)?.lastError ?? null,
							})
						: null,
				organization: connection.psOrganization,
				connectedByUserId: decodeUserIdSync(connection.connectedByUserId),
				detectedPermissions: connection.detectedPermissionsJson ?? null,
				scrapeTarget: target
					? new PlanetScaleScrapeTargetSummary({
							id: target.id,
							enabled: target.enabled,
							scrapeIntervalSeconds: target.scrapeIntervalSeconds,
							includeBranches: discoveryConfig?.includeBranches ?? [],
							excludeBranches: discoveryConfig?.excludeBranches ?? [],
							lastScrapeAt: target.lastScrapeAt,
							lastScrapeError: target.lastScrapeError,
						})
					: null,
				webhooks: planetScaleWebhookStatus(grant.scopes, databases),
				metricsEnabled: connection.metricsEnabled,
				eventsEnabled: connection.eventsEnabled,
				lastInventoryAt: connection.lastInventoryAt,
				lastInventoryError: connection.lastInventoryError,
				revokedAt: grant.revokedAt,
				expiresAt: grant.expiresAt,
			})
		})

		const getStatus = Effect.fn("PlanetScaleConnectionService.getStatus")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const connection = yield* selectConnection(orgId)
			return yield* statusForConnection(orgId, connection)
		})

		/**
		 * Find an org's existing planetscale scrape target for the same PlanetScale
		 * organization — a user-created row from the manual escape hatch (or the
		 * managed row of a prior connection). Adopted in place so binding never
		 * double-scrapes the org.
		 */
		const findAdoptableTarget = Effect.fn("PlanetScaleConnectionService.findAdoptableTarget")(function* (
			orgId: OrgId,
			organization: string,
		) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(ScrapeTargets)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.targetType.eq("planetscale")]),
				),
			)
			const targetsWithConfig = yield* Effect.forEach(rows, (row) =>
				Effect.map(decodeStoredDiscoveryConfig(row), (config) => ({ row, config })),
			)
			return (
				Option.getOrUndefined(
					Arr.findFirst(targetsWithConfig, ({ config }) => config.organization === organization),
				)?.row ?? null
			)
		})

		const finalizeOrgSelection = Effect.fn("PlanetScaleConnectionService.finalizeOrgSelection")(
			function* (
				orgId: OrgId,
				request: Pick<
					PlanetScaleSelectOrganizationRequest,
					"organization" | "includeBranches" | "excludeBranches"
				>,
			) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const organization = Str.trim(request.organization)

				const { accessToken } = yield* psOAuth.getValidAccessToken(orgId)

				// The grant is the authority on which orgs may be bound — a slug outside
				// it would provision a scrape target that 403s on every scrape.
				const grantedOrgs = yield* psOAuth.listOrganizations(orgId)
				if (!Arr.some(grantedOrgs, (org) => org.name === organization)) {
					return yield* new IntegrationsValidationError({
						message: `The PlanetScale authorization does not grant access to organization "${organization}" — re-authorize or pick another organization.`,
					})
				}

				// Probe what the grant can do against this org. Branch metrics come from the
				// metrics API on the same grant (PlanetScaleMetricsService).
				const { permissions } = yield* probePermissions(organization, accessToken)

				// Attribution comes from the grant, so finalize behaves identically when
				// called from the tenantless OAuth callback and the picker endpoint. The
				// grant row must exist here — getValidAccessToken just used it.
				const connectedByUserId = yield* psOAuth.connectedByUserId(orgId)
				if (connectedByUserId === null) {
					return yield* new IntegrationsNotConnectedError({
						message: "PlanetScale is not connected for this organization",
					})
				}

				const now = yield* Clock.currentTimeMillis
				const existing = yield* selectConnection(orgId)
				const orgChanged = existing !== null && existing.psOrganization !== organization
				const connectionId = existing?.id ?? randomUUID()
				const managedBy = managedByForConnection(connectionId)

				// Provision or adopt the managed scrape target. It holds the branch filters;
				// it scrapes only when it carries a service token (an adopted user row).
				const adoptable = yield* findAdoptableTarget(orgId, organization)
				let scrapeTargetId: ScrapeTargetId
				let createdTarget = false
				if (adoptable !== null) {
					// An adopted row with working service-token credentials keeps them —
					// that's the auth the metrics endpoints actually accept. Only
					// credential-less rows switch to grant-resolved auth, and those stay
					// enabled only if the bearer probe passed.
					const keepsToken =
						adoptable.authType === "token" && adoptable.authCredentialsCiphertext !== null
					yield* scrapeTargetsService.update(
						orgId,
						adoptable.id,
						new UpdateScrapeTargetRequest({
							...(!keepsToken ? { authType: "planetscale_oauth" } : undefined),
							...Option.match(Option.fromUndefinedOr(request.includeBranches), {
								onNone: () => undefined,
								onSome: (includeBranches) => ({
									includeBranches,
								}),
							}),
							...Option.match(Option.fromUndefinedOr(request.excludeBranches), {
								onNone: () => undefined,
								onSome: (excludeBranches) => ({
									excludeBranches,
								}),
							}),
							enabled: keepsToken,
						}),
						// The integration owns this row, so it writes past the
						// managed-row guard the generic scrape API is held to.
						{ allowManaged: true },
					)
					scrapeTargetId = adoptable.id
				} else {
					const created = yield* createAndProbeScrapeTarget(
						scrapeTargetsService,
						scrapeTargetRuntime,
						orgId,
						new CreateScrapeTargetRequest({
							name: `PlanetScale (${organization})`,
							targetType: "planetscale",
							organization,
							authType: "planetscale_oauth",
							...Option.match(Option.fromUndefinedOr(request.includeBranches), {
								onNone: () => undefined,
								onSome: (includeBranches) => ({
									includeBranches,
								}),
							}),
							...Option.match(Option.fromUndefinedOr(request.excludeBranches), {
								onNone: () => undefined,
								onSome: (excludeBranches) => ({
									excludeBranches,
								}),
							}),
							// Holds the branch filters for the metrics API poller; Prometheus
							// discovery rejects the OAuth grant, so it never scrapes.
							enabled: false,
						}),
						// Marked managed below, in the connection's transaction.
						{ allowManaged: true },
					)
					scrapeTargetId = created.id
					createdTarget = true
				}

				// Encrypt before opening the transaction so it only covers database I/O.
				// The secret is minted once and retained across organization rebindings.
				const encryptedWebhookSecret =
					existing === null
						? yield* sealSecret(
								keyring,
								planetScaleWebhookSecretSlot,
								{ orgId, id: connectionId },
								randomBytes(32).toString("hex"),
								() =>
									new IntegrationsPersistenceError({
										message: "Failed to encrypt PlanetScale webhook secret",
									}),
							)
						: null

				// Remove the old organization's webhooks only after target/filter validation has
				// succeeded, and before the binding transaction retires its live database rows.
				if (orgChanged) {
					yield* webhooks.removeAll(existing)
				}

				const retiredTargets = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// The connection's source; the managed target sends as it, and a target adopted
							// from the user loses its own Prometheus source.
							const sourceId =
								existing?.sourceId ??
								(yield* createIntegrationSource(
									db,
									orgId,
									{
										platform: "planetscale",
										name: integrationSourceName.planetscale(organization),
									},
									now,
								))
							const [target] = yield* db.run(
								PG.from(ScrapeTargets)
									.select("sourceId")
									.where(($) => [$.orgId.eq(orgId), $.id.eq(scrapeTargetId)])
									.limit(1),
							)
							const claimed = yield* db.run(
								PG.update(ScrapeTargets)
									.set({ managedBy, sourceId })
									.where(($) => [$.orgId.eq(orgId), $.id.eq(scrapeTargetId)])
									.returning("id"),
							)
							const previousSourceId = target?.sourceId ?? null
							if (previousSourceId !== sourceId) {
								yield* deleteSourcesOf(
									db,
									orgId,
									[{ sourceId: previousSourceId }],
									"prometheus",
								)
							}
							if (claimed.length !== 1) {
								return yield* new IntegrationsPersistenceError({
									message:
										"Replacement PlanetScale scrape target disappeared before binding",
								})
							}

							if (existing !== null) {
								const rebound = yield* db.run(
									PG.update(PlanetscaleConnections)
										.set({
											psOrganization: organization,
											connectedByUserId,
											scrapeTargetId,
											sourceId,
											detectedPermissionsJson: { ...permissions },
											updatedAt: now,
										})
										.where(($) => [$.id.eq(existing.id)])
										.returning("id"),
								)
								if (rebound.length !== 1) {
									return yield* new IntegrationsPersistenceError({
										message: "PlanetScale connection disappeared before rebinding",
									})
								}

								if (orgChanged) {
									// The old organization's databases and poll state are not the new one's: retire
									// them atomically with the new binding so a failed bind leaves them intact.
									yield* db.run(
										PG.update(PlanetscaleDatabases)
											.set({ deletedAt: now, updatedAt: now })
											.where(($) => [$.orgId.eq(orgId), $.deletedAt.isNull()]),
									)
									yield* db.run(
										PG.deleteFrom(PlanetscalePollState).where(($) => [$.orgId.eq(orgId)]),
									)
								}

								// The Cost page's source reads this connection, and another organization's
								// invoices are not its history. Decided by the source's own account, here in
								// the transaction, not by the connection as it was read before it.
								if (Option.isSome(costLifecycle)) {
									yield* costLifecycle.value.removePlanetScaleCostSourcesOfOthers(
										db,
										orgId,
										organization,
									)
								}

								const previousTargetId = existing.scrapeTargetId
								if (previousTargetId === null || previousTargetId === scrapeTargetId) {
									return []
								}

								// Ownership is part of the predicate: a target transferred by a
								// concurrent operation is never removed by this connection.
								return yield* db.run(
									PG.deleteFrom(ScrapeTargets)
										.where(($) => [
											$.orgId.eq(orgId),
											$.id.eq(previousTargetId),
											$.managedBy.eq(managedBy),
										])
										.returning("id"),
								)
							}

							if (encryptedWebhookSecret === null) {
								return yield* new IntegrationsPersistenceError({
									message: "Missing webhook secret for new PlanetScale connection",
								})
							}
							const inserted = yield* db.run(
								PG.insertInto(PlanetscaleConnections)
									.values({
										id: connectionId,
										orgId,
										sourceId,
										psOrganization: organization,
										connectedByUserId,
										scrapeTargetId,
										webhookSecretCiphertext: encryptedWebhookSecret.ciphertext,
										webhookSecretIv: encryptedWebhookSecret.iv,
										webhookSecretTag: encryptedWebhookSecret.tag,
										detectedPermissionsJson: { ...permissions },
										createdAt: now,
										updatedAt: now,
									})
									.returning("id"),
							)
							if (inserted.length !== 1) {
								return yield* new IntegrationsPersistenceError({
									message: "Failed to persist PlanetScale connection",
								})
							}
							return []
						}),
					),
				).pipe(
					Effect.tapError(() =>
						createdTarget
							? scrapeTargetsService.deleteManaged(orgId, scrapeTargetId).pipe(
									Effect.catchTag(
										"@maple/http/errors/ScrapeTargetNotFoundError",
										() => Effect.void,
									),
									Effect.catch((error) =>
										Effect.logWarning(
											"Failed to compensate newly created PlanetScale target after binding failure",
										).pipe(
											Effect.annotateLogs({
												orgId,
												scrapeTargetId,
												error: String(error),
											}),
										),
									),
								)
							: Effect.void,
					),
				)

				yield* Effect.forEach(retiredTargets, (target) => discovery.invalidate(target.id), {
					discard: true,
				})

				return yield* getStatus(orgId)
			},
		)

		const setMetricsToken = Effect.fn("PlanetScaleConnectionService.setMetricsToken")(function* (
			orgId: OrgId,
			request: PlanetScaleMetricsTokenRequest,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const connection = yield* selectConnection(orgId)
			if (connection === null) {
				return yield* new IntegrationsNotConnectedError({
					message: "Connect PlanetScale before adding a metrics service token",
				})
			}

			// Validate the token against the metrics discovery endpoint before
			// storing anything — this is exactly the call the scraper will make.
			const tokenId = Str.trim(request.tokenId)
			const sdStatus = yield* probeStatus(
				`/v1/organizations/${encodeURIComponent(connection.psOrganization)}/metrics`,
				`token ${tokenId}:${request.tokenSecret}`,
			)
			if (sdStatus < 200 || sdStatus >= 300) {
				if (sdStatus !== 401 && sdStatus !== 403) {
					return yield* new IntegrationsUpstreamError({
						message: `PlanetScale metrics discovery failed (HTTP ${sdStatus}). Try again shortly.`,
					})
				}
				return yield* new IntegrationsValidationError({
					message:
						"PlanetScale rejected the service token for the metrics endpoint. Create the token in the organization settings with the read_metrics_endpoints permission.",
				})
			}

			const target = yield* selectManagedTarget(connection)
			if (target === null) {
				if (connection.scrapeTargetId === null) {
					return yield* new IntegrationsPersistenceError({
						message: "The PlanetScale connection has no managed scrape target",
					})
				}
				return yield* new ScrapeTargetNotFoundError({
					targetId: connection.scrapeTargetId,
					message: "The managed PlanetScale scrape target no longer exists",
				})
			}
			const authCredentials = encodePlainJson({ tokenId, tokenSecret: request.tokenSecret })
			yield* scrapeTargetsService.update(
				orgId,
				target.id,
				new UpdateScrapeTargetRequest({
					authType: "token",
					authCredentials,
					enabled: true,
				}),
				{ allowManaged: true },
			)

			return yield* getStatus(orgId)
		})

		/**
		 * Events back on start from now: every live database's deploy-request watermark moves to
		 * `now`, so the backfill never reads the deploys of the window events were off.
		 */
		const resumeDeployRequestsAt = (db: MapleDb, orgId: OrgId, now: number) =>
			Effect.gen(function* () {
				const databases = yield* db.run(
					PG.from(PlanetscaleDatabases)
						.select("databaseId")
						.where(($) => [$.orgId.eq(orgId), $.deletedAt.isNull()]),
				)
				yield* Effect.forEach(
					databases,
					({ databaseId }) =>
						db.run(
							PG.insertInto(PlanetscalePollState)
								.values({
									id: randomUUID(),
									orgId,
									dataset: PLANETSCALE_DEPLOY_REQUESTS_DATASET,
									databaseId,
									watermarkAt: now,
									createdAt: now,
									updatedAt: now,
								})
								.onConflictDoUpdate({
									target: ["orgId", "dataset", "databaseId"],
									set: () => ({ watermarkAt: now, updatedAt: now }),
								}),
						),
					{ discard: true },
				)
			})

		const setFeatures = Effect.fn("PlanetScaleConnectionService.setFeatures")(function* (
			orgId: OrgId,
			request: PlanetScaleFeaturesRequest,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const connection = yield* selectConnection(orgId)
			if (connection === null) {
				return yield* new IntegrationsNotConnectedError({ message: "PlanetScale is not connected" })
			}
			// Only the switches sent: a concurrent save of the other one keeps its value.
			const set = {
				...Option.match(Option.fromUndefinedOr(request.metricsEnabled), {
					onNone: () => undefined,
					onSome: (metricsEnabled) => ({ metricsEnabled }),
				}),
				...Option.match(Option.fromUndefinedOr(request.eventsEnabled), {
					onNone: () => undefined,
					onSome: (eventsEnabled) => ({ eventsEnabled }),
				}),
			}
			if (Rec.isEmptyRecord<string, unknown>(set)) return yield* statusForConnection(orgId, connection)
			const now = yield* Clock.currentTimeMillis
			const next = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const rows = yield* db.run(
							PG.update(PlanetscaleConnections)
								.set({ ...set, updatedAt: now })
								.where(($) => [$.orgId.eq(orgId), $.id.eq(connection.id)])
								.returning(),
						)
						const stored: PlanetScaleConnectionRow = rows[0] ?? {
							...connection,
							...set,
							updatedAt: now,
						}
						if (!connection.eventsEnabled && stored.eventsEnabled) {
							yield* resumeDeployRequestsAt(db, orgId, now)
						}
						return stored
					}),
				),
			)
			yield* Effect.annotateCurrentSpan({
				"maple.planetscale.metrics_enabled": next.metricsEnabled,
				"maple.planetscale.events_enabled": next.eventsEnabled,
			})
			// The webhooks follow the stored switch under the sync's lease; a held lease leaves it to the next tick.
			if (connection.eventsEnabled !== next.eventsEnabled) {
				yield* webhooks
					.sync(orgId, 0)
					.pipe(
						Effect.catchTag("@maple/http/errors/IntegrationsPersistenceError", (error) =>
							Effect.logWarning("PlanetScale webhook sync after an events switch failed").pipe(
								Effect.annotateLogs({ orgId, error: error.message }),
							),
						),
					)
			}
			return yield* statusForConnection(orgId, next)
		})

		const disconnect = Effect.fn("PlanetScaleConnectionService.disconnect")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const connection = yield* selectConnection(orgId)
			// Before the grant goes: deleting the webhooks needs it.
			const pendingWebhooks = connection === null ? 0 : yield* webhooks.removeAll(connection)

			if (connection !== null) {
				// Tear down the managed scrape target — but only if this connection still
				// owns it (a user-created row adopted by a *different* connection stays).
				const target = yield* selectManagedTarget(connection)
				if (target !== null && target.managedBy === managedByForConnection(connection.id)) {
					// A target that is already gone is the state we wanted.
					yield* scrapeTargetsService
						.deleteManaged(orgId, target.id)
						.pipe(
							Effect.catchTag("@maple/http/errors/ScrapeTargetNotFoundError", () =>
								Effect.annotateCurrentSpan(
									"maple.planetscale.disconnect_target_missing",
									true,
								),
							),
						)
				}

				// The connection's source goes with it.
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* db.run(
								PG.deleteFrom(PlanetscaleConnections).where(($) => [$.id.eq(connection.id)]),
							)
							yield* db.run(
								PG.deleteFrom(PlanetscaleDatabases).where(($) => [$.orgId.eq(orgId)]),
							)
							yield* db.run(
								PG.deleteFrom(PlanetscalePollState).where(($) => [$.orgId.eq(orgId)]),
							)
							// The Cost page's source read through this connection.
							if (Option.isSome(costLifecycle)) {
								yield* costLifecycle.value.removePlanetScaleCostSources(db, orgId)
							}
							yield* deleteSourcesOf(db, orgId, [connection])
						}),
					),
				)
			}

			// Drop the OAuth grant too — covers the pending state (grant stored, no
			// org bound yet). PlanetScale documents no revoke endpoint.
			const grant = yield* psOAuth.disconnect(orgId)

			return {
				disconnected: connection !== null || grant.disconnected,
				webhooksRemoved: pendingWebhooks === 0,
			}
		})

		const loadConnection = Effect.fn("PlanetScaleConnectionService.loadConnection")(function* (
			orgId: OrgId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			return yield* selectConnection(orgId)
		})

		const loadConnectionById = Effect.fn("PlanetScaleConnectionService.loadConnectionById")(function* (
			connectionId: string,
		) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(PlanetscaleConnections)
						.select()
						.where(($) => [$.id.eq(connectionId)])
						.limit(1),
				),
			)
			return rows[0] ?? null
		})

		const webhookConfig = Effect.fn("PlanetScaleConnectionService.webhookConfig")(function* (
			orgId: OrgId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const connection = yield* selectConnection(orgId)
			if (
				connection === null ||
				connection.webhookSecretCiphertext === null ||
				connection.webhookSecretIv === null ||
				connection.webhookSecretTag === null
			) {
				return { configured: false, path: null, secret: null }
			}
			const secret = yield* openSecret(
				keyring,
				planetScaleWebhookSecretSlot,
				{ orgId: connection.orgId, id: connection.id },
				{
					ciphertext: connection.webhookSecretCiphertext,
					iv: connection.webhookSecretIv,
					tag: connection.webhookSecretTag,
				},
				() =>
					new IntegrationsPersistenceError({
						message: "Failed to decrypt PlanetScale webhook secret",
					}),
			)
			return {
				configured: true,
				path: `/api/integrations/planetscale/webhook/${connection.id}`,
				secret,
			}
		})

		return {
			getStatus,
			finalizeOrgSelection,
			setMetricsToken,
			setFeatures,
			disconnect,
			loadConnection,
			loadConnectionById,
			webhookConfig,
		} satisfies PlanetScaleConnectionServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(
			Layer.mergeAll(
				PlanetScaleOAuthService.layer,
				PlanetScaleDiscoveryCache.layer,
				PlanetScaleWebhookService.layer,
				ScrapeTargetsService.layer,
				ScrapeTargetRuntimeService.layer,
			),
		),
	)
}
