import { Array as Arr, Effect, Record as Rec, Schema } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { nativeLabPage } from "../../native/lab"
import { createOrgFixturePage } from "../../native/pages/onboarding/create-org/fixtures"
import {
	type QuickStartFixture,
	quickStartFixturePage,
} from "../../native/pages/onboarding/quick-start/fixtures"
import type { QuickStartProps } from "../../native/pages/onboarding/quick-start/model"
import { DEFAULT_QUICK_START_STATE, STEP_IDS, type StepId } from "../../page/onboarding/quick-start-state"
import { defineLabWithFlags } from "../define"
import { LabAgentState } from "../onboarding-agent-fixture"
import { fixtureNativeContext } from "../../native/context"

// `/lab/onboarding`: the quick-start screen (Effect UI) over fake requests, with a sample catalog;
// checkout, the region save and invites are simulated and nothing is saved. `?step=stack` opens a
// later step (`org` is the create-org screen, `region` the region step). `&agent=waiting|progress|
// completed|expired|unclaimed|control` seeds the connect step's agent run; `&data=arriving` has
// traces, logs and Cloudflare arrive. Reload the page to start over.

const LAB_STEPS = ["org", "region", ...STEP_IDS] as const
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
			return nativeLabPage("onboarding-org", createOrgFixturePage("none", true), {
				email: "david@acme.dev",
				fullName: "David Smith",
				memberships: [],
				showRegions: true,
			})
		case "region":
			return nativeLabPage(
				"onboarding-region",
				quickStartFixturePage(fixtureOf("plan", "none", false)),
				{
					...PROPS,
					needsRegion: true,
					hasPlan: false,
				},
			)
		case "plan":
			return nativeLabPage("onboarding-plan", quickStartFixturePage(fixtureOf("plan", "none", false)), {
				...PROPS,
				hasPlan: false,
				isPlanActive: false,
			})
		default:
			return nativeLabPage(
				`onboarding-${flags.step}`,
				quickStartFixturePage(fixtureOf(flags.step, flags.agent, flags.isArriving)),
				PROPS,
			)
	}
}

/** Built once per lab visit: a new page each render would remount it. */
const pages = new Map<string, ReturnType<typeof buildPage>>()
const pageOf = (flags: Flags) => {
	const key = `${flags.step}:${flags.agent}:${flags.isArriving}`
	const known = pages.get(key)
	if (known !== undefined) return known
	const page = buildPage(flags)
	pages.set(key, page)
	return page
}

const Message = defineMessageUnion({ Ignored: {} })
type Message = typeof Message.Type

const option = <A>(schema: Schema.Codec<A>, name: string, fallback: A): A => {
	const decoded = Schema.decodeUnknownOption(schema)(new URLSearchParams(window.location.search).get(name))
	return decoded._tag === "Some" ? decoded.value : fallback
}

export const lab = defineLabWithFlags("Onboarding", {
	Model: Flags,
	Flags,
	flags: Effect.sync(() => ({
		step: option<LabStep>(Step, "step", "org"),
		agent: option(LabAgentState, "agent", "none"),
		isArriving: new URLSearchParams(window.location.search).get("data") === "arriving",
	})),
	init: (flags: Flags) => ({ model: flags }),
	update: (model: Flags, _message: Message) => ({ model }),
	view: (model: Flags, h: HtmlBuilder<Message>): Html => pageOf(model)(h),
})
