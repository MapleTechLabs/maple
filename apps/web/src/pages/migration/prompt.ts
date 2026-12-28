/** The prompt the person pastes into their coding agent. */
import { Array as Arr } from "effect"
import { MASKED_HANDOFF_CODE } from "../../kit/onboard-skill"
import { apiPublicUrl } from "../../platform/api-base-url"

export const MIGRATION_GUIDE_URL = "https://maple.dev/migrate.md"

/** What the agent is asked for: the whole move, or what the migration waits for now. */
export type PromptTask =
	| Readonly<{ _tag: "Move" }>
	| Readonly<{ _tag: "Continue" }>
	| Readonly<{ _tag: "FixPullRequest" }>
	| Readonly<{ _tag: "FixArrival" }>
	| Readonly<{ _tag: "FixService"; service: string }>
	| Readonly<{ _tag: "Check" }>
	| Readonly<{ _tag: "FixDifferences"; kinds: string }>
	| Readonly<{ _tag: "Remove" }>

export const promptSentence = (task: PromptTask): string => {
	switch (task._tag) {
		case "Move":
			return "Migrate this project to Maple: find the observability tools it uses and move their data, dashboards and alerts over."
		case "Continue":
			return "Continue the Maple migration of this project where it stopped."
		case "FixPullRequest":
			return "Open a new pull request for the Maple migration of this project. The last one was closed without merging."
		case "FixArrival":
			return "Find out why no data has arrived in Maple since the migration pull request was merged, and fix it."
		case "FixService":
			return `Find out why the service ${task.service} sends nothing to Maple, and fix it.`
		case "Check":
			return "Finish the Maple migration of this project: compare Maple with the old tools and repair what differs."
		case "FixDifferences":
			return `In the Maple migration of this project, change the ${task.kinds} that still differ so they show what the old tools show, and compare them again.`
		case "Remove":
			return "Open a pull request that removes the old observability tools from this project."
	}
}

/** The code connects the agent once; it goes to the API of the region the organization lives in. */
export const migrationPrompt = (
	sentence: string,
	connection: Readonly<{ code: string; apiUrl: string }>,
): string =>
	Arr.join(
		[
			sentence,
			`Follow ${MIGRATION_GUIDE_URL}`,
			`Maple API: ${connection.apiUrl}`,
			`Migration code: ${connection.code}`,
		],
		"\n",
	)

/** The prompt as it shows before it is copied. */
export const maskedPrompt = (sentence: string): string =>
	migrationPrompt(sentence, { code: `maple_mg_${MASKED_HANDOFF_CODE}`, apiUrl: apiPublicUrl })

export const CODE_NOTE = "Code valid for 1 hour"
export const COPY_REFUSED = "Your browser blocked the copy. Select the text and copy it yourself."
