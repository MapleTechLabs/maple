// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { AddDomain, AttemptDomainCode, RemoveDomain, SendDomainCode, SetDomainEnrollment } from "./commands"
import { DomainsTab } from "./DomainsTab"
import { fixtureDomains } from "./fixture-domains"
import { DomainsTabEvents, DomainsTabMessage as Msg, isOnDomain, normalizeDomain } from "./model"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const ACME = { id: "org_parity", name: "Acme", hasImage: false, region: "us" as const }
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const loaded = (isAddOpen = false) =>
	Effect.gen(function* () {
		const s = yield* Story.make(DomainsTab, { orgId: "org_parity", isAddOpen })
		s.loaded("org", ACME)
		s.loaded("domains", fixtureDomains())
		return s
	})

describe("Domains tab", () => {
	it("an address, a URL or a trailing dot all mean the bare domain", () => {
		expect(normalizeDomain(" Ops@Acme.com ")).toBe("acme.com")
		expect(normalizeDomain("https://acme.com/?to=a@b.com")).toBe("acme.com")
		expect(normalizeDomain("Acme.com.")).toBe("acme.com")
		expect(isOnDomain("ops@acme.com", "acme.com")).toBe(true)
		expect(isOnDomain("ops@notacme.com", "acme.com")).toBe(false)
	})

	it("an added domain goes straight on to proving it, then verifies with the code", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded(true)
				s.send(Msg.ChangedDomain({ value: "https://Staging.Acme.dev/" }))
				s.send(Msg.SubmittedAdd()).expectExact(AddDomain)
				expect(argsOf(s)).toEqual({ name: "staging.acme.dev" })
				s.resolve(
					AddDomain,
					Msg.SucceededAdd({
						id: "dom_new",
						name: "staging.acme.dev",
						isVerified: false,
						email: null,
					}),
				).emitted(DomainsTabEvents.ClosedAdd())
				expect(s.model.verifying).toMatchObject({ id: "dom_new", step: "email" })
				// An address off the domain is not sent.
				s.send(Msg.ChangedEmail({ value: "me@gmail.com" }))
				s.send(Msg.SubmittedVerify()).expectNone()
				s.send(Msg.ChangedEmail({ value: "ops@staging.acme.dev" }))
				s.send(Msg.SubmittedVerify()).expectExact(SendDomainCode)
				s.resolve(
					SendDomainCode,
					Msg.SucceededSendCode({ id: "dom_new", email: "ops@staging.acme.dev" }),
				)
				s.resolve(ShowToast, Component.noop)
				expect(s.model.verifying?.step).toBe("code")
				s.send(Msg.ChangedCode({ value: " 123456 " }))
				s.send(Msg.SubmittedVerify()).expectExact(AttemptDomainCode)
				expect(argsOf(s)).toEqual({ id: "dom_new", name: "staging.acme.dev", code: "123456" })
				s.resolve(
					AttemptDomainCode,
					Msg.SucceededAttemptCode({ id: "dom_new", name: "staging.acme.dev" }),
				)
				expect(argsOf(s)).toMatchObject({ type: "success", title: "staging.acme.dev verified" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.verifying).toBeNull()
			}),
		))

	it("a domain Clerk verifies at once only toasts", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded(true)
				s.send(Msg.ChangedDomain({ value: "acme.org" }))
				s.send(Msg.SubmittedAdd()).expectExact(AddDomain)
				s.resolve(
					AddDomain,
					Msg.SucceededAdd({
						id: "dom_org",
						name: "acme.org",
						isVerified: true,
						email: "ada@acme.org",
					}),
				).emitted(DomainsTabEvents.ClosedAdd())
				s.resolve(ShowToast, Component.noop)
				expect(s.model.verifying).toBeNull()
			}),
		))

	it("who joins saves once per domain, and turning auto-invite off says so", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedEnrollment({ id: "dom_acme", value: "manual_invitation" })).expectExact(
					SetDomainEnrollment,
				)
				s.keepPending(SetDomainEnrollment)
				s.send(Msg.PickedEnrollment({ id: "dom_acme", value: "automatic_invitation" }))
				expect(s.pending).toHaveLength(1)
				s.resolve(
					SetDomainEnrollment,
					Msg.SucceededEnrollment({ id: "dom_acme", name: "acme.com", next: "manual_invitation" }),
				)
				expect(argsOf(s)).toMatchObject({ title: "People from acme.com now need an invite" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.savingEnrollment).toEqual([])
			}),
		))

	it("a removed domain toasts; a failed removal keeps the dialog open", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedRowAction({ id: "dom_acme", value: "remove" }))
				s.send(Msg.ClickedConfirmRemove()).expectExact(RemoveDomain)
				s.resolve(RemoveDomain, Msg.FailedRemove({ error: "Clerk is down" }))
				s.resolve(ShowToast, Component.noop)
				expect(s.model.isRemoveOpen).toBe(true)
				s.send(Msg.ClickedConfirmRemove()).expectExact(RemoveDomain)
				s.resolve(RemoveDomain, Msg.SucceededRemove({ name: "acme.com" }))
				s.resolve(ShowToast, Component.noop)
				expect(s.model.isRemoveOpen).toBe(false)
			}),
		))
})
