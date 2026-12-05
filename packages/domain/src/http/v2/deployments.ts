import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Schema } from "effect"
import { DeploymentId } from "@maple/primitives"
import { DeploymentDiff, DeploymentOutcome, DeploymentSnapshot } from "../../deployments"
import { DeploymentInvalidError, DeploymentNotFoundError, DeploymentStorageError } from "../deployments"
import { EndpointAccess, requires } from "../endpoint-access"
import { AuthorizationV2 } from "./auth"
import { ListOf, ListQuery, Timestamp } from "./envelopes"
import { V2InsufficientPermissions, V2ParameterInvalid } from "./errors"
import { publicErrors } from "./public-error"
import { PublicId, PublicIdPrefixes } from "./public-id"

/** `depl_…` public ID ⇄ internal `DeploymentId` (raw UUID). */
export const DeploymentPublicId = PublicId(PublicIdPrefixes.deployment, DeploymentId)

const Label = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))

export const V2DeploymentRecordRequest = Schema.Struct({
	stack: Label.annotate({
		description:
			"The infrastructure stack (Alchemy's stack name), or a name for the release when there is no stack.",
		examples: ["my-app"],
	}),
	stage: Label.annotate({ description: "The stack's stage, e.g. `prd`.", examples: ["prd"] }),
	environment: Schema.optionalKey(
		Label.annotate({
			description: "`deployment.environment.name` the deploy targets.",
			examples: ["production"],
		}),
	),
	release: Schema.optionalKey(
		Label.annotate({
			description: "The commit the deploy shipped (`vcs.ref.head.revision`).",
			examples: ["3f2c1a9"],
		}),
	),
	services: Schema.optionalKey(
		Schema.Array(Label).check(Schema.isMaxLength(200)).annotate({
			description: "Services this deploy shipped, as `service.name`. Required without a snapshot.",
		}),
	),
	outcome: Schema.optionalKey(DeploymentOutcome),
	ci_url: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
	actor: Schema.optionalKey(Label),
	idempotency_key: Schema.optionalKey(
		Label.annotate({
			description:
				"A retry key, such as the CI run id and attempt. A repeat with the same key returns the first record.",
		}),
	),
	snapshot: Schema.optionalKey(DeploymentSnapshot),
}).annotate({
	identifier: "DeploymentRecordRequest",
	title: "Record a deployment",
	description:
		"One deploy of one stack and stage, with the sanitized resource graph it left behind when there is one.",
})
export type V2DeploymentRecordRequest = typeof V2DeploymentRecordRequest.Type

const deploymentFields = {
	object: Schema.Literal("deployment"),
	id: DeploymentPublicId,
	stack: Schema.String,
	stage: Schema.String,
	environment: Schema.NullOr(Schema.String),
	release: Schema.NullOr(Schema.String),
	services: Schema.Array(Schema.String),
	outcome: DeploymentOutcome,
	ci_url: Schema.NullOr(Schema.String),
	actor: Schema.NullOr(Schema.String),
	resource_count: Schema.Number,
	edge_count: Schema.Number,
	created_at: Timestamp,
}

export const V2Deployment = Schema.Struct(deploymentFields).annotate({
	identifier: "Deployment",
	title: "Deployment",
	description: "A recorded deploy: when, what release, by whom, and how many resources it left behind.",
})
export type V2Deployment = typeof V2Deployment.Type

export const V2DeploymentDetail = Schema.Struct({
	...deploymentFields,
	snapshot: Schema.NullOr(DeploymentSnapshot),
	previous_id: Schema.NullOr(DeploymentPublicId).annotate({
		description:
			"The record before this one for the same stack and stage, which `diff` compares against.",
	}),
	diff: Schema.NullOr(DeploymentDiff).annotate({
		description: "What changed against the previous record, computed when read. Null without a snapshot.",
	}),
}).annotate({
	identifier: "DeploymentDetail",
	title: "Deployment detail",
	description: "A deployment with its resource graph and what changed against the deploy before it.",
})
export type V2DeploymentDetail = typeof V2DeploymentDetail.Type

export const V2DeploymentListQuery = Schema.Struct({
	...ListQuery.fields,
	stack: Schema.optional(Label),
	stage: Schema.optional(Label),
}).annotate({ identifier: "DeploymentListQuery", title: "Deployment list query" })
export type V2DeploymentListQuery = typeof V2DeploymentListQuery.Type

const DeploymentList = ListOf(V2Deployment).annotate({
	identifier: "DeploymentList",
	title: "Deployment list",
	description: "A cursor-paginated page of deployments, newest first.",
})

const [deploymentInvalid, deploymentNotFound, deploymentStorage] = publicErrors(
	DeploymentInvalidError,
	DeploymentNotFoundError,
	DeploymentStorageError,
)

// Every endpoint needs `deployments:record`: a snapshot is an inventory of the org's infrastructure
// (account ids, resource names), more than an analyst's telemetry read should reach.
export class V2DeploymentsApiGroup extends HttpApiGroup.make("deployments")
	.add(
		HttpApiEndpoint.post("record", "/", {
			payload: V2DeploymentRecordRequest,
			success: V2Deployment,
			error: [V2InsufficientPermissions.schema, deploymentInvalid, deploymentStorage],
		})
			.annotate(EndpointAccess, requires("deployments:record"))
			.annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
			.annotateMerge(
				OpenApi.annotations({
					identifier: "recordDeployment",
					summary: "Record a deployment",
					description:
						"Records one deploy, from CI after it runs (`maple deployments record`). With a snapshot, the sanitized resource graph is stored; without one, `services` names what shipped. A repeat with the same `idempotency_key` returns the first record. Requires the `deployments:record` permission and the `deployments:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("list", "/", {
			query: V2DeploymentListQuery,
			success: DeploymentList,
			error: [V2InsufficientPermissions.schema, V2ParameterInvalid.schema, deploymentStorage],
		})
			.annotate(EndpointAccess, requires("deployments:record"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "listDeployments",
					summary: "List deployments",
					description:
						"Your organization's deployments, newest first, optionally for one stack and stage.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("get", "/:id", {
			params: { id: DeploymentPublicId },
			success: V2DeploymentDetail,
			error: [V2InsufficientPermissions.schema, deploymentNotFound, deploymentStorage],
		})
			.annotate(EndpointAccess, requires("deployments:record"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "getDeployment",
					summary: "Get a deployment",
					description:
						"A deployment with its resource graph and the diff against the deploy before it.",
				}),
			),
	)
	.prefix("/v2/deployments")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "Deployments",
			description:
				"Deploys recorded from CI: release, outcome and the infrastructure graph each left behind (from Alchemy state, sanitized before upload).",
		}),
	) {}
