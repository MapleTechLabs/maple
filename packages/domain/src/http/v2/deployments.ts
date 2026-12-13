import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Schema } from "effect"
import { DeploymentId } from "@maple/primitives"
import {
	DEPLOYMENT_MAX_SERVICES,
	DeploymentDiff,
	DeploymentOutcome,
	DeploymentSnapshot,
} from "../../deployments"
import {
	DeploymentInvalidError,
	DeploymentNotFoundError,
	DeploymentsDisabledError,
	DeploymentStorageError,
} from "../deployments"
import { EndpointAccess, requires } from "../endpoint-access"
import { AuthorizationV2 } from "./auth"
import { LIST_LIMIT_MAX, ListOf, ListQuery, Timestamp } from "./envelopes"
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
		Schema.Array(Label).check(Schema.isMaxLength(DEPLOYMENT_MAX_SERVICES)).annotate({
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
	started_at: Schema.optionalKey(
		Timestamp.annotate({
			description: "When the deploy started. Markers and before/after reads anchor on it.",
		}),
	),
	finished_at: Schema.optionalKey(
		Timestamp.annotate({ description: "When the deploy finished. Defaults to when the record arrives." }),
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
	has_snapshot: Schema.optionalKey(Schema.Boolean).annotate({
		description:
			"True for a recorded resource graph, including an empty one. False for a release-only record.",
	}),
	resource_count: Schema.Number,
	edge_count: Schema.Number,
	started_at: Schema.NullOr(Timestamp).annotate({
		description: "When the deploy started, when the recorder said.",
	}),
	finished_at: Timestamp.annotate({
		description: "When the deploy finished: the recorder's time, or when the record arrived.",
	}),
	created_at: Timestamp.annotate({ description: "When Maple received the record." }),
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
	environment: Schema.optional(
		Schema.Array(Label)
			.check(Schema.isMaxLength(LIST_LIMIT_MAX))
			.annotate({
				description: `Filter by deployment environment. Repeat to include up to ${LIST_LIMIT_MAX} environments.`,
			}),
	),
	finished_to: Schema.optional(
		Timestamp.annotate({
			description: "Include deployments that finished at or before this UTC timestamp.",
		}),
	),
	latest_snapshots: Schema.optional(
		Schema.Literals(["true", "false"]).annotate({
			description:
				"Return only the latest matching snapshot per stack and stage, ordered by finish time.",
		}),
	),
}).annotate({ identifier: "DeploymentListQuery", title: "Deployment list query" })
export type V2DeploymentListQuery = typeof V2DeploymentListQuery.Type

const DeploymentList = ListOf(V2Deployment).annotate({
	identifier: "DeploymentList",
	title: "Deployment list",
	description: "A cursor-paginated page of deployments, newest first.",
})

const [deploymentInvalid, deploymentNotFound, deploymentStorage, deploymentsDisabled] = publicErrors(
	DeploymentInvalidError,
	DeploymentNotFoundError,
	DeploymentStorageError,
	DeploymentsDisabledError,
)

// Recording needs `deployments:record` and reading `deployments:read`, so a role can hold one
// without the other. An API key's `deployments:write` scope also reads, as every write scope does.
// Every endpoint is refused outside the `deployments` rollout.
export class V2DeploymentsApiGroup extends HttpApiGroup.make("deployments")
	.add(
		HttpApiEndpoint.post("record", "/", {
			payload: V2DeploymentRecordRequest,
			success: V2Deployment,
			error: [
				V2InsufficientPermissions.schema,
				deploymentInvalid,
				deploymentStorage,
				deploymentsDisabled,
			],
		})
			.annotate(EndpointAccess, requires("deployments:record"))
			.annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
			.annotateMerge(
				OpenApi.annotations({
					identifier: "recordDeployment",
					summary: "Record a deployment",
					description:
						"Records one deploy, from CI after it runs. With a snapshot, the sanitized resource graph is stored; without one, `services` names what shipped. A repeat with the same `idempotency_key` returns the first record. Requires the `deployments:record` permission and the `deployments:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("list", "/", {
			query: V2DeploymentListQuery,
			success: DeploymentList,
			error: [
				V2InsufficientPermissions.schema,
				V2ParameterInvalid.schema,
				deploymentStorage,
				deploymentsDisabled,
			],
		})
			.annotate(EndpointAccess, requires("deployments:read"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "listDeployments",
					summary: "List deployments",
					description:
						"Your organization's deployments, newest first, optionally filtered by stack, stage, environment and finish time. Requires the `deployments:read` permission and the `deployments:read` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("get", "/:id", {
			params: { id: DeploymentPublicId },
			success: V2DeploymentDetail,
			error: [
				V2InsufficientPermissions.schema,
				deploymentNotFound,
				deploymentStorage,
				deploymentsDisabled,
			],
		})
			.annotate(EndpointAccess, requires("deployments:read"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "getDeployment",
					summary: "Get a deployment",
					description:
						"A deployment with its resource graph and the diff against the deploy before it. Requires the `deployments:read` permission.",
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
