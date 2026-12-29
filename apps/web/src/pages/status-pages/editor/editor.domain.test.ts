// The custom domain under Basic settings, as the Foldkit editor's scene tests drove it. Each DNS
// value's copy button is a child component; the `basic-domain-pending` parity baseline holds them.
import { Component } from "effect/ui"

import { Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { statusPage } from "../model/shared/test-pages"
import { ShowToast } from "../../../app-requests"
import { customDomain } from "../editor-states"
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

describe("custom domain", () => {
	it("leaving asks about a typed hostname until it is being saved", () => {
		const s = entered(BASIC).send(Msg.ChangedCustomDomain({ value: "status.acme.com" }))
		expect(s.subscriptions).toContain("blocking:true")
		s.send(Msg.SubmittedCustomDomain())
		expect(s.subscriptions).toContain("blocking:false")
		const cleared = entered(BASIC)
			.send(Msg.ChangedCustomDomain({ value: "status" }))
			.send(Msg.ChangedCustomDomain({ value: "" }))
		expect(cleared.subscriptions).toContain("blocking:false")
	})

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

	it("a waiting domain is read again each minute, and an active one is left alone", () => {
		const waiting = entered({ ...BASIC, customDomain: PENDING })
		waiting.subscription("editor-custom-domain-poll:true", Msg.TickedCustomDomainPoll())
		expect(pendingNames(waiting)).toContain("statusPageEditor/RefreshCustomDomain")
		const active = entered({
			...BASIC,
			customDomain: customDomain({ hostname: "status.acme.com", status: "active", dns_records: [] }),
		})
		expect(() =>
			active.subscription("editor-custom-domain-poll:true", Msg.TickedCustomDomainPoll()),
		).toThrow()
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
})
