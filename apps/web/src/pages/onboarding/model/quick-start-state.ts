import { ONBOARDING_INTENT_IDS, type OnboardingIntent } from "./onboarding-intent"
import { ONBOARDING_ROLE_IDS } from "./onboarding-role"
import {
	frameworkForLanguage,
	frameworkOf,
	intentsOf,
	STACK_LANGUAGE_IDS,
	STACK_PLATFORM_IDS,
	type StackAnswers as StackPicks,
} from "./onboarding-stack"
import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { Number as Num, Effect, Option, Schema, SchemaGetter, Array as Arr, Record as Rec } from "effect"

// The quick start wizard's progress in localStorage `maple-onboarding-v6-<orgId>`, with normalisation
// of older saves (their role and intent steps are gone; the answers still feed the setup checklist).

// The user sees their data arrive before they are asked to bring in tools and teammates.
export const STEP_IDS = ["plan", "stack", "connect", "live", "team"] as const

export type StepId = (typeof STEP_IDS)[number]

export const StepIdSchema = Schema.Literals(STEP_IDS)

const IntentSchema = Schema.Literals(ONBOARDING_INTENT_IDS)

const StoredIntentSchema = Schema.Literals([
	...ONBOARDING_INTENT_IDS,
	"slow_requests",
	"consolidate",
	"visibility",
])

const CURRENT_INTENT = {
	traces: "traces",
	logs: "logs",
	metrics: "metrics",
	errors: "errors",
	replays: "replays",
	service_map: "service_map",
	infrastructure: "infrastructure",
	alerts: "alerts",
	slow_requests: "traces",
	consolidate: "logs",
	visibility: "service_map",
} as const satisfies Record<typeof StoredIntentSchema.Type, OnboardingIntent>

const RoleSchema = Schema.NullOr(Schema.Literals(ONBOARDING_ROLE_IDS))

const StoredRoleSchema = Schema.NullOr(Schema.Literals([...ONBOARDING_ROLE_IDS, "engineer"]))

export const QualifyAnswers = Schema.Struct({
	role: RoleSchema,
	roleDetail: Schema.String,
	intents: Schema.Array(IntentSchema),
})

export type QualifyAnswers = typeof QualifyAnswers.Type

/** Older single-choice and themed saves, normalised at the storage boundary; arrays are written. */
const StoredQualifyAnswers = Schema.Struct({
	role: StoredRoleSchema,
	roleDetail: Schema.optionalKey(Schema.String),
	intent: Schema.optionalKey(Schema.NullOr(StoredIntentSchema)),
	intents: Schema.optionalKey(Schema.Array(StoredIntentSchema)),
}).pipe(
	Schema.decodeTo(QualifyAnswers, {
		decode: SchemaGetter.transform(({ role, roleDetail, intent, intents }) => ({
			role: role === "engineer" ? "backend" : role,
			roleDetail: roleDetail ?? "",
			intents: [
				...new Set(Arr.map(intents ?? (intent ? [intent] : []), (stored) => CURRENT_INTENT[stored])),
			],
		})),
		encode: SchemaGetter.transform(({ role, roleDetail, intents }) => ({ role, roleDetail, intents })),
	}),
)

export const StackAnswers = Schema.Struct({
	languages: Schema.Array(Schema.Literals(STACK_LANGUAGE_IDS)),
	platforms: Schema.Array(Schema.Literals(STACK_PLATFORM_IDS)),
})

export type StackAnswers = typeof StackAnswers.Type

export const NO_STACK: StackAnswers = { languages: [], platforms: [] }

export const QuickStartState = Schema.Struct({
	completedSteps: Schema.Record(Schema.String, Schema.Boolean),
	dismissed: Schema.Boolean,
	selectedFramework: Schema.NullOr(Schema.String),
	activeStep: StepIdSchema,
	qualifyAnswers: QualifyAnswers,
	stack: StackAnswers,
	checklistDismissed: Schema.Boolean,
	checklistExpanded: Schema.Boolean,
	connectDeferred: Schema.optionalKey(Schema.Boolean),
	/** Moves over from other tools: the connect step hands out the migration's prompt. */
	isMigrating: Schema.optionalKey(Schema.Boolean),
	/** The steps {@link continueMigrating} marked as done, so {@link withMigrating} can undo them. */
	skippedSteps: Schema.optionalKey(Schema.Array(StepIdSchema)),
})

export type QuickStartState = typeof QuickStartState.Type

/** The old role, intent, team, plan wizard ended on its plan step: such a save stays finished. */
const isLegacyFinished = (completed: Readonly<Record<string, boolean>>): boolean =>
	("role" in completed || "intent" in completed) && completed.plan === true

const decodeStepId = Schema.decodeUnknownOption(StepIdSchema)

/** Team now comes after live: a save from the old order that finished team but not live has not finished. */
const beforeLive = (completed: Readonly<Record<string, boolean>>): Readonly<Record<string, boolean>> =>
	completed.live === true || completed.team !== true ? completed : { ...completed, team: false }

/** The first step not done yet; the last one when all are. */
const firstIncompleteStep = (completed: Readonly<Record<string, boolean>>): StepId =>
	Option.getOrElse(
		Arr.findFirst(STEP_IDS, (step) => completed[step] !== true),
		(): StepId => "team",
	)

const StoredQuickStartState = Schema.fromJsonString(
	Schema.Struct({
		...QuickStartState.fields,
		// An old wizard's step (or anything else) resumes at the first step still to do.
		activeStep: Schema.String,
		qualifyAnswers: StoredQualifyAnswers,
		stack: Schema.optionalKey(StackAnswers),
	}).pipe(
		Schema.decodeTo(QuickStartState, {
			decode: SchemaGetter.transform((stored) => {
				const completedSteps = beforeLive(
					isLegacyFinished(stored.completedSteps)
						? Rec.fromEntries(Arr.map(STEP_IDS, (step) => [step, true]))
						: stored.completedSteps,
				)
				const activeStep = Option.getOrElse(decodeStepId(stored.activeStep), () =>
					firstIncompleteStep(completedSteps),
				)
				return {
					...stored,
					stack: stored.stack ?? NO_STACK,
					completedSteps,
					// A save from when team came first resumes on the live screen it has not seen.
					activeStep: activeStep === "team" && completedSteps.live !== true ? "live" : activeStep,
				}
			}),
			encode: SchemaGetter.transform((state) => state),
		}),
	),
)

export const DEFAULT_QUICK_START_STATE: QuickStartState = {
	completedSteps: {},
	dismissed: false,
	selectedFramework: null,
	activeStep: "plan",
	qualifyAnswers: { role: null, roleDetail: "", intents: [] },
	stack: NO_STACK,
	checklistDismissed: false,
	checklistExpanded: true,
}

/** Keyed by org, or `"default"` without one. */
export const storageKeyOf = (orgId: Option.Option<string>): string =>
	`maple-onboarding-v6-${Option.getOrElse(orgId, () => "default")}`

export const readQuickStartState = (key: string): Effect.Effect<QuickStartState> =>
	Effect.sync(() =>
		Option.getOrElse(
			Option.flatMap(readLocalStorage(key), Schema.decodeUnknownOption(StoredQuickStartState)),
			() => DEFAULT_QUICK_START_STATE,
		),
	)

export const writeQuickStartState = (key: string, state: QuickStartState): Effect.Effect<void> =>
	Effect.flatMap(Schema.encodeEffect(StoredQuickStartState)(state), (json) =>
		Effect.sync(() => writeLocalStorage(key, json)),
	).pipe(Effect.ignore)

/**
 * The step on screen: the saved one, else the first incomplete one. An org that already holds a
 * plan skips the plan step, wherever the save left off.
 */
export const resolveQuickStartStep = (state: QuickStartState, hasPlan: boolean): StepId => {
	const steps = Arr.filter(STEP_IDS, (step) => !(hasPlan && step === "plan"))
	return Option.getOrElse(
		Option.orElse(
			Arr.findFirst(steps, (step) => step === state.activeStep),
			() => Arr.findFirst(steps, (step) => state.completedSteps[step] !== true),
		),
		(): StepId => "team",
	)
}

/** `completeStep(id)`: mark it done and, if it is the current step, move on to the next. */
export const completeStep = (state: QuickStartState, id: StepId, hasPlan: boolean): QuickStartState => {
	const index = STEP_IDS.indexOf(id)
	const next = STEP_IDS[Num.increment(index)]
	const updated: QuickStartState = {
		...state,
		completedSteps: { ...state.completedSteps, [id]: true },
		activeStep:
			resolveQuickStartStep(state, hasPlan) === id && next !== undefined ? next : state.activeStep,
	}
	return id === "connect" ? { ...updated, connectDeferred: false } : updated
}

/** "I'll do this later" on the connect step: on to the team step, past the live screen its data would fill. */
export const deferConnect = (state: QuickStartState): QuickStartState => ({
	...state,
	completedSteps: { ...state.completedSteps, connect: true, live: true },
	connectDeferred: true,
	activeStep: "team",
})

/**
 * Continue on the connect step of someone who migrates: the agent and the migration page do the rest,
 * so neither the live screen nor the overview's setup card waits for data.
 */
export const continueMigrating = (state: QuickStartState): QuickStartState => ({
	...state,
	completedSteps: { ...state.completedSteps, connect: true, live: true },
	skippedSteps: [
		...(state.skippedSteps ?? []),
		...Arr.filter(["connect", "live"] as const, (step) => state.completedSteps[step] !== true),
	],
	connectDeferred: false,
	checklistDismissed: true,
	activeStep: "team",
})

/** The switch on the connect step; back to a new setup, what {@link continueMigrating} did is undone. */
export const withMigrating = (state: QuickStartState, isMigrating: boolean): QuickStartState => {
	const { skippedSteps = [], ...rest } = state
	return isMigrating || skippedSteps.length === 0
		? { ...state, isMigrating }
		: {
				...rest,
				isMigrating,
				completedSteps: {
					...state.completedSteps,
					...Rec.fromEntries(Arr.map(skippedSteps, (step) => [step, false])),
				},
				checklistDismissed: false,
			}
}

/** Onboarding is over once its last step is done. */
export const isQuickStartFinished = (state: QuickStartState): boolean =>
	state.completedSteps[STEP_IDS[Num.decrement(STEP_IDS.length)] ?? "team"] === true

/** A finished save with no plan behind it: back to the plan step, and no longer finished. */
export const reopenedForPlan = (state: QuickStartState): QuickStartState => ({
	...state,
	activeStep: "plan",
	completedSteps: {
		...state.completedSteps,
		plan: false,
		[STEP_IDS[Num.decrement(STEP_IDS.length)] ?? "team"]: false,
	},
})

const sameLanguages = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
	a.length === b.length && Arr.every(a, (value, index) => b[index] === value)

/** New stack picks, and what the setup checklist derives from them (its intents and first snippet). */
export const withStack = (state: QuickStartState, stack: StackPicks): QuickStartState => {
	const keepExisting =
		state.selectedFramework !== null &&
		(sameLanguages(state.stack.languages, stack.languages) ||
			Arr.some(stack.languages, (lang) => frameworkForLanguage(lang) === state.selectedFramework))
	return {
		...state,
		stack: { languages: [...stack.languages], platforms: [...stack.platforms] },
		qualifyAnswers: { ...state.qualifyAnswers, intents: [...intentsOf(stack)] },
		selectedFramework: keepExisting ? state.selectedFramework : frameworkOf(stack),
	}
}
