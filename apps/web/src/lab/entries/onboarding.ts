import { Array as Arr, Record as Rec, Schema } from "effect"
import { createOrgFixturePage } from "../../pages/onboarding/create-org/fixtures"
import { type QuickStartFixture, quickStartFixturePage } from "../../pages/onboarding/quick-start/fixtures"
import type { QuickStartProps } from "../../pages/onboarding/quick-start/model"
import {
	DEFAULT_QUICK_START_STATE,
	STEP_IDS,
	type StepId,
} from "../../pages/onboarding/model/quick-start-state"
import { labMount, nativeLab } from "../native-lab"
import { LabAgentState } from "../onboarding-agent-fixture"
import { fixtureNativeContext } from "../../context"

// `/lab/onboarding`: the quick-start screen (Effect UI) over fake requests, with a sample catalog;
// checkout, the region save and invites are simulated and nothing is saved. `?step=stack` opens a
// later step (`org` is the create-org screen, `region` the region step, `trial` the trial starting,
// `plan` the cards when it could not). `&agent=waiting|progress|
// completed|expired|unclaimed|control` seeds the connect step's agent run; `&data=arriving` has
// traces, logs and Cloudflare arrive; `&migrate=offer|on|started` puts the org in the migrations
// rollout, with the switch off, on, or on with a started migration. Reload the page to start over.

const LAB_STEPS = ["org", "region", "trial", ...STEP_IDS] as const
const Step = Schema.Literals(LAB_STEPS)
type LabStep = typeof Step.Type

const PROPS: QuickStartProps = {
	orgId: "org_lab",
	needsRegion: false,
	hasPlan: true,
	isPlanActive: true,
	offer: "Trial",
	trialEndsAt: Date.UTC(2027, 0, 5, 12),
	canManageBilling: true,
	isCheckoutReturn: false,
	orgName: "Acme",
	timeZone: "UTC",
	canEmailSetup: true,
	hasMigrations: false,
	connectContext: fixtureNativeContext({ orgId: "org_lab", timeZone: "UTC", hasSmartAlerts: true }),
}

/** The steps before `step` done, with a sample stack picked past the stack step. */
const stateAt = (step: StepId) => {
	const index = STEP_IDS.indexOf(step)
	return {
		...DEFAULT_QUICK_START_STATE,
		activeStep: step,
		completedSteps: Rec.fromEntries(
			Arr.map(Arr.take(STEP_IDS, index), (done): readonly [string, boolean] => [done, true]),
		),
		stack:
			index > STEP_IDS.indexOf("stack")
				? { languages: ["nodejs" as const, "python" as const], platforms: ["cloudflare" as const] }
				: DEFAULT_QUICK_START_STATE.stack,
	}
}

const Migrate = Schema.Literals(["none", "offer", "on", "started"])
type Migrate = typeof Migrate.Type

const fixtureOf = (
	step: StepId,
	agent: LabAgentState,
	isArriving: boolean,
	migrate: Migrate = "none",
): QuickStartFixture => ({
	state: { ...stateAt(step), isMigrating: migrate === "on" || migrate === "started" },
	migration: migrate === "started" ? "open" : "none",
	agent,
	keys: { _tag: "Ready", publicKey: "maple_pk_lab", privateKey: "maple_sk_lab" },
	present: isArriving ? ["traces", "logs"] : [],
	connected: isArriving ? { cloudflare: true } : {},
	invitations: [],
	trial: "refused",
})

const Flags = Schema.Struct({
	step: Step,
	agent: LabAgentState,
	isArriving: Schema.Boolean,
	migrate: Migrate,
})
type Flags = typeof Flags.Type

const buildPage = (flags: Flags) => {
	switch (flags.step) {
		case "org":
			return labMount("onboarding-org", createOrgFixturePage("none", true), {
				email: "david@acme.dev",
				fullName: "David Smith",
				memberships: [],
				showRegions: true,
			})
		case "region":
			return labMount("onboarding-region", quickStartFixturePage(fixtureOf("plan", "none", false)), {
				...PROPS,
				needsRegion: true,
				hasPlan: false,
			})
		case "trial":
			return labMount(
				"onboarding-trial",
				quickStartFixturePage({ ...fixtureOf("plan", "none", false), trial: "starting" }),
				{ ...PROPS, hasPlan: false, isPlanActive: false },
			)
		case "plan":
			return labMount("onboarding-plan", quickStartFixturePage(fixtureOf("plan", "none", false)), {
				...PROPS,
				hasPlan: false,
				isPlanActive: false,
			})
		default:
			return labMount(
				`onboarding-${flags.step}`,
				quickStartFixturePage(fixtureOf(flags.step, flags.agent, flags.isArriving, flags.migrate)),
				{ ...PROPS, hasMigrations: flags.migrate !== "none" },
			)
	}
}

const option = <A>(search: URLSearchParams, schema: Schema.Codec<A>, name: string, fallback: A): A => {
	const decoded = Schema.decodeUnknownOption(schema)(search.get(name))
	return decoded._tag === "Some" ? decoded.value : fallback
}

export const lab = nativeLab("Onboarding", (search) =>
	buildPage({
		step: option<LabStep>(search, Step, "step", "org"),
		agent: option(search, LabAgentState, "agent", "none"),
		isArriving: search.get("data") === "arriving",
		migrate: option<Migrate>(search, Migrate, "migrate", "none"),
	}),
)
