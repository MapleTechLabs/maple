import {
	GithubInstallationChoice,
	GithubInstallationSelection,
	IntegrationsPersistenceError,
	IntegrationsUpstreamError,
	IntegrationsValidationError,
	type OrgId,
	PrReviewOrgSettings,
	PrReviewRepositoryConfig,
	type UserId,
	type VcsAccountType,
	type VcsRepoSelection,
	type VcsRepositoryId,
} from "@maple/domain/http"
import { Clock, Context, Effect, Layer, Option, Array as Arr, String as Str } from "effect"
import { type GithubAuditCategoryChanges, type GithubAuditCategoryStates } from "@maple/domain/github-audit"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type { OAuthAuthStateRow } from "@maple/db/tables"
import { Env } from "@maple/backend/platform/Env"
import { OAuthStateRepository } from "@maple/backend/services/auth/OAuthStateRepository"
import type { OAuthFlowInitiator } from "@maple/backend/services/auth/oauth/oauth-state"
import { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import { VcsSyncQueue } from "@maple/backend/services/integrations/vcs/VcsSyncQueue"
import { GithubAppClient, type GithubAppError } from "./GithubAppClient"
import { githubWebBaseUrl } from "./github-hosts"
import { newOAuthState } from "@maple/backend/services/auth/oauth/oauth-state"
import { GITHUB_PROVIDER, asPersistence } from "./github-connection"
import { type GithubConnectStatus, makeInstallationSettings } from "./github-installation-settings"
import { makeReviewSettings } from "./github-review-settings"

// The dashboard connect flow for the GitHub App. Bridges a real GitHub
// installation into a `vcs_installations` row owned by a Maple org, then hands
// off to the existing sync engine (enqueues an InstallationSyncJob).
//
// Flow: the dashboard opens GitHub user authorization (carrying our `state`), which
// always returns to the callback, even when the app is already installed. Discovery
// lists the installations this user administers: the user picks one to bind, or,
// with none, is sent on to the App install page, whose return carries
// `installation_id` + `code` + `state`. The signed-in dashboard posts each return
// back, redeeming `state` only for the Maple user who started it.
// Account metadata comes from the App JWT
// (`GET /app/installations/{id}`); sync later mints its own installation tokens.
//
// Security: anyone can guess an `installation_id` (it's a small number), so before
// we sync someone's private repos we prove they own it. Two checks: (1) the OAuth
// `code` must show the user can manage that installation, and (2) we never bind an
// installation that already belongs to a different org.

const AUTHORIZE_PROVIDER = "github-authorize"
const SELECTION_PROVIDER = "github-selection"

export interface GithubConnectServiceApi {
	/**
	 * Create a single-use state row and the GitHub URL to open: user authorization by
	 * default, or the App install page for "Install on another GitHub account".
	 */
	readonly startConnect: (
		orgId: OrgId,
		userId: UserId,
		options: {
			readonly callbackUrl: string
			readonly returnTo?: string
			readonly mode?: "install"
		},
	) => Effect.Effect<
		{ readonly redirectUrl: string; readonly state: string },
		IntegrationsValidationError | IntegrationsPersistenceError
	>
	readonly completeConnect: (
		installationId: string,
		state: string,
		/**
		 * OAuth `code` from the callback. We exchange it to confirm the user can
		 * manage `installationId`. Required to connect a new installation.
		 */
		code: string | undefined,
		/** The signed-in Maple user finishing the connect; must be the one who started it. */
		initiator: OAuthFlowInitiator,
	) => Effect.Effect<
		{ readonly orgId: OrgId; readonly returnTo: string | null },
		IntegrationsValidationError | IntegrationsUpstreamError | IntegrationsPersistenceError
	>
	readonly getStatus: (orgId: OrgId) => Effect.Effect<GithubConnectStatus, IntegrationsPersistenceError>
	readonly discoverInstallations: (
		code: string,
		state: string,
		initiator: OAuthFlowInitiator,
	) => Effect.Effect<
		GithubInstallationSelection,
		IntegrationsValidationError | IntegrationsUpstreamError | IntegrationsPersistenceError
	>
	readonly selectInstallation: (
		installationId: string,
		state: string,
		initiator: OAuthFlowInitiator,
	) => Effect.Effect<
		{ readonly connected: true },
		IntegrationsValidationError | IntegrationsUpstreamError | IntegrationsPersistenceError
	>
	readonly disconnect: (
		orgId: OrgId,
	) => Effect.Effect<{ readonly disconnected: boolean }, IntegrationsPersistenceError>
	/**
	 * Hard-delete a single repository and all of its synced commits from Maple,
	 * addressed by Maple's own repository id (the dashboard's handle). User-initiated
	 * (the "delete from Maple" action) — distinct from a provider-side removal, which
	 * only soft-deletes. Scoped to the org, so it cannot touch another tenant's data.
	 */
	readonly deleteRepository: (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
	) => Effect.Effect<
		{ readonly deleted: boolean },
		IntegrationsPersistenceError | IntegrationsValidationError
	>
	/**
	 * Set the single branch a repo tracks. Changing it is destructive by design:
	 * the repo's stored commits (the old branch's history) are wiped and a fresh
	 * 90-day backfill of the new branch is enqueued, so the stored set always
	 * reflects exactly the current tracked branch. A no-op (same branch) neither
	 * wipes nor resyncs.
	 */
	readonly setTrackedBranch: (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		trackedBranch: string,
	) => Effect.Effect<
		{ readonly trackedBranch: string; readonly backfillQueued: boolean },
		IntegrationsPersistenceError | IntegrationsValidationError
	>
	/** Send the org's GitHub events to the Security audit log, or stop. */
	readonly setAuditLogEnabled: (
		orgId: OrgId,
		enabled: boolean,
	) => Effect.Effect<
		{ readonly enabled: boolean },
		IntegrationsPersistenceError | IntegrationsValidationError
	>
	/** Collect the sent GitHub audit categories, or stop; returns every category's state after. */
	readonly setAuditCategories: (
		orgId: OrgId,
		changes: GithubAuditCategoryChanges,
	) => Effect.Effect<
		{ readonly categories: GithubAuditCategoryStates },
		IntegrationsPersistenceError | IntegrationsValidationError
	>
	/** Turn CI traces from GitHub Actions on or off for the org's active installation. */
	readonly setCiTracesEnabled: (
		orgId: OrgId,
		enabled: boolean,
	) => Effect.Effect<
		{ readonly enabled: boolean },
		IntegrationsPersistenceError | IntegrationsValidationError
	>
	/**
	 * Turn the pull request review on or off for one repository.
	 * Rejected for a repository the provider has removed: there is nothing to
	 * review and no permission to post with.
	 */
	readonly setPrReviewEnabled: (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		enabled: boolean,
	) => Effect.Effect<
		{ readonly enabled: boolean },
		IntegrationsPersistenceError | IntegrationsValidationError
	>
	/**
	 * The opt-in for several repositories at once. Ids outside the org are skipped, and so are
	 * removed repositories when switching on. Answers the repositories that changed.
	 */
	readonly setPrReviewEnabledMany: (
		orgId: OrgId,
		repositoryIds: Arr.NonEmptyReadonlyArray<VcsRepositoryId>,
		enabled: boolean,
	) => Effect.Effect<
		{ readonly repositoryIds: ReadonlyArray<VcsRepositoryId> },
		IntegrationsPersistenceError
	>
	readonly getPrReviewConfig: (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
	) => Effect.Effect<PrReviewRepositoryConfig, IntegrationsPersistenceError | IntegrationsValidationError>
	/** Several repositories' review settings in one read; ids outside the org are absent. */
	readonly getPrReviewConfigs: (
		orgId: OrgId,
		repositoryIds: ReadonlyArray<VcsRepositoryId>,
	) => Effect.Effect<ReadonlyMap<VcsRepositoryId, PrReviewRepositoryConfig>, IntegrationsPersistenceError>
	readonly setPrReviewConfig: (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		config: PrReviewRepositoryConfig,
	) => Effect.Effect<PrReviewRepositoryConfig, IntegrationsPersistenceError | IntegrationsValidationError>
	readonly getPrReviewSettings: (
		orgId: OrgId,
	) => Effect.Effect<PrReviewOrgSettings, IntegrationsPersistenceError>
	/** Whether any repository with review on turns automatic approval on in its own settings. */
	readonly anyReviewedRepositoryAutoApproves: (
		orgId: OrgId,
	) => Effect.Effect<boolean, IntegrationsPersistenceError>
	readonly setPrReviewSettings: (
		orgId: OrgId,
		settings: PrReviewOrgSettings,
		updatedBy: UserId,
	) => Effect.Effect<PrReviewOrgSettings, IntegrationsPersistenceError | IntegrationsValidationError>
}

// A gone/missing installation is a user-actionable validation error; anything
// else from GitHub is an upstream failure.
const fromGithubError = (error: GithubAppError) =>
	error.status === 404 || error.status === 410
		? new IntegrationsValidationError({
				message:
					"GitHub installation not found — it may have been removed. Restart the connect flow.",
			})
		: new IntegrationsUpstreamError({
				message: error.message,
				...(!(error.status === undefined) ? { status: error.status } : undefined),
			})

/**
 * Refuses a connect. The callback still answers 200 with this copy, so the refusal is also flagged
 * with `maple.vcs.connect.refused` and a span event that an alert can count by `vcs.connect.outcome`.
 */
const refuseConnect = (orgId: OrgId, outcome: string, reason: string, message: string) =>
	Effect.gen(function* () {
		const attributes = { "vcs.connect.outcome": outcome, "vcs.connect.reason": reason }
		yield* Effect.annotateCurrentSpan({ orgId, "maple.vcs.connect.refused": true, ...attributes })
		const at = yield* Clock.currentTimeNanos
		yield* Effect.currentSpan.pipe(
			Effect.map((span) => span.event("maple.vcs.connect.refused", at, attributes)),
			Effect.ignore,
		)
		return yield* new IntegrationsValidationError({ message })
	})

export class GithubConnectService extends Context.Service<GithubConnectService, GithubConnectServiceApi>()(
	"@maple/backend/services/vcs/vendor/github/GithubConnectService",
	{
		make: Effect.gen(function* () {
			const env = yield* Env
			const states = yield* OAuthStateRepository
			const repo = yield* VcsRepository
			const queue = yield* VcsSyncQueue
			const githubApp = yield* GithubAppClient
			const newState = newOAuthState

			const consumeState = (state: string, provider: string, initiator: OAuthFlowInitiator) =>
				states
					.consume({ state, provider, initiator })
					.pipe(
						Effect.catchTag("@maple/http/errors/OAuthStatePersistenceError", (error) =>
							Effect.fail(new IntegrationsPersistenceError({ message: error.message })),
						),
					)

			const ownedInstallation = Effect.fnUntraced(function* (orgId: OrgId, installationId: string) {
				const existing = yield* asPersistence(
					repo.resolveInstallation(GITHUB_PROVIDER, installationId),
				)
				if (Option.isSome(existing) && existing.value.orgId !== orgId) {
					return yield* refuseConnect(
						orgId,
						"installation_cross_org_rejected",
						"installation_id already belongs to a different org",
						"This GitHub installation is already connected to another Maple organization.",
					)
				}
				return existing
			})

			const bindInstallation = Effect.fnUntraced(function* (
				installationId: string,
				stateRow: OAuthAuthStateRow,
				detail: Effect.Success<ReturnType<GithubAppClient["Service"]["getInstallation"]>>,
				isSameOrgReconnect: boolean,
				observedAt: number,
			) {
				const account = detail.account
				if (account === null) {
					return yield* new IntegrationsValidationError({
						message: "GitHub installation has no account — restart the connect flow",
					})
				}
				const accountType: VcsAccountType = account.type === "Organization" ? "organization" : "user"
				const repositorySelection: VcsRepoSelection =
					detail.repository_selection === "selected" ? "selected" : "all"
				const requestId = yield* newState
				const installation = yield* asPersistence(
					repo.upsertInstallation({
						orgId: stateRow.orgId,
						provider: GITHUB_PROVIDER,
						externalInstallationId: installationId,
						accountLogin: account.login,
						accountType,
						externalAccountId: String(account.id),
						accountAvatarUrl: account.avatar_url ?? null,
						repositorySelection,
						installedByUserId: stateRow.initiatedByUserId,
						repositoryDiscovery: { _tag: "Pending", requestId },
					}),
				)
				yield* asPersistence(
					queue
						.send({
							kind: "installation-sync",
							provider: GITHUB_PROVIDER,
							externalInstallationId: installationId,
							reason: isSameOrgReconnect ? "updated" : "created",
							requestId,
							eventAt: observedAt,
						})
						.pipe(
							Effect.tapError(() =>
								repo.finishRepositoryDiscovery(installation.id, {
									_tag: "Failed",
									requestId,
									message: "Repository discovery could not be queued. Reconnect to retry.",
								}),
							),
						),
				)
				yield* Effect.annotateCurrentSpan({
					orgId: stateRow.orgId,
					"vcs.connect.outcome": "connected",
					"vcs.account.type": accountType,
					"vcs.repository.selection": repositorySelection,
				})
				return { orgId: stateRow.orgId, returnTo: stateRow.returnTo }
			})

			const githubWeb = githubWebBaseUrl(env.GITHUB_API_BASE_URL)

			const insertState = Effect.fnUntraced(function* (row: {
				readonly orgId: OrgId
				readonly userId: UserId
				readonly provider: string
				readonly redirectUri: string
				readonly returnTo: string | null
				readonly githubInstallationIds?: ReadonlyArray<string>
			}) {
				const state = yield* newState
				yield* asPersistence(
					states.save({
						state,
						provider: row.provider,
						initiator: { orgId: row.orgId, userId: row.userId },
						redirectUri: row.redirectUri,
						returnTo: row.returnTo,
						...Option.match(Option.fromUndefinedOr(row.githubInstallationIds), {
							onNone: () => undefined,
							onSome: (githubInstallationIds) => ({ githubInstallationIds }),
						}),
					}),
				)
				return state
			})

			const appConfig = Effect.fnUntraced(function* (orgId: OrgId) {
				const slug = Option.getOrUndefined(env.GITHUB_APP_SLUG)
				const clientId = Option.getOrUndefined(env.GITHUB_APP_CLIENT_ID)
				if (!slug || !clientId) {
					const missing = !slug ? "GITHUB_APP_SLUG" : "GITHUB_APP_CLIENT_ID"
					yield* Effect.annotateCurrentSpan({
						orgId,
						"vcs.connect.outcome": "app_not_configured",
						"vcs.connect.reason": `${missing} missing`,
					})
					return yield* new IntegrationsValidationError({
						message: `GitHub App is not configured (set ${missing})`,
					})
				}
				return { slug, clientId }
			})

			const installUrlOf = (slug: string, state: string) =>
				`${githubWeb}/apps/${slug}/installations/new?${new URLSearchParams({ state }).toString()}`

			const startConnect = Effect.fn("GithubConnectService.startConnect")(function* (
				orgId: OrgId,
				userId: UserId,
				options: {
					readonly callbackUrl: string
					readonly returnTo?: string
					readonly mode?: "install"
				},
			) {
				const { slug, clientId } = yield* appConfig(orgId)
				const isInstall = options.mode === "install"
				const state = yield* insertState({
					orgId,
					userId,
					provider: isInstall ? GITHUB_PROVIDER : AUTHORIZE_PROVIDER,
					redirectUri: options.callbackUrl,
					returnTo: options.returnTo ?? null,
				})
				yield* Effect.annotateCurrentSpan({
					orgId,
					"vcs.connect.outcome": "started",
					"vcs.connect.mode": isInstall ? "install" : "authorize",
				})
				if (isInstall) return { redirectUrl: installUrlOf(slug, state), state }
				const params = new URLSearchParams({
					client_id: clientId,
					redirect_uri: options.callbackUrl,
					state,
				})
				return { redirectUrl: `${githubWeb}/login/oauth/authorize?${params.toString()}`, state }
			})

			const completeConnect = Effect.fn("GithubConnectService.completeConnect")(function* (
				installationId: string,
				state: string,
				code: string | undefined,
				initiator: OAuthFlowInitiator,
			) {
				// Single-use, and only for the Maple user and org that started it: consumed before
				// any upstream call. Unknown, foreign and expired states all fail here.
				const stateRow = yield* states.consume({ state, provider: GITHUB_PROVIDER, initiator }).pipe(
					Effect.catchTag("@maple/http/errors/OAuthStatePersistenceError", (error) =>
						Effect.fail(new IntegrationsPersistenceError({ message: error.message })),
					),
					Effect.tapError(() =>
						Effect.annotateCurrentSpan({
							"vcs.connect.outcome": "state_rejected",
							"vcs.connect.reason": "state unknown, expired, or minted by another identity",
						}),
					),
				)

				// Don't let one org claim an installation another org already owns.
				// (Same org is fine — that's just reconnecting your own.)
				const existingInstallation = yield* ownedInstallation(stateRow.orgId, installationId)

				// Connecting a brand-new installation? Require the OAuth `code` and check
				// the user can actually manage it. No code → reject (don't guess-and-trust).
				// Reconnecting one this org already owns is allowed without a code.
				const isSameOrgReconnect = Option.isSome(existingInstallation)
				const hasCode = code !== undefined && code.length > 0
				const userToken = hasCode
					? yield* githubApp.exchangeUserOAuthCode(code).pipe(
							Effect.tapError(() =>
								Effect.annotateCurrentSpan({
									orgId: stateRow.orgId,
									"vcs.connect.outcome": "oauth_exchange_failed",
									"vcs.connect.reason": "could not exchange OAuth code for a user token",
								}),
							),
							Effect.mapBoth({ onSuccess: Option.some, onFailure: fromGithubError }),
						)
					: Option.none<string>()
				if (Option.isSome(userToken)) {
					const accessibleInstallationIds = yield* githubApp
						.listUserInstallationIds(userToken.value)
						.pipe(
							Effect.tapError(() =>
								Effect.annotateCurrentSpan({
									orgId: stateRow.orgId,
									"vcs.connect.outcome": "oauth_installations_failed",
									"vcs.connect.reason": "could not list the user's installations",
								}),
							),
							Effect.mapError(fromGithubError),
						)
					if (!accessibleInstallationIds.has(installationId)) {
						return yield* refuseConnect(
							stateRow.orgId,
							"installation_not_administrable",
							"authenticated user cannot administer the supplied installation_id",
							"You are not authorized to connect this GitHub installation. Restart the connect flow.",
						)
					}
				} else if (!isSameOrgReconnect) {
					// New installation, no `code` to prove ownership — refuse. (Needs the
					// App's OAuth-on-install setting enabled; see docs/github-app-setup.md.)
					return yield* refuseConnect(
						stateRow.orgId,
						"oauth_code_required",
						"new installation binding requires an OAuth code to prove ownership",
						"Could not verify you own this GitHub installation. Restart the connect flow from Maple, and ensure the GitHub App has user authorization during installation enabled.",
					)
				}

				// Dated before the lookup, so a deletion GitHub records after it is the newer event.
				const observedAt = yield* Clock.currentTimeMillis
				const detail = yield* githubApp.getInstallation(installationId).pipe(
					Effect.tapError((error) =>
						Effect.annotateCurrentSpan({
							orgId: stateRow.orgId,
							"vcs.connect.outcome": "upstream_github_error",
							"vcs.connect.reason":
								error.status === 404 || error.status === 410
									? "installation gone/missing"
									: "github upstream failure",
							...(!(error.status === undefined)
								? { "vcs.github.status": error.status }
								: undefined),
						}),
					),
					Effect.mapError(fromGithubError),
				)
				if (!detail.account) {
					yield* Effect.annotateCurrentSpan({
						orgId: stateRow.orgId,
						"vcs.connect.outcome": "upstream_github_error",
						"vcs.connect.reason": "installation has no account",
					})
					return yield* new IntegrationsValidationError({
						message: "GitHub installation has no account — restart the connect flow",
					})
				}
				const account = detail.account
				// Access to an installation is not ownership: a new binding needs an admin of its account.
				if (Option.isSome(userToken) && !isSameOrgReconnect) {
					const adminCheck = yield* githubApp.checkAccountAdmin(userToken.value, account).pipe(
						Effect.tapError(() =>
							Effect.annotateCurrentSpan({
								orgId: stateRow.orgId,
								"vcs.connect.outcome": "oauth_admin_check_failed",
								"vcs.connect.reason":
									"could not read the user's role on the installation account",
							}),
						),
						Effect.mapError(fromGithubError),
					)
					// A 403 on the role read is not a "no": GitHub withheld the org role from the App.
					if (adminCheck === "unverifiable") {
						return yield* refuseConnect(
							stateRow.orgId,
							"installation_admin_unverifiable",
							"GitHub refused to share the user's role on the installation account (403)",
							`Maple could not confirm you are an owner of ${account.login}: GitHub did not share organization roles with the Maple app. An owner of ${account.login} can approve the app's pending permission request (organization Settings > GitHub Apps > Review request), then retry. Or ask an owner to connect it.`,
						)
					}
					if (adminCheck === "not-admin") {
						return yield* refuseConnect(
							stateRow.orgId,
							"installation_not_administrable",
							"user is not an admin of the installation account (not-admin)",
							"Only an admin of this GitHub account can connect its installation. Ask an admin to connect it.",
						)
					}
				}
				return yield* bindInstallation(
					installationId,
					stateRow,
					detail,
					isSameOrgReconnect,
					observedAt,
				)
			})

			// One installation the user can see: a connectable choice, an account whose org
			// withheld the user's role (needs the app's permission request approved), or one this
			// user cannot connect here (another Maple org, not an admin, or GitHub failed to answer).
			const classifyInstallation = (orgId: OrgId, userToken: string, id: string) =>
				Effect.gen(function* () {
					const existing = yield* asPersistence(repo.resolveInstallation(GITHUB_PROVIDER, id))
					if (Option.isSome(existing) && existing.value.orgId !== orgId)
						return { _tag: "Unavailable" as const }
					const detail = yield* githubApp.getInstallation(id)
					if (detail.account === null) return { _tag: "Unavailable" as const }
					const admin = yield* githubApp.checkAccountAdmin(userToken, detail.account)
					if (admin === "unverifiable")
						return { _tag: "NeedsApproval" as const, accountLogin: detail.account.login }
					if (admin !== "admin") return { _tag: "Unavailable" as const }
					return {
						_tag: "Choice" as const,
						choice: new GithubInstallationChoice({
							id,
							accountLogin: detail.account.login,
							accountType: detail.account.type === "Organization" ? "organization" : "user",
							repositorySelection:
								detail.repository_selection === "selected" ? "selected" : "all",
						}),
					}
				}).pipe(
					// Kept visible: a GitHub failure here reads like "cannot connect" to the user.
					Effect.catchTag("@maple/backend/vcs/GithubAppError", (error) =>
						Effect.logWarning(
							"[GitHub] Could not classify an installation during discovery",
						).pipe(
							Effect.annotateLogs({
								installationId: id,
								status: error.status ?? "none",
								message: error.message,
							}),
							Effect.andThen(
								Effect.annotateCurrentSpan({
									"vcs.connect.classify_upstream_failed": true,
									"error.type": "@maple/backend/vcs/GithubAppError",
								}),
							),
							Effect.as({ _tag: "Unavailable" as const }),
						),
					),
				)

			const discoverInstallations = Effect.fn("GithubConnectService.discoverInstallations")(function* (
				code: string,
				state: string,
				initiator: OAuthFlowInitiator,
			) {
				const stateRow = yield* consumeState(state, AUTHORIZE_PROVIDER, initiator).pipe(
					Effect.tapError(() =>
						Effect.annotateCurrentSpan({
							"vcs.connect.outcome": "state_rejected",
							"vcs.connect.reason": "state unknown, expired, or minted by another identity",
						}),
					),
				)
				const { slug } = yield* appConfig(stateRow.orgId)
				const userToken = yield* githubApp.exchangeUserOAuthCode(code).pipe(
					Effect.tapError(() =>
						Effect.annotateCurrentSpan({
							orgId: stateRow.orgId,
							"vcs.connect.outcome": "oauth_exchange_failed",
							"vcs.connect.reason": "could not exchange OAuth code for a user token",
						}),
					),
					Effect.mapError(fromGithubError),
				)
				const ids = yield* githubApp.listUserInstallationIds(userToken).pipe(
					Effect.tapError(() =>
						Effect.annotateCurrentSpan({
							orgId: stateRow.orgId,
							"vcs.connect.outcome": "oauth_installations_failed",
							"vcs.connect.reason": "could not list the user's installations",
						}),
					),
					Effect.mapError(fromGithubError),
				)
				const results = yield* Effect.forEach(
					ids,
					(id) => classifyInstallation(stateRow.orgId, userToken, id),
					{ concurrency: 4 },
				)
				const installations = Arr.flatMap(results, (result) =>
					result._tag === "Choice" ? [result.choice] : [],
				).sort((a, b) => Str.localeCompare(b.accountLogin)(a.accountLogin))
				const needsApproval = Arr.flatMap(results, (result) =>
					result._tag === "NeedsApproval" ? [result.accountLogin] : [],
				).sort((a, b) => Str.localeCompare(b)(a))
				const unavailable = Arr.filter(results, (result) => result._tag === "Unavailable").length
				const rowBase = {
					orgId: stateRow.orgId,
					userId: stateRow.initiatedByUserId,
					redirectUri: stateRow.redirectUri,
					returnTo: stateRow.returnTo,
				}
				const installState = yield* insertState({ ...rowBase, provider: GITHUB_PROVIDER })
				const selectionState = yield* insertState({
					...rowBase,
					provider: SELECTION_PROVIDER,
					githubInstallationIds: Arr.map(installations, (installation) => installation.id),
				})
				yield* Effect.annotateCurrentSpan({
					orgId: stateRow.orgId,
					"vcs.connect.outcome":
						installations.length > 0
							? "installations_discovered"
							: needsApproval.length > 0
								? "installation_admin_unverifiable"
								: unavailable > 0
									? "installations_unavailable"
									: "no_installation",
					"vcs.connect.installations_seen": ids.size,
					"vcs.connect.installations_connectable": installations.length,
					"vcs.connect.installations_needing_approval": needsApproval.length,
					"vcs.connect.installations_unavailable": unavailable,
				})
				return new GithubInstallationSelection({
					state: selectionState,
					installations,
					needsApproval,
					unavailable,
					installUrl: installUrlOf(slug, installState),
				})
			})

			const selectInstallation = Effect.fn("GithubConnectService.selectInstallation")(function* (
				installationId: string,
				state: string,
				initiator: OAuthFlowInitiator,
			): Effect.fn.Return<
				{ readonly connected: true },
				IntegrationsValidationError | IntegrationsUpstreamError | IntegrationsPersistenceError
			> {
				const stateRow = yield* consumeState(state, SELECTION_PROVIDER, initiator).pipe(
					Effect.tapError(() =>
						Effect.annotateCurrentSpan({
							"vcs.connect.outcome": "state_rejected",
							"vcs.connect.reason": "state unknown, expired, or minted by another identity",
						}),
					),
				)
				if (!stateRow.githubInstallationIds?.includes(installationId)) {
					return yield* refuseConnect(
						stateRow.orgId,
						"installation_not_authorized",
						"installation_id was not verified for this selection",
						"This installation was not authorized. Connect GitHub again from Maple.",
					)
				}
				const existing = yield* ownedInstallation(stateRow.orgId, installationId)
				const observedAt = yield* Clock.currentTimeMillis
				const detail = yield* githubApp.getInstallation(installationId).pipe(
					Effect.tapError(() =>
						Effect.annotateCurrentSpan({
							orgId: stateRow.orgId,
							"vcs.connect.outcome": "upstream_github_error",
							"vcs.connect.reason": "could not read the selected installation",
						}),
					),
					Effect.mapError(fromGithubError),
				)
				yield* bindInstallation(installationId, stateRow, detail, Option.isSome(existing), observedAt)
				return { connected: true }
			})

			return {
				startConnect,
				completeConnect,
				discoverInstallations,
				selectInstallation,
				...makeInstallationSettings(repo, queue),
				...makeReviewSettings(repo),
			} satisfies GithubConnectServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				VcsSyncQueue.layer,
				GithubAppClient.layer,
				VcsRepository.layer,
				OAuthStateRepository.layer,
				SecureRandom.layerWebCrypto,
			),
		),
	)
}
