// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Domains tab's props, Model, messages and events, and what its view and update derive. */
import { UiSchema } from "@effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, pipe, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { OrgInfo } from "../../../queries/settings-general"
import type { DomainRow } from "../../../queries/settings-domains"

/**
 * The modes this tab offers. `automatic_suggestion` files membership requests the dashboard has
 * no page to approve; a domain already on it shows so, and can be moved off it.
 */
export const Enrollment = Schema.Literals(["automatic_invitation", "manual_invitation"])
export type Enrollment = typeof Enrollment.Type
export const ENROLLMENTS = Enrollment.literals

export const DomainsTabProps = Schema.Struct({
	orgId: Schema.String,
	/** The add dialog, held open by the page header's button. */
	isAddOpen: Schema.Boolean,
})
export type DomainsTabProps = typeof DomainsTabProps.Type

/** The verify dialog: the address step, then the code step once Clerk has sent one. */
export const Verifying = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	step: Schema.Literals(["email", "code"]),
	email: Schema.String,
})
export type Verifying = typeof Verifying.Type

export const DomainsTabModel = Schema.Struct({
	/** The empty state's own Add domain holds the dialog open; the header's button holds it through props. */
	isAddOpenHere: Schema.Boolean,
	domainDraft: Schema.String,
	isAdding: Schema.Boolean,
	verifying: Schema.NullOr(Verifying),
	emailDraft: Schema.String,
	codeDraft: Schema.String,
	isVerifyPending: Schema.Boolean,
	savingEnrollment: Schema.Array(Schema.String),
	removing: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
	isRemoveOpen: Schema.Boolean,
	isRemoving: Schema.Boolean,
})
export type DomainsTabModel = typeof DomainsTabModel.Type

export const DOMAINS_TAB_ENTRY: DomainsTabModel = {
	isAddOpenHere: false,
	domainDraft: "",
	isAdding: false,
	verifying: null,
	emailDraft: "",
	codeDraft: "",
	isVerifyPending: false,
	savingEnrollment: [],
	removing: null,
	isRemoveOpen: false,
	isRemoving: false,
}

const failed = { error: Schema.String }

export const DomainsTabMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedAdd: {},
	ClosedAdd: {},
	ChangedDomain: { value: Schema.String },
	SubmittedAdd: {},
	SucceededAdd: {
		id: Schema.String,
		name: Schema.String,
		isVerified: Schema.Boolean,
		email: Schema.NullOr(Schema.String),
	},
	FailedAdd: failed,
	ClickedVerify: { id: Schema.String },
	ClosedVerify: {},
	ChangedEmail: { value: Schema.String },
	ChangedCode: { value: Schema.String },
	SubmittedVerify: {},
	SucceededSendCode: { id: Schema.String, email: Schema.String },
	FailedSendCode: { id: Schema.String, error: Schema.String },
	ClickedResendCode: {},
	ClickedChangeEmail: {},
	SucceededAttemptCode: { id: Schema.String, name: Schema.String },
	FailedAttemptCode: { id: Schema.String, error: Schema.String },
	PickedEnrollment: { id: Schema.String, value: Schema.String },
	SucceededEnrollment: { id: Schema.String, name: Schema.String, next: Enrollment },
	FailedEnrollment: { id: Schema.String, error: Schema.String },
	PickedRowAction: { id: Schema.String, value: Schema.String },
	ClosedRemove: {},
	ClickedConfirmRemove: {},
	SucceededRemove: { name: Schema.String },
	FailedRemove: failed,
})
export type DomainsTabMessage = typeof DomainsTabMessage.Type

/** The add dialog closed: the page stops holding it open. */
export const DomainsTabEvents = UiSchema.TaggedEnum({ ClosedAdd: {} })
export type DomainsTabEvents = typeof DomainsTabEvents.Type

export type DomainsQueries = Readonly<{
	org: AsyncResult.AsyncResult<OrgInfo | null, LoadFailure>
	domains: AsyncResult.AsyncResult<ReadonlyArray<DomainRow>, LoadFailure>
}>

export const isAddOpen = (model: DomainsTabModel, props: DomainsTabProps): boolean =>
	props.isAddOpen || model.isAddOpenHere

export const domainsOf = (queries: Pick<DomainsQueries, "domains">): ReadonlyArray<DomainRow> =>
	AsyncResult.isSuccess(queries.domains) ? queries.domains.value : []

export const findDomain = (queries: Pick<DomainsQueries, "domains">, id: string) =>
	Arr.findFirst(domainsOf(queries), (row) => row.id === id)

/** `Acme.com.`, `ops@acme.com` and `https://acme.com/?to=a@b.com` all mean `acme.com`. */
export const normalizeDomain = (raw: string): string =>
	pipe(
		Str.toLowerCase(Str.trim(raw)),
		Str.replace(/^https?:\/\//, ""),
		// The path goes before the `@` split, so an address in a query never becomes the domain.
		Str.replace(/[/?#].*$/, ""),
		Str.replace(/^.*@/, ""),
		Str.replace(/\.$/, ""),
	)

/** The address must be on the domain itself; Clerk refuses any other. */
export const isOnDomain = (email: string, domain: string): boolean =>
	Str.endsWith(`@${domain}`)(Str.toLowerCase(Str.trim(email)))

export const decodeEnrollment = (value: string) => Schema.decodeUnknownOption(Enrollment)(value)
