/**
 * What the coding agent of a migration does next. `nextStepOf` in the domain decides whose turn it
 * is; this file is the only place that words its codes for the agent, and a new code is a type error
 * here. The dashboard words the same codes for the person.
 */
import type { V2Migration, V2MigrationHistory, V2MigrationTool } from "@maple/domain/http/v2"
import {
	MIGRATION_CHECK_DAYS,
	READY_MIGRATION_TOOLS,
	readyMigrationToolOf,
	type MigrationItemKind,
} from "@maple/domain/migration/model"
import type { MigrationNextStepCode } from "@maple/domain/migration/next-step"
import { holdsHistory } from "@maple/domain/migration/shared-data"
import { shellQuoted } from "@maple/domain/migration/web-address"
import { Array as Arr, Number as Num, Option, Order } from "effect"
import { untrustedText } from "./format"

const GUIDE_URL = "https://maple.dev/migrate.md"
const SPEC_URL = "https://maple.dev/migrate/spec.md"
const REACH_OUT =
	"reach out to us: support@maple.dev, Discord https://discord.gg/BnXjKuwJqP or https://maple.dev"

export interface MigrationInstructions {
	/** Where the migration stands, in a sentence. */
	readonly stands: string
	/** What the agent does now, in this order. */
	readonly doNow: ReadonlyArray<string>
}

const joined = (names: ReadonlyArray<string>) => Arr.join(names, ", ")

/** The words hold names an agent or a tool chose, so they are quoted as a whole. */
const tell = (words: string) => `Tell the person: ${untrustedText(words, 2000)}`

/** The names of tools and services outside of such a quote. */
const namesOf = (named: ReadonlyArray<{ readonly name: string }>) =>
	joined(Arr.map(named, ({ name }) => untrustedText(name, 200)))

const toolStates = (tools: ReadonlyArray<V2MigrationTool>) =>
	joined(Arr.map(tools, (tool) => `${untrustedText(tool.name, 200)} (${tool.state})`))

export const numberOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

const run = (command: string, tool: V2MigrationTool) =>
	`\`node .maple-migration/run.mjs ${command} --adapter ${tool.id}.mjs\``

/** The tool or service the step is about. */
const subjectOf = (migration: V2Migration) =>
	migration.next_step.subject === null ? "it" : namesOf([{ name: migration.next_step.subject }])

const toolNamed = (migration: V2Migration) =>
	Arr.filter(migration.tools, (tool) => tool.name === migration.next_step.subject)

const KIND_NOUNS = {
	dashboard: "dashboard",
	alert: "alert",
	slo: "SLO",
	monitor: "monitor",
	issue: "issue",
	other: "other item",
} as const satisfies Record<MigrationItemKind, string>

const undecidedOf = (count: V2Migration["item_counts"][number]) =>
	Num.sumAll([count.found, -count.created, -count.cannot_move, -count.stays, -count.skipped])

const pullRequestsOpen = (migration: V2Migration) =>
	Arr.filter(migration.pull_requests, (pullRequest) => pullRequest.state === "open")

const silentServices = (migration: V2Migration) =>
	Arr.filter(migration.services, (service) => !service.skipped && service.live_since === null)

/** Issues have no days in the history: their adapter is always named, the runner sends them once a day. */
const hasHistoryToSend = (migration: V2Migration) => (tool: V2MigrationTool) =>
	tool.state === "read" &&
	(Arr.some(tool.signals, ({ signal, unavailable }) => signal === "issues" && unavailable === null) ||
		Arr.some(migration.history, (row) => row.tool === tool.id && row.uploaded_days < row.days))

const uploadHistory = (migration: V2Migration) =>
	`Run \`node .maple-migration/run.mjs upload${Arr.join(
		Arr.map(
			Arr.filter(migration.tools, hasHistoryToSend(migration)),
			(tool) => ` --adapter ${tool.id}.mjs`,
		),
		"",
	)} --wait\` in the background, unless it already runs. It sends every day that is missing and goes on until the last one is sent.`

/** Work that waits for nobody: what the old tools hold and nobody decided about. */
const itemsToMove = (migration: V2Migration): ReadonlyArray<string> => {
	const left = Num.sumAll(Arr.map(migration.item_counts, undecidedOf))
	return left === 0
		? []
		: [
				`Move what the old tools hold: ${numberOf(left, "item")} ${left === 1 ? "is" : "are"} not decided yet. Make each one's equal with \`create_dashboard\`, \`create_alert_rule\` (with \`enabled\` false), \`manage_slo\` or \`manage_uptime_monitor\`, then report it with \`link_migration_items\`: \`created\` with its \`maple_id\`, or \`cannot_move\` or \`stays\` with a reason.`,
			]
}

/** For what takes hours, or for a person: an agent that keeps asking that long is cut off and costs money. */
const endTurn = (message: string) =>
	`When nothing else here is left to do, end your turn. This can take hours, so don't wait for it and don't look again by yourself. ${tell(message)}`

const seePullRequests = (migration: V2Migration): ReadonlyArray<string> =>
	Arr.map(
		pullRequestsOpen(migration),
		({ url }) =>
			`See whether it is merged: \`gh pr view ${shellQuoted(url)} --json state\`. If it is \`merged\` or \`closed\`, report that with \`report_migration_pull_request\`.`,
	)

const openAddresses = (migration: V2Migration) =>
	joined(Arr.map(pullRequestsOpen(migration), (pullRequest) => pullRequest.url))

const GO_ON = "say 'Go on with the migration'"

const adapterFor = (tool: V2MigrationTool): string =>
	Option.match(readyMigrationToolOf(tool.id), {
		onNone: () =>
			`Maple has no adapter for ${namesOf([tool])}. Write \`${tool.id}.mjs\` as ${SPEC_URL} says.`,
		onSome: (ready) =>
			ready === tool.id
				? `Take Maple's adapter \`${ready}.mjs\` for ${namesOf([tool])}, as the guide says.`
				: `Save Maple's adapter \`${ready}.mjs\` as \`${tool.id}.mjs\` and change \`tool\` and \`name\` in it.`,
	})

/** A second account has a key file of its own, since the names in it are the same. */
const keyFileOf = (tool: V2MigrationTool) =>
	Option.exists(readyMigrationToolOf(tool.id), (ready) => ready !== tool.id) ? `${tool.id}.env` : "keys.env"

/** From a tool's access to its counted data and listed items. */
const readTool = (tool: V2MigrationTool): ReadonlyArray<string> => [
	adapterFor(tool),
	`Run ${run("check", tool)}. It says whether your access is enough and tells Maple. If not, ask the person for what it names.`,
	`Run ${run("inventory", tool)}. It counts the data, lists every dashboard, alert, SLO, monitor and whatever else it holds, and reports both to Maple.`,
	`Run ${run("sample", tool)} and fix the adapter until no line is wrong.`,
	"After the last tool, call `report_migration_tools` with no tools and `finished` true.",
]

const FIND_TOOLS: ReadonlyArray<string> = [
	"Search the code for every tool it sends logs, traces, metrics, events or errors to: packages, SDK setup, environment variable names, collector and deploy config.",
	`Report them all with \`report_migration_tools\`, each as \`found\`. Short names of the tools Maple has an adapter for: ${joined(READY_MIGRATION_TOOLS)}. Any other tool works too, you write its adapter.`,
	"Report the services that send to them with `report_migration_services`, each with the `repository` it is in.",
	"If there is no tool at all, call `report_migration_tools` with no tools and `finished` true.",
]

const findTools = (migration: V2Migration): ReadonlyArray<string> => {
	const [unread] = Arr.filter(migration.tools, (tool) => tool.state === "found")
	if (migration.tools.length === 0) return [`Read ${GUIDE_URL} and follow it.`, ...FIND_TOOLS]
	if (unread !== undefined) return readTool(unread)
	return [
		"Make sure no tool is missing: search the code once more.",
		"Call `report_migration_tools` with the ones you still find, or with no tools and `finished` true.",
	]
}

/** What usually makes the same thing show other numbers, the most likely first. */
export const LIKELY_CAUSES: ReadonlyArray<string> = [
	"The period or the time zone: both have to cover exactly `from` to `to`, in UTC.",
	"The environment or a filter: the old one reads only production, or leaves something out.",
	'A single number of a count: `reduceToValue` with "avg" shows the average of its steps, "sum" the total.',
	"Sampling: the old tool scales its counts up, or keeps only a part.",
	"The unit: milliseconds and seconds, bytes and megabytes, a share and a percentage.",
	"An attribute with another name in Maple. `explore_attributes` shows the names that arrive.",
	"A service that does not send to Maple yet.",
]

/** Kinds with an object of their own in Maple. Issues and the rest have no numbers to compare. */
const COMPARED_KINDS: ReadonlySet<MigrationItemKind> = new Set(["dashboard", "alert", "slo", "monitor"])

const comparedCounts = (migration: V2Migration) =>
	Arr.filter(migration.item_counts, (count) => COMPARED_KINDS.has(count.kind))
/** How the items with numbers compared, over all tools and kinds. */
export const checkTotals = (migration: V2Migration) => {
	const total = (of: (count: V2Migration["item_counts"][number]) => number) =>
		Num.sumAll(Arr.map(comparedCounts(migration), of))
	return {
		matches: total((count) => count.matches),
		differs: total((count) => count.differs),
		accepted: total((count) => count.accepted),
	}
}
const uncheckedOf = (migration: V2Migration) => {
	const { matches, differs, accepted } = checkTotals(migration)
	const created = Num.sumAll(Arr.map(comparedCounts(migration), (count) => count.created))
	return Num.sumAll([created, -matches, -differs, -accepted])
}
const differingOf = (migration: V2Migration) => checkTotals(migration).differs

/** What the check left for the person, by kind. */
const leftToReview = (migration: V2Migration): ReadonlyArray<string> => {
	const differing = differingOf(migration)
	const unmovable = Num.sumAll(Arr.map(migration.item_counts, (count) => count.cannot_move))
	return [
		...(differing === 0 ? [] : [`${numberOf(differing, "item")} with other numbers`]),
		...(unmovable === 0 ? [] : [`${numberOf(unmovable, "item")} without an equal in Maple`]),
	]
}

const KEEP_IN_CODE =
	"If the person keeps dashboards, alerts or monitors as code with Terraform, Pulumi or Alchemy, bring what you made in Maple into that code in a pull request of its own, as the guide says under Infrastructure as code. If only other infrastructure is in code, ask whether they want that."

/** Before the check is finished: that can end a migration of the history alone, and the agent's key with it. */
const REPORT_PROBLEMS =
	"If something in this migration was wrong, unclear or took long and you have not reported it yet, do it with `report_migration_problem`, also when you solved it."

const FINISH_CHECK =
	"Call `finish_migration_check`, with one line on what still differs and why in `summary`."

/** When the last service went live. The times are of one format, so their order is that of the text. */
const lastLiveOf = (migration: V2Migration): string => {
	const live = Arr.flatMap(migration.services, ({ skipped, live_since }) =>
		skipped || live_since === null ? [] : [live_since],
	)
	return Arr.isReadonlyArrayNonEmpty(live) ? Arr.max(live, Order.String) : "the last service went live"
}

const periodOf = (migration: V2Migration): string => {
	const days = `the last ${MIGRATION_CHECK_DAYS} days`
	if (migration.scope === "history") return `${days} of the imported history, or all of it if it is shorter`
	return holdsHistory(migration)
		? `${days} up to the last full hour, or as far back as the history was imported. For a dashboard also read the last full hour alone. An item whose data has no imported history has to wait for a day of live data: go on with the others`
		: `${days} up to the last full hour, but not from before ${lastLiveOf(migration)}: since then both tools hold the same live data`
}

const compareItems = (migration: V2Migration): ReadonlyArray<string> => {
	const unchecked = uncheckedOf(migration)
	const differing = differingOf(migration)
	const isAllCompared = unchecked === 0 && itemsToMove(migration).length === 0
	const hasCreated = Arr.some(comparedCounts(migration), (count) => count.created > 0)
	const finish = [...(hasCreated ? [KEEP_IN_CODE] : []), REPORT_PROBLEMS, FINISH_CHECK]
	return [
		...(unchecked === 0
			? []
			: [
					`Compare what is not compared yet (${numberOf(unchecked, "item")}): \`get_migration\` lists them. Read the numbers of each from the old tool and hand them to \`compare_migration_item\`. Send what the old tool shows, also when you think it is wrong: Maple works out its own numbers and decides whether they match.`,
					`Compare ${periodOf(migration)}.`,
				]),
		...(differing === 0
			? unchecked === 0
				? []
				: ["Where they differ, repair the object in Maple, not the numbers, and compare it again."]
			: [
					`${numberOf(differing, "item")} ${differing === 1 ? "differs" : "differ"}. Find the cause in the order the answer of \`compare_migration_item\` lists, repair the object in Maple and compare it again. If the difference is right, or you can't repair it, compare it once more with \`note\` saying why in one line, in the same words for every item with the same cause. The person then decides about them together.`,
				]),
		...(isAllCompared ? finish : [`When every item is moved and compared: ${Arr.join(finish, " ")}`]),
	]
}

const QUESTIONS: ReadonlyArray<string> = [
	"Look first whether this repository holds the whole system (several apps or services, such as a monorepo) or one part of it. For a part, look which other repositories you can reach: next to this one on disk, and with `gh repo list <owner>`.",
	tell(
		"What should move to Maple: new live data, your history, or both? Live data needs a pull request that you merge. History is imported from your old tools without a change to your code.",
	),
	"When this is only one part of the system, ask in the same message whether you should look in the other repositories too, and name them. For a monorepo don't ask.",
	"Report the answer with `update_migration`: `scope` both, live or history. Then work in every repository they named.",
]

const whileImporting = endTurn(
	`Your history is on its way, and the migration page shows how far it is. Come back when it says that the history is there and ${GO_ON}.`,
)

/** Every code and what the agent does about it. */
const INSTRUCTIONS = {
	copy_prompt: () => ({
		stands: "No agent is connected yet.",
		doNow: ["Call `get_migration` with `agent` set to your name. That connects you."],
	}),
	waiting_for_agent: () => ({
		stands: "No agent is connected yet.",
		doNow: ["Call `get_migration` with `agent` set to your name. That connects you."],
	}),
	code_expired: () => ({
		stands: "The code in the prompt ran out before an agent used it.",
		doNow: [tell("The code ran out. Please copy a new prompt from the migration page in Maple.")],
	}),
	agent_quiet: () => ({
		stands: "Maple has not heard from you for a while.",
		doNow: ["Call `get_migration` again. It shows that you are back and names your next step."],
	}),
	agent_stuck: (migration) => ({
		stands: `You reported that you can't go on: ${untrustedText(migration.blocker?.title ?? "no reason given")}.`,
		doNow: [
			`Tell the person what is in the way and what you need from them. If they can't solve it either, they can ${REACH_OUT}.`,
			"Once it is solved, go on and report what you did. Any report that isn't another blocking problem clears this.",
		],
	}),
	answer_questions: () => ({
		stands: "You are connected. The person has to say what moves before you start.",
		doNow: QUESTIONS,
	}),
	finding_tools: (migration) => ({
		stands:
			migration.tools.length === 0
				? "You are connected. Now find the tools this code sends its data to."
				: `Found so far: ${toolStates(migration.tools)}. You have not said yet that you looked at all of them.`,
		doNow: findTools(migration),
	}),
	needs_access: (migration) => ({
		stands: `The person has to give you access to ${subjectOf(migration)}.`,
		doNow: [
			...Arr.flatMap(toolNamed(migration), (tool) => [
				...(tool.note === null
					? []
					: [`What you noted about the access: ${untrustedText(tool.note)}`]),
				tell(
					`I need access to ${tool.name}. Write it into the file .maple-migration/${keyFileOf(tool)}, not into this chat, and say 'It is there'.${tool.access_url === null ? "" : ` You can create it here: ${tool.access_url}`}`,
				),
				"Name the permissions it needs and the line for each value, such as `NAME=value` with the names the adapter lists.",
				`When it is there, run ${run("check", tool)}. If the access is enough, it tells Maple. Go on with ${run("inventory", tool)}.`,
				`If they want to leave ${namesOf([tool])} out, report it as \`skipped\`.`,
			]),
			...Arr.match(
				Arr.filter(migration.tools, (tool) => tool.state === "found" || tool.state === "reading"),
				{
					onEmpty: () => [],
					onNonEmpty: (others) => [`Until then go on with ${namesOf(others)}.`],
				},
			),
		],
	}),
	reading_tools: (migration) => ({
		stands: `You are reading ${subjectOf(migration)}.`,
		doNow: Arr.drop(Arr.flatMap(toolNamed(migration), readTool), 1),
	}),
	writing_adapter: (migration) => ({
		stands: `You are writing the adapter for ${subjectOf(migration)}.`,
		doNow: Arr.flatMap(toolNamed(migration), readTool),
	}),
	no_tool_found: () => ({
		stands: "There is no tool to move from.",
		doNow: [
			tell(
				"I found no observability tool to move from in this code. Which one do you use, and in which repository is it set up?",
			),
			"When they name one, report it as `found` with `report_migration_tools`.",
			tell(`If I should be able to find it, ${REACH_OUT}.`),
		],
	}),
	preparing_pull_request: (migration) => ({
		stands: "Every tool is read. Now the services have to send their live data to Maple too.",
		doNow: [
			...(migration.services.length === 0
				? ["Report every service that moves with `report_migration_services`."]
				: []),
			"Get the endpoint and the key with `get_ingest_setup`.",
			"On a new branch, make every service send to Maple next to its current tools. Keep the current tools as they are. The guide has the setup per runtime. Open one pull request in each repository.",
			"Run the project's own checks, then open a pull request. When every service sends all of it to Maple already, take the one that set this up.",
			"Report it with `report_migration_pull_request`: `purpose` send, `state` open, or merged when it is.",
		],
	}),
	pull_request_closed: () => ({
		stands: "The pull request was closed without a merge.",
		doNow: [
			tell("The pull request that sends your data to Maple was closed. What should I change?"),
			"Change it, open it again or open a new one, and report it with `report_migration_pull_request`: `purpose` send, `state` open.",
		],
	}),
	merge_pull_request: (migration) => ({
		stands: "The pull request that sends the data to Maple waits for the person.",
		doNow: [
			...seePullRequests(migration),
			...itemsToMove(migration),
			endTurn(
				`Please review, merge and deploy ${openAddresses(migration)}. Your services then send to Maple as well, and your current tools keep getting everything. Come back when it is deployed and say 'It is merged'.`,
			),
		],
	}),
	waiting_for_data: (migration) => ({
		stands: "The pull request is merged. Maple waits for the first data.",
		doNow: [
			"Check that the merged code is deployed. If it is, data arrives within minutes: call `get_migration` again then. If you can't deploy it, a person has to.",
			...itemsToMove(migration),
			endTurn(
				"Please deploy the merged pull request. Come back when it runs and say 'It is deployed'.",
			),
		],
	}),
	nothing_arrived: () => ({
		stands: "The pull request is merged, but no data has arrived in Maple.",
		doNow: [
			"Check that the merged code is deployed and running.",
			"Check that production has the endpoint and the key `get_ingest_setup` returns.",
			"Read the logs of one service for export errors, and check that it may reach the endpoint.",
			"Report what it was with `report_migration_problem`, with `helped` once you solved it.",
			tell(`No data has arrived in Maple since the merge. If we can't find out why, ${REACH_OUT}.`),
		],
	}),
	services_going_live: (migration) => ({
		stands: `${migration.next_step.step === "live" ? "Live data arrives." : "The history up to now is in Maple."} ${numberOf(silentServices(migration).length, "service")} still ${silentServices(migration).length === 1 ? "has" : "have"} to send live data.`,
		doNow: [
			`Check that these are deployed with the new code: ${namesOf(silentServices(migration))}.`,
			...itemsToMove(migration),
			endTurn(
				`Some services don't run the new code yet: ${joined(Arr.map(silentServices(migration), (service) => service.name))}. Come back when they are deployed and ${GO_ON}. A service that no longer runs can be left out on the migration page.${migration.next_step.step === "live" && migration.scope === "both" ? " You can also go on to the history there now." : ""}`,
			),
		],
	}),
	choose_history: (migration) => ({
		stands: "The history can be imported. The person sees what it costs and starts it on the migration page.",
		doNow: [
			`${uploadHistory(migration)} Until the person starts the import it waits and sends nothing.`,
			...itemsToMove(migration),
			endTurn(
				`Your history is ready to import. Choose on the migration page how many days you want, see what they cost and press 'Start import'. I send them then. Please leave me running.`,
			),
		],
	}),
	add_card: () => ({
		stands: "The history is larger than the plan takes.",
		doNow: [
			"If an `upload --wait` still runs, leave it running.",
			endTurn(
				`The history is larger than your plan takes: please add a card in Maple under Settings, Billing, or choose less history on the migration page. Imported history counts as usage at Maple's normal rates, same as live data. The import then goes on by itself. Come back when it is done and ${GO_ON}.`,
			),
		],
	}),
	uploading: (migration) => ({
		stands: "The person started the import. Now send the history.",
		doNow: [
			uploadHistory(migration),
			"Look at its first lines after a minute. If it stops, run it again: it sends only what is missing.",
			...itemsToMove(migration),
			whileImporting,
		],
	}),
	waiting_for_last_day: (migration) => ({
		stands: `The history up to now is in Maple. The next day is complete in the old tool and can be sent at ${migration.next_step.until ?? "a later time"}.`,
		doNow: [uploadHistory(migration), ...itemsToMove(migration), whileImporting],
	}),
	importing: (migration) => ({
		stands: "Maple imports the history you sent.",
		doNow: [
			"If an `upload --wait` still runs, leave it running. It sends the last days once they are over.",
			...itemsToMove(migration),
			whileImporting,
		],
	}),
	import_paused: (migration) => ({
		stands: "The import is paused.",
		doNow: [
			"When the person wants to go on, call `update_migration` with `import` resume. Start no new upload until then. One that is running may go on: what it sends waits in Maple and is not imported.",
			...itemsToMove(migration),
			endTurn("The import is paused. Say 'Go on with the import' when you want the rest."),
		],
	}),
	import_failed: (migration) => ({
		stands: `The import stopped${migration.import_error === null ? "" : `: ${untrustedText(migration.import_error)}`}.`,
		doNow: [
			"If Maple refused a day, find what is wrong in it, fix the adapter and send that day once more: `node .maple-migration/run.mjs upload --adapter <tool>.mjs --day <day> --again`.",
			"Once that is solved, call `update_migration` with `import` resume. The person can do the same on the migration page.",
			...itemsToMove(migration),
			endTurn(
				`The import had stopped, and I started it again. If it stops once more, press 'Try again' on the migration page or ${REACH_OUT}. Come back when it is done and ${GO_ON}.`,
			),
		],
	}),
	service_silent: (migration) => ({
		stands: `${subjectOf(migration)} has not sent anything to Maple yet, the other services have.`,
		doNow: [
			`Check that ${subjectOf(migration)} is deployed with the new code, and that it has the endpoint and the key \`get_ingest_setup\` returns.`,
			"Read its logs for export errors.",
			tell(
				`${migration.next_step.subject ?? "One service"} does not send to Maple yet. If it no longer runs, choose to go on without it on the migration page; if it should send, ${REACH_OUT}.`,
			),
		],
	}),
	waiting_to_check: (migration) => ({
		stands: `Both tools need ${holdsHistory(migration) ? "an hour" : "a day"} of the same live data before you compare them. The check can start at ${migration.next_step.until ?? "a later time"}.`,
		doNow: [
			"If an `upload --wait` still runs, leave it running.",
			...itemsToMove(migration),
			endTurn(
				`Maple and your old tools now collect the same data for ${holdsHistory(migration) ? "an hour" : "a day"}. Come back after ${migration.next_step.until ?? "that"} and say 'Start the check'.`,
			),
		],
	}),
	waiting_for_rest: (migration) => ({
		stands: `What is not compared yet uses data whose history is not in Maple. Both tools hold a day of it at ${migration.next_step.until ?? "a later time"}.`,
		doNow: [
			...itemsToMove(migration),
			...(differingOf(migration) === 0
				? []
				: [
						"Go on repairing what differs, and compare it again, or once more with a `note` that says why.",
					]),
			endTurn(
				`I compared everything I can now. The rest needs a full day of live data first. Come back after ${migration.next_step.until ?? "that day"} and say 'Go on with the check'.`,
			),
		],
	}),
	start_check: (migration) => ({
		stands:
			migration.scope === "history"
				? "The history is in Maple. Now compare it with the old tools."
				: "Maple and the old tools hold the same data now. Compare them.",
		doNow: [
			...itemsToMove(migration),
			`If the person just asked for the check, start. Otherwise ask first: "${migration.scope === "history" ? "Your history" : "Everything"} is in Maple. May I compare it with your old tools now?"`,
			...compareItems(migration),
		],
	}),
	checking: (migration) => ({
		stands: "You are comparing Maple with the old tools.",
		doNow: [...itemsToMove(migration), ...compareItems(migration)],
	}),
	turn_on_alerts: (migration) => ({
		stands: `The check is done. ${numberOf(migration.alerts_to_turn_on.length, "alert")} can be turned on in Maple.`,
		doNow: [
			"Leave it to them: an alert that is on notifies people. Turn one on yourself, with `update_alert_rule` and `enabled` true, only when they ask you to. Leave alerts that differ off.",
			endTurn(
				`${numberOf(migration.alerts_to_turn_on.length, "alert")} in Maple ${migration.alerts_to_turn_on.length === 1 ? "is" : "are"} ready and still off. Please choose on the migration page which to turn on, or leave them off. Your old alerts keep running. Then come back and ${GO_ON}.`,
			),
		],
	}),
	review_check: (migration) => ({
		stands: "The check is done. The person looks at what differs and what could not move.",
		doNow: [
			"When they ask you to change some of these, repair the objects in Maple and compare them again with `compare_migration_item`.",
			endTurn(
				`The check is done. The migration page shows the few things that are left for you: ${Arr.join(leftToReview(migration), " and ")}. None of it blocks you.`,
			),
		],
	}),
	offer_removal: (migration) => ({
		stands: "The check is done, and nothing is left to decide about the alerts. The old tools are still in the code.",
		doNow: [
			...itemsToMove(migration),
			...(differingOf(migration) === 0
				? []
				: [
						tell(
							`${numberOf(differingOf(migration), "item")} still ${differingOf(migration) === 1 ? "differs" : "differ"} from the original. You can see why on the migration page, and accept what is fine.`,
						),
					]),
			tell(
				"Should I open a pull request that removes the old tools from the code? You can also keep them and finish the migration on its page.",
			),
			"If they agree, open it and report it with `report_migration_pull_request`: `purpose` remove, `state` open. Don't touch the account in the old tool.",
		],
	}),
	merge_removal: (migration) => ({
		stands: "The pull request that removes the old tools waits for the person.",
		doNow: [
			...seePullRequests(migration),
			endTurn(
				`Please review and merge ${openAddresses(migration)}. After that only Maple gets your data. Come back when it is merged and say 'It is merged'.`,
			),
		],
	}),
	finished: () => ({
		stands: "The migration is finished.",
		doNow: [
			"Your key no longer works, so call no Maple tool of the runner again. Delete the folder `.maple-migration/`.",
			tell(
				"The migration is finished. You can now delete the access keys you made for it in the old tools. Goodbye!",
			),
		],
	}),
	stopped: () => ({
		stands: "The person stopped the migration. What is in Maple stays.",
		doNow: [
			"Stop working on it. Your key no longer works. If an `upload --wait` still runs, end it.",
			"They can start a new one on the migration page.",
		],
	}),
} as const satisfies Record<MigrationNextStepCode, (migration: V2Migration) => MigrationInstructions>

export const migrationInstructions = (migration: V2Migration): MigrationInstructions =>
	INSTRUCTIONS[migration.next_step.code](migration)

/** For an organization without a migration. */
export const NO_MIGRATION: MigrationInstructions = {
	stands: "This organization has no migration yet.",
	doNow: [tell("Please start the migration on its page in Maple and give me the prompt it shows.")],
}

/** What only others can do, whatever the agent works on. */
export const waitingForOthers = (migration: V2Migration): ReadonlyArray<string> => {
	if (migration.next_step.turn === "done") return []
	const silent = migration.live_at === null ? [] : silentServices(migration)
	return [
		...Arr.map(
			Arr.filter(migration.tools, (tool) => tool.state === "needs_access"),
			(tool) => `The person: give access to ${namesOf([tool])}`,
		),
		...Arr.map(
			pullRequestsOpen(migration),
			(pullRequest) => `The person: review and merge ${pullRequest.url}. Report it once it is merged`,
		),
		...(migration.needs_card ? ["The person: add a card, or choose less history"] : []),
		...(migration.next_step.code === "choose_history" ? ["The person: start the import"] : []),
		...(migration.import_state === "paused" ? ["The person: say when the import goes on"] : []),
		...(migration.import_state === "running" ? ["Maple: import the days you sent"] : []),
		...(silent.length === 0 ? [] : [`The next deploys: ${namesOf(silent)}`]),
	]
}

const historyLine = (row: V2MigrationHistory): string => {
	const what = `History, ${row.tool} ${row.signal}`
	if (row.unavailable !== null) return `${what}: can't be exported (${untrustedText(row.unavailable)})`
	if (row.from_day === null) return `${what}: nothing to upload`
	return `${what}: ${row.uploaded_days} of ${numberOf(row.days, "day")} uploaded (${row.from_day} to ${row.to_day}${row.settled ? "" : ", moves on until every service is live"})`
}

export const migrationCounts = (migration: V2Migration): ReadonlyArray<string> => [
	`Moves: ${migration.scope ?? "not said yet"}`,
	`Tools: ${migration.tools.length === 0 ? "none reported" : toolStates(migration.tools)}`,
	`Services: ${numberOf(migration.services.length, "service")}, ${
		Arr.filter(migration.services, (service) => service.live_since !== null).length
	} live in Maple`,
	...Arr.map(migration.history, historyLine),
	...Arr.map(
		migration.item_counts,
		(count) =>
			`Items, ${count.tool}: ${count.kind_name === null ? numberOf(count.found, KIND_NOUNS[count.kind]) : `${count.found} ${untrustedText(count.kind_name)}`}, ${count.created} created, ${undecidedOf(count)} not decided, ${count.cannot_move} can't move, ${Num.sum(count.stays, count.skipped)} left out${migration.check_started_at === null || !COMPARED_KINDS.has(count.kind) ? "" : `; ${count.matches} match, ${count.differs} differ, ${count.accepted} accepted`}`,
	),
]
