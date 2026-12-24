// Takes the lines of a migration's files into Maple, a batch at a time: telemetry through the ingest
// gateway, issues through their writer.

import type { MigrationFileRow, MigrationRow, MigrationServiceRow } from "@maple/db/tables"
import {
	type MigrationFileSignal,
	type MigrationHistorySignal,
	MigrationUnavailableError,
} from "@maple/domain/migration/model"
import type {
	MigrationEventRecord,
	MigrationIssueRecord,
	MigrationLogRecord,
	MigrationMetricRecord,
	MigrationSpanRecord,
} from "@maple/domain/migration/spec"
import { Env } from "@maple/backend-platform/Env"
import { ALERTING_SYSTEM_USER_ID } from "@maple/backend-core/auth/system-tenant"
import { MigrationIssueWriter } from "@maple/backend-core/errors/MigrationIssueWriter"
import { ingestBaseUrl } from "@maple/backend-core/ingest/ingest-sender"
import { OrgIngestKeysService } from "@maple/backend-core/org/OrgIngestKeysService"
import { Array as Arr, Clock, Context, Effect, Layer, Number as Num, Option, Result } from "effect"
import { HttpClient } from "effect/http"
import { decodeMigrationLine, type MigrationRecord } from "./check-file"
import { cutOf } from "./cut"
import type { EarlierImports } from "./known-days"
import {
	EVENT_REFUSALS,
	eventRefusalOf,
	eventsToRequest,
	isPageView,
	pageViewsToRequest,
} from "./events-to-rows"
import { type GatewayAnswer, sendToGateway } from "./gateway"
import { type ImportDay, keyOf } from "./import-plan"
import { logsToOtlp } from "./logs-to-otlp"
import { metricsToOtlp } from "./metrics-to-otlp"
import { type GatewayRequest, type ImportOrigin, millisOf } from "./otlp"
import { spansToOtlp } from "./spans-to-otlp"

/** What one batch came to, as it is added to the file's row. */
interface BatchCounts {
	readonly imported: number
	readonly cut: number
	readonly refused: number
	/** Why, in words for the file's `error`. */
	readonly refusals: ReadonlyArray<string>
}

export interface BatchResult {
	/** Null when the batch is dealt with. */
	readonly stop: Exclude<GatewayAnswer, { readonly _tag: "Taken" }> | null
	readonly counts: BatchCounts | null
	/** What the gateway answered when it refused the whole batch. */
	readonly refusal: string | null
	/** Something was sent and taken: the gateway works. */
	readonly isTaken: boolean
	/** Product events are taken over the limit too, so they say nothing about it. */
	readonly isMetered: boolean
}

export type ImportBatch = (file: MigrationFileRow, lines: ReadonlyArray<string>) => Effect.Effect<BatchResult>

interface MigrationBatchImporterApi {
	/** Prepares a turn of the import. The answer takes one batch into Maple. */
	readonly open: (turn: {
		readonly migration: MigrationRow
		readonly services: ReadonlyArray<MigrationServiceRow>
		readonly earlier: EarlierImports
	}) => Effect.Effect<ImportBatch, MigrationUnavailableError>
}

const recordsOf = (signal: MigrationFileSignal, lines: ReadonlyArray<string>) =>
	Arr.getSomes(Arr.map(lines, (line) => Result.getSuccess(decodeMigrationLine(signal, line))))

/** The request for what is left of a batch after the cut, and what was left out. */
const requestOf = (
	signal: MigrationHistorySignal,
	lines: ReadonlyArray<string>,
	context: {
		readonly origin: ImportOrigin
		readonly isCut: ReturnType<typeof cutOf>
		readonly now: number
	},
): { readonly request: GatewayRequest; readonly counts: Omit<BatchCounts, "imported"> } => {
	const { origin, isCut, now } = context
	const records = recordsOf(signal, lines)
	const kept = Arr.filter(
		records,
		(record) => record.type !== "issue" && !isCut(record.service, millisOf(record.time)),
	)
	const counts = { cut: Num.subtract(records.length, kept.length), refused: 0, refusals: [] }
	const ofType = <T extends MigrationRecord["type"]>(type: T) =>
		Arr.filter(kept, (record): record is Extract<MigrationRecord, { type: T }> => record.type === type)
	switch (signal) {
		case "logs":
			return {
				request: logsToOtlp(ofType("log") satisfies ReadonlyArray<MigrationLogRecord>, origin),
				counts,
			}
		case "traces":
			return {
				request: spansToOtlp(ofType("span") satisfies ReadonlyArray<MigrationSpanRecord>, origin),
				counts,
			}
		case "metrics":
			return {
				request: metricsToOtlp(
					ofType("metric") satisfies ReadonlyArray<MigrationMetricRecord>,
					origin,
				),
				counts,
			}
		case "events": {
			const events: ReadonlyArray<MigrationEventRecord> = ofType("event")
			const refusals = Arr.getSomes(
				Arr.map(events, (event) => Option.fromNullOr(eventRefusalOf(event, now))),
			)
			const taken = Arr.filter(events, (event) => eventRefusalOf(event, now) === null)
			const toRequest = Arr.some(taken, isPageView) ? pageViewsToRequest : eventsToRequest
			return {
				request: toRequest(taken, origin),
				counts: {
					...counts,
					refused: refusals.length,
					refusals: Arr.map(Arr.dedupe(refusals), (refusal) => EVENT_REFUSALS[refusal]),
				},
			}
		}
	}
}

export class MigrationBatchImporter extends Context.Service<
	MigrationBatchImporter,
	MigrationBatchImporterApi
>()("@maple/backend/migration/MigrationBatchImporter", {
	make: Effect.gen(function* () {
		const env = yield* Env
		const httpClient = yield* HttpClient.HttpClient
		const ingestKeys = yield* OrgIngestKeysService
		const issueWriter = yield* MigrationIssueWriter

		const open: MigrationBatchImporterApi["open"] = Effect.fn("MigrationBatchImporter.open")(function* ({
			migration,
			services,
			earlier,
		}) {
			yield* Effect.annotateCurrentSpan({
				"maple.org_id": migration.orgId,
				"maple.migration.id": migration.id,
			})
			const keys = yield* ingestKeys.getOrCreate(migration.orgId, ALERTING_SYSTEM_USER_ID).pipe(
				Effect.mapError(
					(error) =>
						new MigrationUnavailableError({
							message: error.message,
							operation: "ingest key",
							cause: error,
						}),
				),
			)

			/** Sends one batch, which is one request at most. A batch the gateway refuses is over too: all of it counts as refused. */
			const sendBatch = Effect.fnUntraced(function* (
				day: ImportDay & { readonly signal: MigrationHistorySignal },
				lines: ReadonlyArray<string>,
			) {
				const now = yield* Clock.currentTimeMillis
				const { request, counts } = requestOf(day.signal, lines, {
					origin: { migrationId: migration.id, tool: day.tool },
					isCut: cutOf(services, {
						...day,
						wasImportedBefore: earlier.days.has(keyOf(day)),
						earlier: earlier.services,
					}),
					now,
				})
				const done: BatchResult = {
					stop: null,
					counts: { ...counts, imported: 0 },
					refusal: null,
					isTaken: false,
					isMetered: false,
				}
				if (request.records === 0) return done
				const answer = yield* sendToGateway(
					httpClient,
					{ baseUrl: ingestBaseUrl(env), ingestKey: keys.privateKey },
					request,
				)
				if (answer._tag === "Taken") {
					return {
						...done,
						counts: {
							...counts,
							imported: Num.subtract(request.records, answer.refused),
							refused: Num.sum(counts.refused, answer.refused),
						},
						isTaken: true,
						isMetered: request.path !== "/v1/events",
					}
				}
				if (answer._tag !== "Failed" || !answer.isRefusal)
					return { ...done, stop: answer, counts: null }
				return {
					...done,
					counts: {
						...counts,
						imported: 0,
						refused: Num.sum(counts.refused, request.records),
						refusals: Arr.append(
							counts.refusals,
							`Maple did not take a part of it. The answer was: ${answer.message}`,
						),
					},
					refusal: answer.message,
				}
			})

			const importBatch: ImportBatch = Effect.fnUntraced(function* (
				file: MigrationFileRow,
				lines: ReadonlyArray<string>,
			) {
				if (file.signal !== "issues") {
					return yield* sendBatch({ tool: file.tool, signal: file.signal, day: file.day }, lines)
				}
				const issues = Arr.filter(
					recordsOf("issues", lines),
					(record): record is MigrationIssueRecord => record.type === "issue",
				)
				return yield* issueWriter
					.importIssues(migration.orgId, { id: migration.id, tool: file.tool }, issues)
					.pipe(
						Effect.as<BatchResult>({
							stop: null,
							counts: { imported: issues.length, cut: 0, refused: 0, refusals: [] },
							refusal: null,
							isTaken: true,
							isMetered: false,
						}),
						Effect.catch((error) =>
							Effect.as(Effect.logError("Importing issues failed", error), {
								stop: {
									_tag: "Failed" as const,
									message: "Saving the issues failed.",
									isRefusal: false,
								},
								counts: null,
								refusal: null,
								isTaken: false,
								isMetered: false,
							}),
						),
					)
			})

			return importBatch
		})

		return { open } satisfies MigrationBatchImporterApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
