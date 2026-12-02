// Baselines: the Foldkit /settings AI tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"
import type * as AiModel from "../../../../page/settings/ai/model"
import type { Permission } from "@maple/domain/policy"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const Dialog = await import("@maple/views/ui/dialog")
const { Message: AiMessage } = await import("../../../../page/settings/ai/model")
const { Message } = await import("../../../../page/settings/message")
const { ADMIN, pageHtml, settled, steps } = await import("../page/baseline-support")
const { keyDocument, triageDocument } = await import("./fixture-ai")
const { Result } = await import("effect")
const Policy = await import("@maple/domain/policy")
const { toLoadFailure } = await import("@maple/views/data/load-failure")

const ai = (message: typeof AiMessage.Type) => Message.GotAiMessage({ message })
const fail = () => Result.fail(toLoadFailure(new Error("The API is down")))

const patched = (model: Model, patch: (tab: AiModel.Model) => Partial<AiModel.Model>): Model =>
	model.tab?._tag === "Ai"
		? { ...model, tab: { _tag: "Ai", model: { ...model.tab.model, ...patch(model.tab.model) } } }
		: model

const at = (grants = ADMIN, hasAiAutoTriage = true) => settled({ tab: "ai" }, { grants, hasAiAutoTriage })
const KEY = (entitled: boolean, configured: boolean) =>
	ai(AiMessage.CompletedFetchKey({ result: Result.succeed(keyDocument(entitled, configured)) }))
const TRIAGE = ai(AiMessage.CompletedFetchTriage({ result: Result.succeed(triageDocument()) }))

const loadedAs = (entitled: boolean, configured: boolean, grants = ADMIN) =>
	steps(at(grants), [KEY(entitled, configured), TRIAGE])
const managed = loadedAs(false, false)
const inUse = loadedAs(true, true)
const entitled = loadedAs(true, false)

/** Only the key's permission, or only auto-triage's: the tab opens with either. */
const KEYS_ONLY: ReadonlyArray<Permission> = [...Policy.grantsOf(["org:analyst"]), "llm_keys:manage"]
const TRIAGE_ONLY: ReadonlyArray<Permission> = [...Policy.grantsOf(["org:analyst"]), "ai_triage:configure"]

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", at()],
	[
		"failed",
		steps(at(), [
			ai(AiMessage.CompletedFetchKey({ result: fail() })),
			ai(AiMessage.CompletedFetchTriage({ result: fail() })),
		]),
	],
	["managed", managed],
	["lapsed", steps(loadedAs(false, true), [ai(AiMessage.PickedProvider({ provider: "openrouter" }))])],
	["picked-openrouter", steps(managed, [ai(AiMessage.PickedProvider({ provider: "openrouter" }))])],
	["entitled-form", steps(entitled, [ai(AiMessage.PickedProvider({ provider: "openrouter" }))])],
	["in-use", inUse],
	["replacing", steps(inUse, [ai(AiMessage.ClickedReplace())])],
	["remove-open", patched(inUse, (tab) => ({ removeDialog: Dialog.open(tab.removeDialog).model }))],
	[
		"add-on-open",
		patched(steps(managed, [ai(AiMessage.PickedProvider({ provider: "openrouter" }))]), (tab) => ({
			addOnDialog: Dialog.open(tab.addOnDialog).model,
		})),
	],
	["limits-dirty", steps(inUse, [ai(AiMessage.ChangedLimit({ field: "maxRunsPerDay", value: "80" }))])],
	[
		"limits-invalid",
		steps(inUse, [ai(AiMessage.ChangedLimit({ field: "maxPassesPerDay", value: "abc" }))]),
	],
	["advanced-open", steps(inUse, [ai(AiMessage.ToggledAdvanced())])],
	["teaser", steps(at(ADMIN, false), [KEY(false, false)])],
	["keys-only", steps(at(KEYS_ONLY), [KEY(false, false), TRIAGE])],
	["triage-only", steps(at(TRIAGE_ONLY), [KEY(false, false), TRIAGE])],
]

describe("Foldkit /settings AI baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
