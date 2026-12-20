import { Schema } from "effect"

export class RailwayApiError extends Schema.TaggedError<RailwayApiError>()(
	"@maple/backend/integrations/RailwayApiError",
	{
		message: Schema.String,
		/** `invalid_response` is an answer we could not decode, so possibly our bug. */
		kind: Schema.Literals(["unauthorized", "rate_limited", "upstream", "invalid_response"]),
		retryAfterSeconds: Schema.optionalKey(Schema.Number),
	},
) {}
