import { Array as Arr, pipe, String as Str } from "effect"
import {
	ICON_CLASS_MARK,
	ICON_ID_MARK,
	ICON_SIZE_MARK,
	ICON_TREES,
	type IconNode,
} from "@maple/views/ui/icons.generated"

export type IconName = keyof typeof ICON_TREES

const escapeAttribute = (value: string): string =>
	pipe(value, Str.replaceAll("&", "&amp;"), Str.replaceAll('"', "&quot;"), Str.replaceAll("<", "&lt;"))

const fill = (value: string, size: number, className: string, id: string): string =>
	pipe(
		value,
		Str.replaceAll(ICON_SIZE_MARK, String(size)),
		Str.replaceAll(ICON_CLASS_MARK, className),
		Str.replaceAll(ICON_ID_MARK, id),
	)

const render = (node: IconNode, size: number, className: string, id: string): string => {
	const [tag, attributes, children] = node
	const attrs = Arr.join(
		Arr.map(
			attributes,
			([key, value]) => ` ${key}="${escapeAttribute(fill(value, size, className, id))}"`,
		),
		"",
	)
	const inner = Arr.join(
		Arr.map(children, (child) => render(child, size, className, id)),
		"",
	)
	return `<${tag}${attrs}>${inner}</${tag}>`
}

/** A kit icon as static SVG markup, rendered at build time so the page ships no icon code. */
export const iconSvg = (name: IconName, size: number, className: string): string =>
	render(ICON_TREES[name], size, className, `ss-${name}`)
