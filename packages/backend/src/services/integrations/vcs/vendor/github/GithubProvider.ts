import {
	reviewerMention as reviewerMentionFor,
	type VcsSyncJob,
	VcsWebhookSignatureError,
} from "@maple/domain/http"
import {
	Number as N,
	Clock,
	Context,
	Effect,
	Layer,
	Match,
	Option,
	Redacted,
	Schema,
	Stream,
	String as Str,
	Array as Arr,
} from "effect"
import { Env } from "@maple/backend/platform/Env"
import { GithubAppWebhookSecret } from "@maple/infra/secrets"
import type {
	VcsProviderClient,
	VcsWebhookRequest,
} from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import {
	deliveryTimeMs,
	githubAuditEvent,
	githubForcedBranch,
	githubRuleSuiteAuditEvent,
} from "./github-audit-events"
import { type GithubApiRuleSuite, GithubAppClient, type RepositoryListingError } from "./GithubAppClient"
import { githubWebBaseUrl } from "./github-hosts"
import { timestampMs } from "@maple/backend/platform/time"
import { secretsEqual } from "@maple/backend/services/auth/secret-equal"
import { GITHUB_PROVIDER as PROVIDER } from "./github-connection"
import { toVcsError, toVcsCommitError, toBillingError } from "./github-provider-errors"
import { parseError } from "./github-webhook-payload"
import {
	mapPush,
	mapInstallation,
	mapInstallationRepositories,
	mapRepositoryVisibility,
	mapRefEvent,
} from "./github-repository-webhooks"
import { mapWorkflowRun, mapWorkflowJob } from "./github-workflow-webhooks"
import { makePullWebhooks } from "./github-pull-webhooks"
import { makeRepositoryProvider } from "./github-repository-provider"
import { makePullProvider } from "./github-pull-provider"
import { makeReviewProvider } from "./github-review-provider"

/** Pages of failed rule suites one read walks, and how many of them it asks which rules failed. */
const RULE_SUITE_PAGES = 3
const RULE_SUITE_PAGE_SIZE = 100
const RULE_SUITE_DETAILS = 20

const decodeAuditInstallation = Schema.decodeUnknownOption(
	Schema.Struct({ installation: Schema.Struct({ id: Schema.Number }) }),
)
const decodeJsonBody = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))
const WEBHOOK_SIGNATURE_HEADER = "x-hub-signature-256"

export class GithubProvider extends Context.Service<GithubProvider, VcsProviderClient>()(
	"@maple/backend/services/vcs/vendor/github/GithubProvider",
	{
		make: Effect.gen(function* () {
			const env = yield* Env
			const webhookSecret = yield* GithubAppWebhookSecret
			const client = yield* GithubAppClient
			const reviewerMention = reviewerMentionFor(Option.getOrUndefined(env.GITHUB_APP_SLUG))
			/** The login the App comments as; unknown without a slug, when any bot's comment is read. */
			const appBotLogin = Option.match(env.GITHUB_APP_SLUG, {
				onNone: () => undefined,
				onSome: (slug) => `${slug}[bot]`,
			})

			const { mapPullRequest, mapIssueComment, mapReviewComment } = makePullWebhooks(
				reviewerMention,
				appBotLogin,
			)

			// Stamp the (low-cardinality) signature *result* on the active span. NEVER
			// records the signature value or the secret — only the outcome enum. The
			// operator-misconfig case (secret_not_configured) is kept distinct from a
			// genuine attacker `mismatch` so dashboards don't conflate the two.
			const annotateSignatureResult = (result: string) =>
				Effect.annotateCurrentSpan({
					"vcs.webhook.outcome": "rejected",
					"vcs.webhook.signature_result": result,
				})

			const signatureRejected = (result: string, message: string) =>
				Effect.gen(function* () {
					yield* annotateSignatureResult(result)
					return yield* new VcsWebhookSignatureError({ message })
				})

			const verifySignature = Effect.fn("GithubProvider.verifySignature")(
				function* (rawBody: string, signatureHeader: string | undefined) {
					const secret = webhookSecret
					if (Option.isNone(secret)) {
						yield* Effect.logWarning(
							"[GitHub] Webhook secret is not configured (GITHUB_APP_WEBHOOK_SECRET)",
						).pipe(Effect.annotateLogs({ provider: PROVIDER }))
						return yield* signatureRejected(
							"secret_not_configured",
							"GitHub webhook secret is not configured (GITHUB_APP_WEBHOOK_SECRET)",
						)
					}
					if (!signatureHeader) {
						return yield* signatureRejected(
							"missing_header",
							"Missing X-Hub-Signature-256 header",
						)
					}
					if (!Str.startsWith("sha256=")(signatureHeader)) {
						return yield* signatureRejected(
							"malformed_header",
							"Malformed X-Hub-Signature-256 header",
						)
					}
					const enc = new TextEncoder()
					const key = yield* Effect.tryPromise({
						try: () =>
							crypto.subtle.importKey(
								"raw",
								enc.encode(Redacted.value(secret.value)),
								{ name: "HMAC", hash: "SHA-256" },
								false,
								["sign"],
							),
						catch: () => "import_failed" as const,
					}).pipe(
						Effect.tapError(annotateSignatureResult),
						Effect.mapError(
							() =>
								new VcsWebhookSignatureError({ message: "Failed to import webhook secret" }),
						),
					)
					const mac = yield* Effect.tryPromise({
						try: () => crypto.subtle.sign("HMAC", key, enc.encode(rawBody)),
						catch: () => "compute_failed" as const,
					}).pipe(
						Effect.tapError(annotateSignatureResult),
						Effect.mapError(
							() =>
								new VcsWebhookSignatureError({
									message: "Failed to compute webhook signature",
								}),
						),
					)
					const expected = `sha256=${Buffer.from(mac).toString("hex")}`
					if (!secretsEqual(signatureHeader, expected)) {
						return yield* signatureRejected("mismatch", "Webhook signature mismatch")
					}
					yield* Effect.annotateCurrentSpan({ "vcs.webhook.signature_result": "ok" })
				},
				Effect.annotateSpans({ "vcs.provider": PROVIDER }),
			)

			// Dispatch a verified, parsed event to its mapper. Annotations (outcome /
			// skip_reason / identifiers) are made by each mapper onto the surrounding
			// `webhookToJobs` span.
			const mapEvent = (event: string | undefined, parsed: unknown, now: number, audited: boolean) =>
				Match.value(event).pipe(
					Match.when("push", () => mapPush(parsed, now)),
					Match.when("pull_request", () => mapPullRequest(parsed)),
					Match.when("issue_comment", () => mapIssueComment(parsed)),
					Match.when("pull_request_review_comment", () => mapReviewComment(parsed)),
					Match.when("installation", () => mapInstallation(parsed, audited)),
					Match.when("installation_repositories", () =>
						mapInstallationRepositories(parsed, audited),
					),
					Match.when("repository", () => mapRepositoryVisibility(parsed, audited)),
					Match.when("create", () => mapRefEvent("created")(parsed)),
					Match.when("delete", () => mapRefEvent("deleted")(parsed)),
					Match.when("workflow_run", () => mapWorkflowRun(parsed)),
					Match.when("workflow_job", () => mapWorkflowJob(parsed)),
					Match.orElse(() =>
						// ping and unhandled events are accepted no-ops, unless the audit log keeps them.
						Effect.annotateCurrentSpan(
							audited
								? { "vcs.webhook.outcome": "handled", "vcs.webhook.audit_only": true }
								: {
										"vcs.webhook.outcome": "skipped",
										"vcs.webhook.skip_reason": "unhandled_event",
									},
						).pipe(Effect.as([])),
					),
				)

			// The same delivery as an audit trail event, beside whatever jobs it made above. A payload
			// without its installation has no org to land in.
			const auditJob = (
				event: string | undefined,
				deliveryId: string | undefined,
				parsed: unknown,
				now: number,
			): ReadonlyArray<VcsSyncJob> =>
				Option.match(
					Option.all({
						installationId: decodeAuditInstallation(parsed).pipe(
							Option.map((payload) => String(payload.installation.id)),
						),
						auditEvent: githubAuditEvent({
							event,
							deliveryId,
							payload: parsed,
							receivedAtMs: now,
						}),
					}),
					{
						onNone: () => [],
						onSome: ({ installationId, auditEvent }) => {
							const forcedBranch = githubForcedBranch(event, parsed)
							return [
								{
									kind: "audit-event",
									provider: PROVIDER,
									externalInstallationId: installationId,
									event: auditEvent,
									...Option.match(forcedBranch, {
										onNone: () => undefined,
										onSome: (branch) => ({ forcedBranch: branch }),
									}),
								},
							]
						},
					},
				)

			const webhookToJobs = (input: VcsWebhookRequest) =>
				Effect.gen(function* () {
					yield* verifySignature(input.rawBody, input.headers[WEBHOOK_SIGNATURE_HEADER])
					const parsed = yield* decodeJsonBody(input.rawBody).pipe(
						Effect.mapError(() => parseError("Invalid JSON body")),
						Effect.tapError(() =>
							Effect.annotateCurrentSpan({
								"vcs.webhook.outcome": "rejected",
								"vcs.webhook.parse_error": "invalid_json",
							}),
						),
					)
					const now = yield* Clock.currentTimeMillis
					const event = input.headers["x-github-event"]
					const deliveryId = input.headers["x-github-delivery"]
					const audit = auditJob(event, deliveryId, parsed, now)
					const jobs = [...(yield* mapEvent(event, parsed, now, audit.length > 0)), ...audit]
					// Stamp the GitHub delivery id onto every job this webhook produced, so
					// the queue consumer's processMessage span can be correlated back to this
					// webhook's receive span (both carry `vcs.webhook.delivery_id`). Every
					// webhook-origin job kind (installation-sync / push / branch-event) carries
					// the optional field; Schema strips it from any kind that doesn't.
					const stamped = deliveryId ? Arr.map(jobs, (job) => ({ ...job, deliveryId })) : jobs
					// Status events carry GitHub's send time, which a redelivery keeps, to order them.
					const eventAt = deliveryId ? deliveryTimeMs(deliveryId, now) : now
					return Arr.map(stamped, (job) =>
						job.kind === "installation-sync" ? { ...job, eventAt } : job,
					)
				}).pipe(
					Effect.withSpan("GithubProvider.webhookToJobs", {
						attributes: {
							"vcs.provider": PROVIDER,
							"vcs.webhook.event": input.headers["x-github-event"] ?? "unknown",
						},
					}),
				)

			// Rule insights keep a window GitHub picks (hour, day, week): the smallest that covers the
			// cursor. Past `RULE_SUITE_PAGES` pages the oldest refusals stay unread, and the read says so.
			const fetchRefusedPushes: VcsProviderClient["fetchRefusedPushes"] = Effect.fn(
				"GithubProvider.fetchRefusedPushes",
			)(function* (installation, repo, opts) {
				const age = N.subtract(opts.nowMs, opts.sinceMs)
				const timePeriod = age <= 3_600_000 ? "hour" : age <= 86_400_000 ? "day" : "week"
				const readPage = (page: number) =>
					client.listFailedRuleSuites(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						timePeriod,
						page,
					)
				// Newest first: a page that reaches the cursor, or a short one, is the last.
				const readFrom = (
					page: number,
					read: ReadonlyArray<GithubApiRuleSuite>,
				): Effect.Effect<ReadonlyArray<GithubApiRuleSuite>, RepositoryListingError> =>
					readPage(page).pipe(
						Effect.flatMap((found) => {
							const all = Arr.appendAll(read, found)
							const last =
								page >= RULE_SUITE_PAGES ||
								found.length < RULE_SUITE_PAGE_SIZE ||
								Arr.some(found, (suite) => timestampMs(suite.pushed_at) <= opts.sinceMs)
							return last ? Effect.succeed(all) : readFrom(N.increment(page), all)
						}),
					)
				const suites = yield* readFrom(1, [])
				const fresh = Arr.filter(suites, (suite) => timestampMs(suite.pushed_at) > opts.sinceMs)
				// The rules that failed, for the newest suites only (the ones an alert fires on); a failed
				// read leaves the reason out.
				const events = yield* Effect.forEach(
					Arr.reverse(fresh),
					(suite, index) =>
						(index >= N.subtract(fresh.length, RULE_SUITE_DETAILS)
							? client
									.getRuleSuite(
										installation.externalInstallationId,
										repo.owner,
										repo.name,
										suite.id,
									)
									.pipe(
										Effect.map((detail) =>
											Arr.map(
												Arr.filter(
													detail.rule_evaluations ?? [],
													// A rule in evaluate (dry-run) mode failed but did not block the push.
													(rule) =>
														rule.result === "fail" &&
														(rule.enforcement === undefined ||
															rule.enforcement === "active"),
												),
												(rule) => rule.rule_type,
											),
										),
										Effect.orElseSucceed(() => Arr.empty<string>()),
									)
							: Effect.succeed(Arr.empty<string>())
						).pipe(
							Effect.map((failedRules) =>
								githubRuleSuiteAuditEvent({
									account: installation.accountLogin,
									repositoryFullName: repo.fullName,
									suite: {
										id: suite.id,
										actorId: suite.actor_id,
										actorName: suite.actor_name,
										ref: suite.ref,
										pushedAt: suite.pushed_at,
										beforeSha: suite.before_sha,
										afterSha: suite.after_sha,
									},
									failedRules,
								}),
							),
						),
					{ concurrency: 4 },
				)
				const newest = Arr.reduce(fresh, Number.NEGATIVE_INFINITY, (max, suite) =>
					N.max(max, timestampMs(suite.pushed_at)),
				)
				yield* Effect.annotateCurrentSpan({
					"vcs.rule_suites.time_period": timePeriod,
					"vcs.rule_suites.read": suites.length,
					"vcs.rule_suites.refused": fresh.length,
				})
				return {
					events: Arr.getSomes(events),
					newestMs: Number.isFinite(newest) ? newest : undefined,
					truncated: fresh.length === N.multiply(RULE_SUITE_PAGES, RULE_SUITE_PAGE_SIZE),
				}
			}, Effect.mapError(toVcsError))

			const streamWorkflowJobLog: VcsProviderClient["streamWorkflowJobLog"] = (
				installation,
				repo,
				jobId,
			) =>
				client
					.streamJobLog(installation.externalInstallationId, repo.owner, repo.name, jobId)
					.pipe(Stream.mapError(toVcsCommitError))

			const canReadRuleSuites: VcsProviderClient["canReadRuleSuites"] = (installation) =>
				client
					.canReadAdministration(installation.externalInstallationId)
					.pipe(Effect.mapError(toVcsCommitError))

			const canReadWorkflowLogs: VcsProviderClient["canReadWorkflowLogs"] = (installation) =>
				client
					.canReadActions(installation.externalInstallationId)
					.pipe(Effect.mapError(toVcsCommitError))

			const fetchWorkflowJobAnnotations: VcsProviderClient["fetchWorkflowJobAnnotations"] = (
				installation,
				repo,
				jobId,
			) =>
				client
					.listCheckRunAnnotations(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						jobId,
					)
					.pipe(
						Effect.mapBoth({
							onSuccess: (annotations) =>
								Arr.flatMap(annotations, (annotation) =>
									annotation.message === null || annotation.message === undefined
										? []
										: [
												{
													level: annotation.annotation_level ?? "failure",
													message: annotation.message,
													title: annotation.title ?? null,
													path: annotation.path ?? null,
													startLine: annotation.start_line ?? null,
												},
											],
								),
							onFailure: toVcsCommitError,
						}),
						Effect.withSpan("GithubProvider.fetchWorkflowJobAnnotations", {
							attributes: {
								"vcs.owner.name": repo.owner,
								"vcs.repository.name": repo.name,
								"cicd.pipeline.task.run.id": jobId,
							},
						}),
					)

			const fetchBillingUsage: VcsProviderClient["fetchBillingUsage"] = (installation, month) =>
				client
					.getOrganizationBillingUsage(
						installation.externalInstallationId,
						installation.accountLogin,
						month,
					)
					.pipe(Effect.mapError(toBillingError))

			const webBaseUrl = githubWebBaseUrl(env.GITHUB_API_BASE_URL)
			const installationSettingsUrl: VcsProviderClient["installationSettingsUrl"] = (installation) => {
				const id = encodeURIComponent(installation.externalInstallationId)
				return installation.accountType === "organization"
					? `${webBaseUrl}/organizations/${encodeURIComponent(installation.accountLogin)}/settings/installations/${id}`
					: `${webBaseUrl}/settings/installations/${id}`
			}

			return {
				id: PROVIDER,
				reviewerMention,
				webhookSignatureHeader: WEBHOOK_SIGNATURE_HEADER,
				webhookToJobs,
				...makeRepositoryProvider(client),
				...makePullProvider(client),
				...makeReviewProvider(client, appBotLogin),
				fetchRefusedPushes,
				fetchWorkflowJobAnnotations,
				streamWorkflowJobLog,
				canReadWorkflowLogs,
				canReadRuleSuites,
				fetchBillingUsage,
				installationSettingsUrl,
			} satisfies VcsProviderClient
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(GithubAppClient.layer))
}
