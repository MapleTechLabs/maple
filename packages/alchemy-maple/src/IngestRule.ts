import * as Effect from "effect/Effect"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { declared, lifecycle } from "./lifecycle"
import { MapleApi } from "./MapleApi"
import { MapleErrorTags } from "./errors"
import type { Providers } from "./Providers"

export interface IngestRuleCondition {
	readonly field:
		| "service_name"
		| "name"
		| "attribute"
		| "resource_attribute"
		| "body"
		| "severity"
		| "span_kind"
		| "span_status"
	readonly key?: string
	readonly op:
		| "eq"
		| "neq"
		| "in"
		| "not_in"
		| "prefix"
		| "contains"
		| "regex"
		| "exists"
		| "not_exists"
		| "lt"
		| "gte"
	readonly value?: string
	/** For `in` and `not_in`. */
	readonly values?: ReadonlyArray<string>
}

export type IngestRuleAction =
	/** Keeps this share of the matching records, 0 to 100. */
	| { readonly type: "drop"; readonly keep_percent: number }
	| {
			readonly type: "redact"
			/** Attribute keys whose whole value is redacted; `*` is a wildcard. */
			readonly keys: ReadonlyArray<string>
			readonly detectors: ReadonlyArray<
				"email" | "credit_card" | "jwt" | "api_token" | "ipv4" | "ipv6" | "phone" | "iban"
			>
			/** Regular expressions; only the matched text is replaced. */
			readonly patterns: ReadonlyArray<string>
			readonly scopes: ReadonlyArray<"attributes" | "resource" | "events" | "body">
			readonly method: "mask" | "hash" | "remove"
	  }
	/** Parse steps as documented at `/v2/docs`, e.g. `{ type: "json", source: "body" }`. */
	| {
			readonly type: "parse"
			readonly steps: ReadonlyArray<
				{ readonly type: "json" | "regex" | "grok" | "severity" | "timestamp" } & Record<
					string,
					unknown
				>
			>
	  }

/** Ingest rule props, in the v2 `POST /v2/ingest_rules` wire shape. */
export interface IngestRuleProps {
	/** Adopt this existing rule instead of creating one. It cannot change after the first deploy. */
	ingestRuleId?: string
	name: string
	/** Defaults to `true`. */
	enabled?: boolean
	/** Redact and parse rules run in ascending position. Defaults to after the last rule. */
	position?: number
	signals: ReadonlyArray<"traces" | "logs" | "metrics">
	/** Must all match; `attribute` and `resource_attribute` take a `key`. Unset matches everything. */
	conditions?: ReadonlyArray<IngestRuleCondition>
	action: IngestRuleAction
}

export type IngestRule = Resource<
	"Maple.IngestRule",
	IngestRuleProps,
	{
		/** The `irule_…` public ID. */
		ingestRuleId: string
		name: string
		/** Observed declared fields, used by Alchemy sync to detect drift. */
		configuration: Record<string, unknown>
	},
	never,
	Providers
>

/**
 * A rule applied before telemetry is stored or billed: drop or sample, redact, or parse logs.
 *
 * @example
 * ```typescript
 * yield* Maple.IngestRule("drop-debug", {
 *   name: "Drop debug logs",
 *   signals: ["logs"],
 *   conditions: [{ field: "severity", op: "lt", value: "info" }],
 *   action: { type: "drop", keep_percent: 0 },
 * })
 * ```
 */
export const IngestRule = Resource<IngestRule>("Maple.IngestRule")

const body = (props: IngestRuleProps) => declared(props, "ingestRuleId")

export const IngestRuleProvider = () =>
	Provider.effect(
		IngestRule,
		Effect.map(MapleApi, (api) =>
			lifecycle<IngestRuleProps, IngestRule["Attributes"]>(api, {
				collection: "/v2/ingest_rules",
				notFound: MapleErrorTags.ingestRuleNotFound,
				idKey: "ingestRuleId",
				body,
				cleared: { enabled: true, conditions: [] },
				attributes: (wire, configuration) => ({
					ingestRuleId: wire.id,
					name: wire.name,
					configuration,
				}),
			}),
		),
	)

/** @internal Exposed for the in-repo contract test against `@maple/domain`. */
export const _ingestRuleCreateBody = body
