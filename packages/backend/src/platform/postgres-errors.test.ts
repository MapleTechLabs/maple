import { assert, describe, it } from "@effect/vitest"
import * as Orm from "@maple-dev/effect-orm/database"
import { DeadlockError, SqlError } from "effect/sql/SqlError"
import { DatabaseError, toDatabaseError } from "./DatabaseLive"
import { isPostgresConnectionError, isRetryablePostgresContention } from "./postgres-errors"

/** A pg error the way node-postgres raises it: the class hangs off `code`. */
const pgError = (code: string, message: string): Error => Object.assign(new Error(message), { code })

/** A statement failure the way effect-orm raises it: the driver's `SqlError` is its cause. */
const queryFailure = (query: string, reason: SqlError["reason"]): Orm.DatabaseError => {
	const cause = new SqlError({ reason })
	return new Orm.DatabaseError({ message: cause.message, sql: query, reason: reason._tag, cause })
}

describe("postgresErrorType", () => {
	it("treats the driver's deadlock classification as retryable contention", () => {
		const deadlock = toDatabaseError(
			queryFailure(
				'update "alert_rule_claims" …',
				new DeadlockError({ cause: pgError("40P01", "deadlock detected") }),
			),
		)
		assert.isTrue(isRetryablePostgresContention(deadlock))
		// Contention is a statement failure, not a connection one — a retry there
		// must not be counted against the dial budget.
		assert.isFalse(isPostgresConnectionError(deadlock))
	})

	it("matches contention SQLSTATEs in either the error or the cause message", () => {
		assert.isTrue(
			isRetryablePostgresContention(
				new DatabaseError({ message: "SQLSTATE 40001: could not serialize access", cause: null }),
			),
		)
		assert.isTrue(
			isRetryablePostgresContention(
				new DatabaseError({ message: "wrapper", cause: "SQLSTATE 40P01: deadlock" }),
			),
		)
	})
})
