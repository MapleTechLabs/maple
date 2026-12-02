// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Clerk sidebar header (the org switcher row over search), held to what the Foldkit shell draws
// (`shell/view-sidebar` `shellSidebarHeader` with a Clerk session): `__parity__/clerk-header-<state>.html`.
import { Html } from "@effect/ui/html"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { Message as ShellMessage } from "../../shell/message"
import { init, type Model, type ShellClerk } from "../../shell/model"
import { NO_TIP as FOLDKIT_NO_TIP, shellSidebarHeader } from "../../shell/view-sidebar"
import type { ClerkOrganization } from "../../platform/clerk"
import { OrgSwitcherLayout, OrgSwitcherView } from "../kit/OrgSwitcher"
import { CreateOrganization, OrgSwitcherMessage, SwitchOrganization } from "../kit/org-switcher-messages"
import { initialOrgSwitcher } from "../kit/org-switcher-view"
import { clerkUser } from "./menus-fixtures"
import { NO_TIP } from "./OnCallPill"
import { SearchRow, ShellSidebarHeader } from "./ShellAccount"

const ACME: ClerkOrganization = {
	id: "org_acme",
	name: "Acme Inc",
	slug: "acme",
	imageUrl: "https://img.clerk.com/acme.png",
	homeRegion: "us",
}
const GLOBEX: ClerkOrganization = { ...ACME, id: "org_globex", name: "Globex", slug: "globex", imageUrl: "" }

const clerkOf = (organization: ClerkOrganization | null): ShellClerk => ({
	...clerkUser("jane@acme.com"),
	maybeOrganization: Option.fromNullishOr(organization),
	memberships: [ACME, GLOBEX],
})

interface State {
	readonly name: string
	readonly organization: ClerkOrganization | null
	readonly pinned: string | null
}

const STATES: ReadonlyArray<State> = [
	{ name: "org", organization: ACME, pinned: null },
	{ name: "pinned", organization: ACME, pinned: "checkout" },
	{ name: "no-org", organization: null, pinned: null },
]

const modelOf = (state: State): Model => ({
	...init({ isMobile: false, theme: "light", pinnedNamespaces: {}, dashboardFavorites: [] }),
	maybeOrgId: Option.some("org_acme"),
	pinnedNamespaces: state.pinned === null ? {} : { org_acme: state.pinned },
})

const foldkit = (state: State) =>
	foldkitHtml<ShellMessage>((h) =>
		shellSidebarHeader(h, modelOf(state), clerkOf(state.organization), FOLDKIT_NO_TIP),
	)

const Probe = Html.component({
	name: "ClerkHeaderProbe",
	props: Schema.Struct({ state: Schema.String }),
	model: Schema.Struct({}),
	message: OrgSwitcherMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		Option.match(
			Arr.findFirst(STATES, (state) => state.name === h.props.state),
			{
				onNone: () => h.text(""),
				onSome: (state) =>
					ShellSidebarHeader(
						h,
						OrgSwitcherView(
							h,
							{
								id: "shell-clerk-org-switcher",
								memberships: [ACME, GLOBEX],
								activeOrgId: state.organization?.id ?? null,
								name: state.organization?.name ?? "Select Organization",
								layout: OrgSwitcherLayout.Sidebar({
									imageUrl: state.organization?.imageUrl ?? "",
									pinned: state.pinned,
									regionSuffix: "",
								}),
								namespaceScope: { pinned: state.pinned, observed: [], isLoading: true },
							},
							initialOrgSwitcher,
						),
						SearchRow(h, NO_TIP, OrgSwitcherMessage.CompletedFocusRegion()),
					),
			},
		),
})

const noRequests = Layer.mergeAll(
	SwitchOrganization.toLayer(() => Effect.never),
	CreateOrganization.toLayer(() => Effect.never),
)

describe("clerk sidebar header parity", () => {
	Arr.forEach(STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			await expect(await foldkit(state)).toMatchFileSnapshot(
				`__parity__/clerk-header-${state.name}.html`,
			)
		})
		it(`${state.name}: the Effect UI header holds it`, async () => {
			await expect(await componentHtml(Probe, { state: state.name }, noRequests)).toMatchFileSnapshot(
				`__parity__/clerk-header-${state.name}.html`,
			)
		})
	})
})
