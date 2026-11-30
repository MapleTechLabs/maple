import { OrgId } from "@maple/domain"
import { Option } from "effect"
import { Submodel } from "foldkit"
import { expect as expectView, given, role, scene, text, withViewInputs } from "foldkit/scene"
import { describe, test, vi } from "vitest"
import type { ClerkOrganization } from "../../platform/clerk"
import { AppRoute } from "../../route"
import { init, type Inputs, type Message, type Model, update } from "./index"
import { initCustomer } from "./plan-gate"
import { accountCluster } from "./view"

// The org switcher exists only in Clerk mode.
vi.mock("../../platform/auth-mode", () => ({ isClerkAuthEnabled: true }))

const orgOf = (id: string, name: string): ClerkOrganization => ({
	id: OrgId.make(id),
	name,
	imageUrl: "",
	homeRegion: "us",
	isServedHere: true,
	isRegionOpen: false,
	flags: {
		aiAutoTriage: false,
		cloudSecurity: false,
		dataSources: false,
		llmEvals: false,
		profiling: false,
		securityAudit: false,
	},
})

const acme = orgOf("org_acme", "Acme")

const inputsWith = (memberships: ReadonlyArray<ClerkOrganization>): Inputs => ({
	session: "SignedIn",
	maybeOrgId: Option.some(acme.id),
	maybeOrganization: Option.some(acme),
	memberships,
	maybeUser: Option.none(),
	customer: initCustomer(),
	timeZone: "UTC",
	maybePendingTask: Option.none(),
})

const headerScene = (inputs: Inputs) => {
	const route = AppRoute.QuickStart({ search: {} })
	const model = Option.getOrThrow(init(route, "QuickStart", inputs)).model
	const view = Submodel.defineView<Model, Message, Inputs>((current, viewInputs, h) =>
		accountCluster(h, current, viewInputs, h.empty),
	)
	return { update: (m: Model, message: Message) => update(m, message, inputs), model, view }
}

describe("onboarding header org control", () => {
	test("a member of one org sees its name, with no switcher to click", () => {
		const inputs = inputsWith([acme])
		const { update: step, model, view } = headerScene(inputs)
		scene(
			{ update: step, view: withViewInputs(view, inputs)() },
			given(model),
			expectView(text("Acme")).toExist(),
			expectView(role("button", { name: /Acme/ })).not.toExist(),
			expectView(role("button", { name: "Account menu" })).toExist(),
		)
	})

	test("a member of several orgs keeps the switcher", () => {
		const inputs = inputsWith([acme, orgOf("org_beta", "Beta")])
		const { update: step, model, view } = headerScene(inputs)
		scene(
			{ update: step, view: withViewInputs(view, inputs)() },
			given(model),
			expectView(role("button", { name: /Acme/ })).toExist(),
		)
	})
})
