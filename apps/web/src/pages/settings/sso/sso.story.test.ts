import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { RefreshCustomer, ShowToast } from "../../../app-requests"
import { AttachSsoAddOn, IssueScimToken, OpenSsoAddOnCheckout, RefreshSso, WriteSso } from "./commands"
import * as fx from "./fixture-sso"
import { type ConnectionDraft, draftProblem, newDraft, requestOf, SsoTabMessage as Msg } from "./model"
import { seededSsoTab, SsoTab } from "./SsoTab"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])

const tab = (document = fx.connectedSsoDocument(), grants = ADMIN) =>
	Effect.gen(function* () {
		const s = yield* Story.make(SsoTab, { orgId: "org_parity", grants, isKnownMember: true })
		s.loaded("document", document)
		if (Policy.can(grants, "sso:manage")) s.loaded("members", fx.SSO_MEMBERS)
		return s
	})

type S = Effect.Success<ReturnType<typeof tab>>

/** Answers the toast a step asked for, after checking its title. */
const toasted = (s: S, title: string) => {
	expect(argsOf(s)).toMatchObject({ title })
	s.resolve(ShowToast, Component.noop)
}

const typed = (draft: ConnectionDraft, fields: Partial<ConnectionDraft["fields"]>): ConnectionDraft => ({
	...draft,
	fields: { ...draft.fields, ...fields },
})

describe("SSO & SCIM tab", () => {
	it("a domain the identity provider uses cannot be removed until it is taken off there", async () => {
		const opened = (domain: string, document = fx.connectedSsoDocument()) =>
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					seededSsoTab({ isRemoveDomainOpen: true, removingDomain: domain }),
					{ orgId: "org_parity", grants: ADMIN, isKnownMember: true },
				)
				s.loaded("document", document).loaded("members", fx.SSO_MEMBERS)
				return s
			})
		const confirm = HtmlLocator.role("button", { name: "Remove domain" })
		await expect(
			run(
				Effect.gen(function* () {
					const used = yield* opened("acme.com")
					used.expect(confirm).toBeDisabled()
					// Its only domain cannot be taken off the provider, so the provider goes first.
					used.expect(Locator.text("Remove the provider first")).toExist()
					const connection = { ...fx.SSO_CONNECTION, domains: ["acme.com", "acme.dev"] }
					const shared = yield* opened("acme.com", fx.ssoDocument({ connection }))
					shared.expect(Locator.text("Edit the provider and take it off there first.")).toExist()
					const lapsed = yield* opened(
						"acme.com",
						fx.ssoDocument({ connection, ssoEntitled: false }),
					)
					lapsed.expect(Locator.text("Remove the provider first")).toExist()
					const unused = yield* opened("unused.example.test")
					unused.expect(Locator.text("nobody's sign-in changes")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member reads the settings but cannot change them", async () => {
		await run(
			Effect.gen(function* () {
				const s = yield* tab(fx.connectedSsoDocument(), MEMBER)
				s.send(Msg.ClickedAddDomain()).expectNone()
				s.send(Msg.ClickedEditConnection()).expectNone()
				s.send(Msg.ClickedConfirmEnforce()).expectNone()
				s.send(Msg.ClickedSetUpScim()).expectNone()
				s.send(Msg.ClickedAddAddOn({ addOn: "sso" })).expectNone()
				expect(s.model.isAddDomainOpen).toBe(false)
				expect(s.model.draft).toBeNull()
				expect(s.model.isAddOnOpen).toBe(false)
			}),
		)

		// requiring SSO asks first; the confirm sends it and closes
		await run(
			Effect.gen(function* () {
				const s = yield* tab()
				s.send(Msg.ToggledEnforcement()).expectNone()
				expect(s.model.isEnforceOpen).toBe(true)
				s.send(Msg.ClickedConfirmEnforce()).expectExact(WriteSso)
				expect(argsOf(s)).toEqual({ write: { _tag: "SetEnforcement", enforced: true } })
				// Held open while the write runs.
				s.keepPending(WriteSso).send(Msg.ClosedEnforce())
				expect(s.model.isEnforceOpen).toBe(true)
				s.resolve(WriteSso, Msg.SucceededWrite({ action: "enforce" }))
				toasted(s, "SSO is now required")
				expect(s.model.isEnforceOpen).toBe(false)
				expect(s.model.pending).toBeNull()
			}),
		)

		// turning enforcement off needs no confirm
		await run(
			Effect.gen(function* () {
				const s = yield* tab(
					fx.ssoDocument({
						domains: [fx.VERIFIED_DOMAIN],
						connection: { ...fx.SSO_CONNECTION, enforced: true },
					}),
				)
				s.send(Msg.ToggledEnforcement()).expectExact(WriteSso)
				expect(argsOf(s)).toEqual({ write: { _tag: "SetEnforcement", enforced: false } })
				expect(s.model.isEnforceOpen).toBe(false)
				s.resolve(WriteSso, Msg.SucceededWrite({ action: "unenforce" }))
				toasted(s, "SSO is no longer required")
			}),
		)

		// a pending domain is verified from its record or its row menu, one write at a time
		await run(
			Effect.gen(function* () {
				const s = yield* tab(fx.ssoDocument({ domains: [fx.PENDING_DOMAIN] }))
				s.send(Msg.ClickedVerifyDomain({ domain: "acme.dev" })).expectExact(WriteSso)
				expect(argsOf(s)).toEqual({ write: { _tag: "VerifyDomain", domain: "acme.dev" } })
				s.keepPending(WriteSso).send(Msg.PickedDomainAction({ domain: "acme.dev", value: "verify" }))
				expect(s.pending.length).toBe(1)
				s.resolve(
					WriteSso,
					Msg.FailedWrite({ action: "verifyDomain", error: "No matching TXT record" }),
				)
				expect(argsOf(s)).toMatchObject({
					title: "Couldn't verify the domain",
					description: "No matching TXT record",
				})
				s.resolve(ShowToast, Component.noop)
				s.send(Msg.PickedDomainAction({ domain: "acme.dev", value: "remove" })).expectNone()
				expect(s.model.isRemoveDomainOpen).toBe(true)
				s.send(Msg.ClickedConfirmRemoveDomain()).expectExact(WriteSso)
				expect(argsOf(s)).toEqual({ write: { _tag: "RemoveDomain", domain: "acme.dev" } })
				s.resolve(WriteSso, Msg.SucceededWrite({ action: "removeDomain" }))
				toasted(s, "Domain removed")
				expect(s.model.isRemoveDomainOpen).toBe(false)
			}),
		)

		// a pasted URL is added as its domain, and the toast names it
		await run(
			Effect.gen(function* () {
				const s = yield* tab(fx.ssoDocument())
				s.send(Msg.ClickedAddDomain())
				s.send(Msg.ChangedDomain({ value: "https://Acme.com/login" }))
				s.send(Msg.SubmittedAddDomain()).expectExact(WriteSso)
				expect(argsOf(s)).toEqual({ write: { _tag: "AddDomain", domain: "acme.com" } })
				s.resolve(WriteSso, Msg.SucceededWrite({ action: "addDomain" }))
				toasted(s, "Added acme.com. Publish the TXT record, then verify it.")
				expect(s.model.isAddDomainOpen).toBe(false)
				expect(s.model.domainDraft).toBe("")
			}),
		)

		// the SCIM token shows once and leaves the Model when its dialog closes
		await run(
			Effect.gen(function* () {
				const s = yield* tab()
				s.send(Msg.ClickedSetUpScim()).expectExact(IssueScimToken)
				expect(argsOf(s)).toEqual({ kind: "create" })
				s.resolve(
					IssueScimToken,
					Msg.SucceededIssueToken({ action: "createDirectory", token: "scim_secret_token" }),
				)
				toasted(s, "SCIM provisioning set up")
				expect(s.model.issuedToken).toBe("scim_secret_token")
				s.send(Msg.ClosedToken())
				expect(s.model.issuedToken).toBeNull()
			}),
		)
	})

	it("role mappings save in row order with the picked roles", async () => {
		await run(
			Effect.gen(function* () {
				const s = yield* tab(fx.mappableSsoDocument())
				s.send(Msg.ClickedAddMapping())
				s.send(Msg.ClickedAddMapping())
				expect(Arr.map(s.model.mappings ?? [], (row) => row.groupId)).toEqual([
					"grp_eng",
					"grp_admins",
				])
				// Every group has a row: a third adds nothing.
				s.send(Msg.ClickedAddMapping())
				expect(s.model.mappings?.length).toBe(2)
				s.send(Msg.PickedMappingRole({ key: "new-1", value: "org:admin" }))
				s.send(Msg.ClickedMoveMapping({ key: "new-1", by: -1 }))
				s.send(Msg.ClickedSaveMappings()).expectExact(WriteSso)
				expect(argsOf(s)).toEqual({
					write: {
						_tag: "SetRoleMappings",
						mappings: [
							{ groupId: "grp_admins", role: "org:admin" },
							{ groupId: "grp_eng", role: "org:member" },
						],
					},
				})
				s.resolve(WriteSso, Msg.SucceededWrite({ action: "saveMappings" }))
				toasted(s, "Role mappings saved")
				expect(s.model.mappings).toBeNull()
			}),
		)

		// two rows on one group cannot be saved
		await run(
			Effect.gen(function* () {
				const s = yield* tab(fx.mappableSsoDocument())
				s.send(Msg.ClickedAddMapping())
				s.send(Msg.ClickedAddMapping())
				s.send(Msg.PickedMappingGroup({ key: "new-1", value: "grp_eng" }))
				expect(Arr.map(s.model.mappings ?? [], (row) => row.groupId)).toEqual(["grp_eng", "grp_eng"])
				s.send(Msg.ClickedSaveMappings()).expectNone()
				expect(s.model.pending).toBeNull()
			}),
		)

		// a SAML draft needs a metadata URL, or the manual fields and a certificate on create
		const named = typed(newDraft(fx.ssoDocument({ domains: [fx.VERIFIED_DOMAIN] })), { name: "Okta" })
		expect.soft(Option.isNone(requestOf(named))).toBe(true)
		expect
			.soft(
				Option.getOrNull(requestOf(typed(named, { metadataUrl: "https://acme.okta.com/metadata" }))),
			)
			.toMatchObject({ domains: ["acme.com"], saml: { metadataUrl: "https://acme.okta.com/metadata" } })
		const manual = typed(
			{ ...named, samlMode: "manual" },
			{ ssoUrl: "https://acme.okta.com/sso", entityId: "acme" },
		)
		expect.soft(Option.isNone(requestOf(manual))).toBe(true)
		// A disabled submit names what is missing.
		expect.soft(draftProblem(manual)).toBe("Add the IdP signing certificate.")
		expect.soft(draftProblem(typed(manual, { certificate: "CERT" }))).toBeNull()

		// connecting sends the draft's request and closes the dialog
		await run(
			Effect.gen(function* () {
				const s = yield* tab(fx.ssoDocument({ domains: [fx.VERIFIED_DOMAIN] }))
				s.send(Msg.ClickedConnect())
				expect(s.model.draft?.domains).toEqual(["acme.com"])
				s.send(Msg.SubmittedConnection()).expectNone()
				s.send(Msg.ChangedDraftField({ field: "name", value: "Okta" }))
				s.send(
					Msg.ChangedDraftField({ field: "metadataUrl", value: "https://acme.okta.com/metadata" }),
				)
				s.send(Msg.SubmittedConnection()).expectExact(WriteSso)
				expect(argsOf(s)).toMatchObject({ write: { _tag: "SaveConnection", mode: "create" } })
				s.resolve(WriteSso, Msg.SucceededWrite({ action: "createConnection" }))
				toasted(s, "Identity provider connected")
				expect(s.model.draft).toBeNull()
			}),
		)

		// an org that left Enterprise can still rotate the SCIM token
		await run(
			Effect.gen(function* () {
				const s = yield* tab(fx.lapsedSsoDocument())
				s.send(Msg.ClickedRotateToken())
				expect(s.model.isRotateOpen).toBe(true)
				s.send(Msg.ClickedConfirmRotate()).expectExact(IssueScimToken)
				expect(argsOf(s)).toEqual({ kind: "rotate" })
				s.resolve(
					IssueScimToken,
					Msg.SucceededIssueToken({ action: "rotateToken", token: "scim_new" }),
				)
				toasted(s, "SCIM token rotated")
				expect(s.model.isRotateOpen).toBe(false)
				expect(s.model.issuedToken).toBe("scim_new")
			}),
		)

		// a failed member list loads again when the break-glass dialog opens
		await run(
			Effect.gen(function* () {
				const s = yield* Story.make(SsoTab, {
					orgId: "org_parity",
					grants: ADMIN,
					isKnownMember: true,
				})
				s.loaded("document", fx.fullSsoDocument())
				s.loadFailed("members", toLoadFailure(new Error("Clerk down")))
				s.send(Msg.ClickedAddBypass()).expectExact(RefreshSso)
				expect(argsOf(s)).toEqual({ read: "members" })
				s.resolve(RefreshSso, Component.noop)
				expect(s.model.isBypassOpen).toBe(true)
			}),
		)
	})

	it("a break-glass member is added from the pick", async () => {
		await run(
			Effect.gen(function* () {
				const s = yield* tab(fx.fullSsoDocument())
				s.send(Msg.ClickedAddBypass()).expectNone()
				s.send(Msg.SubmittedBypass()).expectNone()
				s.send(Msg.PickedBypass({ value: "user_grace" }))
				s.send(Msg.SubmittedBypass()).expectExact(WriteSso)
				expect(argsOf(s)).toEqual({ write: { _tag: "AddBypass", userId: "user_grace" } })
				s.resolve(WriteSso, Msg.SucceededWrite({ action: "addBypass" }))
				toasted(s, "Break-glass member added")
				expect(s.model.isBypassOpen).toBe(false)
			}),
		)

		// an admin buys the SSO add-on through a confirm; with a card on file the customer reads again
		await run(
			Effect.gen(function* () {
				const s = yield* tab(fx.ssoDocument({ ssoEntitled: false, scimEntitled: false }))
				s.send(Msg.ClickedAddAddOn({ addOn: "sso" }))
				expect(s.model.isAddOnOpen).toBe(true)
				s.send(Msg.ClickedConfirmAddOn()).expectExact(AttachSsoAddOn)
				expect(argsOf(s)).toEqual({ addOn: "sso" })
				s.resolve(AttachSsoAddOn, Msg.AttachedAddOn({ paymentUrl: null }))
				s.resolve(RefreshSso, Component.noop)
				s.resolve(RefreshCustomer, Component.noop)
				expect(s.model.isAddOnOpen).toBe(false)
			}),
		)

		// SCIM is its own add-on, and without a card on file checkout follows
		await run(
			Effect.gen(function* () {
				const s = yield* tab(
					fx.ssoDocument({
						scimEntitled: false,
						domains: [fx.VERIFIED_DOMAIN],
						connection: fx.SSO_CONNECTION,
					}),
				)
				s.send(Msg.ClickedAddAddOn({ addOn: "scim" }))
				s.send(Msg.ClickedConfirmAddOn()).expectExact(AttachSsoAddOn)
				expect(argsOf(s)).toEqual({ addOn: "scim" })
				s.resolve(AttachSsoAddOn, Msg.AttachedAddOn({ paymentUrl: "https://checkout.stripe.test/c" }))
				expect(argsOf(s)).toEqual({ url: "https://checkout.stripe.test/c", addOn: "scim" })
				s.resolve(OpenSsoAddOnCheckout, Component.noop)
			}),
		)
	})
})
