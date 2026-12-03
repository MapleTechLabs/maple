// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`sso.baseline.test.ts`).
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	type SettingsAnswers,
	type SettingsSeeds,
	SETTINGS_NOW,
	seededSettingsPage,
	sessionOf,
	settingsFixtureLayer,
	settingsFixtureProps,
} from "../page/fixtures"
import * as fx from "./fixture-sso"
import { type ConnectionDraft, editDraft, newDraft, type SsoTabModel } from "./model"

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const down = (message: string) => Effect.fail(toLoadFailure(new Error(message)))

type Doc = ReturnType<typeof fx.ssoDocument>
type Case = readonly [string, SettingsAnswers, SettingsSeeds]

const answers = (document: Doc | null, extra: SettingsAnswers = {}): SettingsAnswers => ({
	session: Effect.succeed(sessionOf(ADMIN)),
	sso: document === null ? null : Effect.succeed(document),
	ssoMembers: Effect.succeed(fx.SSO_MEMBERS),
	...extra,
})
const asMember = (document: Doc) => answers(document, { session: Effect.succeed(sessionOf(MEMBER)) })
const seed = (sso: Partial<SsoTabModel>): SettingsSeeds => ({ sso })
const at = (document: Doc, sso: Partial<SsoTabModel> = {}): readonly [SettingsAnswers, SettingsSeeds] => [
	answers(document),
	seed(sso),
]

const UNENTITLED = fx.ssoDocument({ ssoEntitled: false, scimEntitled: false })
const SCIM_UNENTITLED = fx.ssoDocument({
	scimEntitled: false,
	domains: [fx.VERIFIED_DOMAIN],
	connection: fx.SSO_CONNECTION,
})
const VERIFIED = fx.ssoDocument({ domains: [fx.VERIFIED_DOMAIN] })
const PENDING = fx.ssoDocument({ domains: [fx.PENDING_DOMAIN] })
const FULL = fx.fullSsoDocument()
const CONNECTED = fx.connectedSsoDocument()
const LAPSED = fx.lapsedSsoDocument()
const MAPPABLE = fx.mappableSsoDocument()

const draftWith = (
	base: ConnectionDraft,
	patch: Partial<ConnectionDraft>,
	fields: Partial<ConnectionDraft["fields"]>,
) => ({
	...base,
	...patch,
	fields: { ...base.fields, ...fields },
})
const rows = (groups: ReadonlyArray<string>) =>
	Arr.map(groups, (groupId, index) => ({ key: `new-${index}`, groupId, role: "org:member" as const }))

const STATES: ReadonlyArray<Case> = [
	["loading", answers(null), {}],
	["failed", answers(null, { sso: down("down") }), {}],
	["not-entitled", ...at(UNENTITLED)],
	["not-entitled-member", asMember(UNENTITLED), {}],
	["add-on-open", ...at(UNENTITLED, { addOn: "sso", isAddOnOpen: true })],
	["add-on-attaching", ...at(UNENTITLED, { addOn: "sso", isAddOnOpen: true, isAttachingAddOn: true })],
	["empty", ...at(fx.ssoDocument())],
	["verified-no-connection", ...at(VERIFIED)],
	["pending-domain", ...at(PENDING)],
	["verifying", ...at(PENDING, { pending: "verifyDomain" })],
	["connected", ...at(CONNECTED)],
	["connected-member", asMember(CONNECTED), {}],
	["unknown-role", answers(CONNECTED, { session: down("The API is down") }), {}],
	["oidc", ...at(fx.ssoDocument({ domains: [fx.VERIFIED_DOMAIN], connection: fx.OIDC_CONNECTION }))],
	["scim-not-entitled", ...at(SCIM_UNENTITLED)],
	["full", ...at(FULL)],
	["full-member", asMember(fx.strippedSsoDocument()), {}],
	["lapsed", ...at(LAPSED)],
	[
		"paused-no-groups",
		...at(
			fx.ssoDocument({
				domains: [fx.VERIFIED_DOMAIN],
				connection: fx.SSO_CONNECTION,
				directory: { ...fx.SCIM_DIRECTORY, paused: true },
			}),
		),
	],
	["mappings-dirty", ...at(MAPPABLE, { mappings: rows(["grp_eng", "grp_admins"]), nextMappingKey: 2 })],
	["mappings-duplicate", ...at(MAPPABLE, { mappings: rows(["grp_eng", "grp_eng"]), nextMappingKey: 2 })],
	[
		"saving-mappings",
		...at(MAPPABLE, { mappings: rows(["grp_eng"]), nextMappingKey: 1, pending: "saveMappings" }),
	],
	["add-domain-open", ...at(fx.ssoDocument(), { isAddDomainOpen: true })],
	[
		"add-domain-typed",
		...at(fx.ssoDocument(), { isAddDomainOpen: true, domainDraft: "https://Acme.com/login" }),
	],
	["remove-domain-open", ...at(FULL, { removingDomain: "acme.com", isRemoveDomainOpen: true })],
	["connect-open", ...at(VERIFIED, { draft: newDraft(VERIFIED) })],
	[
		"connect-manual",
		...at(VERIFIED, {
			draft: draftWith(
				newDraft(VERIFIED),
				{ samlMode: "manual" },
				{ name: "Okta", ssoUrl: "https://acme.okta.com/sso", entityId: "acme" },
			),
		}),
	],
	[
		"connect-oidc",
		...at(VERIFIED, {
			draft: draftWith(newDraft(VERIFIED), { provider: "oidc_github_enterprise" }, { name: "GitHub" }),
		}),
	],
	["connect-no-domain", ...at(PENDING, { draft: newDraft(PENDING) })],
	[
		"edit-lapsed",
		...at(LAPSED, { draft: LAPSED.connection === null ? null : editDraft(LAPSED.connection) }),
	],
	["enforce-open", ...at(CONNECTED, { isEnforceOpen: true })],
	["remove-connection-open", ...at(CONNECTED, { isRemoveConnectionOpen: true })],
	["bypass-open", ...at(FULL, { isBypassOpen: true })],
	["bypass-picked", ...at(FULL, { isBypassOpen: true, bypassPick: "user_grace" })],
	["bypass-loading", answers(FULL, { ssoMembers: null }), seed({ isBypassOpen: true })],
	["bypass-failed", answers(FULL, { ssoMembers: down("Clerk down") }), seed({ isBypassOpen: true })],
	["remove-bypass-open", ...at(FULL, { removingBypass: "user_ada", isRemoveBypassOpen: true })],
	["rotate-open", ...at(FULL, { isRotateOpen: true })],
	["token-open", ...at(FULL, { issuedToken: "scim_secret_token" })],
	["remove-directory-open", ...at(FULL, { isRemoveDirectoryOpen: true })],
	["scim-add-on-open", ...at(SCIM_UNENTITLED, { addOn: "scim", isAddOnOpen: true })],
]

describe("/settings SSO & SCIM parity", () => {
	it.each(STATES)("%s", async (name, answered, seeds) => {
		await expect(
			await componentHtml(
				seededSettingsPage({ ...seeds, page: { nowMs: SETTINGS_NOW, ...seeds.page } }),
				settingsFixtureProps({ tab: "sso" }),
				settingsFixtureLayer(answered),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
