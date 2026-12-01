import { Schema } from "effect"
import { describeError, StoreSyscallError } from "../store-errors"
import { UnsignedDecimal } from "./journal-codecs"

/** A journaled step state or progress this build cannot resume, or a count query with no row. */
export class LocalMigrationStepError extends Schema.TaggedError<LocalMigrationStepError>()(
	"@maple/cli/LocalMigrationStepError",
	{ message: Schema.String, moduleId: Schema.String },
) {}

/** A row count the target does not reproduce; `table` names the table or the count key. */
export class RowCountMismatch extends Schema.TaggedError<RowCountMismatch>()("@maple/cli/RowCountMismatch", {
	message: Schema.String,
	moduleId: Schema.String,
	table: Schema.String,
	expected: UnsignedDecimal,
	actual: UnsignedDecimal,
}) {}

/** The coordinator or a module refused to continue; the message is what the user sees. */
export class LocalStoreMigrationFailedError extends Schema.TaggedError<LocalStoreMigrationFailedError>()(
	"@maple/cli/LocalStoreMigrationFailedError",
	{ message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

export type MigrationResolutionErrorKind =
	| "unknown-schema"
	| "unknown-future-schema"
	| "unsupported-downgrade"
	| "missing-path"
	| "chdb-mismatch"

/** No registered migration path: a refusal with a remedy, not a Maple failure. */
export class MigrationResolutionError extends Schema.TaggedError<MigrationResolutionError>()(
	"@maple/cli/MigrationResolutionError",
	{
		kind: Schema.Literals([
			"unknown-schema",
			"unknown-future-schema",
			"unsupported-downgrade",
			"missing-path",
			"chdb-mismatch",
		]),
		message: Schema.String,
	},
) {}

/** Every failure a migration lifecycle can surface. */
export type MigrationError =
	| LocalMigrationStepError
	| RowCountMismatch
	| LocalStoreMigrationFailedError
	| MigrationResolutionError
	| StoreSyscallError

export const migrationFailed = (message: string): LocalStoreMigrationFailedError =>
	new LocalStoreMigrationFailedError({ message })

const isMigrationError = Schema.is(
	Schema.Union([
		LocalMigrationStepError,
		RowCountMismatch,
		LocalStoreMigrationFailedError,
		MigrationResolutionError,
		StoreSyscallError,
	]),
)

/** Keeps a typed migration failure thrown by synchronous code as itself; anything else keeps its message. */
export const asMigrationError = (error: unknown): MigrationError =>
	isMigrationError(error)
		? error
		: new LocalStoreMigrationFailedError({ message: describeError(error), cause: error })
