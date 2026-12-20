import { Array as Arr, Context, Effect, Layer, Option, Redacted, Schema, String as Str } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { readGithubAppConfig } from "./config"
import { GithubAppClientSecret, GithubAppPrivateKey } from "@maple/infra/secrets"
import { githubWebBaseUrl } from "./github-hosts"
import * as VendorHttp from "@maple/backend-platform/vendor-http"
import { makeExpiringStore } from "@maple/backend-platform/expiring-store"
import { type InstallationToken, SharedInstallationTokens } from "../../installation-tokens"
import type { VcsBillingMonth, VcsBillingUsageAnswer } from "../../VcsProviderClient"
import { GithubAppError } from "./github-app-errors"
import { PER_PAGE, MAX_PAGES, collectPages } from "./github-pagination"
import {
	USER_AGENT,
	type GithubAnswer,
	statusOf,
	isOk,
	decodeInstallationToken,
	failure,
	parseJson,
	makeGithubTransport,
} from "./github-app-transport"
import { makeRepositoryApi } from "./github-repository-api"
import { makeSourceApi } from "./github-source-api"
import { makePullApi } from "./github-pull-api"
import { makeDiscussionApi } from "./github-discussion-api"
import { makeReviewApi } from "./github-review-api"
import { makeActionsApi } from "./github-actions-api"

export {
	GithubAppError,
	isGoneStatus,
	isBlockedRepository,
	type RepositoryListingError,
} from "./github-app-errors"
export {
	COMMIT_PAGES_PER_INVOCATION,
	type GithubApiCommit,
	type GithubApiRuleSuite,
	type GithubApiRuleSuiteDetail,
} from "./github-repository-api"
export type {
	GithubApiPullRequest,
	GithubApiPullRequestHead,
	GithubApiDiscussionComment,
} from "./github-pull-api"
export type { GithubRecursiveTree, GithubApiComparison } from "./github-source-api"
export {
	CHECK_RUN_ANNOTATION_LIMIT,
	type GithubApiListedReview,
	type GithubCheckRunInput,
	type GithubReviewInput,
} from "./github-review-api"

// GitHub App REST client. Vendor-specific: mints a short-lived App JWT (RS256,
// Web Crypto), exchanges it for per-installation tokens, and calls the GitHub
// REST API. No Octokit (Worker bundle weight). This module never touches the application database.

// `GET /app/installations/{id}` (App-JWT auth): the installed account + which
// repositories the installation can see. Used by the dashboard connect flow to
// populate the installation row without needing a user OAuth token.
const GithubInstallationDetailSchema = Schema.Struct({
	id: Schema.Number,
	account: Schema.NullOr(
		Schema.Struct({
			login: Schema.String,
			id: Schema.Number,
			type: Schema.String, // "User" | "Organization"
			avatar_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
		}),
	),
	repository_selection: Schema.optionalKey(Schema.String), // "all" | "selected"
})

// Response from the OAuth token exchange. GitHub returns either `access_token` or,
// even on a 200, an `error` field — so both are optional and we check which we got.
const GithubOAuthTokenResponse = Schema.Struct({
	access_token: Schema.optionalKey(Schema.String),
	token_type: Schema.optionalKey(Schema.String),
	scope: Schema.optionalKey(Schema.String),
	error: Schema.optionalKey(Schema.String),
	error_description: Schema.optionalKey(Schema.String),
})

// `GET /user/installations`: the installations this user can access (not necessarily administer).
const GithubUserInstallationsResponse = Schema.Struct({
	total_count: Schema.Number,
	installations: Schema.Array(Schema.Struct({ id: Schema.Number })),
})

// `GET /user` and `GET /user/memberships/orgs/{org}`: who the user is and their role in an org.
const GithubAuthenticatedUser = Schema.Struct({ id: Schema.Number, login: Schema.String })
const GithubOrgMembership = Schema.Struct({ state: Schema.String, role: Schema.String })

/** Whether a user token's owner administers an installation's account. */
export type GithubAccountAdminCheck = "admin" | "not-admin" | "unverifiable"

const decodeOAuthToken = Schema.decodeUnknownEffect(GithubOAuthTokenResponse)
const decodeUserInstallations = Schema.decodeUnknownEffect(GithubUserInstallationsResponse)
const decodeAuthenticatedUser = Schema.decodeUnknownEffect(GithubAuthenticatedUser)
const decodeOrgMembership = Schema.decodeUnknownEffect(GithubOrgMembership)
const decodeInstallationDetail = Schema.decodeUnknownEffect(GithubInstallationDetailSchema)

export class GithubAppClient extends Context.Service<GithubAppClient>()(
	"@maple/backend/services/vcs/vendor/github/GithubAppClient",
	{
		make: Effect.gen(function* () {
			const env = yield* readGithubAppConfig
			const appPrivateKey = yield* GithubAppPrivateKey
			const appClientSecret = yield* GithubAppClientSecret
			const httpClient = yield* HttpClient.HttpClient

			// Reuse one token per installation instead of minting a fresh one per repo. Tokens last
			// ~1h. A Worker provides one store for the isolate so the cache outlives one event.
			const installationTokens =
				(yield* SharedInstallationTokens) ?? (yield* makeExpiringStore<InstallationToken>())

			const transport = makeGithubTransport(env, appPrivateKey, httpClient, installationTokens)
			const {
				resolveConfig,
				mintAppJwt,
				billingToken,
				grantsBillingRead,
				authedGet,
				githubHttp,
				answerOf,
				send,
			} = transport

			/** One month of an organization's billed usage, or how GitHub refused it: a 4xx is an answer. */
			const getOrganizationBillingUsage = Effect.fn("GithubAppClient.getOrganizationBillingUsage")(
				function* (
					externalInstallationId: string,
					org: string,
					period: VcsBillingMonth,
				): Effect.fn.Return<VcsBillingUsageAnswer, GithubAppError> {
					const config = yield* resolveConfig
					const read = Effect.gen(function* () {
						const token = yield* billingToken(externalInstallationId)
						if (!grantsBillingRead(token)) return undefined
						return yield* authedGet(
							config,
							token.token,
							`${config.apiBaseUrl}/organizations/${encodeURIComponent(org)}/settings/billing/usage?year=${period.year}&month=${period.month}`,
						)
					})
					const first = yield* read
					// A cached token GitHub rejects was evicted by the request: one more try mints a new one.
					const response = first !== undefined && statusOf(first) === 401 ? yield* read : first
					if (response === undefined) return { _tag: "NotGranted" }
					if (response.ok) return { _tag: "Usage", body: response.body }
					if (response.status >= 500) return yield* failure(response, "Billing usage report")
					return {
						_tag: "Refused",
						status: response.status,
						body: Str.slice(0, 300)(response.body),
					}
				},
			)

			/**
			 * A clone credential for one repository: the plain remote, plus a token
			 * minted for that repository alone.
			 *
			 * Deliberately not `mintInstallationToken`: that token reaches every
			 * repository the installation can see and is cached for an hour, and this
			 * one travels into a container that also runs model-chosen commands. The
			 * `repositories` + `permissions` body narrows it to read-only contents on a
			 * single repository, and it is never cached. It is returned apart from the
			 * URL so nothing downstream is tempted to put it in a command's arguments.
			 */
			const mintCloneCredentials = Effect.fn("GithubAppClient.mintCloneCredentials")(function* (
				externalInstallationId: string,
				owner: string,
				repo: string,
			) {
				const config = yield* resolveConfig
				const jwt = yield* mintAppJwt(config)
				const response = yield* send({
					method: "POST",
					url: `${config.apiBaseUrl}/app/installations/${externalInstallationId}/access_tokens`,
					auth: VendorHttp.bearer(jwt),
					body: { repositories: [repo], permissions: { contents: "read", metadata: "read" } },
					errorMessage: "Scoped installation token request failed",
				})
				if (!isOk(response))
					return yield* failure(response, "Scoped installation token request", "installation")
				const json = yield* parseJson(response, "Scoped installation token request")
				const decoded = yield* decodeInstallationToken(json).pipe(
					Effect.mapError(
						(cause) =>
							new GithubAppError({ message: "Unexpected installation token payload", cause }),
					),
				)
				const web = githubWebBaseUrl(config.apiBaseUrl)
				return {
					remoteUrl: `${web}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`,
					token: decoded.token,
				}
			})

			// Used by the dashboard connect flow to populate the installation row.
			const getInstallation = Effect.fn("GithubAppClient.getInstallation")(function* (
				externalInstallationId: string,
			) {
				const config = yield* resolveConfig
				const jwt = yield* mintAppJwt(config)
				const response = yield* send({
					url: `${config.apiBaseUrl}/app/installations/${externalInstallationId}`,
					auth: VendorHttp.bearer(jwt),
					errorMessage: "Get installation request failed",
				})
				if (!isOk(response)) return yield* failure(response, "Get installation", "installation")
				const json = yield* parseJson(response, "Get installation")
				return yield* decodeInstallationDetail(json).pipe(
					Effect.mapError(
						(cause) => new GithubAppError({ message: "Unexpected installation payload", cause }),
					),
				)
			})

			// The two calls below prove the user owns the installation they're connecting.

			const exchangeUserOAuthCode = Effect.fn("GithubAppClient.exchangeUserOAuthCode")(function* (
				code: string,
			) {
				const clientId = Option.getOrUndefined(env.GITHUB_APP_CLIENT_ID)
				const clientSecret = Option.getOrUndefined(appClientSecret)
				if (!clientId || !clientSecret) {
					return yield* new GithubAppError({
						message:
							"GitHub App OAuth is not configured (set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET)",
					})
				}
				// A POST, so never retried: a code is good for one exchange. The client
				// credentials and the code travel as the form body, as GitHub documents.
				const response = yield* githubHttp(
					(request) =>
						HttpClientRequest.bodyUrlParams(request, {
							client_id: clientId,
							client_secret: Redacted.value(clientSecret),
							code,
						}),
					{ accept: "application/json", "user-agent": USER_AGENT },
				)
					.text({
						method: "POST",
						path: `${githubWebBaseUrl(env.GITHUB_API_BASE_URL)}/login/oauth/access_token`,
					})
					.pipe(
						Effect.map((body): GithubAnswer => ({ ok: true, body })),
						Effect.catch((error) => answerOf(error, "GitHub OAuth code exchange failed")),
					)
				if (!isOk(response)) return yield* failure(response, "GitHub OAuth code exchange")
				const json = yield* parseJson(response, "GitHub OAuth code exchange")
				const decoded = yield* decodeOAuthToken(json).pipe(
					Effect.mapError(
						(cause) => new GithubAppError({ message: "Unexpected OAuth token payload", cause }),
					),
				)
				// GitHub reports OAuth errors as a 200 with an `error` field, not an HTTP error.
				if (!decoded.access_token) {
					return yield* new GithubAppError({
						message: `GitHub OAuth code exchange rejected: ${decoded.error_description ?? decoded.error ?? "no access_token"}`,
						status: 401,
					})
				}
				return decoded.access_token
			})

			const listUserInstallationIds = Effect.fn("GithubAppClient.listUserInstallationIds")(function* (
				userAccessToken: string,
			) {
				const config = yield* resolveConfig
				const { items } = yield* collectPages(MAX_PAGES, (page) =>
					Effect.gen(function* () {
						const response = yield* authedGet(
							config,
							userAccessToken,
							`${config.apiBaseUrl}/user/installations?per_page=${PER_PAGE}&page=${page}`,
						)
						if (!isOk(response)) return yield* failure(response, "List user installations")
						const json = yield* parseJson(response, "List user installations")
						const decoded = yield* decodeUserInstallations(json).pipe(
							Effect.mapError(
								(cause) =>
									new GithubAppError({
										message: "Unexpected user installations payload",
										cause,
									}),
							),
						)
						return decoded.installations
					}),
				)
				return new Set(Arr.map(items, (installation) => String(installation.id)))
			})

			// Org accounts need an active `admin` membership (a 403 means the App lacks Members: read,
			// so it is "unverifiable"); a user account must be the authenticated user.
			const checkAccountAdmin = Effect.fn("GithubAppClient.checkAccountAdmin")(function* (
				userAccessToken: string,
				account: { readonly type: string; readonly id: number; readonly login: string },
			) {
				const config = yield* resolveConfig
				if (account.type !== "Organization") {
					const response = yield* authedGet(config, userAccessToken, `${config.apiBaseUrl}/user`)
					if (!isOk(response)) return yield* failure(response, "Get authenticated user")
					const json = yield* parseJson(response, "Get authenticated user")
					const user = yield* decodeAuthenticatedUser(json).pipe(
						Effect.mapError(
							(cause) =>
								new GithubAppError({
									message: "Unexpected authenticated user payload",
									cause,
								}),
						),
					)
					const verdict: GithubAccountAdminCheck = user.id === account.id ? "admin" : "not-admin"
					return verdict
				}
				const response = yield* authedGet(
					config,
					userAccessToken,
					`${config.apiBaseUrl}/user/memberships/orgs/${encodeURIComponent(account.login)}`,
				)
				if (statusOf(response) === 404) return "not-admin" satisfies GithubAccountAdminCheck
				if (statusOf(response) === 403) return "unverifiable" satisfies GithubAccountAdminCheck
				if (!isOk(response)) return yield* failure(response, "Get organization membership")
				const json = yield* parseJson(response, "Get organization membership")
				const membership = yield* decodeOrgMembership(json).pipe(
					Effect.mapError(
						(cause) =>
							new GithubAppError({
								message: "Unexpected organization membership payload",
								cause,
							}),
					),
				)
				const verdict: GithubAccountAdminCheck =
					membership.state === "active" && membership.role === "admin" ? "admin" : "not-admin"
				return verdict
			})

			return {
				mintInstallationToken: transport.mintInstallationToken,
				canReadAdministration: transport.canReadAdministration,
				canReadActions: transport.canReadActions,
				checkAccountAdmin,
				getOrganizationBillingUsage,
				mintCloneCredentials,
				getInstallation,
				exchangeUserOAuthCode,
				listUserInstallationIds,
				...makeRepositoryApi(transport),
				...makeSourceApi(transport),
				...makePullApi(transport),
				...makeDiscussionApi(transport),
				...makeReviewApi(transport),
				...makeActionsApi(transport),
			}
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(FetchHttpClient.layer))
}
