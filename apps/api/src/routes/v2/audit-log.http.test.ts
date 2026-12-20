import { expect, it } from "@effect/vitest"
import { Effect, Result, Schema } from "effect"
import { Base64Url } from "effect/encoding"
import { AuditLogEntryId, UserId } from "@maple/primitives"
import { encodeOffsetCursor } from "@maple/domain/http/v2"
import type { AuditLogEntry } from "@maple/backend/services/audit/audit-event"
import {
	actorAvatarUrl,
	actorDisplayName,
	decodeAuditLogCursor,
	encodeAuditLogCursor,
	MAX_AUDIT_LOG_OFFSET,
	type ActorProfile,
} from "./audit-log.http"

const USER = Schema.decodeSync(UserId)("user_audit_route_test")
const ENTRY_ID = Schema.decodeSync(AuditLogEntryId)("9d2c1e3a-6a1b-4f0e-9c1d-2b3a4c5d6e7f")

const directory = (profile: ActorProfile) => new Map([[USER, profile]])
const ada: ActorProfile = { name: "Ada Lovelace", imageUrl: "https://img.test/ada.png" }

type Row = Pick<AuditLogEntry, "actorLabel" | "userId" | "actorType">

it("actorDisplayName", () => {
	{
		// prefers the label frozen at write time over the current directory
		const row: Row = { actorLabel: "Deploy bot", userId: USER, actorType: "api_key" }
		expect.soft(actorDisplayName(row, directory(ada))).toBe("Deploy bot")
	}
	{
		// names a dashboard actor from the directory
		const row: Row = { actorLabel: null, userId: USER, actorType: "user" }
		expect.soft(actorDisplayName(row, directory(ada))).toBe("Ada Lovelace")
	}

	// A member who has since left the org is exactly the actor an audit reader
	// cares about, so an unresolvable id must still render as itself rather than
	// dropping the row or erroring.
	{
		// leaves a departed member unnamed
		const row: Row = { actorLabel: null, userId: USER, actorType: "user" }
		expect.soft(actorDisplayName(row, new Map())).toBeNull()
	}

	// An API-key row carries the minting user's id. Naming it from the directory
	// would print a person's name on an action a key took.
	{
		// does not lend a minting user's name to their API key
		const row: Row = { actorLabel: null, userId: USER, actorType: "api_key" }
		expect.soft(actorDisplayName(row, directory(ada))).toBeNull()
	}

	// has nothing to name for a system entry
	expect
		.soft(actorDisplayName({ actorLabel: null, userId: null, actorType: "system" }, new Map()))
		.toBeNull()
})

it("actorAvatarUrl", () => {
	// shows the directory avatar for a user
	expect
		.soft(actorAvatarUrl({ actorType: "user", userId: USER }, directory(ada)))
		.toBe("https://img.test/ada.png")

	// The key acted, not the person who minted it: showing that person's face
	// would misattribute the action to a human who may not have been involved.
	// gives an API key no face even though the entry carries a user id
	expect.soft(actorAvatarUrl({ actorType: "api_key", userId: USER }, directory(ada))).toBeNull()

	// has none for a member the directory does not know
	expect.soft(actorAvatarUrl({ actorType: "user", userId: USER }, new Map())).toBeNull()

	// tolerates a member with no avatar
	const noFace: ActorProfile = { name: "Ada Lovelace", imageUrl: null }
	expect.soft(actorAvatarUrl({ actorType: "user", userId: USER }, directory(noFace))).toBeNull()
})

it.effect("audit log pagination cursor", () =>
	Effect.gen(function* () {
		// round-trips a keyset cursor on (occurredAtMs, id)
		const occurredAtMs = Date.UTC(2026, 7, 29, 9, 12, 0, 412)
		const cursor = encodeAuditLogCursor(occurredAtMs, ENTRY_ID)
		expect(cursor).toMatch(/^alogc_/)
		const decoded = yield* decodeAuditLogCursor(cursor)
		expect(decoded).toEqual({ offset: 0, before: { occurredAtMs, id: ENTRY_ID } })

		// accepts bounded legacy offset cursors and rejects deeper offsets
		expect(yield* decodeAuditLogCursor(undefined)).toEqual({ offset: 0 })
		expect(yield* decodeAuditLogCursor(encodeOffsetCursor(50))).toEqual({ offset: 50 })
		expect(yield* decodeAuditLogCursor(encodeOffsetCursor(MAX_AUDIT_LOG_OFFSET))).toEqual({
			offset: MAX_AUDIT_LOG_OFFSET,
		})
		const tooDeep = yield* decodeAuditLogCursor(encodeOffsetCursor(MAX_AUDIT_LOG_OFFSET + 1)).pipe(
			Effect.result,
		)
		expect(Result.isFailure(tooDeep)).toBe(true)

		// rejects malformed cursors and out-of-range Date timestamps
		const badKeyset = yield* decodeAuditLogCursor("alogc_not-valid-json").pipe(Effect.result)
		const badPrefix = yield* decodeAuditLogCursor("bogus_cursor").pipe(Effect.result)
		const overflowTs = `alogc_${Base64Url.encode(`[8640000000000001,"${ENTRY_ID}"]`)}`
		const negativeTs = `alogc_${Base64Url.encode(`[-1,"${ENTRY_ID}"]`)}`
		const tooLarge = yield* decodeAuditLogCursor(overflowTs).pipe(Effect.result)
		const tooSmall = yield* decodeAuditLogCursor(negativeTs).pipe(Effect.result)
		expect(Result.isFailure(badKeyset)).toBe(true)
		expect(Result.isFailure(badPrefix)).toBe(true)
		expect(Result.isFailure(tooLarge)).toBe(true)
		expect(Result.isFailure(tooSmall)).toBe(true)
	}),
)
