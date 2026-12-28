import { DateTime, Array as Arr, Option, String as Str } from "effect"
import { defineNativePage } from "../../island"
import { investigationPageSpec } from "../../pages/investigations/detail"
import {
	type InvestigationAnswers,
	investigationIslandFixturePage,
} from "../../pages/investigations/detail/fixtures"
import { caseOf, investigationStates } from "../../pages/investigations/detail/states"
import { FIXTURE_THREAD } from "../../pages/investigations/conversation/fixture-thread"
import type { UIMessage } from "../../pages/investigations/conversation/ui-message"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/investigation?item=<state>`: the investigation page (Effect UI) inside the real shell, over
// fixtures, with one connected repository. Every state its parity test draws: `case-*` each verdict
// case, `evidence`, `chat` and `transcript` its tabs, `action-open` a proposed action's sheet (and the
// handoff inside it), `card-gate` the no-card trial, `resolving` and `restarting` a write in flight.

// `chat-long`: the fixture thread 40 times over, each copy's answer and fence its own, for perf work.
const LONG_THREAD: ReadonlyArray<UIMessage> = Arr.flatMap(Arr.range(1, 40), (round) =>
	Arr.map(
		Arr.filter(FIXTURE_THREAD, (message) => message.id !== "m0" && message.id !== "m4"),
		(message): UIMessage => ({
			...message,
			id: `${message.id}-${round}`,
			parts: Arr.map(message.parts, (part) =>
				part._tag === "text"
					? { ...part, text: Str.replaceAll("30_000", `${round}_000`)(part.text) }
					: "toolCallId" in part
						? { ...part, toolCallId: `${part.toolCallId}-${round}` }
						: part,
			),
		}),
	),
)

const STATES: ReadonlyArray<readonly [string, InvestigationAnswers]> = [
	...investigationStates(),
	[
		"chat-long",
		{
			sync: { _tag: "Ready", investigation: caseOf("diagnosed") },
			search: { tab: "chat" },
			history: LONG_THREAD,
		},
	],
]

/** The diagnosed case first: the default. */
const ITEMS: readonly [string, ...ReadonlyArray<string>] = [
	"case-diagnosed",
	...Arr.filter(
		Arr.map(STATES, ([name]) => name),
		(name) => name !== "case-diagnosed",
	),
]

const answersOf = (item: string): InvestigationAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): InvestigationAnswers => ({}),
	)

const diagnosed = caseOf("diagnosed")

export const lab = nativeShellLab("Investigation", {
	path: "/lab/investigation",
	items: ITEMS,
	route: AppRoute.Investigation({ id: diagnosed.id, search: {} }),
	orgId: "org_lab_investigation",
	page: (item) => {
		const answers: InvestigationAnswers = { repo: "acme/checkout", ...answersOf(item) }
		return defineNativePage(
			"Investigation",
			investigationIslandFixturePage(answers, DateTime.nowUnsafe().epochMilliseconds),
			{
				...investigationPageSpec,
				props: (route, envelope) => ({
					id: answers.id ?? route.id,
					search: answers.search ?? route.search,
					...envelope,
					context: {
						...envelope.context,
						aiCardGate: answers.aiCardGate ?? null,
						// The grants come from the session, as with Clerk.
						requiresSession: answers.grants !== undefined || envelope.context.requiresSession,
					},
				}),
			},
		)
	},
})
