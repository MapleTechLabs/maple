// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { String as Str } from "effect"

/** A finished copy as a toast, as `page/kit/clipboard`'s `copyToast` words it. */
export const copiedToast = (label: string | undefined, isOk: boolean) =>
	isOk
		? {
				type: "success" as const,
				title: label ? `${label} copied` : "Copied to clipboard",
				description: "",
			}
		: {
				type: "error" as const,
				title: label ? `Couldn't copy ${Str.toLowerCase(label)}` : "Couldn't copy",
				description: "",
			}
