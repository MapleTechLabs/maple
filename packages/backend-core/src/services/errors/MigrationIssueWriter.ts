import type { MigrationIssueRecord } from "@maple/domain/migration/spec"
import type { MigrationId, OrgId } from "@maple/primitives"
import { Context, Effect, Schema } from "effect"

export class MigrationIssueError extends Schema.TaggedError<MigrationIssueError>()(
	"@maple/backend/errors/MigrationIssueError",
	{ message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export interface MigrationIssueWriterApi {
	/**
	 * Makes these issues of the old tool issues of Maple, or updates the ones imported before.
	 * Nobody is notified. Doing it again changes nothing.
	 */
	readonly importIssues: (
		orgId: OrgId,
		migration: { readonly id: MigrationId; readonly tool: string },
		issues: ReadonlyArray<MigrationIssueRecord>,
	) => Effect.Effect<void, MigrationIssueError>
}

/** Implemented by backend-errors, which owns the issue tables. */
export class MigrationIssueWriter extends Context.Service<MigrationIssueWriter, MigrationIssueWriterApi>()(
	"@maple/backend/errors/MigrationIssueWriter",
) {}
