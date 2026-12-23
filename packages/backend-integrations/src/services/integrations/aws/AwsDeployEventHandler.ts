import { awsConnectionResourceNames, awsOidcIssuer, awsOidcSubject, awsRoleArn } from "@maple/domain/aws"
import { IntegrationsPersistenceError } from "@maple/domain/http"
import { AwsRegion, type OrgId, UserId } from "@maple/primitives"
import { Array as Arr, Clock, Context, Duration, Effect, Layer, Option, Result, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { runAfterResponse } from "@maple/backend-platform/after-response"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { nonInterruptCause, summarizeCause } from "@maple/backend-platform/describe-cause"
import { timestampMs } from "@maple/backend-platform/time"
import {
	type IngestSendError,
	isIngestSendError,
	isRefusal,
	makeIngestSender,
} from "@maple/backend-core/ingest/ingest-sender"
import type { OtlpLogsPayload, OtlpTracesPayload } from "@maple/backend-core/ingest/otlp"
import { isSourcePaused, stampedSourceId } from "@maple/backend-core/org/integration-sources"
import { OrgIngestKeysService } from "@maple/backend-core/org/OrgIngestKeysService"
import { assumeRole, readLogTail } from "./api"
import { readAwsOidcConfig } from "./config"
import { type BuildLog, buildLogPayload, buildLogRecords, deployTelemetry } from "./deploy-telemetry"
import {
	AWS_EVENT_STORED,
	type AwsEventConnection,
	type AwsEventHandler,
	ignoredAwsEvent,
} from "./event-handlers"
import { makeAwsOidcSigner } from "./oidc"

const SYSTEM_USER_ID = Schema.decodeSync(UserId)("system-aws-events")
/** EventBridge gives up on a delivery after 5 seconds and sends it again; this covers every attempt. */
const EVENT_TIMEOUT = Duration.seconds(3)
/** The invocation lives 30 seconds past its response. */
const BUILD_LOG_TIMEOUT = Duration.seconds(25)
/** Pages of 1 MB, from the end of the log: a build fails there. */
const BUILD_LOG_PAGES = 5
const LOG_BATCH_SIZE = 1000
const LOG_BATCH_CONCURRENCY = 4

const decodeRegion = Schema.decodeUnknownOption(AwsRegion)

/**
 * The deploys module's handler: an event becomes telemetry sent with the org's own key, metered and
 * routed like any other. A failed build's log is read from CloudWatch once EventBridge has its answer.
 */
export class AwsDeployEventHandler extends Context.Service<
	AwsDeployEventHandler,
	{ readonly handle: AwsEventHandler }
>()("@maple/backend/services/integrations/AwsDeployEventHandler", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const ingestKeys = yield* OrgIngestKeysService
		const ingest = yield* makeIngestSender
		const httpClient = yield* HttpClient.HttpClient
		const awsConfig = yield* readAwsOidcConfig

		/** Sends an event's telemetry, and returns the key it was accepted with. */
		const send = (
			orgId: OrgId,
			signal: "traces" | "logs",
			payload: OtlpTracesPayload | OtlpLogsPayload,
		) => {
			const attempt = Effect.gen(function* () {
				const { publicKey } = yield* ingestKeys.getOrCreate(orgId, SYSTEM_USER_ID)
				yield* ingest.send({
					signal,
					ingestKey: publicKey,
					payload,
					label: "AWS events",
					timeout: EVENT_TIMEOUT,
				})
				return publicKey
			})
			// A 401 can be a key rotated in another isolate while this one's memo holds the old one.
			return attempt.pipe(
				Effect.catchIf(
					(error) => isIngestSendError(error) && error.status === 401,
					() => Effect.andThen(ingestKeys.forget(orgId), attempt),
				),
				Effect.timeout(EVENT_TIMEOUT),
			)
		}

		const session = Effect.fnUntraced(function* (connection: AwsEventConnection) {
			const key = awsConfig.MAPLE_AWS_OIDC_SIGNING_KEY
			if (Option.isNone(key)) return Option.none()
			const signer = yield* makeAwsOidcSigner(awsOidcIssuer(awsConfig.MAPLE_API_BASE_URL), key.value)
			const issuedAt = yield* Clock.currentTimeMillis
			const token = yield* signer.mint(awsOidcSubject(connection.connectionId), issuedAt)
			const names = awsConnectionResourceNames(connection.connectionId)
			const assumed = yield* assumeRole(httpClient, token, {
				roleArn: awsRoleArn(connection.accountId, names.roleName),
				roleName: names.roleName,
				sessionName: names.sessionName,
			})
			return Option.some(assumed)
		})

		// Runs after the response, so it reads no database, and never fails: the build's trace is
		// already stored and says why the build failed.
		const shipBuildLog = (
			connection: AwsEventConnection,
			region: AwsRegion,
			ingestKey: string,
			log: BuildLog,
		) =>
			Effect.gen(function* () {
				yield* Effect.annotateCurrentSpan({
					orgId: connection.orgId,
					"maple.aws.connection_id": connection.connectionId,
				})
				const assumed = yield* session(connection)
				if (Option.isNone(assumed)) return
				const tail = yield* readLogTail(
					httpClient,
					assumed.value,
					{ region, logGroup: log.logGroup, logStream: log.logStream },
					BUILD_LOG_PAGES,
				)
				const records = buildLogRecords(log, tail)
				// The end first: that is where the build failed, and the time left may not fit it all.
				yield* Effect.forEach(
					Arr.reverse(Arr.chunksOf(records, LOG_BATCH_SIZE)),
					(batch) =>
						ingest
							.send({
								signal: "logs",
								ingestKey,
								payload: buildLogPayload(log, batch),
								label: "CodeBuild log",
							})
							.pipe(Effect.retry({ times: 2, while: (error) => !isRefusal(error) })),
					{ concurrency: LOG_BATCH_CONCURRENCY, discard: true },
				)
				yield* Effect.annotateCurrentSpan("maple.cicd.log_record_count", records.length)
			}).pipe(
				Effect.timeout(BUILD_LOG_TIMEOUT),
				Effect.withSpan("AwsDeployEventHandler.shipBuildLog"),
				Effect.catchCauseFilter(nonInterruptCause, (cause) =>
					Effect.logWarning("A failed CodeBuild build's log could not be stored").pipe(
						Effect.annotateLogs({
							orgId: connection.orgId,
							connectionId: connection.connectionId,
							cause: summarizeCause(cause),
						}),
					),
				),
			)

		const unavailable = (error: { readonly message: string }) =>
			new IntegrationsPersistenceError({ message: error.message })

		const refused = (error: IngestSendError) =>
			// Billing or a revoked key: sending the event again cannot succeed.
			Effect.as(
				Effect.annotateCurrentSpan("maple.cicd.failure", error.message),
				ignoredAwsEvent("ingest_refused"),
			)

		const handle: AwsEventHandler = Effect.fn("AwsDeployEventHandler.handle")(
			function* (connection, event, receivedAt) {
				const { accountId, connectionId, orgId, sourceId } = connection
				yield* Effect.annotateCurrentSpan({ orgId, "maple.aws.connection_id": connectionId })
				const region = decodeRegion(event.region)
				if (Option.isNone(region)) return ignoredAwsEvent("unreadable_event")
				yield* Effect.annotateCurrentSpan("maple.aws.region", region.value)
				// The bus may carry other accounts' events; the connection speaks for its own.
				if (event.account !== accountId) return ignoredAwsEvent("other_account")
				const sentAt = timestampMs(event.time ?? "")
				const read = deployTelemetry(
					{
						connectionId,
						accountId,
						region: region.value,
						timeMs: Number.isFinite(sentAt) ? sentAt : receivedAt,
						sourceId: stampedSourceId(sourceId),
					},
					event,
				)
				if (Result.isFailure(read)) return ignoredAwsEvent(read.failure)
				const telemetry = read.success
				const paused = yield* database.execute((db) => isSourcePaused(db, sourceId, receivedAt))
				if (paused) return ignoredAwsEvent("source_paused")
				const ingestKey = yield* send(orgId, telemetry.signal, telemetry.payload)
				if (telemetry.signal === "traces" && Option.isSome(telemetry.buildLog)) {
					yield* runAfterResponse(
						shipBuildLog(connection, region.value, ingestKey, telemetry.buildLog.value),
					)
				}
				return AWS_EVENT_STORED
			},
			(effect) =>
				effect.pipe(
					Effect.catch((error) =>
						isIngestSendError(error) && isRefusal(error)
							? refused(error)
							: Effect.fail(unavailable(error)),
					),
				),
		)

		return { handle }
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(OrgIngestKeysService.layer),
	)
}
