import { Number as N, Array as Arr, Duration, Effect, Option, Schedule, Schema, Stream } from "effect"
import * as VendorHttp from "@maple/backend-platform/vendor-http"
import { GithubAppError, isGoneStatus } from "./github-app-errors"
import { PER_PAGE } from "./github-pagination"
import {
	REDIRECT_STATUSES,
	USER_AGENT,
	statusOf,
	isOk,
	failure,
	parseJson,
	type GithubTransport,
} from "./github-app-transport"

/** Pages of check-run annotations read looking for a failure, past warnings and notices. */
const MAX_ANNOTATION_PAGES = 3
/**
 * A job's log can trail its `completed` webhook by a few seconds; until then GitHub answers 404.
 * Three retries from two seconds wait out about fourteen.
 */
const JOB_LOG_NOT_READY_RETRIES = 3
const JOB_LOG_NOT_READY_BACKOFF = Duration.seconds(2)
/** The log store's 503 (`ServerBusy`) passes; three retries from one second wait about seven. */
const JOB_LOG_BUSY_RETRIES = 3
const JOB_LOG_BUSY_BACKOFF = Duration.seconds(1)

const decodeCheckRunAnnotations = Schema.decodeUnknownEffect(
	Schema.Array(
		Schema.Struct({
			annotation_level: Schema.optionalKey(Schema.NullOr(Schema.String)),
			message: Schema.optionalKey(Schema.NullOr(Schema.String)),
			title: Schema.optionalKey(Schema.NullOr(Schema.String)),
			path: Schema.optionalKey(Schema.NullOr(Schema.String)),
			start_line: Schema.optionalKey(Schema.NullOr(Schema.Number)),
		}),
	),
)

export const makeActionsApi = ({
	resolveConfig,
	mintInstallationToken,
	authedGet,
	githubHttp,
	answerOf,
	tokenCall,
}: GithubTransport) => {
	// An Actions job id is its check run id. Reading annotations needs only `checks: read`,
	// which the App's `checks: write` covers. Paging stops at the first page holding a failure:
	// that is what CI traces want, and warnings before it should not hide it.
	const listCheckRunAnnotations = Effect.fn("GithubAppClient.listCheckRunAnnotations")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		checkRunId: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const url = `${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-runs/${encodeURIComponent(checkRunId)}/annotations`
		const pages = yield* Stream.paginate(1, (page: number) =>
			Effect.gen(function* () {
				const response = yield* authedGet(config, token, `${url}?per_page=${PER_PAGE}&page=${page}`)
				// A re-run or deleted job's check run is gone: it has no annotations, not a failure.
				if (isGoneStatus(statusOf(response))) return [[], Option.none<number>()] as const
				if (!isOk(response))
					return yield* failure(response, "List check run annotations", "repository")
				const checkRunAnnotationsJson = yield* parseJson(response, "List check run annotations")
				const annotations = yield* decodeCheckRunAnnotations(checkRunAnnotationsJson).pipe(
					Effect.mapError(
						(cause) => new GithubAppError({ message: "Unexpected annotations payload", cause }),
					),
				)
				const more =
					annotations.length >= PER_PAGE &&
					page < MAX_ANNOTATION_PAGES &&
					!Arr.some(annotations, (annotation) => annotation.annotation_level === "failure")
				return [[annotations], more ? Option.some(N.increment(page)) : Option.none<number>()] as const
			}),
		).pipe(Stream.runCollect)
		return pages.flat()
	})

	// An Actions job's log as text lines, read as it downloads so a long log never sits in
	// memory and a caller that stops early stops the download. Needs `actions: read`
	// (`canReadActions`). GitHub redirects to a short-lived signed URL on
	// another host; the redirect is followed by hand so the installation token is not sent there.
	const streamJobLog = (
		externalInstallationId: string,
		owner: string,
		repo: string,
		jobId: string,
	): Stream.Stream<string, GithubAppError> =>
		Stream.unwrap(
			Effect.gen(function* () {
				const config = yield* resolveConfig
				const token = yield* mintInstallationToken(externalInstallationId)
				const url = `${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${encodeURIComponent(jobId)}/logs`
				const downloadUrl = yield* tokenCall(
					token,
					{ url, errorMessage: "Get job log request failed" },
					// Follows only a same-origin rename; the signed download URL is another host's.
					true,
				).pipe(
					Effect.flatMap((response) =>
						!response.ok &&
						response.location !== undefined &&
						REDIRECT_STATUSES.has(response.status)
							? Effect.succeed(response.location)
							: failure(response, "Get job log", "repository"),
					),
					Effect.retry({
						while: (error) => error.status === 404,
						schedule: Schedule.exponential(JOB_LOG_NOT_READY_BACKOFF),
						times: JOB_LOG_NOT_READY_RETRIES,
					}),
				)
				// The signed URL carries its own credential: no token, and only the user agent.
				const download = yield* githubHttp(
					VendorHttp.noAuth,
					{ "user-agent": USER_AGENT },
					// The log store's 503 (`ServerBusy`) passes.
					Schedule.max([
						Schedule.exponential(JOB_LOG_BUSY_BACKOFF),
						Schedule.recurs(JOB_LOG_BUSY_RETRIES),
					]),
				)
					.stream({ path: downloadUrl })
					.pipe(
						Effect.map((log) => Option.some(log.body)),
						Effect.catch((error) =>
							error.status === 404
								? Effect.succeed(
										Option.none<Stream.Stream<Uint8Array, VendorHttp.VendorHttpError>>(),
									)
								: answerOf(error, "GitHub job log download failed").pipe(
										Effect.flatMap((answer) =>
											failure(answer, "Download job log", "repository"),
										),
									),
						),
					)
				// A 404 from the log store is a log past retention: nothing to read, not a failure.
				if (Option.isNone(download)) {
					yield* Effect.annotateCurrentSpan("maple.cicd.job_log", "expired")
					return Stream.empty
				}
				return download.value.pipe(
					Stream.mapError(
						(cause) => new GithubAppError({ message: "GitHub job log download failed", cause }),
					),
					Stream.decodeText,
					Stream.splitLines,
				)
			}),
		).pipe(
			Stream.withSpan("GithubAppClient.streamJobLog", {
				attributes: { "cicd.pipeline.task.run.id": jobId },
			}),
		)

	return {
		listCheckRunAnnotations,
		streamJobLog,
	}
}
