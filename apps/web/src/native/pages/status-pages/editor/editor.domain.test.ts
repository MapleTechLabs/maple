// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The custom domain under Basic settings, as the Foldkit editor's scene tests drove it. Each DNS
// value's copy button is a child component; the `basic-domain-pending` parity baseline holds them.
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { statusPage } from "../../../../page/status-pages/shared/test-pages"
import { ShowToast } from "../../../app-requests"
import { customDomain, MEMBER } from "../editor-states"
import { RemoveEditorCustomDomain, SetEditorCustomDomain, CheckEditorCustomDomain } from "./commands-writes"
import {
	argsOf,
	countOf,
	drawn,
	entered,
	pendingNames,
	propsOf,
	role,
	run,
	text,
	toastsOf,
} from "./editor-test-kit"
import { EditorMessage as Msg } from "./messages"
import { customDomainOf } from "./reads"

const BASIC = { tab: "settings", section: "basic" } as const
const ADVANCED = { tab: "settings", section: "advanced" } as const

const PENDING = customDomain({
	hostname: "status.acme.com",
	status: "pending_dns",
	dns_records: [
		{ type: "CNAME", name: "status.acme.com", value: "status-domains.maple.dev", purpose: "routing" },
		{
			type: "TXT",
			name: "_cf-custom-hostname.status.acme.com",
			value: "4d0b9f6e-owner",
			purpose: "ownership",
		},
	],
	last_error: "custom hostname does not CNAME to this zone.",
	created_at: "2026-10-01T12:00:00.000Z",
})

/** A new claim: nothing is set up until its ownership record is found. */
const UNPROVEN = customDomain({
	hostname: "status.acme.com",
	status: "pending_dns",
	dns_records: [
		{ type: "CNAME", name: "status.acme.com", value: "status-domains.maple.dev", purpose: "routing" },
		{
			type: "TXT",
			name: "_maple-challenge.status.acme.com",
			value: "maple-status-page=1c2ba8fdad86fbbe9cdd85449b0e85c6",
			purpose: "ownership",
		},
	],
	created_at: "2026-10-01T12:00:00.000Z",
})

const OWNERSHIP_NOTE =
	"Add both records below at your DNS provider: the CNAME points the domain at Maple and the TXT record proves you own it. You can remove the TXT record once the domain is active. Maple checks every minute for the first hour, then every ten minutes."

describe("custom domain", () => {
	it("adding a domain sends the hostname as typed, normalized, then shows the DNS records to add", () => {
		const s = entered(BASIC)
			.send(Msg.ChangedCustomDomain({ value: " Status.Acme.com " }))
			.send(Msg.SubmittedCustomDomain())
		expect(argsOf(s, "statusPageEditor/SetCustomDomain")).toEqual({
			pageId: statusPage().id,
			hostname: "status.acme.com",
		})
		s.resolve(SetEditorCustomDomain, Msg.SucceededSetCustomDomain({ domain: PENDING }))
		return expect(
			run(
				Effect.gen(function* () {
					const before = yield* drawn(entered(BASIC).model, BASIC)
					before.expect(role("button", { name: "Add domain" })).toBeDisabled()
					before.type(role("textbox", { name: "Hostname" }), " Status.Acme.com ")
					before.submit(role("form", { name: "Custom domain" }))
					before.expectExact(
						SetEditorCustomDomain.make({ pageId: statusPage().id, hostname: "status.acme.com" }),
					)
					before.resolve(SetEditorCustomDomain, Msg.SucceededSetCustomDomain({ domain: PENDING }))
					before.expect(text("Waiting for DNS")).toExist()
					before.expect(text("status-domains.maple.dev")).toExist()
					before.expect(text("_cf-custom-hostname.status.acme.com")).toExist()
					before.expect(text("custom hostname does not CNAME to this zone.")).toExist()
					before.expect(role("button", { name: "Check now" })).toExist()
					before.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a new domain asks for the CNAME and the ownership record", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered({ ...BASIC, customDomain: UNPROVEN }).model, {
						...BASIC,
						customDomain: UNPROVEN,
					})
					s.expect(text("Waiting for DNS")).toExist()
					s.expect(text(OWNERSHIP_NOTE)).toExist()
					s.expect(text("_maple-challenge.status.acme.com")).toExist()
					s.expect(text("maple-status-page=1c2ba8fdad86fbbe9cdd85449b0e85c6")).toExist()
					s.expect(text("Proves you own the domain (needed until it is active)")).toExist()
					// Once the record is found, the hostname's own optional record keeps its label.
					const found = yield* drawn(entered({ ...BASIC, customDomain: PENDING }).model, {
						...BASIC,
						customDomain: PENDING,
					})
					found.expect(text(OWNERSHIP_NOTE)).toBeAbsent()
					found.expect(text("Proves you own it (optional with the CNAME in place)")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a hostname held by a claim nobody proved shows the record that claims it", () => {
		const message =
			"status.acme.com is held by another status page that has not proved it owns the domain. To claim it, add a TXT record named _maple-challenge.status.acme.com with the value maple-status-page=1c2ba8fdad86fbbe9cdd85449b0e85c6 at your DNS provider, then add the domain again."
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(BASIC).model, BASIC)
					s.type(role("textbox", { name: "Hostname" }), "status.acme.com")
					s.submit(role("form", { name: "Custom domain" }))
					s.resolve(
						SetEditorCustomDomain,
						Msg.FailedSetCustomDomain({
							failure: { ...toLoadFailure(new Error(message)), message, retryable: false },
						}),
					)
					s.expect(text(message)).toExist()
					s.expect(role("textbox", { name: "Hostname" })).toHaveAttribute("aria-invalid", "true")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an apex, an IP or a Maple hostname is refused before it is sent", () =>
		expect(
			run(
				Effect.gen(function* () {
					for (const hostname of ["acme.com", "10.0.0.1", "status.maple.dev"]) {
						const s = yield* drawn(entered(BASIC).model, BASIC)
						s.type(role("textbox", { name: "Hostname" }), hostname)
						s.expect(role("button", { name: "Add domain" })).toBeDisabled()
						s.expect(role("textbox", { name: "Hostname" })).toHaveAttribute(
							"aria-invalid",
							"true",
						)
					}
				}),
			),
		).resolves.toBeUndefined())

	it("Check now asks Cloudflare again and an active domain becomes the page's address", () => {
		const fixture = { ...BASIC, customDomain: PENDING }
		const s = entered(fixture).send(Msg.ClickedCheckCustomDomain())
		expect(argsOf(s, "statusPageEditor/CheckCustomDomain")).toEqual({ pageId: statusPage().id })
		const active = customDomain({
			hostname: "status.acme.com",
			status: "active",
			dns_records: [PENDING.dns_records[0]!],
		})
		s.resolve(CheckEditorCustomDomain, Msg.SucceededCheckCustomDomain({ domain: active }))
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(s.model, fixture)
					scene.expect(text("Active")).toExist()
					scene
						.expect(role("link", { name: "https://status.acme.com" }))
						.toHaveAttribute("href", "https://status.acme.com")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed domain says what went wrong", () => {
		const fixture = {
			...BASIC,
			customDomain: customDomain({
				hostname: "status.acme.com",
				status: "failed",
				last_error: "The hostname no longer points at Maple. Check its CNAME record.",
			}),
		}
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(fixture).model, fixture)
					s.expect(text("Needs attention")).toExist()
					s.expect(
						text("The hostname no longer points at Maple. Check its CNAME record."),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("removing the domain asks first, then removes it once", () => {
		const fixture = { ...BASIC, customDomain: PENDING }
		const s = entered(fixture).send(Msg.ClickedRemoveCustomDomain())
		expect(s.model.isRemoveDomainOpen).toBe(true)
		expect(pendingNames(s)).not.toContain("statusPageEditor/RemoveCustomDomain")
		s.send(Msg.ClickedConfirmRemoveCustomDomain())
		expect(argsOf(s, "statusPageEditor/RemoveCustomDomain")).toEqual({ pageId: statusPage().id })
		// A second confirm while the first is in flight sends nothing.
		s.keepPending(RemoveEditorCustomDomain).send(Msg.ClickedConfirmRemoveCustomDomain())
		expect(countOf(s, "statusPageEditor/RemoveCustomDomain")).toBe(1)
		s.resolve(RemoveEditorCustomDomain, Msg.SucceededRemoveCustomDomain({ domain: customDomain() }))
		expect(s.model.customDomainFailure).toBeNull()
		expect(s.model.isRemoveDomainOpen).toBe(false)
		expect(toastsOf(s)).toContainEqual({
			type: "success",
			title: "Custom domain removed",
			description: "",
		})
		const ctx = { model: s.model, props: propsOf(fixture), queries: s.queries }
		expect(Option.getOrNull(customDomainOf(ctx))?.hostname).toBeNull()
	})

	it("an internal page takes no custom domain, and has no break-glass token to issue", () => {
		const internal = { ...BASIC, page: statusPage({ visibility: "internal" }) }
		const advanced = { ...ADVANCED, page: statusPage({ visibility: "internal" }) }
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(internal).model, internal)
					s.expect(role("textbox", { name: "Hostname" })).toBeDisabled()
					s.expect(role("button", { name: "Add domain" })).toBeDisabled()
					s.expect(
						text(
							"An internal page has no public address. Make it public or password-protected first.",
						),
					).toExist()
					const token = yield* drawn(entered(advanced).model, advanced)
					token.expect(role("region", { name: "Break-glass token" })).toBeAbsent()
					token.expect(role("button", { name: "Issue token" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("members see the domain and its records with its controls locked", () => {
		const fixture = { ...BASIC, grants: MEMBER, customDomain: PENDING }
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(fixture).model, fixture)
					s.expect(text("_cf-custom-hostname.status.acme.com")).toExist()
					s.expect(role("textbox", { name: "Hostname" })).toBeDisabled()
					s.expect(role("button", { name: "Check now" })).toBeDisabled()
					s.expect(role("button", { name: "Remove" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a deployment without custom domains says so instead of the form", () => {
		const fixture = { ...BASIC, customDomain: customDomain({ available: false, cname_target: null }) }
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(fixture).model, fixture)
					s.expect(text("Custom domains are unavailable on this Maple deployment.")).toExist()
					s.expect(role("textbox", { name: "Hostname" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
