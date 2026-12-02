// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Domains tab: the organization's verified domains, adding and proving one, and who joins from it. */
import { Html } from "@effect/ui/html"
import { Array as Arr, Option, String as Str } from "effect"
import { ShowToast } from "../../../app-requests"
import { ListDomains } from "../../../queries/settings-domains"
import { ReadClerkOrganization } from "../../../queries/settings-general"
import {
	AddDomain,
	AttemptDomainCode,
	RemoveDomain,
	RetryDomains,
	SendDomainCode,
	SetDomainEnrollment,
} from "./commands"
import {
	DOMAINS_TAB_ENTRY,
	DomainsTabEvents,
	DomainsTabMessage,
	DomainsTabModel,
	DomainsTabProps,
	decodeEnrollment,
	findDomain,
	isOnDomain,
	normalizeDomain,
} from "./model"
import { domainsTabView } from "./view"

export const DomainsTabDef = Html.component({
	name: "DomainsTab",
	props: DomainsTabProps,
	model: DomainsTabModel,
	message: DomainsTabMessage,
	events: DomainsTabEvents,
	queries: {
		org: { query: ReadClerkOrganization, args: ({ props }) => ({ orgId: props.orgId }) },
		domains: { query: ListDomains, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

type DomainsTabImpl = Parameters<typeof DomainsTabDef.make>[0]

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const verifyingOf = (row: { readonly id: string; readonly name: string; readonly email: string | null }) => ({
	verifying: { id: row.id, name: row.name, step: "email" as const, email: row.email ?? "" },
	emailDraft: row.email ?? "",
	codeDraft: "",
	isVerifyPending: false,
})

const update: DomainsTabImpl["update"] = {
	ClickedRetry: ($) => $.run(RetryDomains.make({})),
	ClickedAdd: ($) => $.evolve({ isAddOpenHere: true }),
	// Held open while the domain is being added, so its answer lands in the dialog that sent it.
	ClosedAdd: ($) =>
		$.model.isAdding ? $.model : $.evolve({ isAddOpenHere: false }).emit(DomainsTabEvents.ClosedAdd()),
	ChangedDomain: ($, { value }) => $.evolve({ domainDraft: value }),
	SubmittedAdd: ($) => {
		const name = normalizeDomain($.model.domainDraft)
		return $.model.isAdding || name.length === 0
			? $.model
			: $.evolve({ isAdding: true }).run(AddDomain.make({ name }))
	},
	// Straight on to proving it: an unverified domain does nothing yet. Clerk verifies at once when
	// the admin's own address is on the domain.
	SucceededAdd: ($, { id, name, isVerified, email }) => {
		const closed = $.evolve({ isAdding: false, domainDraft: "", isAddOpenHere: false }).emit(
			DomainsTabEvents.ClosedAdd(),
		)
		return isVerified
			? closed.run(toast("success", `${name} verified`))
			: closed.evolve(verifyingOf({ id, name, email }))
	},
	FailedAdd: ($, { error }) => $.evolve({ isAdding: false }).run(toast("error", error)),
	ClickedVerify: ($, { id }) =>
		Option.match(findDomain($.queries, id), {
			onNone: () => $.model,
			onSome: (row) =>
				$.evolve(verifyingOf({ id: row.id, name: row.name, email: row.affiliationEmail })),
		}),
	ClosedVerify: ($) => ($.model.isVerifyPending ? $.model : $.evolve({ verifying: null })),
	ChangedEmail: ($, { value }) => $.evolve({ emailDraft: value }),
	ChangedCode: ($, { value }) => $.evolve({ codeDraft: value }),
	SubmittedVerify: ($) => {
		const verifying = $.model.verifying
		if (verifying === null || $.model.isVerifyPending) return $.model
		if (verifying.step === "email") {
			const email = Str.trim($.model.emailDraft)
			return isOnDomain(email, verifying.name)
				? $.evolve({ isVerifyPending: true }).run(SendDomainCode.make({ id: verifying.id, email }))
				: $.model
		}
		const code = Str.trim($.model.codeDraft)
		return code.length === 0
			? $.model
			: $.evolve({ isVerifyPending: true }).run(
					AttemptDomainCode.make({ id: verifying.id, name: verifying.name, code }),
				)
	},
	SucceededSendCode: ($, { id, email }) => {
		const verifying = $.model.verifying
		return verifying === null || verifying.id !== id
			? $.model
			: $.evolve({
					isVerifyPending: false,
					verifying: { ...verifying, step: "code", email },
					codeDraft: "",
				}).run(toast("success", `Code sent to ${email}`))
	},
	FailedSendCode: ($, { id, error }) =>
		$.model.verifying?.id !== id
			? $.model
			: $.evolve({ isVerifyPending: false }).run(toast("error", error)),
	ClickedResendCode: ($) =>
		$.model.verifying === null || $.model.isVerifyPending
			? $.model
			: $.evolve({ isVerifyPending: true }).run(
					SendDomainCode.make({ id: $.model.verifying.id, email: $.model.verifying.email }),
				),
	ClickedChangeEmail: ($) =>
		$.model.verifying === null || $.model.isVerifyPending
			? $.model
			: $.evolve({ verifying: { ...$.model.verifying, step: "email" } }),
	SucceededAttemptCode: ($, { name }) =>
		$.evolve({ isVerifyPending: false, verifying: null }).run(toast("success", `${name} verified`)),
	FailedAttemptCode: ($, { id, error }) =>
		$.evolve({
			isVerifyPending: false,
			verifying: $.model.verifying?.id === id ? $.model.verifying : null,
		}).run(toast("error", error)),
	PickedEnrollment: ($, { id, value }) =>
		Option.match(Option.all([findDomain($.queries, id), decodeEnrollment(value)]), {
			onNone: () => $.model,
			onSome: ([row, next]) =>
				next === row.enrollment || $.model.savingEnrollment.includes(id)
					? $.model
					: $.evolve({ savingEnrollment: [...$.model.savingEnrollment, id] }).run(
							SetDomainEnrollment.make({ id, name: row.name, next }),
						),
		}),
	SucceededEnrollment: ($, { id, name, next }) =>
		$.evolve({ savingEnrollment: Arr.filter($.model.savingEnrollment, (row) => row !== id) }).run(
			toast(
				"success",
				next === "automatic_invitation"
					? `New people from ${name} are invited automatically`
					: `People from ${name} now need an invite`,
			),
		),
	// The select keeps showing what Clerk still holds.
	FailedEnrollment: ($, { id, error }) =>
		$.evolve({ savingEnrollment: Arr.filter($.model.savingEnrollment, (row) => row !== id) }).run(
			toast("error", error),
		),
	PickedRowAction: ($, { id, value }) =>
		Option.match(findDomain($.queries, id), {
			onNone: () => $.model,
			onSome: (row) =>
				value === "verify"
					? $.evolve(verifyingOf({ id: row.id, name: row.name, email: row.affiliationEmail }))
					: value === "remove"
						? $.evolve({ removing: { id, name: row.name }, isRemoveOpen: true })
						: $.model,
		}),
	ClosedRemove: ($) => ($.model.isRemoving ? $.model : $.evolve({ isRemoveOpen: false })),
	ClickedConfirmRemove: ($) =>
		$.model.removing === null || $.model.isRemoving
			? $.model
			: $.evolve({ isRemoving: true }).run(
					RemoveDomain.make({ id: $.model.removing.id, name: $.model.removing.name }),
				),
	SucceededRemove: ($, { name }) =>
		$.evolve({ isRemoving: false, isRemoveOpen: false, removing: null }).run(
			toast("success", `${name} removed`),
		),
	FailedRemove: ($, { error }) => $.evolve({ isRemoving: false }).run(toast("error", error)),
}

const view: DomainsTabImpl["view"] = (h, model) =>
	domainsTabView(h, { model, props: h.props, queries: h.queries })

export const DomainsTab = DomainsTabDef.make({ init: () => DOMAINS_TAB_ENTRY, update, view })

/** The tab entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededDomainsTab = (seed: Partial<DomainsTabModel>) =>
	DomainsTabDef.make({ init: () => ({ ...DOMAINS_TAB_ENTRY, ...seed }), update, view })

/** The tab's reads and writes, for the page that mounts it to provide (with the app requests). */
export const domainsTabLayers = [
	ListDomains.layer,
	AddDomain.layer,
	SendDomainCode.layer,
	AttemptDomainCode.layer,
	SetDomainEnrollment.layer,
	RemoveDomain.layer,
	RetryDomains.layer,
] as const
