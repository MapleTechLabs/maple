// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { copiedTitle, copyFailedTitle } from "../../../page/kit/clipboard"

/** A finished copy as a toast, worded as `page/kit/clipboard`'s `copyToast`. */
export const copiedToast = (label: string | undefined, isOk: boolean) =>
	isOk
		? { type: "success" as const, title: copiedTitle(label), description: "" }
		: { type: "error" as const, title: copyFailedTitle(label), description: "" }
