// Baselines: the Foldkit /settings Keys tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"
import type * as KeysModel from "../../../../page/settings/keys/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const Dialog = await import("@maple/views/ui/dialog")
const RollDialog = await import("../../../../page/settings/keys/roll-dialog")
const { Message: KeysMessage } = await import("../../../../page/settings/keys/message")
const { Message } = await import("../../../../page/settings/message")
const { ADMIN, BASELINE_NOW, MEMBER, entered, pageHtml, sessionFailed, settled, steps } =
	await import("../page/baseline-support")
const { fixtureKeys, VIEWER_ID } = await import("./fixture-keys")
const { Array: Arr, Option } = await import("effect")

const keys = (message: typeof KeysMessage.Type) => Message.GotKeysMessage({ message })
const synced = keys(KeysMessage.UpdatedApiKeys({ rows: fixtureKeys() }))

/** The open Keys tab's Model, patched: for states only a menu or select reaches. */
const patched = (model: Model, patch: (tab: KeysModel.Model) => Partial<KeysModel.Model>): Model =>
	model.tab?._tag === "Keys"
		? { ...model, tab: { _tag: "Keys", model: { ...model.tab.model, ...patch(model.tab.model) } } }
		: model

const at = (grants: typeof ADMIN) => settled({ tab: "keys" }, { grants, userId: VIEWER_ID })
const admin = steps(at(ADMIN), [synced])
const byName = (name: string) => Option.getOrNull(Arr.findFirst(fixtureKeys(), (key) => key.name === name))

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", at(ADMIN)],
	["failed", steps(at(ADMIN), [keys(KeysMessage.FailedLoadApiKeys())])],
	["admin", admin],
	["member", steps(at(MEMBER), [synced])],
	["filter-mcp", steps(admin, [keys(KeysMessage.ClickedTypeFilter({ type: "mcp" }))])],
	["filter-api", steps(admin, [keys(KeysMessage.ClickedTypeFilter({ type: "api" }))])],
	["status-revoked", patched(admin, () => ({ statusFilter: "revoked" }))],
	["status-expired", patched(admin, () => ({ statusFilter: "expired" }))],
	["search-hit", steps(admin, [keys(KeysMessage.ChangedSearch({ value: "grafana" }))])],
	["search-miss", steps(admin, [keys(KeysMessage.ChangedSearch({ value: "zzz" }))])],
	["no-keys", steps(at(ADMIN), [keys(KeysMessage.UpdatedApiKeys({ rows: [] }))])],
	[
		"role-unknown",
		steps(entered({ tab: "keys" }), [Message.ReadClock({ nowMs: BASELINE_NOW }), sessionFailed, synced]),
	],
	["scopes-open", steps(admin, [keys(KeysMessage.ToggledScopes())])],
	["create-open", steps(admin, [keys(KeysMessage.ClickedCreateKey())])],
	["member-create-open", steps(at(MEMBER), [synced, keys(KeysMessage.ClickedCreateKey())])],
	[
		"revoke-open",
		patched(admin, (tab) => ({
			revoking: byName("Grafana"),
			revokeDialog: Dialog.open(tab.revokeDialog).model,
		})),
	],
	[
		"revoke-device",
		patched(admin, (tab) => ({
			revoking: byName("iPhone 17"),
			revokeDialog: Dialog.open(tab.revokeDialog).model,
		})),
	],
	[
		"roll-open",
		patched(admin, (tab) => {
			const grafana = byName("Grafana")
			return grafana === null ? {} : { roll: RollDialog.open(tab.roll, grafana).model }
		}),
	],
]

describe("Foldkit /settings Keys baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
