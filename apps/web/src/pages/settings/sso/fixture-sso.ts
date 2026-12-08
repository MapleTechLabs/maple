/** The SSO & SCIM tab's fixtures: a SAML connection on acme.com, a SCIM directory, groups and members. */
import { EnterpriseSsoDocument } from "@maple/domain/http"
import { Schema } from "effect"

const CREATED = "2026-11-16T10:00:00.000Z"

export const SSO_CONNECTION = {
	name: "Okta",
	provider: "saml_okta",
	protocol: "saml",
	domains: ["acme.com"],
	enforced: false,
	acsUrl: "https://clerk.maple.dev/v1/saml/acs/abc",
	spEntityId: "https://clerk.maple.dev/saml/abc",
	spMetadataUrl: "https://clerk.maple.dev/v1/saml/metadata/abc",
	idpMetadataUrl: "https://acme.okta.com/metadata",
	idpSsoUrl: null,
	idpEntityId: null,
	idpCertificateExpiresAt: null,
	oidcDiscoveryUrl: null,
	oidcClientId: null,
	oidcRedirectUri: null,
	createdAt: CREATED,
} as const

export const OIDC_CONNECTION = {
	...SSO_CONNECTION,
	provider: "oidc_custom",
	protocol: "oidc",
	acsUrl: null,
	spEntityId: null,
	spMetadataUrl: null,
	idpMetadataUrl: null,
	oidcDiscoveryUrl: "https://id.acme.com/.well-known/openid-configuration",
	oidcClientId: "maple",
	oidcRedirectUri: "https://clerk.maple.dev/v1/oauth_callback",
} as const

export const VERIFIED_DOMAIN = {
	domain: "acme.com",
	status: "verified",
	recordName: "_maple-challenge.acme.com",
	recordValue: "maple-verify=abc",
	verifiedAt: CREATED,
} as const

export const PENDING_DOMAIN = {
	domain: "acme.dev",
	status: "pending",
	recordName: "_maple-challenge.acme.dev",
	recordValue: "maple-verify=def",
	verifiedAt: null,
} as const

export const SCIM_DIRECTORY = {
	endpointUrl: "https://api.maple.dev/scim/v2/abc",
	enabled: true,
	paused: false,
	createdAt: CREATED,
} as const

export const SSO_GROUPS = [
	{ groupId: "grp_eng", displayName: "Engineering" },
	{ groupId: "grp_admins", displayName: "Admins" },
] as const

export const SSO_MEMBERS = [
	{ userId: "user_ada", name: "Ada Lovelace", identifier: "ada@acme.com" },
	{ userId: "user_grace", name: "Grace Hopper", identifier: "grace@acme.com" },
	{ userId: "user_alan", name: "alan@acme.com", identifier: "alan@acme.com" },
] as const

export const ssoDocument = (
	overrides: Partial<typeof EnterpriseSsoDocument.Encoded> = {},
): EnterpriseSsoDocument =>
	Schema.decodeSync(EnterpriseSsoDocument)({
		ssoEntitled: true,
		scimEntitled: true,
		domains: [],
		connection: null,
		directory: null,
		roleMappings: [],
		groups: [],
		bypassUsers: [],
		...overrides,
	})

/** A fully set-up org: connected, a directory with mapped groups, one break-glass member. */
export const fullSsoDocument = (overrides: Partial<typeof EnterpriseSsoDocument.Encoded> = {}) =>
	ssoDocument({
		domains: [VERIFIED_DOMAIN, PENDING_DOMAIN],
		connection: SSO_CONNECTION,
		directory: SCIM_DIRECTORY,
		groups: SSO_GROUPS,
		roleMappings: [{ groupId: "grp_admins", groupName: "Admins", role: "org:admin" }],
		bypassUsers: [{ userId: "user_ada", identifier: "ada@acme.com" }],
		...overrides,
	})

/** An org that left Enterprise: SSO still required, SCIM still running, no add-ons. */
export const lapsedSsoDocument = () =>
	ssoDocument({
		ssoEntitled: false,
		scimEntitled: false,
		domains: [VERIFIED_DOMAIN],
		connection: { ...SSO_CONNECTION, enforced: true },
		directory: SCIM_DIRECTORY,
	})

/** What a reader without `sso:manage` gets: no IdP or SP values, no endpoint, groups or bypass list. */
export const strippedSsoDocument = () =>
	ssoDocument({
		domains: [VERIFIED_DOMAIN],
		connection: {
			...SSO_CONNECTION,
			enforced: true,
			acsUrl: null,
			spEntityId: null,
			spMetadataUrl: null,
			idpMetadataUrl: null,
		},
		directory: { enabled: true, paused: false, createdAt: SCIM_DIRECTORY.createdAt },
	})

export const connectedSsoDocument = () =>
	ssoDocument({ domains: [VERIFIED_DOMAIN], connection: SSO_CONNECTION })

/** Connected with a directory whose IdP pushed two groups, none mapped yet. */
export const mappableSsoDocument = () =>
	ssoDocument({
		domains: [VERIFIED_DOMAIN],
		connection: SSO_CONNECTION,
		directory: SCIM_DIRECTORY,
		groups: SSO_GROUPS,
	})
