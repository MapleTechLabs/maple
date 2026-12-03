// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Record as Rec, Schema } from "effect"
import { createOrgFixturePage } from "../../native/pages/onboarding/create-org/fixtures"
import {
	type QuickStartFixture,
	quickStartFixturePage,
} from "../../native/pages/onboarding/quick-start/fixtures"
import type { QuickStartProps } from "../../native/pages/onboarding/quick-start/model"
import {
	DEFAULT_QUICK_START_STATE,
	SAFESIGHT_STEP_IDS,
	STEP_IDS,
	type StepId,
} from "../../native/model/onboarding/quick-start-state"
import { labMount, nativeLab } from "../native-lab"
import { LabAgentState } from "../onboarding-agent-fixture"
import { fixtureNativeContext } from "../../native/context"

// `/lab/onboarding`: the quick-start screen (Effect UI) over fake requests, with a sample catalog;
// checkout, the region save and invites are simulated and nothing is saved. `?step=stack` opens a
// later step (`org` is the create-org screen, `region` the region step). `&agent=waiting|progress|
// completed|expired|unclaimed|control` seeds the connect step's agent run; `&data=arriving` has
// traces, logs and Cloudflare arrive. `?step=sources` is Safesight's last step (a Safesight build). Reload
// the page to start over.

const LAB_STEPS = ["org", "region", ...STEP_IDS, "sources"] as const
const Step = Schema.Literals(LAB_STEPS)
type LabStep = typeof Step.Type

const PROPS: QuickStartProps = {
	orgId: "org_lab",
	needsRegion: false,
	hasPlan: true,
	isPlanActive: true,
	offer: "Trial",
	isCheckoutReturn: false,
	orgName: "Acme",
	timeZone: "UTC",
	connectContext: fixtureNativeContext({ orgId: "org_lab", timeZone: "UTC" }),
}

/** The steps before `step` done, with a sample stack picked past the stack step. */
const stateAt = (step: StepId) => {
	const order: ReadonlyArray<StepId> = step === "sources" ? SAFESIGHT_STEP_IDS : STEP_IDS
	const index = order.indexOf(step)
	return {
		...DEFAULT_QUICK_START_STATE,
		activeStep: step,
		completedSteps: Rec.fromEntries(
			Arr.map(Arr.take(order, index), (done): readonly [string, boolean] => [done, true]),
		),
		stack:
			index > STEP_IDS.indexOf("stack")
				? { languages: ["nodejs" as const, "python" as const], platforms: ["cloudflare" as const] }
				: DEFAULT_QUICK_START_STATE.stack,
	}
}

const fixtureOf = (step: StepId, agent: LabAgentState, isArriving: boolean): QuickStartFixture => ({
	state: stateAt(step),
	agent,
	keys: { _tag: "Ready", publicKey: "maple_pk_lab", privateKey: "maple_sk_lab" },
	present: isArriving ? ["traces", "logs"] : [],
	connected: isArriving ? { cloudflare: true } : {},
	invitations: [],
})

const Flags = Schema.Struct({ step: Step, agent: LabAgentState, isArriving: Schema.Boolean })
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
		case "plan":
			return labMount("onboarding-plan", quickStartFixturePage(fixtureOf("plan", "none", false)), {
				...PROPS,
				hasPlan: false,
				isPlanActive: false,
			})
		default:
			return labMount(
				`onboarding-${flags.step}`,
				quickStartFixturePage(fixtureOf(flags.step, flags.agent, flags.isArriving)),
				PROPS,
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
	}),
)
