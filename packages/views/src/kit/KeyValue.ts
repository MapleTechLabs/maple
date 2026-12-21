import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { CopyStatus } from "./copy-button.helpers"
import {
	keyValueCopyButtonStyles,
	keyValueGridStyles,
	keyValueInlineStyles,
	keyValueLabelOverlineStyles,
	keyValueLabelStyles,
	keyValueListDividedStyles,
	keyValueListStyles,
	keyValueSplitStyles,
	keyValueStackedStyles,
	keyValueStyles,
	keyValueValueFirstStyles,
	keyValueValueMonoStyles,
	keyValueValueStyles,
	keyValueValueTruncateStyles,
	keyValueValueWrapStyles,
	keyValueListGridStyles,
	keyValueListInlineStyles,
	keyValueListSplitStyles,
	keyValueListStackedStyles,
} from "./key-value.styles"
import { CopyButtonView } from "./CopyButton"
// A list of label and value pairs in one of four layouts (Effect UI), as `../ui/key-value`.
// The copy status lives in the caller's Model.

export type KeyValueLayout = "split" | "grid" | "stacked" | "inline"

const KEY_VALUE_LIST_LAYOUT_STYLES = {
	split: keyValueListSplitStyles,
	grid: keyValueListGridStyles,
	stacked: keyValueListStackedStyles,
	inline: keyValueListInlineStyles,
} as const satisfies Record<KeyValueLayout, string>

export type KeyValueListOptions = Readonly<{
	layout?: KeyValueLayout | undefined
	divided?: boolean | undefined
	valueFirst?: boolean | undefined
	className?: string | undefined
}>

export const KeyValueList = <M>(h: Html.H<M>, options: KeyValueListOptions = {}) => {
	const layout = options.layout ?? "split"
	const valueFirst = options.valueFirst ?? false
	return h.dl.attrs({
		class: cn(
			keyValueListStyles,
			KEY_VALUE_LIST_LAYOUT_STYLES[layout],
			options.divided === true && keyValueListDividedStyles,
			options.className,
		),
		"data-layout": layout,
		"data-value-first": valueFirst ? "true" : undefined,
		"data-label": layout === "inline" && !valueFirst ? "overline" : undefined,
		"data-slot": "key-value-list",
	})
}

export type KeyValueCopy<M> = Readonly<{ status: CopyStatus; onCopy: M }>

export type KeyValueOptions<M> = Readonly<{
	label: string
	/** A rich label; `label` still names the copy button. */
	labelContent?: View.Content<M> | undefined
	mono?: boolean | undefined
	/** Adds a copy button; the caller's Model owns its status. */
	copy?: KeyValueCopy<M> | undefined
	wrap?: boolean | undefined
	title?: string | undefined
	className?: string | undefined
	valueClassName?: string | undefined
}>

/** One pair; `children` are the value. */
export const KeyValue = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: KeyValueOptions<M>,
	children: C,
) =>
	h.div
		.attrs({
			class: cn(
				keyValueStyles,
				keyValueSplitStyles,
				keyValueGridStyles,
				keyValueStackedStyles,
				keyValueInlineStyles,
				keyValueValueFirstStyles,
				options.className,
			),
			title: options.title,
			"data-slot": "key-value",
		})
		.children(
			h.dt
				.class(cn(keyValueLabelStyles, keyValueLabelOverlineStyles))
				.children(options.labelContent ?? options.label),
			h.dd
				.class(
					cn(
						keyValueValueStyles,
						options.mono === true && keyValueValueMonoStyles,
						options.valueClassName,
					),
				)
				.children(
					options.wrap === true
						? h.div.class(keyValueValueWrapStyles).children(children)
						: h.span.class(keyValueValueTruncateStyles).children(children),
					options.copy !== undefined &&
						CopyButtonView(h, {
							label: options.labelContent === undefined ? options.label : "value",
							status: options.copy.status,
							size: "icon-xs",
							className: keyValueCopyButtonStyles,
						}).on("click", options.copy.onCopy),
				),
		)
