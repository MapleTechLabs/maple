/** Copying a prompt with a new code: the state its button draws from and what each answer does to it. */
import { CopyStatus } from "@maple/views/kit/copy-button.helpers"
import { Schema } from "effect"
import { toast } from "../../app-requests"
import { WriteMigrationPrompt } from "../../queries/migration"
import { CopySource, type PromptMessage, WaitCopyStatus } from "./messages"

export const COPY_FIELDS = {
	copied: Schema.Struct({ source: CopySource, status: CopyStatus }),
	/** The button that waits for a code. */
	minting: Schema.NullOr(CopySource),
	/** The prompt with its code, kept only when the browser refused the clipboard. */
	prompt: Schema.NullOr(Schema.String),
} as const

const CopyState = Schema.Struct(COPY_FIELDS)
export type CopyState = typeof CopyState.Type

export const ENTRY_COPY: CopyState = {
	copied: { source: "now", status: "idle" },
	minting: null,
	prompt: null,
}

/** The end of a copy: the button says how it went, and the text stays where the browser refused it. */
export const afterCopy = (source: CopySource, prompt: string | null, isWritten: boolean) => ({
	state: {
		minting: null,
		copied: { source, status: isWritten ? "copied" : "error" },
		prompt: isWritten ? null : prompt,
	} satisfies CopyState,
	request: WaitCopyStatus.make({}),
})

/** The API answered: with no code, with one that still has to be written, or with one that was. */
export const afterPrompt = ({
	source,
	clipboard,
	started,
	failure,
}: Extract<PromptMessage, { readonly _tag: "SettledPrompt" }>) => {
	if (started === null)
		return {
			state: { minting: null },
			request: toast("error", "Couldn't create a prompt", failure?.message),
		}
	// Still minting to the reader: the prompt exists and is being written.
	return clipboard === "not_attempted"
		? {
				state: { prompt: started.prompt },
				request: WriteMigrationPrompt.make({ source, prompt: started.prompt }),
			}
		: afterCopy(source, started.prompt, clipboard === "written")
}
