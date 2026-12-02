/**
 * `/quick-start` parity states: each step and its variants as a Foldkit Model and the root's inputs.
 * Intended difference: the pixel glyphs (stack and live) dropped `focusable="false"`, an IE-only
 * attribute Effect UI's SVG vocabulary lacks; `aria-hidden` already keeps them out of the tree.
 */
import { OrgId } from "@maple/domain"
import { CatalogPlansResponse } from "@maple/domain/http"
import { Schema } from "effect"
import { AsyncData } from "foldkit"
import { labAgentRun } from "../../../../lab/onboarding-agent-fixture"
import type { PageContext } from "../../../../page/contract"
import * as Dialog from "@maple/views/ui/dialog"
import { type ConnectDrawer, DRAWER_ID, openDrawer } from "../../../../page/onboarding/quick-start-drawer"
import { PlansData } from "../../../../page/onboarding/pricing-cards"
import * as Foldkit from "../../../../page/onboarding/quick-start"
import {
	DEFAULT_QUICK_START_STATE,
	type QuickStartState,
	type StackAnswers,
} from "../../../../page/onboarding/quick-start-state"
import { loadingTeam, ready, selfHostedTeam } from "../../../../page/onboarding/quick-start-team"
import { STARTUP } from "../select-plan/parity-states"

export interface State {
	readonly name: string
	readonly model: Foldkit.Model
	/** The region step holds back the others until the org has one. */
	readonly needsRegion: boolean
	readonly hasPlan: boolean
	/** The customer read is out: the plan step's cards wait. */
	readonly isCustomerLoading: boolean
	readonly offer: "Trial" | "Subscribe"
	readonly orgName: string
}

const BASE = Foldkit.init("quick-start-parity", false, false, "/", "org_acme").model

const at = (activeStep: QuickStartState["activeStep"], patch: Partial<QuickStartState> = {}) => ({
	...DEFAULT_QUICK_START_STATE,
	...patch,
	activeStep,
	completedSteps: { plan: true, ...patch.completedSteps },
})

const PICKED: StackAnswers = { languages: ["nodejs", "python"], platforms: ["cloudflare", "railway"] }

const READY_KEYS = { _tag: "Ready", privateKey: "maple_sk_test", publicKey: "maple_pk_test" } as const

const state = (
	name: string,
	model: Partial<Foldkit.Model>,
	inputs: Partial<Omit<State, "name" | "model">> = {},
): State => ({
	name,
	model: { ...BASE, team: ready("Acme", [], true, null), ...model },
	needsRegion: inputs.needsRegion ?? false,
	hasPlan: inputs.hasPlan ?? true,
	isCustomerLoading: inputs.isCustomerLoading ?? false,
	offer: inputs.offer ?? "Trial",
	orgName: inputs.orgName ?? "Acme",
})

const settledOpen = (drawer: ConnectDrawer): ConnectDrawer => ({
	...drawer,
	dialog: Dialog.init(DRAWER_ID, "sheet", { isOpen: true }),
})

const CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

/** The connect step with an agent hand-off run in `agent`'s state. */
const withAgent = (agent: "waiting" | "progress" | "completed" | "expired") => ({
	state: at("connect", { stack: PICKED }),
	connect: {
		...BASE.connect,
		keys: READY_KEYS,
		isActive: true,
		agent: { ...BASE.connect.agent, run: labAgentRun(agent), arm: "handoff" as const },
	},
})

const plans = PlansData.Success({ data: CatalogPlansResponse.make({ plans: [STARTUP] }) })

export const STATES: ReadonlyArray<State> = [
	state("region", { state: at("plan") }, { needsRegion: true, hasPlan: false }),
	state(
		"region-saving",
		{ state: at("plan"), region: { selected: "eu", isSaving: true, errorMessage: null } },
		{ needsRegion: true, hasPlan: false },
	),
	state(
		"region-refused",
		{ state: at("plan"), region: { selected: "us", isSaving: false, errorMessage: "Region locked" } },
		{ needsRegion: true, hasPlan: false },
	),
	state(
		"plan-customer-loading",
		{ state: { ...DEFAULT_QUICK_START_STATE, activeStep: "plan" } },
		{ hasPlan: false, isCustomerLoading: true },
	),
	state(
		"plan",
		{ state: { ...DEFAULT_QUICK_START_STATE, activeStep: "plan" }, pricing: { ...BASE.pricing, plans } },
		{ hasPlan: false },
	),
	state(
		"plan-subscribe",
		{ state: { ...DEFAULT_QUICK_START_STATE, activeStep: "plan" }, pricing: { ...BASE.pricing, plans } },
		{ hasPlan: false, offer: "Subscribe" },
	),
	state("stack-empty", { state: at("stack") }),
	state("stack-picked", { state: at("stack", { stack: PICKED }) }),
	state("stack-searching", { state: at("stack", { stack: PICKED }), languageQuery: "py" }),
	state("connect-keys-pending", { state: at("connect", { stack: PICKED }) }),
	state("connect", {
		state: at("connect", { stack: PICKED }),
		connect: { ...BASE.connect, keys: READY_KEYS, isActive: true },
	}),
	state("connect-keys-failed", {
		state: at("connect", { stack: PICKED }),
		connect: { ...BASE.connect, keys: { _tag: "Failed" }, isActive: true },
	}),
	state("connect-languages-only", {
		state: at("connect", { stack: { languages: ["nodejs"], platforms: [] } }),
		connect: { ...BASE.connect, keys: READY_KEYS, isActive: true, connected: { nodejs: true } },
	}),
	state("connect-agent-waiting", withAgent("waiting")),
	state("connect-agent-progress", withAgent("progress")),
	state("connect-agent-completed", withAgent("completed")),
	state("connect-agent-expired", withAgent("expired")),
	state("connect-drawer-open", {
		state: at("connect", { stack: PICKED }),
		connect: { ...BASE.connect, keys: READY_KEYS, isActive: true },
		// Settled open (`defaultOpen`): the native sheet draws no entry frame in a static render.
		drawer: settledOpen(openDrawer(null, "cloudflare", CONTEXT).drawer),
	}),
	state("live-waiting", { state: at("live", { stack: PICKED }), live: AsyncData.Loading() }),
	state("live-findings", {
		state: at("live", { stack: PICKED }),
		live: AsyncData.Success({
			data: {
				serviceCount: 3,
				slowest: { serviceName: "checkout", p95LatencyMs: 812 },
				mostErrors: { serviceName: "payments", errorRate: 0.042 },
			},
		}),
	}),
	state("team", { state: at("team", { stack: PICKED }) }),
	state("team-loading", { state: at("team"), team: loadingTeam() }),
	state("team-self-hosted", { state: at("team"), team: selfHostedTeam() }),
	state("team-invited", {
		state: at("team"),
		team: ready("Acme", ["sam@acme.dev", "lee@acme.dev"], true, null),
	}),
	state("team-member", {
		state: at("team"),
		team: ready("Acme", [], false, "Only an organization admin can invite teammates."),
	}),
]
