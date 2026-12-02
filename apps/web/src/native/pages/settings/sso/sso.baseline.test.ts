// Baselines: the Foldkit /settings SSO & SCIM tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const { Message } = await import("../../../../page/settings/message")
const { Message: SsoMessage } = await import("../../../../page/settings/sso/model")
const { ADMIN, MEMBER, customerAnswered, entered, pageHtml, sessionFailed, settled, steps } =
	await import("../page/baseline-support")
const { BASELINE_NOW } = await import("../page/baseline-support")
const fx = await import("./fixture-sso")
const { ScimTokenIssued } = await import("@maple/domain/http")
const { Array: Arr, Result } = await import("effect")
const { toLoadFailure } = await import("@maple/views/data/load-failure")
const Field = await import("@maple/views/ui/field")
const Select = await import("@maple/views/ui/select")
const Dialog = await import("@maple/views/ui/dialog")

type SsoMsg = typeof SsoMessage.Type
type Doc = ReturnType<typeof fx.ssoDocument>

const sso = (message: SsoMsg) => Message.GotSsoMessage({ message })
const DOC = (document: Doc) => sso(SsoMessage.CompletedFetchDocument({ result: Result.succeed(document) }))
const MEMBERS = sso(SsoMessage.CompletedFetchMembers({ result: Result.succeed(fx.SSO_MEMBERS) }))
const typed = (field: Parameters<typeof SsoMessage.GotDraftFieldMessage>[0]["field"], value: string) =>
	sso(SsoMessage.GotDraftFieldMessage({ field, message: Field.Message.ChangedValue({ value }) }))
const picked = (key: string, value: string) =>
	sso(SsoMessage.GotSelectMessage({ key, message: Select.Message.SelectedItem({ index: 0, value }) }))

const admin = settled({ tab: "sso" }, { grants: ADMIN })
const member = settled({ tab: "sso" }, { grants: MEMBER })
/** The admin's tab with `document` and the members answered, then `messages`. */
const at = (document: Doc, messages: ReadonlyArray<SsoMsg> = []) =>
	steps(admin, [DOC(document), MEMBERS, ...Arr.map(messages, sso)])

/** The remove-domain confirm open on acme.com, as the row menu's Remove leaves it. */
const removingDomain = (model: Model): Model =>
	model.tab?._tag === "Sso"
		? {
				...model,
				tab: {
					_tag: "Sso",
					model: {
						...model.tab.model,
						removingDomain: "acme.com",
						removeDomainDialog: Dialog.open(model.tab.model.removeDomainDialog).model,
					},
				},
			}
		: model

const FULL = fx.fullSsoDocument()
const LAPSED = fx.ssoDocument({
	ssoEntitled: false,
	scimEntitled: false,
	domains: [fx.VERIFIED_DOMAIN],
	connection: { ...fx.SSO_CONNECTION, enforced: true },
	directory: fx.SCIM_DIRECTORY,
})
const STRIPPED = fx.ssoDocument({
	domains: [fx.VERIFIED_DOMAIN],
	connection: {
		...fx.SSO_CONNECTION,
		enforced: true,
		acsUrl: null,
		spEntityId: null,
		spMetadataUrl: null,
		idpMetadataUrl: null,
	},
	directory: { enabled: true, paused: false, createdAt: fx.SCIM_DIRECTORY.createdAt },
})
const CONNECTED = fx.ssoDocument({ domains: [fx.VERIFIED_DOMAIN], connection: fx.SSO_CONNECTION })
const MAPPABLE = fx.ssoDocument({
	domains: [fx.VERIFIED_DOMAIN],
	connection: fx.SSO_CONNECTION,
	directory: fx.SCIM_DIRECTORY,
	groups: fx.SSO_GROUPS,
})
const issued = new ScimTokenIssued({ document: FULL, token: "scim_secret_token" })
const unknownRole = steps(entered({ tab: "sso" }), [
	Message.ReadClock({ nowMs: BASELINE_NOW }),
	sessionFailed,
	customerAnswered(),
])

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", admin],
	[
		"failed",
		steps(admin, [
			sso(SsoMessage.CompletedFetchDocument({ result: Result.fail(toLoadFailure(new Error("down"))) })),
		]),
	],
	["not-entitled", at(fx.ssoDocument({ ssoEntitled: false, scimEntitled: false }))],
	[
		"not-entitled-member",
		steps(member, [DOC(fx.ssoDocument({ ssoEntitled: false, scimEntitled: false }))]),
	],
	[
		"add-on-open",
		at(fx.ssoDocument({ ssoEntitled: false, scimEntitled: false }), [
			SsoMessage.ClickedAddAddOn({ addOn: "sso" }),
		]),
	],
	[
		"add-on-attaching",
		at(fx.ssoDocument({ ssoEntitled: false, scimEntitled: false }), [
			SsoMessage.ClickedAddAddOn({ addOn: "sso" }),
			SsoMessage.ClickedConfirmAddOn(),
		]),
	],
	["empty", at(fx.ssoDocument())],
	["verified-no-connection", at(fx.ssoDocument({ domains: [fx.VERIFIED_DOMAIN] }))],
	["pending-domain", at(fx.ssoDocument({ domains: [fx.PENDING_DOMAIN] }))],
	[
		"verifying",
		at(fx.ssoDocument({ domains: [fx.PENDING_DOMAIN] }), [
			SsoMessage.ClickedVerifyDomain({ domain: "acme.dev" }),
		]),
	],
	["connected", at(CONNECTED)],
	["connected-member", steps(member, [DOC(CONNECTED)])],
	["unknown-role", steps(unknownRole, [DOC(CONNECTED)])],
	["oidc", at(fx.ssoDocument({ domains: [fx.VERIFIED_DOMAIN], connection: fx.OIDC_CONNECTION }))],
	[
		"scim-not-entitled",
		at(
			fx.ssoDocument({
				scimEntitled: false,
				domains: [fx.VERIFIED_DOMAIN],
				connection: fx.SSO_CONNECTION,
			}),
		),
	],
	["full", at(FULL)],
	["full-member", steps(member, [DOC(STRIPPED)])],
	["lapsed", at(LAPSED)],
	[
		"paused-no-groups",
		at(
			fx.ssoDocument({
				domains: [fx.VERIFIED_DOMAIN],
				connection: fx.SSO_CONNECTION,
				directory: { ...fx.SCIM_DIRECTORY, paused: true },
			}),
		),
	],
	["mappings-dirty", at(MAPPABLE, [SsoMessage.ClickedAddMapping(), SsoMessage.ClickedAddMapping()])],
	[
		"mappings-duplicate",
		steps(at(MAPPABLE, [SsoMessage.ClickedAddMapping(), SsoMessage.ClickedAddMapping()]), [
			picked("group-new-1", "grp_eng"),
		]),
	],
	[
		"saving-mappings",
		steps(at(MAPPABLE, [SsoMessage.ClickedAddMapping()]), [sso(SsoMessage.ClickedSaveMappings())]),
	],
	["add-domain-open", at(fx.ssoDocument(), [SsoMessage.ClickedAddDomain()])],
	[
		"add-domain-typed",
		at(fx.ssoDocument(), [
			SsoMessage.ClickedAddDomain(),
			SsoMessage.GotDomainFieldMessage({
				message: Field.Message.ChangedValue({ value: "https://Acme.com/login" }),
			}),
		]),
	],
	["remove-domain-open", removingDomain(at(FULL))],
	["connect-open", at(fx.ssoDocument({ domains: [fx.VERIFIED_DOMAIN] }), [SsoMessage.ClickedConnect()])],
	[
		"connect-manual",
		steps(
			at(fx.ssoDocument({ domains: [fx.VERIFIED_DOMAIN] }), [
				SsoMessage.ClickedConnect(),
				SsoMessage.PickedSamlMode({ mode: "manual" }),
			]),
			[typed("name", "Okta"), typed("ssoUrl", "https://acme.okta.com/sso"), typed("entityId", "acme")],
		),
	],
	[
		"connect-oidc",
		steps(at(fx.ssoDocument({ domains: [fx.VERIFIED_DOMAIN] }), [SsoMessage.ClickedConnect()]), [
			picked("provider", "oidc_github_enterprise"),
			typed("name", "GitHub"),
		]),
	],
	[
		"connect-no-domain",
		at(fx.ssoDocument({ domains: [fx.PENDING_DOMAIN] }), [SsoMessage.ClickedConnect()]),
	],
	["edit-lapsed", at(LAPSED, [SsoMessage.ClickedEditConnection()])],
	["enforce-open", at(CONNECTED, [SsoMessage.ToggledEnforcement()])],
	["remove-connection-open", at(CONNECTED, [SsoMessage.ClickedRemoveConnection()])],
	["bypass-open", at(FULL, [SsoMessage.ClickedAddBypass()])],
	["bypass-picked", steps(at(FULL, [SsoMessage.ClickedAddBypass()]), [picked("bypass", "user_grace")])],
	["bypass-loading", steps(admin, [DOC(FULL), sso(SsoMessage.ClickedAddBypass())])],
	[
		"bypass-failed",
		steps(admin, [
			DOC(FULL),
			sso(SsoMessage.ClickedAddBypass()),
			sso(
				SsoMessage.CompletedFetchMembers({
					result: Result.fail(toLoadFailure(new Error("Clerk down"))),
				}),
			),
		]),
	],
	["remove-bypass-open", at(FULL, [SsoMessage.ClickedRemoveBypass({ userId: "user_ada" })])],
	["rotate-open", at(FULL, [SsoMessage.ClickedRotateToken()])],
	[
		"token-open",
		at(CONNECTED, [
			SsoMessage.ClickedSetUpScim(),
			SsoMessage.CompletedIssueToken({ action: "createDirectory", result: Result.succeed(issued) }),
		]),
	],
	["remove-directory-open", at(FULL, [SsoMessage.ClickedRemoveDirectory()])],
	[
		"scim-add-on-open",
		at(
			fx.ssoDocument({
				scimEntitled: false,
				domains: [fx.VERIFIED_DOMAIN],
				connection: fx.SSO_CONNECTION,
			}),
			[SsoMessage.ClickedAddAddOn({ addOn: "scim" })],
		),
	],
]

describe("Foldkit /settings SSO baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
