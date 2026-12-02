import { OrgId } from "@maple/domain"
import { SearchConsoleAvailableSitesResponse, SearchConsoleIntegrationStatus } from "@maple/domain/http"
import { Result, Schema, Array as Arr } from "effect"
import { expect as expectView, given, role, scene, text, withViewInputs } from "foldkit/scene"
import { describe, expect, test } from "vitest"
import { type PageContext } from "../contract"
import { Message } from "./message"
import { SearchConsoleMessage } from "./search-console"
import type { Model } from "./model"
import { init, update } from "./update"
import { view as pageView } from "./view"

const orgId = Schema.decodeSync(OrgId)("org_acme")
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const view = withViewInputs(pageView, { context })()
const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)

/** Search Console module messages, as the hub carries them. */
const sc = {
	CompletedLoadSites: (fields: Parameters<typeof SearchConsoleMessage.CompletedLoadSites>[0]) =>
		Message.GotSearchConsoleMessage({ message: SearchConsoleMessage.CompletedLoadSites(fields) }),
	ToggledSite: (fields: Parameters<typeof SearchConsoleMessage.ToggledSite>[0]) =>
		Message.GotSearchConsoleMessage({ message: SearchConsoleMessage.ToggledSite(fields) }),
	ClickedSave: () => Message.GotSearchConsoleMessage({ message: SearchConsoleMessage.ClickedSave() }),
	CompletedSave: (fields: Parameters<typeof SearchConsoleMessage.CompletedSave>[0]) =>
		Message.GotSearchConsoleMessage({ message: SearchConsoleMessage.CompletedSave(fields) }),
	CompletedPrime: () => Message.GotSearchConsoleMessage({ message: SearchConsoleMessage.CompletedPrime() }),
}

const status = (fields: {
	connected: boolean
	configured?: boolean
	enabled?: ReadonlyArray<string>
	lastError?: string
	accountEmail?: string
}) =>
	Schema.decodeSync(SearchConsoleIntegrationStatus)({
		configured: fields.configured ?? true,
		connected: fields.connected,
		accountEmail: fields.connected ? (fields.accountEmail ?? "owner@acme.dev") : null,
		connectedByUserId: null,
		revoked: false,
		sites: Arr.map(fields.enabled ?? [], (siteUrl, index) => ({
			id: `0190f2b3-0000-7000-8000-00000000000${index}`,
			siteUrl,
			permissionLevel: "siteOwner",
			enabled: true,
			watermarkDate: null,
			backfillDate: null,
			lastSyncedAt: null,
			lastError: fields.lastError ?? null,
		})),
	})

const SITES = Schema.decodeSync(SearchConsoleAvailableSitesResponse)({
	sites: [
		{
			siteUrl: "https://blog.acme.dev/",
			permissionLevel: "siteFullUser",
			selectable: true,
			enabled: false,
		},
		{ siteUrl: "sc-domain:acme.dev", permissionLevel: "siteOwner", selectable: true, enabled: true },
	],
})

const OTHER_ACCOUNT_SITES = Schema.decodeSync(SearchConsoleAvailableSitesResponse)({
	sites: [
		{ siteUrl: "sc-domain:globex.dev", permissionLevel: "siteOwner", selectable: true, enabled: false },
	],
})

const statusRead = (model: Model, loaded: SearchConsoleIntegrationStatus) =>
	pageUpdate(
		model,
		Message.CompletedLoadSearchConsole({
			key: model.statuses.searchConsole.key ?? "",
			result: Result.succeed(loaded),
		}),
	)

const entered = (loaded: SearchConsoleIntegrationStatus) => {
	const model = init({ search: { integration: "google-search-console" } }, context).model
	return pageUpdate(
		model,
		Message.CompletedLoadSearchConsole({
			key: model.statuses.searchConsole.key ?? "",
			result: Result.succeed(loaded),
		}),
	)
}

const withSites = (loaded: SearchConsoleIntegrationStatus) => {
	const step = entered(loaded)
	return pageUpdate(
		step.model,
		sc.CompletedLoadSites({
			key: step.model.searchConsoleCard.sites.key ?? "",
			result: Result.succeed(SITES),
		}),
	).model
}

describe("google search console card", () => {
	test("an unconnected org gets the connect button and no property read", () => {
		const step = entered(status({ connected: false }))
		expect(names(step.commands)).toEqual([])
		scene(
			{ update: pageUpdate, view },
			given(step.model),
			expectView(role("button", { name: "Connect Google" })).toExist(),
		)
	})

	test("the card stays connecting from the click until the re-read shows the grant", () => {
		const idle = entered(status({ connected: false })).model
		const clicked = pageUpdate(idle, Message.ClickedConnect()).model
		const started = pageUpdate(clicked, Message.SucceededStartConnect({ attempt: 1 })).model
		const returned = pageUpdate(
			started,
			Message.ReceivedConnectMessage({
				provider: "google-search-console",
				status: "success",
				message: null,
			}),
		).model
		const closed = pageUpdate(returned, Message.ClosedConnectPopup({ attempt: 1 })).model
		// The popup is gone but the status re-read is still out: a slow one used to leave the old card idle.
		Arr.forEach([started, returned, closed], (model) =>
			scene(
				{ update: pageUpdate, view },
				given(model),
				expectView(role("button", { name: "Connecting to Google" })).toBeDisabled(),
				expectView(role("button", { name: "Connect Google" })).not.toExist(),
			),
		)
		scene(
			{ update: pageUpdate, view },
			given(statusRead(closed, status({ connected: true })).model),
			expectView(text("Properties to import")).toExist(),
		)
	})

	test("a reconnect primes an import, so the kept properties drop the old grant's error now", () => {
		const revoked = entered(status({ connected: true, enabled: ["sc-domain:acme.dev"] })).model
		const clicked = pageUpdate(revoked, Message.ClickedConnect()).model
		const started = pageUpdate(clicked, Message.SucceededStartConnect({ attempt: 1 })).model
		const returned = pageUpdate(
			started,
			Message.ReceivedConnectMessage({
				provider: "google-search-console",
				status: "success",
				message: null,
			}),
		)
		expect(names(returned.commands)).toContain("PrimeSearchConsole")
		const primed = pageUpdate(returned.model, sc.CompletedPrime())
		expect(names(primed.commands)).toEqual(["LoadIntegrationsSearchConsoleStatus"])
	})

	test("a deployment without the OAuth client says so and cannot connect", () => {
		scene(
			{ update: pageUpdate, view },
			given(entered(status({ connected: false, configured: false })).model),
			expectView(text(/not configured for this Maple deployment/)).toExist(),
		)
	})

	test("a connected org reads its properties and lists them with their saved choice", () => {
		const step = entered(status({ connected: true, enabled: ["sc-domain:acme.dev"] }))
		expect(names(step.commands)).toEqual(["FetchSearchConsoleSites"])
		scene(
			{ update: pageUpdate, view },
			given(withSites(status({ connected: true, enabled: ["sc-domain:acme.dev"] }))),
			expectView(role("checkbox", { name: "acme.dev (domain)" })).toBeChecked(),
			expectView(role("checkbox", { name: "https://blog.acme.dev/" })).not.toBeChecked(),
		)
	})

	test("a viewer who cannot manage sees what is imported, and Google's list is not read for them", () => {
		const initial = init({ search: { integration: "google-search-console" } }, context).model
		const viewer = pageUpdate(
			initial,
			Message.CompletedLoadSession({ grants: [], hasDataSources: false }),
		).model
		const step = statusRead(viewer, status({ connected: true, enabled: ["sc-domain:acme.dev"] }))
		expect(names(step.commands)).toEqual([])
		scene(
			{ update: pageUpdate, view },
			given(step.model),
			expectView(role("checkbox", { name: "acme.dev (domain)" })).toBeChecked(),
			expectView(role("checkbox", { name: "acme.dev (domain)" })).toBeDisabled(),
			expectView(text(/Couldn't load your Search Console properties/)).not.toExist(),
		)
		// The grants may answer after the status: the list is read once the viewer is known to manage.
		const manager = pageUpdate(
			step.model,
			Message.CompletedLoadSession({ grants: ["integrations:manage"], hasDataSources: false }),
		)
		expect(names(manager.commands)).toEqual(["FetchSearchConsoleSites"])
	})

	test("saving sends the toggled selection once, then re-reads the status", () => {
		const loaded = withSites(status({ connected: true, enabled: ["sc-domain:acme.dev"] }))
		const toggled = pageUpdate(loaded, sc.ToggledSite({ siteUrl: "https://blog.acme.dev/" })).model
		expect(toggled.searchConsoleCard.draft).toEqual(["sc-domain:acme.dev", "https://blog.acme.dev/"])
		const saving = pageUpdate(toggled, sc.ClickedSave())
		expect(names(saving.commands)).toEqual(["SaveSearchConsoleSites"])
		expect(names(pageUpdate(saving.model, sc.ClickedSave()).commands)).toEqual([])
		const saved = pageUpdate(saving.model, sc.CompletedSave({ failure: null }))
		expect(names(saved.commands)).toContain("LoadIntegrationsSearchConsoleStatus")
		// The draft holds until the re-read lands, so the checkboxes don't flick back meanwhile.
		scene(
			{ update: pageUpdate, view },
			given(saved.model),
			expectView(role("checkbox", { name: "https://blog.acme.dev/" })).toBeChecked(),
		)
		const reread = pageUpdate(
			saved.model,
			Message.CompletedLoadSearchConsole({
				key: saved.model.statuses.searchConsole.key ?? "",
				result: Result.succeed(
					status({ connected: true, enabled: ["sc-domain:acme.dev", "https://blog.acme.dev/"] }),
				),
			}),
		)
		expect(reread.model.searchConsoleCard.draft).toBeNull()
		scene(
			{ update: pageUpdate, view },
			given(reread.model),
			expectView(role("checkbox", { name: "https://blog.acme.dev/" })).toBeChecked(),
			expectView(role("checkbox", { name: "acme.dev (domain)" })).toBeChecked(),
		)
	})

	test("a save primes the first import, and its end re-reads the status", () => {
		const loaded = withSites(status({ connected: true, enabled: [] }))
		const toggled = pageUpdate(loaded, sc.ToggledSite({ siteUrl: "sc-domain:acme.dev" }))
		const saving = pageUpdate(toggled.model, sc.ClickedSave())
		const saved = pageUpdate(saving.model, sc.CompletedSave({ failure: null }))
		expect(names(saved.commands)).toContain("PrimeSearchConsole")
		const settled = statusRead(saved.model, status({ connected: true, enabled: ["sc-domain:acme.dev"] }))
		// Success or failure alike: the prime's end asks for a fresh status, with no toast.
		const primed = pageUpdate(settled.model, sc.CompletedPrime())
		expect(names(primed.commands)).toEqual(["LoadIntegrationsSearchConsoleStatus"])
		expect(primed.outMessage).toBeUndefined()
		const reread = statusRead(primed.model, status({ connected: true, enabled: ["sc-domain:acme.dev"] }))
		scene(
			{ update: pageUpdate, view },
			given(reread.model),
			expectView(role("checkbox", { name: "acme.dev (domain)" })).toBeChecked(),
		)
	})

	test("a saved property the account lost is dropped from the selection, named, and saved away", () => {
		const loaded = withSites(
			status({ connected: true, enabled: ["sc-domain:acme.dev", "sc-domain:gone.dev"] }),
		)
		scene(
			{ update: pageUpdate, view },
			given(loaded),
			expectView(text(/saving stops importing gone\.dev \(domain\)/)).toExist(),
			expectView(role("button", { name: "Save properties" })).toBeEnabled(),
		)
		const saving = pageUpdate(loaded, sc.ClickedSave())
		expect(saving.commands?.[0]?.args).toEqual({ siteUrls: ["sc-domain:acme.dev"] })
	})

	test("reconnecting as another Google account lists that account's properties, with no stale draft", () => {
		const first = withSites(status({ connected: true, enabled: ["sc-domain:acme.dev"] }))
		const drafted = pageUpdate(first, sc.ToggledSite({ siteUrl: "https://blog.acme.dev/" })).model
		const firstSitesKey = drafted.searchConsoleCard.sites.key ?? ""
		const disconnected = statusRead(drafted, status({ connected: false }))
		expect(disconnected.model.searchConsoleCard.draft).toBeNull()
		const reconnected = statusRead(
			disconnected.model,
			status({ connected: true, accountEmail: "seo@globex.dev" }),
		)
		expect(names(reconnected.commands)).toEqual(["FetchSearchConsoleSites"])
		// The first account's list, answering late, is not taken for the new account's.
		const late = pageUpdate(
			reconnected.model,
			sc.CompletedLoadSites({ key: firstSitesKey, result: Result.succeed(SITES) }),
		).model
		const listed = pageUpdate(
			late,
			sc.CompletedLoadSites({
				key: late.searchConsoleCard.sites.key ?? "",
				result: Result.succeed(OTHER_ACCOUNT_SITES),
			}),
		).model
		expect(listed.searchConsoleCard.draft).toBeNull()
		scene(
			{ update: pageUpdate, view },
			given(listed),
			expectView(role("checkbox", { name: "globex.dev (domain)" })).not.toBeChecked(),
			expectView(role("checkbox", { name: "https://blog.acme.dev/" })).not.toExist(),
			expectView(role("checkbox", { name: "acme.dev (domain)" })).not.toExist(),
		)
	})

	test("reconnecting as the same Google account re-reads its properties", () => {
		const step = entered(status({ connected: true, enabled: ["sc-domain:acme.dev"] }))
		const firstSitesKey = step.model.searchConsoleCard.sites.key ?? ""
		const ONE_SITE = Schema.decodeSync(SearchConsoleAvailableSitesResponse)({
			sites: [
				{
					siteUrl: "sc-domain:acme.dev",
					permissionLevel: "siteOwner",
					selectable: true,
					enabled: true,
				},
			],
		})
		const listed = pageUpdate(
			step.model,
			sc.CompletedLoadSites({ key: firstSitesKey, result: Result.succeed(ONE_SITE) }),
		).model
		const reconnected = pageUpdate(
			listed,
			Message.ReceivedConnectMessage({
				provider: "google-search-console",
				status: "success",
				message: null,
			}),
		)
		expect(names(reconnected.commands)).toContain("FetchSearchConsoleSites")
		const refetchKey = reconnected.model.searchConsoleCard.sites.key ?? ""
		expect(refetchKey).not.toBe(firstSitesKey)
		// The status re-read shows the same grant, so the card keeps the re-read in flight.
		const reread = statusRead(
			reconnected.model,
			status({ connected: true, enabled: ["sc-domain:acme.dev"] }),
		)
		// An answer from before the reconnect, landing late, is dropped.
		const late = pageUpdate(
			reread.model,
			sc.CompletedLoadSites({ key: firstSitesKey, result: Result.succeed(ONE_SITE) }),
		).model
		const relisted = pageUpdate(
			late,
			sc.CompletedLoadSites({ key: refetchKey, result: Result.succeed(SITES) }),
		).model
		scene(
			{ update: pageUpdate, view },
			given(relisted),
			expectView(role("checkbox", { name: "https://blog.acme.dev/" })).not.toBeChecked(),
			expectView(role("checkbox", { name: "acme.dev (domain)" })).toBeChecked(),
		)
	})

	test("a property whose import fails shows Google's error on its row", () => {
		scene(
			{ update: pageUpdate, view },
			given(
				withSites(
					status({ connected: true, enabled: ["sc-domain:acme.dev"], lastError: "quota exceeded" }),
				),
			),
			expectView(text("Import failing: quota exceeded")).toExist(),
		)
	})
})
