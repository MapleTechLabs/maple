import { Schema } from "effect"

export class OnboardingPersistenceError extends Schema.TaggedError<OnboardingPersistenceError>()(
	"@maple/http/errors/OnboardingPersistenceError",
	{
		message: Schema.String,
	},
	{ httpApiStatus: 503 },
) {}
