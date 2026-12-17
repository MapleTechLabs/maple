import { Schema } from "effect"

export class UpdateError extends Schema.TaggedError<UpdateError>()("@maple/effect-db/UpdateError", {
	message: Schema.String,
	key: Schema.optional(Schema.Unknown),
	cause: Schema.optional(Schema.Unknown),
}) {}

export class DeleteError extends Schema.TaggedError<DeleteError>()("@maple/effect-db/DeleteError", {
	message: Schema.String,
	key: Schema.optional(Schema.Unknown),
	cause: Schema.optional(Schema.Unknown),
}) {}

export class MissingTxIdError extends Schema.TaggedError<MissingTxIdError>()(
	"@maple/effect-db/MissingTxIdError",
	{
		message: Schema.String,
		operation: Schema.Literals(["update", "delete"]),
	},
) {}
