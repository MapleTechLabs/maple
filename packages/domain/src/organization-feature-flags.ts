import { Effect, Option, Schema, SchemaGetter } from "effect"

/**
 * Clerk public metadata is untrusted JSON. A rollout flag is enabled only by
 * the literal boolean `true`; missing and malformed values remain disabled.
 */
const StrictFeatureFlag = Schema.Unknown.pipe(
	Schema.decodeTo(Schema.Boolean, {
		decode: SchemaGetter.transform((value: unknown) => value === true),
		encode: SchemaGetter.passthrough<boolean>(),
	}),
)
const DisabledByDefaultFeatureFlag = StrictFeatureFlag.pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(false)),
)

/**
 * The single contract for organization-scoped rollout flags stored in Clerk, read by the web app
 * to decide what to show and by the backend to decide what to run.
 * Decoded consumers use product-facing camelCase names; encoded keys match
 * Clerk's public metadata exactly.
 */
export const OrganizationFeatureFlags = Schema.Struct({
	aiAutoTriage: DisabledByDefaultFeatureFlag,
	/**
	 * Gates multi-step alert flows: creating them, the Flows pages, and the engine. Withdrawn, the
	 * tick skips the org's flows (its rules alert on their own) and the runner stops its runs.
	 */
	alertFlows: DisabledByDefaultFeatureFlag,
	/**
	 * Gates external data sources: the Settings tab, the v2 API, and the agent tools and prompt
	 * section that read them.
	 */
	dataSources: DisabledByDefaultFeatureFlag,
	/**
	 * Gates recorded deploys: the Deployments page and the v2 API, recording included. Outside the
	 * rollout a record is refused, and the Alchemy recorder logs it without failing the deploy.
	 */
	deployments: DisabledByDefaultFeatureFlag,
	/**
	 * Gates LLM evals: the Evals tab under Agent sessions, scores on a session, the score filter
	 * and the evaluation MCP tools. Internal-only while it is built out. Only the product surface:
	 * `ai_evaluations` stores every org's scores, as any telemetry is stored.
	 */
	llmEvals: DisabledByDefaultFeatureFlag,
	/** Gates migrations from other tools: the page, the v2 API, the import job and the MCP tools. */
	migrations: DisabledByDefaultFeatureFlag,
	/**
	 * Starts a pull request review with a bug hunt on a stronger model, the rest of the review on a
	 * cheaper one. Server only: nothing in the web app reads it.
	 */
	reviewBugHunt: DisabledByDefaultFeatureFlag,
	/** Gates the scheduled security audit API; internal-only while it is built out. */
	securityAudit: DisabledByDefaultFeatureFlag,
	/**
	 * Gates the security posture surfaces: All findings, owners and due dates, finding tickets,
	 * repository scans and Compliance.
	 */
	securityPosture: DisabledByDefaultFeatureFlag,
}).pipe(
	Schema.encodeKeys({
		aiAutoTriage: "aiautotriage",
		alertFlows: "alertflows",
		dataSources: "datasources",
		deployments: "deployments",
		llmEvals: "llmevals",
		migrations: "migrations",
		reviewBugHunt: "reviewbughunt",
		securityAudit: "securityaudit",
		securityPosture: "securityposture",
	}),
)

export type OrganizationFeatureFlags = typeof OrganizationFeatureFlags.Type

const decodeOrganizationFeatureFlags = Schema.decodeUnknownOption(OrganizationFeatureFlags)

/** Every rollout off: the value for malformed metadata, and for the pre-load window. */
export const DISABLED_ORGANIZATION_FEATURE_FLAGS: OrganizationFeatureFlags = {
	aiAutoTriage: false,
	alertFlows: false,
	dataSources: false,
	deployments: false,
	llmEvals: false,
	migrations: false,
	reviewBugHunt: false,
	securityAudit: false,
	securityPosture: false,
}

/**
 * All locally available rollouts on, for the self-hosted build where there is no Clerk to read metadata from, as
 * the settings nav (`apps/web/src/page/settings/nav.ts`) does: a flag is a staged-rollout tool for
 * the managed product, and leaving them all off would hide the features from self-hosters forever.
 */
export const ENABLED_ORGANIZATION_FEATURE_FLAGS: OrganizationFeatureFlags = {
	aiAutoTriage: true,
	alertFlows: true,
	dataSources: true,
	deployments: true,
	llmEvals: true,
	migrations: true,
	reviewBugHunt: true,
	securityAudit: true,
	securityPosture: true,
}

/** Decode Clerk metadata, falling back to every rollout disabled for non-object input. */
export function organizationFeatureFlagsFrom(metadata: unknown): OrganizationFeatureFlags {
	return Option.getOrElse(
		decodeOrganizationFeatureFlags(metadata),
		() => DISABLED_ORGANIZATION_FEATURE_FLAGS,
	)
}
