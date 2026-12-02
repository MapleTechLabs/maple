// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { ACME_ORG } from "../../native/pages/settings/general/fixtures"
import { fixtureKeys, VIEWER_ID } from "../../native/pages/settings/keys/fixture-keys"
import {
	type SettingsAnswers,
	type SettingsSeeds,
	sessionOf,
	settingsIslandFixturePage,
} from "../../native/pages/settings/page/fixtures"
import { settingsPageSpec } from "../../native/pages/settings/page"
import type { SettingsTab } from "../../page/settings/nav"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/settings-native?item=<state>`: the Effect UI /settings page inside the real shell, over
// fixtures, on the General tab (`/lab/settings-native-keys` holds Keys and MCP).

const ITEMS = [
	"general",
	"general-member",
	"general-dirty",
	"general-delete",
	"keys",
	"keys-member",
	"keys-loading",
	"keys-failed",
	"keys-revoke",
	"keys-roll",
	"keys-create",
	"mcp",
] as const
type Item = (typeof ITEMS)[number]

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])

const answers = (
	grants: ReadonlyArray<Policy.Permission>,
	keys?: SettingsAnswers["keys"],
): SettingsAnswers => ({
	session: Effect.succeed({ ...sessionOf(grants), userId: VIEWER_ID }),
	org: Effect.succeed(ACME_ORG),
	admins: Effect.succeed({ count: 2, firstAdminName: "Ada Lovelace" }),
	keys: keys === undefined ? { _tag: "Rows", rows: fixtureKeys() } : keys,
})

const grafana = fixtureKeys()[1] ?? null

const stateOf = (item: Item): readonly [SettingsTab, SettingsAnswers, SettingsSeeds] => {
	switch (item) {
		case "general":
			return ["general", answers(ADMIN), {}]
		case "general-member":
			return ["general", answers(MEMBER), {}]
		case "general-dirty":
			return [
				"general",
				answers(ADMIN),
				{
					general: {
						name: { edits: { value: "Acme Retail", committedOver: null }, inFlight: null },
					},
				},
			]
		case "general-delete":
			return ["general", answers(ADMIN), { general: { isDeleteOpen: true, confirmText: "Acme" } }]
		case "keys":
			return ["keys", answers(ADMIN), {}]
		case "keys-member":
			return ["keys", answers(MEMBER), {}]
		case "keys-loading":
			return ["keys", answers(ADMIN, null), {}]
		case "keys-failed":
			return ["keys", answers(ADMIN, { _tag: "Unavailable" }), {}]
		case "keys-revoke":
			return ["keys", answers(ADMIN), { keys: { revoking: grafana, isRevokeOpen: true } }]
		case "keys-roll":
			return ["keys", answers(ADMIN), { keys: { rolling: grafana } }]
		case "keys-create":
			return ["keys", answers(ADMIN), { page: { keysCreate: "standard" } }]
		case "mcp":
			return ["mcp", answers(ADMIN), {}]
	}
}

/** Hosted (Clerk) mode whatever the dev build's auth mode: the session decides the tabs, as in prod. */
const CLERK_SPEC: typeof settingsPageSpec = {
	...settingsPageSpec,
	props: (route, envelope) => ({
		...settingsPageSpec.props(route, envelope),
		context: { ...envelope.context, requiresSession: true },
	}),
}

/** The page on one tab's states: `route` is fixed per entry, so each tab gets its own lab path. */
export const settingsNativeLab = <const I extends Item>(
	tab: SettingsTab,
	path: string,
	items: readonly [I, ...ReadonlyArray<I>],
) =>
	nativeShellLab("SettingsPage", {
		path,
		items,
		route: AppRoute.Settings({ search: { tab } }),
		orgId: "org_lab_settings",
		page: (item) => {
			const [, data, seeds] = stateOf(item)
			return defineNativePage("SettingsPage", settingsIslandFixturePage(data, seeds), CLERK_SPEC)
		},
	})

export const lab = settingsNativeLab("general", "/lab/settings-native", [
	"general",
	"general-member",
	"general-dirty",
	"general-delete",
])
