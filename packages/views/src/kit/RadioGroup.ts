import type { View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option } from "effect"
import { radioGroupStyles, radioIndicatorStyles, radioStyles } from "./radio-group.styles"
import { HiddenInput, labelIdOf, spaceKey } from "./Choice"
// `RadioGroup` (Effect UI): one choice from a short visible list, the checked radio its tab stop,
// as `../ui/radio-group`. Controlled: the owner keeps the value. Arrow keys ask `onMove` for the
// next enabled radio; the owner checks it and moves focus there with `focusRadio`.

export type RadioItem = Readonly<{ value: string; id: string; inputId: string; isDisabled?: boolean }>

export const labelId = labelIdOf

/** Each radio's ref, `.at` its item id. */
export const RadioRef = Html.ref("Radio", "span")

/** Focuses the radio with this item id, then sends `message`. */
export const focusRadio = <M>(id: string, message: M) => HtmlCommand.focus(RadioRef.at(id), () => message)

export type RadioGroupConfig<M> = Readonly<{
	value: Option.Option<string>
	items: ReadonlyArray<RadioItem>
	/** A click or Space on a radio. */
	onSelect: (value: string) => M
	/** An arrow key or label activation: the radio to check and focus. */
	onMove: (item: RadioItem) => M
}>

/** `<RadioGroup>`: the `role="radiogroup"` container. */
export const RadioGroup = <M>(
	h: Html.H<M>,
	options: Readonly<{ label?: string | undefined; className?: string | undefined }> = {},
) =>
	h.div.attrs({
		"aria-label": options.label,
		class: cn(radioGroupStyles, options.className),
		"data-slot": "radio-group",
		role: "radiogroup",
	})

/** The tab stop: the checked radio, else the first enabled one. */
const tabStop = (config: RadioGroupConfig<unknown>): Option.Option<string> =>
	Arr.some(config.items, (item) => item.isDisabled !== true && Option.contains(config.value, item.value))
		? config.value
		: Option.map(
				Arr.findFirst(config.items, (item) => item.isDisabled !== true),
				(item) => item.value,
			)

const arrowTarget = (
	config: RadioGroupConfig<unknown>,
	value: string,
	key: string,
): Option.Option<RadioItem> => {
	const enabled = Arr.filter(config.items, (item) => item.isDisabled !== true)
	const step =
		key === "ArrowRight" || key === "ArrowDown" ? 1 : key === "ArrowLeft" || key === "ArrowUp" ? -1 : 0
	if (step === 0) return Option.none()
	return Option.flatMap(
		Arr.findFirstIndex(enabled, (item) => item.value === value),
		(index) =>
			Arr.get(enabled, Num.remainder(Num.sum(Num.sum(index, step), enabled.length), enabled.length)),
	)
}

/**
 * `<Radio>`: the `role="radio"` span, its indicator while checked, and the hidden native radio.
 * `primitive` is `RadioPrimitive.Root` with its own classes and children (no label, slot or indicator).
 */
export const Radio = <M, const C extends View.Children<M> = []>(
	h: Html.H<M>,
	config: RadioGroupConfig<M>,
	value: string,
	className?: string,
	primitive?: Readonly<{ children: C }>,
) =>
	Option.match(
		Arr.findFirst(config.items, (candidate) => candidate.value === value),
		{
			onNone: () => [],
			onSome: (item) => {
				const isDisabled = item.isDisabled ?? false
				const checked = Option.contains(config.value, value)
				const isTabStop = !isDisabled && Option.contains(tabStop(config), value)
				const select = config.onSelect(value)
				const stateAttribute = checked ? "data-checked" : "data-unchecked"
				const radio = h.span
					.ref(RadioRef.at(item.id))
					.attrs({
						id: item.id,
						role: "radio",
						"aria-checked": checked ? "true" : "false",
						"aria-labelledby": primitive === undefined ? labelIdOf(item.inputId) : undefined,
						"aria-disabled": isDisabled ? "true" : undefined,
						"data-disabled": isDisabled ? "" : undefined,
						// An empty class draws no attribute, as in the original.
						class:
							primitive === undefined
								? cn(radioStyles, className)
								: className === ""
									? undefined
									: className,
						"data-composite-item-active": checked ? "" : undefined,
						"data-slot": primitive === undefined ? "radio" : undefined,
						tabindex: isTabStop ? "0" : "-1",
					})
					.attr(stateAttribute, "")
					.children(
						primitive !== undefined
							? primitive.children
							: checked &&
									h.span
										.attrs({
											class: radioIndicatorStyles,
											"data-slot": "radio-indicator",
										})
										.attr(stateAttribute, ""),
					)
				return [
					isDisabled
						? radio
						: radio
								.on("click", select, { preventDefault: true })
								.on(
									"keydown",
									({ key }) =>
										spaceKey(key, select) ??
										Option.getOrUndefined(
											Option.map(arrowTarget(config, value, key), (target) =>
												config.onMove(target),
											),
										),
									{ preventDefault: true },
								),
					HiddenInput(h, {
						id: item.inputId,
						type: "radio",
						value,
						isChecked: checked,
						isDisabled,
						// A label focuses this hidden input. Move focus to the visible
						// radio so the next arrow key stays inside this group.
						onActivate: isDisabled ? undefined : config.onMove(item),
					}),
				]
			},
		},
	)
