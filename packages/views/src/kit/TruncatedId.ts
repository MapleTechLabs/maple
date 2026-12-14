// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { type IdKind, shortId } from "@maple/ui/lib/ids"
import { cn } from "@maple/ui/lib/utils"
import type { CopyStatus } from "./copy-button.helpers"
import { truncatedIdCopyStyles, truncatedIdStyles } from "./truncated-id.styles"
import { CopyButtonView } from "./CopyButton"
import { Option } from "effect"

// `TruncatedId` (Effect UI): a shortened id in mono with the full value as the native tooltip, as
// `../ui/truncated-id`. `copy` adds the copy button; its status lives in the caller's Model.

export type TruncatedIdOptions<M> = Readonly<{
	value: string
	kind?: IdKind | undefined
	length?: number | undefined
	ellipsis?: boolean | undefined
	/** Trailing copy button for the full value: its status and click Message. */
	copy?: Readonly<{ status: CopyStatus; onClick: M }> | undefined
	className?: string | undefined
}>

export const TruncatedId = <M>(h: Html.H<M>, options: TruncatedIdOptions<M>) => {
	const kind = options.kind ?? "generic"
	const copy = options.copy
	const text = h.span
		.attrs({
			class: cn(truncatedIdStyles, copy === undefined && options.className),
			title: options.value,
		})
		.children(
			shortId(options.value, kind, {
				...Option.match(Option.fromUndefinedOr(options.length), {
					onNone: () => undefined,
					onSome: (length) => ({ length }),
				}),
				...Option.match(Option.fromUndefinedOr(options.ellipsis), {
					onNone: () => undefined,
					onSome: (ellipsis) => ({ ellipsis }),
				}),
			}),
		)
	if (copy === undefined) return text
	return h.span.class(cn(truncatedIdCopyStyles, options.className)).children(
		text,
		CopyButtonView(h, {
			label: kind === "sha" ? "commit SHA" : `${kind} id`,
			size: "icon-xs",
			status: copy.status,
		}).on("click", copy.onClick),
	)
}
