// Baselines: the Foldkit /settings Domains tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"
import type * as DomainsModel from "../../../../page/settings/domains/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const Dialog = await import("@maple/views/ui/dialog")
const Field = await import("@maple/views/ui/field")
const { Message: DomainsMessage } = await import("../../../../page/settings/domains/model")
const { Message } = await import("../../../../page/settings/message")
const { ADMIN, pageHtml, settled, steps } = await import("../page/baseline-support")
const { fixtureDomains } = await import("./fixture-domains")
const { Result } = await import("effect")
const { toLoadFailure } = await import("@maple/views/data/load-failure")

const domains = (message: typeof DomainsMessage.Type) => Message.GotDomainsMessage({ message })
const ORG = domains(DomainsMessage.CompletedFetchOrganization({ hasOrganization: true }))
const LIST = domains(DomainsMessage.CompletedFetchDomains({ result: Result.succeed(fixtureDomains()) }))

const patched = (model: Model, patch: (tab: DomainsModel.Model) => Partial<DomainsModel.Model>): Model =>
	model.tab?._tag === "Domains"
		? { ...model, tab: { _tag: "Domains", model: { ...model.tab.model, ...patch(model.tab.model) } } }
		: model

const at = settled({ tab: "domains" }, { grants: ADMIN })
const loaded = steps(at, [ORG, LIST])
const verifying = (step: "email" | "code", email: string) =>
	patched(loaded, (tab) => ({
		verifying: { id: "dom_staging", name: "staging.acme.dev", step, email },
		emailField: Field.init(step === "email" ? email : "ops@staging.acme.dev"),
		verifyDialog: Dialog.open(tab.verifyDialog).model,
	}))

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", at],
	["no-org", steps(at, [domains(DomainsMessage.CompletedFetchOrganization({ hasOrganization: false }))])],
	["org-loading", steps(at, [ORG])],
	[
		"failed",
		steps(at, [
			ORG,
			domains(
				DomainsMessage.CompletedFetchDomains({
					result: Result.fail(toLoadFailure(new Error("down"))),
				}),
			),
		]),
	],
	[
		"empty",
		steps(at, [ORG, domains(DomainsMessage.CompletedFetchDomains({ result: Result.succeed([]) }))]),
	],
	["loaded", loaded],
	["saving-enrollment", patched(loaded, () => ({ savingEnrollment: ["dom_acme"] }))],
	["add-open", steps(loaded, [domains(DomainsMessage.ClickedAdd())])],
	[
		"add-typed",
		patched(steps(loaded, [domains(DomainsMessage.ClickedAdd())]), () => ({
			domainField: Field.init("Ops@Acme.io"),
		})),
	],
	["verify-email", verifying("email", "")],
	["verify-email-wrong", verifying("email", "me@gmail.com")],
	["verify-code", verifying("code", "ops@staging.acme.dev")],
	[
		"remove-open",
		patched(loaded, (tab) => ({
			removing: { id: "dom_acme", name: "acme.com" },
			removeDialog: Dialog.open(tab.removeDialog).model,
		})),
	],
]

describe("Foldkit /settings Domains baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
