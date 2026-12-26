// Makes the issues of an organization's old error tool issues of Maple. Written straight into the
// tables: no incident is opened and nothing is queued for sending.
//
// An imported issue has no fingerprint hash of its own, as only the warehouse computes those. It gets
// a hash no live error can have, plus the grouping key its live errors will have, so the tick hands
// them to it (`rekeyOwners`). When the live error came first, the import joins that issue instead.

import { createHash, randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	ErrorGroupingKeys,
	ErrorIssueEvents,
	ErrorIssueFingerprints,
	ErrorIssues,
	type ErrorIssueRow,
	MigrationTools,
	SourceMapFiles,
} from "@maple/db/tables"
import type { WorkflowState } from "@maple/domain/http"
import type { MigrationIssueRecord } from "@maple/domain/migration/spec"
import { webAddressOf } from "@maple/domain/migration/web-address"
import { FINGERPRINT_VERSION } from "@maple/domain/tinybird/fingerprint"
import { GROUPING_KEY_VERSION, groupingParts, keyOfParts } from "@maple/domain/tinybird/grouping"
import {
	type ActorId,
	ErrorIssueEventId,
	ErrorIssueId,
	type MigrationId,
	type OrgId,
	UserId,
} from "@maple/primitives"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { PgText, toPgText } from "@maple/backend-platform/pg-text"
import { MigrationIssueError, MigrationIssueWriter } from "@maple/backend-core/errors/MigrationIssueWriter"
import { saveIssueItem } from "@maple/backend-core/migration/import/issue-item"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import {
	Array as Arr,
	Clock,
	DateTime,
	Effect,
	Layer,
	Number as Num,
	Option,
	Schema,
	String as Str,
} from "effect"
import { ErrorActorsService } from "./ErrorActorsService"
import { loadOrgGrouping, type OrgGrouping } from "./grouping-keys"

const AGENT_NAME = "maple-migration"
const INT4_MAX = 2_147_483_647
const MAX_SIBLINGS = 50

/** The spec lets a comment and a stack be longer than the default cap. */
const toLongText = Schema.decodeSync(PgText(70_000))

const millisOf = (time: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(time))
const clampCount = (count: number) => Num.min(INT4_MAX, Num.max(0, count))

/** What the import last wrote, per issue of the old tool: tells a person's change from its own. */
const ImportRef = Schema.Struct({
	tool: Schema.String,
	sourceId: Schema.String,
	url: Schema.NullOr(Schema.String),
	migrationId: Schema.String,
	state: Schema.String,
	count: Schema.Number,
	/** Set when nobody in the organization has it. */
	assigneeEmail: Schema.NullOr(Schema.String),
})
type ImportRef = typeof ImportRef.Type
const decodeImports = Schema.decodeUnknownOption(Schema.Struct({ imports: Schema.Array(ImportRef) }))
const importsOf = (issue: ErrorIssueRow | null): ReadonlyArray<ImportRef> =>
	Option.match(decodeImports(issue?.sourceRefJson), { onNone: () => [], onSome: ({ imports }) => imports })

/** The state the old tool has it in, as Maple's. An ignore that ran out is over. */
const stateOf = (record: MigrationIssueRecord, now: number): WorkflowState => {
	if (record.status === "resolved") return "done"
	if (record.status === "open") return "triage"
	return record.ignored_until !== undefined && millisOf(record.ignored_until) <= now ? "triage" : "wontfix"
}

/** The columns that go with a state. */
const stateColumns = (state: WorkflowState, record: MigrationIssueRecord, now: number) => ({
	workflowState: state,
	// Now, not then: a resolved issue is put away two weeks after this.
	resolvedAt: state === "done" ? now : null,
	snoozeUntil:
		state === "wontfix" && record.ignored_until !== undefined ? millisOf(record.ignored_until) : null,
	// Kept when it opens again.
	...(state === "done" ? { lastResolvedAt: millisOf(record.resolved_at ?? record.last_seen) } : undefined),
})

/** The same id for the same event, so sending an issue again adds nothing twice. */
const eventIdOf = (...parts: ReadonlyArray<string>) => {
	const hex = createHash("sha256").update(Arr.join(parts, "\u0000")).digest("hex")
	const at = (from: number, to: number) => Str.slice(from, to)(hex)
	return ErrorIssueEventId.make(`${at(0, 8)}-${at(8, 12)}-5${at(13, 16)}-8${at(17, 20)}-${at(20, 32)}`)
}

/** Every key the org's live errors get is under this digest too (`resolveGroupingSiblings`). */
const configDigestOf = (db: MapleDb, orgId: OrgId, grouping: OrgGrouping) =>
	Effect.map(
		db.run(
			PG.from(SourceMapFiles)
				.select("orgId")
				.where(($) => [$.orgId.eq(orgId)])
				.limit(1),
		),
		(maps) => (maps.length > 0 ? `${grouping.digest}+source-maps` : grouping.digest),
	)

const readIssue = (db: MapleDb, orgId: OrgId, id: ErrorIssueId) =>
	Effect.map(
		db.run(
			PG.from(ErrorIssues)
				.select()
				.where(($) => [$.orgId.eq(orgId), $.id.eq(id)])
				.forUpdate(),
		),
		(rows) => rows[0] ?? null,
	)

/** The issue one of these hashes belongs to: through an alias first, as the tick has it. */
const ownerOf = Effect.fnUntraced(function* (db: MapleDb, orgId: OrgId, hashes: ReadonlyArray<string>) {
	if (hashes.length === 0) return null
	const aliased = yield* db.run(
		PG.from(ErrorIssueFingerprints)
			.select("issueId")
			.where(($) => [$.orgId.eq(orgId), $.fingerprintHash.in_(...hashes)])
			.limit(1),
	)
	if (aliased[0] !== undefined) return yield* readIssue(db, orgId, aliased[0].issueId)
	const primary = yield* db.run(
		PG.from(ErrorIssues)
			.select("id", "lastSeenAt")
			.where(($) => [
				$.orgId.eq(orgId),
				$.kind.eq("error"),
				$.mergedIntoIssueId.isNull(),
				$.fingerprintHash.in_(...hashes),
			])
			.orderBy(["lastSeenAt", "desc"])
			.limit(1),
	)
	return primary[0] === undefined ? null : yield* readIssue(db, orgId, primary[0].id)
})

export const MigrationIssueWriterLive = Layer.effect(
	MigrationIssueWriter,
	Effect.gen(function* () {
		const database = yield* Database
		const actors = yield* ErrorActorsService
		const members = yield* OrgMembersService
		const failed = (error: { readonly message: string }) =>
			new MigrationIssueError({ message: error.message, cause: error })
		const dbExecute = makeDbExecute(database, "MigrationIssueWriter", failed)

		/** The members these emails belong to. Without a member directory nobody is assigned. */
		const assigneesOf = Effect.fnUntraced(function* (
			orgId: OrgId,
			issues: ReadonlyArray<MigrationIssueRecord>,
		) {
			const emails = Arr.dedupe(
				Arr.getSomes(
					Arr.map(issues, (issue) =>
						Option.map(Option.fromUndefinedOr(issue.assignee_email), Str.toLowerCase),
					),
				),
			)
			if (emails.length === 0) return new Map<string, ActorId>()
			const listed = yield* members
				.listMembers(orgId)
				.pipe(
					Effect.catch((error) =>
						Effect.logWarning(
							"Imported issues are left unassigned: the members could not be read",
						).pipe(Effect.annotateLogs({ orgId, cause: error.message }), Effect.as([])),
					),
				)
			const known = Arr.filter(listed, ({ email }) => Arr.contains(emails, Str.toLowerCase(email)))
			const pairs = yield* Effect.forEach(known, ({ email, userId }) =>
				Effect.map(
					actors.ensureUserActor(orgId, UserId.make(userId)),
					(actor) => [Str.toLowerCase(email), actor.id] as const,
				),
			)
			return new Map(pairs)
		})

		const saveIssue = Effect.fnUntraced(function* (
			db: MapleDb,
			context: {
				readonly orgId: OrgId
				readonly migrationId: MigrationId
				readonly tool: string
				readonly toolName: string
				readonly grouping: OrgGrouping
				readonly configDigest: string
				readonly assignees: ReadonlyMap<string, ActorId>
				readonly actorId: ActorId
				readonly now: number
			},
			record: MigrationIssueRecord,
		) {
			const { orgId, migrationId, tool, grouping, configDigest, now } = context
			const hash = `import:${tool}:${toPgText(record.source_id)}`
			const type = toPgText(record.exception.type)
			const message = toPgText(record.exception.message ?? "")
			const parts = groupingParts(
				{
					serviceName: record.service,
					exceptionType: type,
					exceptionStacktrace: record.exception.stack ?? "",
					statusMessage: message,
				},
				grouping.rules,
			)
			const groupingKey = keyOfParts(record.service, parts)
			const state = stateOf(record, now)
			const firstSeenAt = millisOf(record.first_seen)
			const lastSeenAt = millisOf(record.last_seen)
			// Shown as a link, so anything but a plain web address is left out.
			const url = webAddressOf(record.url ?? "")
			const assignee = context.assignees.get(Str.toLowerCase(record.assignee_email ?? "")) ?? null
			const ref: ImportRef = {
				tool,
				sourceId: toPgText(record.source_id),
				url,
				migrationId,
				state,
				count: record.count,
				assigneeEmail: assignee === null ? (record.assignee_email ?? null) : null,
			}

			const imported = yield* ownerOf(db, orgId, [hash])
			const siblings =
				imported === null
					? yield* db.run(
							PG.from(ErrorGroupingKeys)
								.select("fingerprintHash", "updatedAt")
								.where(($) => [
									$.orgId.eq(orgId),
									$.groupingKey.eq(groupingKey),
									$.keyVersion.eq(GROUPING_KEY_VERSION),
									$.configDigest.eq(configDigest),
									$.pinned.eq(false),
									$.fingerprintHash.neq(hash),
								])
								.orderBy(["updatedAt", "desc"])
								.limit(MAX_SIBLINGS),
						)
					: []
			const joined =
				imported === null
					? yield* ownerOf(
							db,
							orgId,
							Arr.map(siblings, (sibling) => sibling.fingerprintHash),
						)
					: null
			const existing = imported ?? joined
			const issueId = existing?.id ?? ErrorIssueId.make(randomUUID())

			const event = (
				id: ErrorIssueEventId,
				values: Pick<PG.InsertRowOf<typeof ErrorIssueEvents>, "type" | "createdAt"> &
					Partial<PG.InsertRowOf<typeof ErrorIssueEvents>>,
			) =>
				db.run(
					PG.insertInto(ErrorIssueEvents)
						.values({
							id,
							orgId,
							issueId,
							actorId: context.actorId,
							fromState: null,
							toState: null,
							payloadJson: {},
							...values,
						})
						.onConflictDoNothing(),
				)
			const stateChange = (id: ErrorIssueEventId, from: WorkflowState, createdAt: number) =>
				event(id, {
					type: "state_change",
					fromState: from,
					toState: state,
					payloadJson: { note: `As in ${context.toolName}` },
					createdAt,
				})

			if (existing === null) {
				yield* db.run(
					PG.insertInto(ErrorIssues).values({
						id: issueId,
						orgId,
						kind: "error",
						sourceRefJson: { imports: [ref] },
						fingerprintHash: hash,
						fingerprintVersion: FINGERPRINT_VERSION,
						serviceName: record.service,
						exceptionType: type,
						exceptionMessage: message,
						errorLabel: toPgText(record.title),
						topFrame: "",
						...stateColumns(state, record, now),
						priority: 3,
						severity: null,
						severitySource: null,
						assignedActorId: assignee,
						leaseHolderActorId: null,
						leaseExpiresAt: null,
						claimedAt: null,
						notes: null,
						firstSeenAt,
						lastSeenAt,
						occurrenceCount: clampCount(record.count),
						resolvedByActorId: null,
						archivedAt: null,
						// Issues made today count against the tick's daily budget for new ones.
						createdAt: firstSeenAt,
						updatedAt: now,
					}),
				)
				yield* event(eventIdOf(issueId, "created"), { type: "created", createdAt: firstSeenAt })
				if (state !== "triage") {
					yield* stateChange(
						eventIdOf(issueId, "state"),
						"triage",
						millisOf(record.resolved_at ?? record.last_seen),
					)
				}
			} else {
				const imports = importsOf(existing)
				const isOwn = (other: ImportRef) => other.tool === ref.tool && other.sourceId === ref.sourceId
				const before = Option.getOrNull(Arr.findFirst(imports, isOwn))
				const isUntouched = Arr.some(imports, (other) => other.state === existing.workflowState)
				const isOpenElsewhere = Arr.some(
					imports,
					(other) => !isOwn(other) && other.state === "triage",
				)
				const takesState = (() => {
					if (state === existing.workflowState) return false
					// Several issues of the old tool are one in Maple: it is open while one of them is.
					if (state !== "triage" && isOpenElsewhere) return false
					// Sent again: what changed in the old tool counts while nobody changed it in Maple.
					if (imports.length > 0 && state === "triage")
						return isUntouched && before?.state !== state
					if (before !== null)
						return existing.workflowState === before.state && state !== before.state
					if (imports.length > 0) return false
					// It happens in Maple, so it is not resolved, whatever the old tool says.
					return existing.workflowState === "triage" && state === "wontfix"
				})()
				yield* db.run(
					PG.update(ErrorIssues)
						.set({
							sourceRefJson: {
								imports: [...Arr.filter(imports, (other) => !isOwn(other)), ref],
							},
							firstSeenAt: Num.min(existing.firstSeenAt, firstSeenAt),
							lastSeenAt: Num.max(existing.lastSeenAt, lastSeenAt),
							occurrenceCount: clampCount(
								Num.sum(
									existing.occurrenceCount,
									Num.subtract(record.count, before?.count ?? 0),
								),
							),
							assignedActorId: existing.assignedActorId ?? assignee,
							updatedAt: now,
							...(takesState ? stateColumns(state, record, now) : undefined),
						})
						.where(($) => [$.orgId.eq(orgId), $.id.eq(issueId)]),
				)
				if (takesState) {
					yield* stateChange(ErrorIssueEventId.make(randomUUID()), existing.workflowState, now)
				}
				if (joined !== null) {
					yield* db.run(
						PG.insertInto(ErrorIssueFingerprints)
							.values({
								orgId,
								fingerprintHash: hash,
								issueId,
								source: "group",
								originIssueId: null,
								createdAt: now,
							})
							.onConflictDoNothing(),
					)
				}
			}

			yield* db.run(
				PG.insertInto(ErrorGroupingKeys)
					.values({
						orgId,
						fingerprintHash: hash,
						groupingKey,
						keyVersion: GROUPING_KEY_VERSION,
						configDigest,
						rule: parts.rule,
						pinned: false,
						createdAt: now,
						updatedAt: now,
					})
					.onConflictDoUpdate({
						target: ["orgId", "fingerprintHash"],
						set: PG.excluded(["groupingKey", "keyVersion", "configDigest", "rule", "updatedAt"]),
					}),
			)
			const comment = (id: ErrorIssueEventId, body: string, createdAt: number) =>
				event(id, {
					type: "comment",
					payloadJson: { body: toLongText(body), visibility: "internal" },
					createdAt,
				})
			// The way back, and the stack: Maple has no occurrence of the old errors to show one from.
			yield* comment(
				eventIdOf(issueId, hash, "source"),
				Arr.join(
					[
						`Imported from ${context.toolName}${url === null ? "" : `: ${url}`}`,
						`Its occurrences up to now stay in ${context.toolName}. New ones show up here.`,
						...Arr.fromNullishOr(record.exception.stack),
					],
					"\n\n",
				),
				now,
			)
			yield* Effect.forEach(
				record.comments ?? [],
				({ time, author, body }) =>
					comment(
						eventIdOf(issueId, hash, time, author ?? "", body),
						author === undefined ? body : `${author}: ${body}`,
						millisOf(time),
					),
				{ discard: true },
			)
			yield* saveIssueItem(
				db,
				{
					orgId,
					migrationId,
					tool,
					sourceId: toPgText(record.source_id),
					sourceUrl: url,
					name: toPgText(record.title),
					mapleId: issueId,
				},
				now,
			)
			return joined !== null ? "joined" : existing === null ? "created" : "updated"
		})

		return {
			importIssues: Effect.fn("MigrationIssueWriter.importIssues")(
				function* (orgId, migration, issues) {
					yield* Effect.annotateCurrentSpan({
						"maple.org_id": orgId,
						"maple.migration.id": migration.id,
						"maple.migration.tool": migration.tool,
						"maple.migration.issues": issues.length,
					})
					const now = yield* Clock.currentTimeMillis
					const assignees = yield* assigneesOf(orgId, issues).pipe(Effect.mapError(failed))
					const actor = yield* actors
						.ensureAgentActor(orgId, AGENT_NAME)
						.pipe(Effect.mapError(failed))
					const shared = yield* dbExecute((db) =>
						Effect.gen(function* () {
							const grouping = yield* loadOrgGrouping(db, orgId)
							const configDigest = yield* configDigestOf(db, orgId, grouping)
							const tools = yield* db.run(
								PG.from(MigrationTools)
									.select("name")
									.where(($) => [
										$.orgId.eq(orgId),
										$.migrationId.eq(migration.id),
										$.tool.eq(migration.tool),
									]),
							)
							return { grouping, configDigest, toolName: tools[0]?.name ?? migration.tool }
						}),
					)
					// One transaction each: short locks beside the error tick, and a retry repeats nothing.
					const outcomes = yield* Effect.forEach(issues, (record) =>
						dbExecute((db) =>
							db.transaction(
								saveIssue(
									db,
									{
										...shared,
										orgId,
										migrationId: migration.id,
										tool: migration.tool,
										assignees,
										actorId: actor.id,
										now,
									},
									record,
								),
							),
						),
					)
					const countOf = (outcome: string) =>
						Arr.filter(outcomes, (other) => other === outcome).length
					yield* Effect.annotateCurrentSpan({
						"maple.migration.issues_created": countOf("created"),
						"maple.migration.issues_updated": countOf("updated"),
						"maple.migration.issues_joined": countOf("joined"),
					})
				},
			),
		}
	}),
)
