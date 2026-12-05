import { Schema } from "effect"
import { DeploymentId } from "@maple/primitives"
import { HttpTaggedError } from "./error-policy"

/** The record does not identify a deploy (no snapshot and no service), or its snapshot is not valid. */
export class DeploymentInvalidError extends HttpTaggedError<DeploymentInvalidError>()(
	"@maple/http/deployments/DeploymentInvalidError",
	{
		message: Schema.String,
		param: Schema.optionalKey(Schema.String),
	},
	{
		status: 400,
		code: "deployment_invalid",
		title: "Invalid deployment",
		param: (error) => error.param,
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

export class DeploymentNotFoundError extends HttpTaggedError<DeploymentNotFoundError>()(
	"@maple/http/deployments/DeploymentNotFoundError",
	{
		message: Schema.String,
		deploymentId: DeploymentId,
	},
	{
		status: 404,
		code: "deployment_not_found",
		title: "Deployment not found",
		message: "No such deployment.",
		param: "id",
		retry: "never",
		recovery: "none",
		exposure: "redacted",
	},
) {}

/** Postgres failed; `cause` stays server-side. */
export class DeploymentStorageError extends HttpTaggedError<DeploymentStorageError>()(
	"@maple/http/deployments/DeploymentStorageError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.String),
	},
	{
		status: 503,
		code: "deployments_unavailable",
		title: "Deployments are temporarily unavailable",
		message: "Deployments are temporarily unavailable. Retry in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}
