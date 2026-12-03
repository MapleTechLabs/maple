/**
 * Linear issues for Security findings: one per finding, at an id Maple derives from the finding
 * and its ticket generation, so a retry or a second click returns the first issue and an unlink
 * lets a new one be filed. List reads refresh stale states within a short budget.
 */
import {
	type SecurityFindingEntry,
	type SecurityFindingLinearIssueRequest,
	SecurityFindingLinearNotConnectedError,
	type SecurityFindingLinearResponse,
	type SecurityFindingNotFoundError,
	type SecurityFindingTicket,
	type SecurityFindingTicketUnlinkRequest,
	SecurityFindingTicketError,
	type SecurityFindingTrackingPersistenceError,
	type SecurityPostureDisabledError,
	type TenantContext,
} from "@maple/domain/http"
import type { SecuritySeverity } from "@maple/domain/mcp-outputs"
import type { OrgId } from "@maple/primitives"
import {
	Array as Arr,
	Clock,
	Context,
	DateTime,
	Duration,
	Effect,
	Fiber,
	Layer,
	Ref,
	String as Str,
} from "effect"
import { forkRequestScoped } from "@maple/backend/platform/fork-request-scoped"
import { BRANDS, type BrandId } from "@maple/domain/brand"
import { OrgBrandService } from "@maple/backend/services/org/OrgBrandService"
import { LinearOAuthService } from "@maple/backend/services/auth/LinearOAuthService"
import { DependencyScanReader } from "@maple/backend/services/dependency-scan/DependencyScanService"
import {
	type LinearAccessError,
	LinearIssueService,
	linearEntityId,
	type LinearRequestRefusal,
} from "@maple/backend/services/integrations/linear/LinearIssues"
import { SecurityFindingsService, ticketOf } from "./SecurityFindingsService"
import {
	type FindingRef,
	SecurityFindingTrackingStore,
	type TrackedFinding,
	trackingKey,
} from "./SecurityFindingTrackingStore"

/** How long a read issue state is trusted before a list read asks Linear again. */
export const TICKET_STATE_TTL = Duration.minutes(10)
/** Issues refreshed per list read. */
const MAX_REFRESH = 25
/** How long a list read waits for refreshed states; the rest keep their cached state. */
export const TICKET_REFRESH_BUDGET = Duration.millis(800)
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

/**
 * The issue id for a finding's ticket generation. Generation 0 keeps the first id scheme, so
 * issues filed before unlink existed still match.
 */
export const findingIssueId = (orgId: OrgId, ref: FindingRef, generation: number): string =>
	generation === 0
		? linearEntityId("security-finding", orgId, ref.source, ref.findingKey)
		: linearEntityId("security-finding", orgId, ref.source, ref.findingKey, String(generation))

/** `created` is false when the finding already had the issue, so the caller audits once. */
export interface CreatedTicket {
	readonly ticket: SecurityFindingTicket
	readonly created: boolean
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
	) => Effect.Effect<CreatedTicket, TicketFailure>
	/** Detaches the finding's issue; true when there was one. */
	readonly unlinkTicket: (
		tenant: TenantContext,
		request: SecurityFindingTicketUnlinkRequest,
	) => Effect.Effect<boolean, SecurityPostureDisabledError | SecurityFindingTrackingPersistenceError>
	/**
	 * The rows with their tickets' states read again where the last read is older than the TTL.
	 * Waits at most `TICKET_REFRESH_BUDGET`; a state read later is saved for the next list.
	 */
	readonly refreshTickets: (
		tenant: TenantContext,
		findings: ReadonlyArray<SecurityFindingEntry>,
		tracked: ReadonlyMap<string, TrackedFinding>,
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
		const orgBrand = yield* OrgBrandService

		const findingUrl = (baseUrl: string, entry: Pick<SecurityFindingEntry, "source" | "findingKey">) =>
			`${baseUrl}/security/findings?${new URLSearchParams({
				source: entry.source,
				status: "all",
				q: entry.findingKey,
			}).toString()}`

		const descriptionOf = (
			links: { readonly baseUrl: string; readonly brand: BrandId },
			entry: SecurityFindingEntry,
		) =>
			Arr.join(
				[
					`**${SEVERITY_LABEL[entry.severity]}** security finding from ${BRANDS[links.brand].name}.`,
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
					`[Open in ${BRANDS[links.brand].name}](${findingUrl(links.baseUrl, entry)})`,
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
			if (existing !== null) return { ticket: existing, created: false } satisfies CreatedTicket
			const entry = yield* findings.findingOf(tenant, ref)
			const links = yield* orgBrand.links(tenant.orgId)
			const issue = yield* issues
				.createIssue(tenant.orgId, {
					id: findingIssueId(tenant.orgId, ref, tracked?.row.ticketGeneration ?? 0),
					teamId: request.teamId,
					title: Str.slice(
						0,
						MAX_TITLE_CHARS,
					)(`[${SEVERITY_LABEL[entry.severity]}] ${entry.title}`),
					description: descriptionOf(links, entry),
					priority: linearPriorityOf(entry.severity),
					...(entry.due !== null && {
						dueDate: DateTime.formatIsoDateUtc(DateTime.makeUnsafe(entry.due.at)),
					}),
					link: {
						url: findingUrl(links.baseUrl, entry),
						title: `${BRANDS[links.brand].name} security finding`,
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
			// The issue is filed and stored; a lost default team must not fail the request.
			yield* tracking
				.rememberLinearTeam(tenant.orgId, request.teamId, tenant.userId)
				.pipe(
					Effect.catch((error) =>
						Effect.logWarning("Could not remember the Linear team for findings", error),
					),
				)
			return {
				ticket: {
					provider: "linear",
					identifier: issue.identifier,
					url: issue.url,
					state: issue.stateName,
				},
				created: true,
			} satisfies CreatedTicket
		})

		const unlinkTicket = Effect.fn("SecurityFindingTicketService.unlinkTicket")(function* (
			tenant: TenantContext,
			request: SecurityFindingTicketUnlinkRequest,
		) {
			yield* findings.requirePosture(tenant)
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.security.source": request.source,
			})
			const unlinked = yield* tracking.unlinkTicket(
				tenant.orgId,
				{ source: request.source, findingKey: request.findingKey },
				tenant.userId,
			)
			return unlinked !== undefined
		})

		/** Reads one issue and saves its state; a failure leaves the cached state and is logged. */
		const refreshOne = (
			orgId: OrgId,
			ref: FindingRef,
			externalId: string,
			lastState: string | null,
			now: number,
			states: Ref.Ref<ReadonlyMap<string, string | null>>,
		) =>
			issues.readIssue(orgId, externalId).pipe(
				Effect.flatMap((read) => {
					// Hidden from the grant (FORBIDDEN) is not deleted: keep the last state.
					const state =
						read._tag === "found"
							? read.issue.stateName
							: read._tag === "gone"
								? "Deleted"
								: lastState
					return tracking
						.patch(orgId, ref, { ticketState: { state, checkedAt: now } }, null)
						.pipe(
							Effect.andThen(
								Ref.update(states, (all) => new Map([...all, [trackingKey(ref), state]])),
							),
						)
				}),
				Effect.catch((error) =>
					Effect.logWarning("A security ticket state could not be refreshed", error).pipe(
						Effect.annotateLogs({ orgId, findingKey: ref.findingKey }),
					),
				),
			)

		const refreshTickets = Effect.fn("SecurityFindingTicketService.refreshTickets")(function* (
			tenant: TenantContext,
			rows: ReadonlyArray<SecurityFindingEntry>,
			tracked: ReadonlyMap<string, TrackedFinding>,
		) {
			if (!Arr.some(rows, (row) => row.ticket !== null)) return rows
			const now = yield* Clock.currentTimeMillis
			const stale = Arr.take(
				Arr.flatMap(rows, (row) => {
					const ref = { source: row.source, findingKey: row.findingKey }
					const found = tracked.get(trackingKey(ref))?.row
					const externalId = found?.ticketExternalId ?? null
					const checkedAt = found?.ticketStateCheckedAt ?? null
					return found === undefined ||
						externalId === null ||
						(checkedAt !== null && now - checkedAt < Duration.toMillis(TICKET_STATE_TTL))
						? []
						: [{ ref, externalId, lastState: found.ticketState }]
				}),
				MAX_REFRESH,
			)
			yield* Effect.annotateCurrentSpan("maple.security.tickets_stale", stale.length)
			if (stale.length === 0) return rows
			const states = yield* Ref.make<ReadonlyMap<string, string | null>>(new Map())
			// Request-scoped: a read still running at the response is cut there and retried later.
			const fiber = yield* forkRequestScoped(
				Effect.forEach(
					stale,
					(item) =>
						refreshOne(tenant.orgId, item.ref, item.externalId, item.lastState, now, states),
					{ concurrency: 4, discard: true },
				),
			)
			yield* Fiber.await(fiber).pipe(Effect.timeoutOption(TICKET_REFRESH_BUDGET))
			const refreshed = yield* Ref.get(states)
			yield* Effect.annotateCurrentSpan("maple.security.tickets_refreshed", refreshed.size)
			return Arr.map(rows, (row) => {
				const key = trackingKey({ source: row.source, findingKey: row.findingKey })
				return row.ticket === null || !refreshed.has(key)
					? row
					: { ...row, ticket: { ...row.ticket, state: refreshed.get(key) ?? null } }
			})
		})

		return {
			linear,
			createLinearIssue,
			unlinkTicket,
			refreshTickets,
		} satisfies SecurityFindingTicketServiceApi
	}),
}) {
	/** `Env`, `Database` and the warehouse come from the app root. */
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide([
			SecurityFindingsService.layer.pipe(Layer.provide(DependencyScanReader.layer)),
			SecurityFindingTrackingStore.layer,
			LinearIssueService.layer,
			LinearOAuthService.layer,
			OrgBrandService.layer,
		]),
	)
}
