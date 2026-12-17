import { EndpointAccess } from "../endpoint-access"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Schema } from "effect"
import { OrgId } from "@maple/primitives"
import { OrganizationProviderError } from "../organizations"
import { AuthorizationV2 } from "./auth"
import { wireExample, Timestamp } from "./envelopes"
import { publicError } from "./public-error"

/**
 * Clerk `org_…` IDs are already opaque public IDs — they pass through the v2
 * boundary unchanged (unlike internal UUIDs, they are NOT wrapped with `PublicId`).
 */
const OrganizationPublicId = OrgId.annotate({
	title: "Organization ID",
	description: "The organization's opaque `org_…` ID (e.g. `org_2abcDEF`).",
})

export const V2Organization = Schema.Struct({
	id: OrganizationPublicId,
	smart_alerts_shadow: Schema.optionalKey(Schema.Boolean).annotate({
		description: "Whether the managed Smart Alerts shadow pilot is enabled. Absent means off.",
	}),
	object: Schema.Literal("organization").annotate({
		description: 'The object type — always `"organization"`.',
		examples: ["organization"],
	}),
	name: Schema.NullOr(Schema.String).annotate({
		description: "The organization's display name, or `null` in self-hosted mode.",
		examples: ["Acme Inc"],
	}),
	slug: Schema.NullOr(Schema.String).annotate({
		description: "The organization's URL slug, or `null` when unset or in self-hosted mode.",
		examples: ["acme"],
	}),
	created_at: Schema.NullOr(Timestamp).annotate({
		description: "When the organization was created, or `null` in self-hosted mode.",
	}),
}).annotate({
	identifier: "Organization",
	title: "Organization",
	description:
		"The authenticated organization. Identity is sourced from the auth provider; in self-hosted mode only the `id` is populated.",
	examples: [
		wireExample({
			id: "org_2abcDEF",
			object: "organization",
			name: "Acme Inc",
			slug: "acme",
			created_at: "2026-01-15T12:00:00.000Z",
		}),
	],
})
export type V2Organization = typeof V2Organization.Type

export class V2OrganizationApiGroup extends HttpApiGroup.make("organization")
	.add(
		HttpApiEndpoint.get("retrieve", "/", {
			success: V2Organization,
			error: publicError(OrganizationProviderError),
		})
			.annotate(EndpointAccess, "personal")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "getOrganization",
					summary: "Retrieve the organization",
					description:
						"Returns the organization the credentials belong to. Requires the `organization:read` scope.",
				}),
			),
	)
	.prefix("/v2/organization")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "Organization",
			description: "The authenticated organization's identity.",
		}),
	) {}
