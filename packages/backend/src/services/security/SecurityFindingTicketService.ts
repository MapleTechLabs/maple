/**
 * Linear issues for Security findings: one per finding, at an id Maple derives from the finding,
 * so a retry or a second click returns the first issue. The issue's state is read back on list
 * reads at most every few minutes and kept on the finding's tracking row.
 */
import {
	type SecurityFindingEntry,
	type SecurityFindingLinearIssueRequest,
	SecurityFindingLinearNotConnectedError,
	type SecurityFindingLinearResponse,
	SecurityFindingNotFoundError,
	type SecurityFindingTicket,
	SecurityFindingTicketError,
	type SecurityFindingTrackingPersistenceError,
	type SecurityPostureDisabledError,
	type TenantContext,
} from "@maple/domain/http"
import type { SecuritySeverity } from "@maple/domain/mcp-outputs"
import { Array as Arr, Clock, Context, DateTime, Duration, Effect, Layer, String as Str } from "effect"
import { Env } from "@maple/backend/platform/Env"
import { LinearOAuthService } from "@maple/backend/services/auth/LinearOAuthService"
import { DependencyScanReader } from "@maple/backend/services/dependency-scan/DependencyScanService"
import {
	type LinearAccessError,
	LinearIssueService,
	linearEntityId,
	type LinearRequestRefusal,
} from "@maple/backend/services/integrations/linear/LinearIssues"
import { SecurityFindingsService, ticketOf } from "./SecurityFindingsService"
import { SecurityFindingTrackingStore, trackingKey } from "./SecurityFindingTrackingStore"

/** How long a read issue state is trusted before a list read asks Linear again. */
export const TICKET_STATE_TTL = Duration.minutes(10)
/** Issues refreshed per list read, so a page of stale tickets cannot stall it. */
const MAX_REFRESH = 25
const MAX_TITLE_CHARS = 250

const SEVERITY_LABEL = {
	critical: "Critical",
	high: "High",
	medium: "Medium",
	low: "Low",
	informational: "Informational",
	unknown: "Unrated",
} satisfies Record<SecuritySeverity, string>

/** Linear priorities: 1 urgent, 2 high, 3 medium, 4 low, 0 none. */
export const linearPriorityOf = (severity: SecuritySeverity): number => {
	switch (severity) {
		case "critical":
			return 1
		case "high":
			return 2
		case "medium":
			return 3
		case "low":
			return 4
		case "informational":
		case "unknown":
			return 0
	}
}

export type TicketFailure =
	| SecurityPostureDisabledError
	| SecurityFindingTrackingPersistenceError
	| SecurityFindingLinearNotConnectedError
	| SecurityFindingTicketError
	| SecurityFindingNotFoundError

const fromLinear = (error: LinearAccessError | LinearRequestRefusal) => {
	switch (error._tag) {
		case "@maple/http/errors/IntegrationsNotConnectedError":
		case "@maple/http/errors/IntegrationsRevokedError":
			return new SecurityFindingLinearNotConnectedError({
				message: "Linear is not connected. Connect it on the Integrations page.",
			})
		case "@maple/backend/integrations/LinearRequestRefusal":
			return new SecurityFindingTicketError({
				message:
					error.reason === "not_found" || error.reason === "forbidden"
						? "Maple cannot reach that Linear team. Pick another team or reconnect Linear."
						: error.reason === "usage_limit"
							? "The Linear workspace is at its plan's issue limit."
							: error.message,
			})
		default:
			return new SecurityFindingTicketError({ message: error.message })
	}
}

export interface SecurityFindingTicketServiceApi {
	readonly linear: (
		tenant: TenantContext,
	) => Effect.Effect<
		SecurityFindingLinearResponse,
		SecurityPostureDisabledError | SecurityFindingTrackingPersistenceError | SecurityFindingTicketError
	>
	/** Files the finding's issue, or returns the one it already has. */
	readonly createLinearIssue: (
		tenant: TenantContext,
		request: SecurityFindingLinearIssueRequest,
	) => Effect.Effect<SecurityFindingTicket, TicketFailure>
	/** The rows with their tickets' states read again where the last read is older than the TTL. */
	readonly refreshTickets: (
		tenant: TenantContext,
		findings: ReadonlyArray<SecurityFindingEntry>,
	) => Effect.Effect<ReadonlyArray<SecurityFindingEntry>>
}

export class SecurityFindingTicketService extends Context.Service<
	SecurityFindingTicketService,
	SecurityFindingTicketServiceApi
>()("@maple/backend/services/security/SecurityFindingTicketService", {
	make: Effect.gen(function* () {
		const findings = yield* SecurityFindingsService
		const tracking = yield* SecurityFindingTrackingStore
		const issues = yield* LinearIssueService
		const linearOAuth = yield* LinearOAuthService
		const env = yield* Env

		const findingUrl = (entry: Pick<SecurityFindingEntry, "source" | "findingKey">) =>
			`${env.MAPLE_APP_BASE_URL}/security/findings?${new URLSearchParams({
				source: entry.source,
				status: "all",
				q: entry.findingKey,
			}).toString()}`

		const descriptionOf = (entry: SecurityFindingEntry) =>
			Arr.join(
				[
					`**${SEVERITY_LABEL[entry.severity]}** security finding from Maple.`,
					"",
					`- Source: ${entry.source}`,
					`- Resource: \`${entry.resource}\``,
					...(entry.services.length === 0
						? []
						: [
								`- Services: ${Arr.join(
									Arr.map(entry.services, (s) => s.service),
									", ",
								)}`,
							]),
					...(entry.detail === "" ? [] : ["", `**Remediation:** ${entry.detail}`]),
					"",
					`[Open in Maple](${findingUrl(entry)})`,
				],
				"\n",
			)

		const linear = Effect.fn("SecurityFindingTicketService.linear")(function* (tenant: TenantContext) {
			yield* findings.requirePosture(tenant)
			const status = yield* linearOAuth
				.getStatus(tenant.orgId)
				.pipe(Effect.mapError((error) => new SecurityFindingTicketError({ message: error.message })))
			if (!status.connected || status.revoked)
				return {
					connected: false,
					teams: [],
					defaultTeamId: null,
				} satisfies SecurityFindingLinearResponse
			const teams = yield* linearOAuth.listTeams(tenant.orgId).pipe(
				Effect.catchTags({
					"@maple/http/errors/IntegrationsNotConnectedError": () => Effect.succeed(null),
					"@maple/http/errors/IntegrationsRevokedError": () => Effect.succeed(null),
				}),
				Effect.mapError((error) => new SecurityFindingTicketError({ message: error.message })),
			)
			if (teams === null)
				return {
					connected: false,
					teams: [],
					defaultTeamId: null,
				} satisfies SecurityFindingLinearResponse
			const policy = yield* tracking.policy(tenant.orgId)
			const remembered = policy?.linearTeamId ?? null
			return {
				connected: true,
				teams: Arr.map(teams, (team) => ({ id: team.id, key: team.key, name: team.name })),
				defaultTeamId: Arr.some(teams, (team) => team.id === remembered) ? remembered : null,
			} satisfies SecurityFindingLinearResponse
		})

		/** The finding as the list reads it, any status. */
		const findingOf = (tenant: TenantContext, request: SecurityFindingLinearIssueRequest) =>
			findings
				.list(tenant, {
					sources: [request.source],
					status: "all",
					search: request.findingKey,
					limit: 200,
				})
				.pipe(
					Effect.flatMap((read) => {
						const entry = Arr.findFirst(
							read.findings,
							(row) => row.findingKey === request.findingKey,
						)
						return entry._tag === "Some"
							? Effect.succeed(entry.value)
							: Effect.fail(
									new SecurityFindingNotFoundError({
										message: "This finding is no longer in Security. Refresh the list.",
									}),
								)
					}),
				)

		const createLinearIssue = Effect.fn("SecurityFindingTicketService.createLinearIssue")(function* (
			tenant: TenantContext,
			request: SecurityFindingLinearIssueRequest,
		) {
			yield* findings.requirePosture(tenant)
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.security.source": request.source,
			})
			const ref = { source: request.source, findingKey: request.findingKey }
			// One issue per finding: a ticket already on file is the answer.
			const tracked = yield* tracking.getTracked(tenant.orgId, ref)
			const existing = ticketOf(tracked)
			if (existing !== null) return existing
			const entry = yield* findingOf(tenant, request)
			const issue = yield* issues
				.createIssue(tenant.orgId, {
					id: linearEntityId("security-finding", tenant.orgId, request.source, request.findingKey),
					teamId: request.teamId,
					title: Str.slice(
						0,
						MAX_TITLE_CHARS,
					)(`[${SEVERITY_LABEL[entry.severity]}] ${entry.title}`),
					description: descriptionOf(entry),
					priority: linearPriorityOf(entry.severity),
					...(entry.due !== null && {
						dueDate: DateTime.formatIsoDateUtc(DateTime.makeUnsafe(entry.due.at)),
					}),
					link: {
						url: findingUrl(entry),
						title: "Maple security finding",
						subtitle: entry.resource,
					},
				})
				.pipe(Effect.mapError(fromLinear))
			yield* tracking.patch(
				tenant.orgId,
				ref,
				{
					ticket: {
						provider: "linear",
						externalId: issue.id,
						identifier: issue.identifier,
						url: issue.url,
						state: issue.stateName,
					},
				},
				tenant.userId,
			)
			yield* tracking.rememberLinearTeam(tenant.orgId, request.teamId, tenant.userId)
			return {
				provider: "linear",
				identifier: issue.identifier,
				url: issue.url,
				state: issue.stateName,
			} satisfies SecurityFindingTicket
		})

		const refreshTickets = Effect.fn("SecurityFindingTicketService.refreshTickets")(
			function* (tenant: TenantContext, rows: ReadonlyArray<SecurityFindingEntry>) {
				if (!Arr.some(rows, (row) => row.ticket !== null)) return rows
				const now = yield* Clock.currentTimeMillis
				const tracked = yield* tracking.listTracked(tenant.orgId)
				const stale = Arr.take(
					Arr.filter(rows, (row) => {
						const found = tracked.get(
							trackingKey({ source: row.source, findingKey: row.findingKey }),
						)
						const checkedAt = found?.row.ticketStateCheckedAt ?? null
						return (
							found?.row.ticketExternalId !== null &&
							found?.row.ticketExternalId !== undefined &&
							(checkedAt === null || now - checkedAt >= Duration.toMillis(TICKET_STATE_TTL))
						)
					}),
					MAX_REFRESH,
				)
				yield* Effect.annotateCurrentSpan("maple.security.tickets_refreshed", stale.length)
				const refreshed = yield* Effect.forEach(
					stale,
					(row) => {
						const ref = { source: row.source, findingKey: row.findingKey }
						const externalId = tracked.get(trackingKey(ref))?.row.ticketExternalId ?? ""
						return issues.fetchIssue(tenant.orgId, externalId).pipe(
							Effect.flatMap((issue) => {
								// A deleted issue stays on the finding: one issue per finding, never a second.
								const state = issue === null ? "Deleted" : issue.stateName
								return tracking
									.patch(
										tenant.orgId,
										ref,
										{ ticketState: { state, checkedAt: now } },
										null,
									)
									.pipe(Effect.as([trackingKey(ref), state] as const))
							}),
						)
					},
					{ concurrency: 4 },
				)
				const states = new Map(refreshed)
				return Arr.map(rows, (row) => {
					const state = states.get(trackingKey({ source: row.source, findingKey: row.findingKey }))
					return state === undefined || row.ticket === null
						? row
						: { ...row, ticket: { ...row.ticket, state } }
				})
			},
			(effect, _tenant, rows) =>
				// A Linear outage leaves the states as last read; the list still answers.
				effect.pipe(
					Effect.catch((error) =>
						Effect.logWarning("Security ticket states could not be refreshed", error).pipe(
							Effect.as(rows),
						),
					),
				),
		)

		return { linear, createLinearIssue, refreshTickets } satisfies SecurityFindingTicketServiceApi
	}),
}) {
	/** `Env`, `Database` and the warehouse come from the app root. */
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide([
			SecurityFindingsService.layer.pipe(Layer.provide(DependencyScanReader.layer)),
			SecurityFindingTrackingStore.layer,
			LinearIssueService.layer,
			LinearOAuthService.layer,
		]),
	)
}
