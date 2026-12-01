import { PageOutMessage } from "../contract"
import { String as Str } from "effect"

/** A finished copy's toast title, sentence case: `message` reads "Message copied". */
export const copiedTitle = (label: string | undefined): string =>
	label ? `${Str.capitalize(label)} copied` : "Copied to clipboard"

/** A failed copy's toast title: the label stays mid-sentence, so lower case. */
export const copyFailedTitle = (label: string | undefined): string =>
	label ? `Couldn't copy ${Str.toLowerCase(label)}` : "Couldn't copy"

/** The toast for a finished copy (no label: the generic titles). */
export const copyToast = (label: string | undefined, isOk: boolean, successMessage?: string) =>
	PageOutMessage.RequestedToast(
		isOk
			? { type: "success", title: successMessage ?? copiedTitle(label), description: "" }
			: { type: "error", title: copyFailedTitle(label), description: "" },
	)
