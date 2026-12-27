import * as Effect from "effect/Effect"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { declared, lifecycle } from "./lifecycle"
import { MapleApi } from "./MapleApi"
import { MapleErrorTags } from "./errors"
import type { Providers } from "./Providers"

/** Attribute mapping props, in the v2 `POST /v2/attribute_mappings` wire shape. */
export interface AttributeMappingProps {
	/** Adopt this existing mapping instead of creating one. It cannot change after the first deploy. */
	attributeMappingId?: string
	name: string
	/** Where `source_key` is read. */
	source_context: "span" | "resource"
	source_key: string
	target_key: string
	/** `copy` keeps the source attribute, `move` removes it. */
	operation: "copy" | "move"
	/** Defaults to `true`. */
	enabled?: boolean
}

export type AttributeMapping = Resource<
	"Maple.AttributeMapping",
	AttributeMappingProps,
	{
		/** The `amap_…` public ID. */
		attributeMappingId: string
		name: string
		/** Observed declared fields, used by Alchemy sync to detect drift. */
		configuration: Record<string, unknown>
	},
	never,
	Providers
>

/**
 * Copies or renames an attribute as telemetry arrives.
 *
 * @example
 * ```typescript
 * yield* Maple.AttributeMapping("tenant", {
 *   name: "Tenant ID",
 *   source_context: "span",
 *   source_key: "tenant",
 *   target_key: "tenant.id",
 *   operation: "move",
 * })
 * ```
 */
export const AttributeMapping = Resource<AttributeMapping>("Maple.AttributeMapping")

const body = (props: AttributeMappingProps) => declared(props, "attributeMappingId")

export const AttributeMappingProvider = () =>
	Provider.effect(
		AttributeMapping,
		Effect.map(MapleApi, (api) =>
			lifecycle<AttributeMappingProps, AttributeMapping["Attributes"]>(api, {
				collection: "/v2/attribute_mappings",
				notFound: MapleErrorTags.attributeMappingNotFound,
				idKey: "attributeMappingId",
				body,
				cleared: { enabled: true },
				attributes: (wire, configuration) => ({
					attributeMappingId: wire.id,
					name: wire.name,
					configuration,
				}),
			}),
		),
	)

/** @internal Exposed for the in-repo contract test against `@maple/domain`. */
export const _attributeMappingCreateBody = body
