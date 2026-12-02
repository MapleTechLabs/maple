// Baselines: the Foldkit /settings page's HTML (shell and General tab) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { OrgInfo } from "../../../queries/settings-general"
import type { Model } from "../../../../page/settings/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const { toLoadFailure } = await import("@maple/views/data/load-failure")
const { Result } = await import("effect")
const { Message: GeneralMessage } = await import("../../../../page/settings/general/model")
const { Message } = await import("../../../../page/settings/message")
const {
	ADMIN,
	BASELINE_NOW,
	MEMBER,
	entered,
	navigated,
	pageHtml,
	sessionAnswered,
	sessionFailed,
	settled,
	steps,
} = await import("../page/baseline-support")
const { ACME_ORG } = await import("./fixtures")

type GeneralMessage = typeof GeneralMessage.Type

const general = (message: GeneralMessage) => Message.GotGeneralMessage({ message })
const orgRead = (org: OrgInfo | null = ACME_ORG) =>
	general(GeneralMessage.CompletedFetchOrganization({ result: Result.succeed(org) }))
const adminsRead = (count: number, firstAdminName: string | null = "Ada Lovelace") =>
	general(GeneralMessage.CompletedFetchAdmins({ result: Result.succeed({ count, firstAdminName }) }))

const admin = steps(settled({}, { grants: ADMIN }), [orgRead(), adminsRead(2)])
const member = steps(settled({}, { grants: MEMBER }), [orgRead(), adminsRead(2)])

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", entered({})],
	["org-loading", settled({}, { grants: ADMIN })],
	["admin", admin],
	["member", member],
	["last-admin", steps(settled({}, { grants: ADMIN }), [orgRead(), adminsRead(1, null)])],
	["no-org", steps(settled({}, { grants: ADMIN }), [orgRead(null), adminsRead(2)])],
	[
		"org-failed",
		steps(settled({}, { grants: ADMIN }), [
			general(
				GeneralMessage.CompletedFetchOrganization({
					result: Result.fail(toLoadFailure(new Error("Clerk is down"))),
				}),
			),
		]),
	],
	[
		"with-logo",
		steps(settled({}, { grants: ADMIN }), [orgRead({ ...ACME_ORG, hasImage: true }), adminsRead(2)]),
	],
	["dirty", steps(admin, [general(GeneralMessage.ChangedName({ value: "Acme Retail" }))])],
	[
		"saving",
		steps(admin, [
			general(GeneralMessage.ChangedName({ value: "Acme Retail" })),
			general(GeneralMessage.ClickedSaveName()),
		]),
	],
	["dragging", steps(admin, [general(GeneralMessage.DraggedOverLogo())])],
	["uploading", steps(admin, [general(GeneralMessage.ClickedRemoveLogo())])],
	["leave-open", steps(admin, [general(GeneralMessage.ClickedLeave())])],
	[
		"delete-open",
		steps(admin, [
			general(GeneralMessage.ClickedDelete()),
			general(GeneralMessage.ChangedConfirmText({ value: "Acme" })),
		]),
	],
	[
		"delete-typed",
		steps(admin, [
			general(GeneralMessage.ClickedDelete()),
			general(GeneralMessage.ChangedConfirmText({ value: "Acme Shop" })),
		]),
	],
	[
		"role-unknown",
		steps(entered({}), [Message.ReadClock({ nowMs: BASELINE_NOW }), sessionFailed, orgRead()]),
	],
	// A member's `?tab=audit-log` link: the page drops the tab from the URL and says why.
	[
		"denied-audit-log",
		steps(
			navigated(
				steps(entered({ tab: "audit-log" }), [
					Message.ReadClock({ nowMs: BASELINE_NOW }),
					sessionAnswered({ grants: MEMBER }),
				]),
				{},
			),
			[orgRead(), adminsRead(2)],
		),
	],
	// An admin without the add-on opens Data platform: the locked page, which reads nothing.
	["locked-data-platform", settled({ tab: "data-platform" }, { grants: ADMIN })],
]

describe("Foldkit /settings General baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
