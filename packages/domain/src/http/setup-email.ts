import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Schema } from "effect"
import { SessionAuthorization } from "./current-tenant"
import { EndpointAccess, requires } from "./endpoint-access"

export class SendSetupEmailResponse extends Schema.Class<SendSetupEmailResponse>("SendSetupEmailResponse")({
	/** False when the same email went out minutes ago, so this request sent nothing. */
	isNew: Schema.Boolean,
}) {}

export class SetupEmailAddressMissingError extends Schema.TaggedError<SetupEmailAddressMissingError>()(
	"@maple/http/errors/SetupEmailAddressMissingError",
	{ message: Schema.String },
	{ httpApiStatus: 422 },
) {}

export class SetupEmailUnavailableError extends Schema.TaggedError<SetupEmailUnavailableError>()(
	"@maple/http/errors/SetupEmailUnavailableError",
	{ message: Schema.String },
	{ httpApiStatus: 503 },
) {}

/** Onboarding's "Email me the setup": the setup link and the agent prompt, to the caller's own inbox. */
export class SetupEmailApiGroup extends HttpApiGroup.make("setupEmail")
	.add(
		HttpApiEndpoint.post("send", "/setup-email", {
			success: SendSetupEmailResponse,
			error: [SetupEmailAddressMissingError, SetupEmailUnavailableError],
		}),
	)
	.prefix("/internal/onboarding")
	.middleware(SessionAuthorization)
	// The prompt carries the public ingest key.
	.annotate(EndpointAccess, requires("ingest_keys:view_public")) {}
