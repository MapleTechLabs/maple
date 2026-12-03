// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Domains tab's writes through clerk-js; each one reads the domain list again. */
import { Command } from "@effect/ui"
import { Array as Arr, Effect, Option, Schema } from "effect"
import {
	ClerkActionError,
	type ClerkOrganizationDomainResource,
	clerkTry,
	currentClerkOrganization,
} from "../../../../platform/clerk"
import { DomainsTag, domainsPage, toDomainRow } from "../../../queries/settings-domains"
import { DomainsTabMessage as Msg, Enrollment } from "./model"

const withDomain = <A>(
	id: string,
	use: (domain: ClerkOrganizationDomainResource) => Effect.Effect<A, ClerkActionError>,
) =>
	domainsPage.pipe(
		Effect.flatMap((page) =>
			Option.match(
				Arr.findFirst(page.data, (domain) => domain.id === id),
				{
					onNone: () =>
						Effect.fail(
							new ClerkActionError({ message: "That domain was removed", cause: undefined }),
						),
					onSome: use,
				},
			),
		),
	)

export class AddDomain extends Command.Service<AddDomain>()("domains/AddDomain", {
	args: { name: Schema.String },
	success: Msg,
	invalidates: () => [DomainsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ name }) =>
			currentClerkOrganization.pipe(
				Effect.flatMap((organization) =>
					clerkTry("Couldn't add domain", () => organization.createDomain(name)),
				),
				Effect.match({
					onSuccess: (domain) => {
						const row = toDomainRow(domain)
						return Msg.SucceededAdd({
							id: row.id,
							name: row.name,
							isVerified: row.isVerified,
							email: row.affiliationEmail,
						})
					},
					onFailure: (error) => Msg.FailedAdd({ error: error.message }),
				}),
			),
		),
	)
}

export class SendDomainCode extends Command.Service<SendDomainCode>()("domains/SendCode", {
	args: { id: Schema.String, email: Schema.String },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ id, email }) =>
			withDomain(id, (domain) =>
				clerkTry("Couldn't send the code", () =>
					domain.prepareAffiliationVerification({ affiliationEmailAddress: email }),
				),
			).pipe(
				Effect.match({
					onSuccess: () => Msg.SucceededSendCode({ id, email }),
					onFailure: (error) => Msg.FailedSendCode({ id, error: error.message }),
				}),
			),
		),
	)
}

export class AttemptDomainCode extends Command.Service<AttemptDomainCode>()("domains/AttemptCode", {
	args: { id: Schema.String, name: Schema.String, code: Schema.String },
	success: Msg,
	invalidates: () => [DomainsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ id, name, code }) =>
			withDomain(id, (domain) =>
				clerkTry("That code didn't work", () => domain.attemptAffiliationVerification({ code })),
			).pipe(
				Effect.match({
					onSuccess: () => Msg.SucceededAttemptCode({ id, name }),
					onFailure: (error) => Msg.FailedAttemptCode({ id, error: error.message }),
				}),
			),
		),
	)
}

/** Turning auto-invite off also withdraws the invitations it already sent. */
export class SetDomainEnrollment extends Command.Service<SetDomainEnrollment>()("domains/SetEnrollment", {
	args: { id: Schema.String, name: Schema.String, next: Enrollment },
	success: Msg,
	invalidates: () => [DomainsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ id, name, next }) =>
			withDomain(id, (domain) =>
				clerkTry("Couldn't change who joins", () =>
					domain.updateEnrollmentMode({
						enrollmentMode: next,
						deletePending: next === "manual_invitation",
					}),
				),
			).pipe(
				Effect.match({
					onSuccess: () => Msg.SucceededEnrollment({ id, name, next }),
					onFailure: (error) => Msg.FailedEnrollment({ id, error: error.message }),
				}),
			),
		),
	)
}

export class RemoveDomain extends Command.Service<RemoveDomain>()("domains/RemoveDomain", {
	args: { id: Schema.String, name: Schema.String },
	success: Msg,
	invalidates: () => [DomainsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ id, name }) =>
			withDomain(id, (domain) => clerkTry("Couldn't remove domain", () => domain.delete())).pipe(
				Effect.match({
					onSuccess: () => Msg.SucceededRemove({ name }),
					onFailure: (error) => Msg.FailedRemove({ error: error.message }),
				}),
			),
		),
	)
}

export class RetryDomains extends Command.Service<RetryDomains>()("domains/Retry", {
	invalidates: () => [DomainsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
