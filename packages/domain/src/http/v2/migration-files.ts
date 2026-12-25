import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { Number as Num, Schema } from "effect"
import {
	MigrationConflictError,
	MigrationFileSignal,
	MigrationFileState,
	MigrationImportBusyError,
	MigrationInvalidError,
	MigrationNotFoundError,
	MigrationToolSlug,
	MigrationUnavailableError,
	MigrationsDisabledError,
} from "../../migration/model"
import { MIGRATION_FILE_LIMITS } from "../../migration/spec"
import { EndpointAccess, requires } from "../endpoint-access"
import { AuthorizationV2 } from "./auth"
import { V2InsufficientPermissions, V2ParameterInvalid } from "./errors"
import { MigrationPublicId, V2MigrationDay } from "./migrations"
import { publicErrors } from "./public-error"

const UtcDay = Schema.String.check(
	Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u, { expected: "a UTC day, like 2026-12-01" }),
).annotate({ description: "UTC day.", examples: ["2026-12-01"] })

/** Days one report may close. */
export const MIGRATION_DAYS_PER_REPORT = 400

export const V2MigrationFileQuery = Schema.Struct({
	tool: MigrationToolSlug,
	signal: MigrationFileSignal,
	day: UtcDay.annotate({
		description: "The UTC day every record is in. Issues use the day of the upload.",
	}),
	part: Schema.NumberFromString.check(
		Schema.isInt(),
		Schema.isBetween({ minimum: 0, maximum: Num.decrement(MIGRATION_FILE_LIMITS.partsPerDay) }),
	).annotate({ description: "Which file of the day this is, counted from 0." }),
	check_only: Schema.optional(Schema.Literals(["true", "false"])).annotate({
		description: "`true` checks the file and stores nothing.",
	}),
}).annotate({
	identifier: "MigrationFileQuery",
	title: "Migration file parameters",
	description: "Which part of which day the file is.",
})
export type V2MigrationFileQuery = typeof V2MigrationFileQuery.Type

export const V2MigrationFileProblem = Schema.Struct({
	line: Schema.Number.annotate({ description: "The line in the uncompressed file, counted from 1." }),
	field: Schema.NullOr(Schema.String).annotate({
		description: "The field that is wrong, or `null` when it is the whole line.",
	}),
	problem: Schema.String,
}).annotate({
	identifier: "MigrationFileProblem",
	title: "Migration file problem",
	description: "One thing to fix in a file.",
})
export type V2MigrationFileProblem = typeof V2MigrationFileProblem.Type

export const V2MigrationFile = Schema.Struct({
	object: Schema.Literal("migration_file"),
	tool: Schema.String,
	signal: MigrationFileSignal,
	day: Schema.String.annotate({ description: "UTC day.", examples: ["2026-12-01"] }),
	part: Schema.Number,
	accepted: Schema.Boolean.annotate({
		description: "Whether every line is right. One wrong line refuses the whole file.",
	}),
	state: Schema.NullOr(MigrationFileState).annotate({
		description:
			"Where the stored file is, or `null` when nothing was stored. A file being imported or imported already is not replaced.",
	}),
	records: Schema.Number,
	bytes: Schema.Number.annotate({ description: "Uncompressed size." }),
	error_count: Schema.Number.annotate({
		description: "Wrong lines. Maple stops reading after 200, so 200 means at least 200.",
	}),
	errors: Schema.Array(V2MigrationFileProblem).annotate({ description: "The first 20." }),
}).annotate({
	identifier: "MigrationFile",
	title: "Migration file",
	description: "What became of an uploaded file.",
})
export type V2MigrationFile = typeof V2MigrationFile.Type

export const V2MigrationDaysParams = Schema.Struct({
	tool: MigrationToolSlug,
	days: Schema.Array(
		Schema.Struct({
			signal: MigrationFileSignal,
			day: UtcDay,
			parts: Schema.Int.check(
				Schema.isBetween({ minimum: 0, maximum: MIGRATION_FILE_LIMITS.partsPerDay }),
			).annotate({ description: "How many files the day was sent as. 0 for a day without data." }),
			source_records: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
				description: "How many records the old tool counts for the day, or `null` when it can't say.",
			}),
		}),
	).check(Schema.isMinLength(1), Schema.isMaxLength(MIGRATION_DAYS_PER_REPORT)),
}).annotate({
	identifier: "MigrationDaysParams",
	title: "Migration days",
	description: "Days that are sent completely.",
})
export type V2MigrationDaysParams = typeof V2MigrationDaysParams.Type

const idParams = { id: MigrationPublicId }
const errors = [
	V2InsufficientPermissions.schema,
	V2ParameterInvalid.schema,
	...publicErrors(
		MigrationsDisabledError,
		MigrationNotFoundError,
		MigrationInvalidError,
		MigrationConflictError,
		MigrationUnavailableError,
	),
] as const

export class V2MigrationFilesApiGroup extends HttpApiGroup.make("migrationFiles")
	.add(
		HttpApiEndpoint.post("upload", "/:id/files", {
			params: idParams,
			query: V2MigrationFileQuery,
			payload: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array({ contentType: "application/gzip" })),
			success: V2MigrationFile,
			error: [...errors, ...publicErrors(MigrationImportBusyError)],
		})
			.annotate(EndpointAccess, requires("integrations:manage"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "uploadMigrationFile",
					summary: "Upload a file of history or issues",
					description:
						"Checks one gzipped JSON lines file line by line and stores it for the import. At most 8 MiB compressed, 64 MiB uncompressed and 50,000 records. The answer is a 200 whenever the file could be read: `accepted` is false and `errors` names the first lines to fix when any line is wrong, and nothing is stored then. Sending a part again replaces it until it is imported. A day is at most 366 days old. A migration holds at most 20,000 issues. While 50 GB wait for their import the answer is a 429 with `Retry-After`: send the file again then. Requires the `migrations:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("completeDays", "/:id/days", {
			params: idParams,
			payload: V2MigrationDaysParams,
			success: Schema.Struct({ object: Schema.Literal("list"), data: Schema.Array(V2MigrationDay) }),
			error: errors,
		})
			.annotate(EndpointAccess, requires("integrations:manage"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "completeMigrationDays",
					summary: "Report days as sent completely",
					description:
						"Maple imports a day once it is reported here. A file beyond the number of parts that is not imported yet is dropped. A missing part is a 409 that names it. Requires the `migrations:write` scope.",
				}),
			),
	)
	.prefix("/v2/migrations")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "Migration files",
			description: "History and issues of another tool, sent by the coding agent for Maple to import.",
		}),
	) {}
