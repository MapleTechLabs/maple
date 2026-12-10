import { describe, expect, it } from "@effect/vitest"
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

describe("actorDisplayName", () => {
	it("prefers the label frozen at write time over the current directory", () => {
		const row: Row = { actorLabel: "Deploy bot", userId: USER, actorType: "api_key" }
		expect(actorDisplayName(row, directory(ada))).toBe("Deploy bot")
	})

	it("names a dashboard actor from the directory", () => {
		const row: Row = { actorLabel: null, userId: USER, actorType: "user" }
		expect(actorDisplayName(row, directory(ada))).toBe("Ada Lovelace")
	})

	// A member who has since left the org is exactly the actor an audit reader
	// cares about, so an unresolvable id must still render as itself rather than
	// dropping the row or erroring.
	it("leaves a departed member unnamed", () => {
		const row: Row = { actorLabel: null, userId: USER, actorType: "user" }
		expect(actorDisplayName(row, new Map())).toBeNull()
	})

	// An API-key row carries the minting user's id. Naming it from the directory
	// would print a person's name on an action a key took.
	it("does not lend a minting user's name to their API key", () => {
		const row: Row = { actorLabel: null, userId: USER, actorType: "api_key" }
		expect(actorDisplayName(row, directory(ada))).toBeNull()
	})

	it("has nothing to name for a system entry", () => {
		expect(
			actorDisplayName({ actorLabel: null, userId: null, actorType: "system" }, new Map()),
		).toBeNull()
	})
})

describe("actorAvatarUrl", () => {
	it("shows the directory avatar for a user", () => {
		expect(actorAvatarUrl({ actorType: "user", userId: USER }, directory(ada))).toBe(
			"https://img.test/ada.png",
		)
	})

	// The key acted, not the person who minted it: showing that person's face
	// would misattribute the action to a human who may not have been involved.
	it("gives an API key no face even though the entry carries a user id", () => {
		expect(actorAvatarUrl({ actorType: "api_key", userId: USER }, directory(ada))).toBeNull()
	})

	it("has none for a member the directory does not know", () => {
		expect(actorAvatarUrl({ actorType: "user", userId: USER }, new Map())).toBeNull()
	})

	it("tolerates a member with no avatar", () => {
		const noFace: ActorProfile = { name: "Ada Lovelace", imageUrl: null }
		expect(actorAvatarUrl({ actorType: "user", userId: USER }, directory(noFace))).toBeNull()
	})
})

describe("audit log pagination cursor", () => {
	it.effect("round-trips a keyset cursor on (occurredAtMs, id)", () =>
		Effect.gen(function* () {
			const occurredAtMs = Date.UTC(2026, 7, 29, 9, 12, 0, 412)
			const cursor = encodeAuditLogCursor(occurredAtMs, ENTRY_ID)
			expect(cursor).toMatch(/^alogc_/)
			const decoded = yield* decodeAuditLogCursor(cursor)
			expect(decoded).toEqual({ offset: 0, before: { occurredAtMs, id: ENTRY_ID } })
		}),
	)

	it.effect("accepts bounded legacy offset cursors and rejects deeper offsets", () =>
		Effect.gen(function* () {
			expect(yield* decodeAuditLogCursor(undefined)).toEqual({ offset: 0 })
			expect(yield* decodeAuditLogCursor(encodeOffsetCursor(50))).toEqual({ offset: 50 })
			expect(yield* decodeAuditLogCursor(encodeOffsetCursor(MAX_AUDIT_LOG_OFFSET))).toEqual({
				offset: MAX_AUDIT_LOG_OFFSET,
			})
			const tooDeep = yield* decodeAuditLogCursor(encodeOffsetCursor(MAX_AUDIT_LOG_OFFSET + 1)).pipe(
				Effect.result,
			)
			expect(Result.isFailure(tooDeep)).toBe(true)
		}),
	)

	it.effect("rejects malformed cursors and out-of-range Date timestamps", () =>
		Effect.gen(function* () {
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
})
