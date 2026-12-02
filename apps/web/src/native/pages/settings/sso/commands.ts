// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SSO & SCIM tab's writes through `/internal/enterprise-sso`; each reads the document again. */
import { Command } from "@effect/ui"
import { ENTERPRISE_SCIM_ADDON_ID, ENTERPRISE_SSO_ADDON_ID } from "@maple/domain/billing"
import {
	AttachRequest,
	ScimDirectoryStateRequest,
	ScimRoleMappingsRequest,
	SsoAddDomainRequest,
	SsoBypassRequest,
	SsoConnectionRequest,
	SsoEnforcementRequest,
	SsoMappedRole,
} from "@maple/domain/http"
import { UserId } from "@maple/primitives"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { trackProduct } from "../../../../data/analytics"
import { buildCheckoutSuccessUrl } from "../../../../page/kit/billing/checkout-return"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { EnterpriseSsoTag, SsoMembersTag } from "../../../queries/settings-sso"
import { AddOn, SsoTabMessage as Msg, type WriteAction } from "./model"

const errorText = (error: unknown) => toLoadFailure(error).message

/** One write the tab makes; each answers with the whole document, so the read goes again. */
export const SsoWrite = Schema.Union([
	Schema.TaggedStruct("AddDomain", { domain: Schema.String }),
	Schema.TaggedStruct("VerifyDomain", { domain: Schema.String }),
	Schema.TaggedStruct("RemoveDomain", { domain: Schema.String }),
	Schema.TaggedStruct("SaveConnection", {
		mode: Schema.Literals(["create", "edit"]),
		request: SsoConnectionRequest,
	}),
	Schema.TaggedStruct("SetEnforcement", { enforced: Schema.Boolean }),
	Schema.TaggedStruct("DeleteConnection", {}),
	Schema.TaggedStruct("SetDirectoryState", { paused: Schema.Boolean }),
	Schema.TaggedStruct("DeleteDirectory", {}),
	Schema.TaggedStruct("SetRoleMappings", {
		mappings: Schema.Array(Schema.Struct({ groupId: Schema.String, role: SsoMappedRole })),
	}),
	Schema.TaggedStruct("AddBypass", { userId: UserId }),
	Schema.TaggedStruct("RemoveBypass", { userId: UserId }),
])
export type SsoWrite = typeof SsoWrite.Type

/** The action a write is, for its toast and the dialog it closes. */
export const actionOf = (write: SsoWrite): WriteAction => {
	switch (write._tag) {
		case "AddDomain":
			return "addDomain"
		case "VerifyDomain":
			return "verifyDomain"
		case "RemoveDomain":
			return "removeDomain"
		case "SaveConnection":
			return write.mode === "create" ? "createConnection" : "updateConnection"
		case "SetEnforcement":
			return write.enforced ? "enforce" : "unenforce"
		case "DeleteConnection":
			return "deleteConnection"
		case "SetDirectoryState":
			return write.paused ? "pause" : "resume"
		case "DeleteDirectory":
			return "deleteDirectory"
		case "SetRoleMappings":
			return "saveMappings"
		case "AddBypass":
			return "addBypass"
		case "RemoveBypass":
			return "removeBypass"
	}
}

export class WriteSso extends Command.Service<WriteSso>()("sso/Write", {
	args: { write: SsoWrite },
	success: Msg,
	invalidates: () => [EnterpriseSsoTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(MapleInternalApiClient, (client) => ({ write }) => {
			const api = client.enterpriseSso
			const call = (() => {
				switch (write._tag) {
					case "AddDomain":
						return api.addDomain({ payload: new SsoAddDomainRequest({ domain: write.domain }) })
					case "VerifyDomain":
						return api.verifyDomain({ params: { domain: write.domain } })
					case "RemoveDomain":
						return api.removeDomain({ params: { domain: write.domain } })
					case "SaveConnection":
						return write.mode === "create"
							? api.createConnection({ payload: write.request })
							: api.updateConnection({ payload: write.request })
					case "SetEnforcement":
						return api.setEnforcement({
							payload: new SsoEnforcementRequest({ enforced: write.enforced }),
						})
					case "DeleteConnection":
						return api.deleteConnection()
					case "SetDirectoryState":
						return api.setDirectoryState({
							payload: new ScimDirectoryStateRequest({ paused: write.paused }),
						})
					case "DeleteDirectory":
						return api.deleteDirectory()
					case "SetRoleMappings":
						return api.setRoleMappings({
							payload: new ScimRoleMappingsRequest({ mappings: write.mappings }),
						})
					case "AddBypass":
						return api.addBypassUser({ payload: new SsoBypassRequest({ userId: write.userId }) })
					case "RemoveBypass":
						return api.removeBypassUser({ params: { userId: write.userId } })
				}
			})()
			const action = actionOf(write)
			return Effect.match(call, {
				onSuccess: () => Msg.SucceededWrite({ action }),
				onFailure: (error) => Msg.FailedWrite({ action, error: errorText(error) }),
			})
		}),
	)
}

/** Sets SCIM up or rotates its token: the only write that answers with the token, shown once. */
export class IssueScimToken extends Command.Service<IssueScimToken>()("sso/IssueScimToken", {
	args: { kind: Schema.Literals(["create", "rotate"]) },
	success: Msg,
	invalidates: () => [EnterpriseSsoTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(MapleInternalApiClient, (client) => ({ kind }) => {
			const action = kind === "create" ? "createDirectory" : "rotateToken"
			return Effect.match(
				kind === "create"
					? client.enterpriseSso.createDirectory()
					: client.enterpriseSso.rotateDirectoryToken(),
				{
					onSuccess: ({ token }) => Msg.SucceededIssueToken({ action, token }),
					onFailure: (error) => Msg.FailedWrite({ action, error: errorText(error) }),
				},
			)
		}),
	)
}

export const ADD_ON_PLANS = { sso: ENTERPRISE_SSO_ADDON_ID, scim: ENTERPRISE_SCIM_ADDON_ID } as const

/** Stripe's checkout returns to this tab; with a card on file the add-on attaches at once. */
export class AttachSsoAddOn extends Command.Service<AttachSsoAddOn>()("sso/AttachAddOn", {
	args: { addOn: AddOn },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ addOn }) =>
					Effect.sync(() => buildCheckoutSuccessUrl(window.location.href)).pipe(
						Effect.flatMap((successUrl) =>
							client.billing.attach({
								payload: new AttachRequest({ planId: ADD_ON_PLANS[addOn], successUrl }),
							}),
						),
						Effect.match({
							onSuccess: ({ paymentUrl }) =>
								Msg.AttachedAddOn({
									paymentUrl:
										paymentUrl === undefined || paymentUrl === null || paymentUrl === ""
											? null
											: paymentUrl,
								}),
							onFailure: (error) => Msg.FailedAttachAddOn({ error: errorText(error) }),
						}),
					),
		),
	)
}

export class OpenSsoAddOnCheckout extends Command.Service<OpenSsoAddOnCheckout>()("sso/OpenAddOnCheckout", {
	args: { url: Schema.String, addOn: AddOn },
}) {
	static readonly layer = this.toLayer(({ url, addOn }) =>
		trackProduct("plan_checkout_started", { plan_id: ADD_ON_PLANS[addOn] }).pipe(
			Effect.andThen(
				Effect.sync(() => {
					window.location.href = url
				}),
			),
		),
	)
}

/** Reads again: the document, and the members when they failed. */
export class RefreshSso extends Command.Service<RefreshSso>()("sso/Refresh", {
	args: { read: Schema.Literals(["document", "members", "both"]) },
	invalidates: ({ read }) =>
		read === "document"
			? [EnterpriseSsoTag]
			: read === "members"
				? [SsoMembersTag]
				: [EnterpriseSsoTag, SsoMembersTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
