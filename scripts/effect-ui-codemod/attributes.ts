// Foldkit attribute helpers (`h.Class`, `h.AriaHidden`...) and how Effect UI writes each one.
// Read from foldkit's own render table (`foldkit/dist/html/index.js`): the attribute name it sets
// and how it turns the value into text.
import { lookup } from "./ast"

/** How a value becomes the attribute's text. */
export type ValueKind =
	/** Already a string. */
	| "string"
	/** A number: `String(n)`. */
	| "number"
	/** A boolean written out: `"true"` / `"false"` (aria states, spellcheck, draggable). */
	| "bool-text"
	/** A boolean property: the attribute is there (`""`) or not. */
	| "presence"

export type AttributeRule =
	| Readonly<{ kind: "attr"; name: string; value: ValueKind }>
	/** A builder method taking the value as is: `.class(x)`, `.id(x)`, `.style(x)`, `.disabled(b)`... */
	| Readonly<{ kind: "method"; method: string }>
	| Readonly<{ kind: "todo"; reason: string }>

const METHODS = {
	Class: "class",
	Id: "id",
	Style: "style",
	Disabled: "disabled",
	Value: "value",
	Checked: "checked",
	Selected: "selected",
	Open: "open",
	Key: "key",
} as const satisfies Readonly<Record<string, string>>

const NUMBERS = new Set([
	"Tabindex",
	"Maxlength",
	"Minlength",
	"Size",
	"Cols",
	"Rows",
	"Colspan",
	"Rowspan",
	"Span",
	"Start",
	"High",
	"Low",
	"Optimum",
	"AriaColcount",
	"AriaColindex",
	"AriaColspan",
	"AriaLevel",
	"AriaPosinset",
	"AriaRowcount",
	"AriaRowindex",
	"AriaRowspan",
	"AriaSetsize",
	"AriaValuemax",
	"AriaValuemin",
	"AriaValuenow",
])

const BOOL_TEXT = new Set([
	"Spellcheck",
	"Draggable",
	"AriaHidden",
	"AriaExpanded",
	"AriaSelected",
	"AriaChecked",
	"AriaDisabled",
	"AriaRequired",
	"AriaInvalid",
	"AriaMultiSelectable",
	"AriaModal",
	"AriaBusy",
	"AriaAtomic",
	"AriaReadonly",
])

const PRESENCE = new Set([
	"Hidden",
	"Readonly",
	"Required",
	"Autofocus",
	"Multiple",
	"Inert",
	"Novalidate",
	"Reversed",
	"Autoplay",
	"Controls",
	"Loop",
	"Playsinline",
	"Ismap",
	"Formnovalidate",
	"Muted",
])

/** Names that are not the helper's name in lower case. */
const NAMES = {
	CiteAttr: "cite",
	FormAttr: "form",
	LabelAttr: "label",
	ContentAttr: "content",
	HttpEquiv: "http-equiv",
	ViewBox: "viewBox",
	TextLength: "textLength",
	LengthAdjust: "lengthAdjust",
	PathLength: "pathLength",
	ClipPathUnits: "clipPathUnits",
	MaskUnits: "maskUnits",
	MaskContentUnits: "maskContentUnits",
	FilterUnits: "filterUnits",
	PrimitiveUnits: "primitiveUnits",
	GradientUnits: "gradientUnits",
	GradientTransform: "gradientTransform",
	SpreadMethod: "spreadMethod",
	PatternUnits: "patternUnits",
	PatternContentUnits: "patternContentUnits",
	PatternTransform: "patternTransform",
	MarkerWidth: "markerWidth",
	MarkerHeight: "markerHeight",
	MarkerUnits: "markerUnits",
	RefX: "refX",
	RefY: "refY",
	PreserveAspectRatio: "preserveAspectRatio",
} as const satisfies Readonly<Record<string, string>>

/** SVG presentation attributes foldkit writes in kebab case. */
const KEBAB = new Set([
	"FillRule",
	"ClipRule",
	"StrokeWidth",
	"StrokeLinecap",
	"StrokeLinejoin",
	"StrokeDasharray",
	"StrokeDashoffset",
	"TextAnchor",
	"DominantBaseline",
	"AlignmentBaseline",
	"BaselineShift",
	"FontFamily",
	"FontSize",
	"FontWeight",
	"FontStyle",
	"LetterSpacing",
	"WordSpacing",
	"TextDecoration",
	"WritingMode",
	"FillOpacity",
	"StrokeOpacity",
	"StrokeMiterlimit",
	"PaintOrder",
	"VectorEffect",
	"PointerEvents",
	"ShapeRendering",
	"TextRendering",
	"ImageRendering",
	"ClipPath",
	"StopColor",
	"StopOpacity",
	"MarkerStart",
	"MarkerMid",
	"MarkerEnd",
])

const TODO = {
	InnerHTML: "InnerHTML has no Effect UI builder method; render the content as nodes or use a Mount",
	AllowDrop: "AllowDrop: make the element a drop target with `.dropTarget({ accepts })`",
} as const satisfies Readonly<Record<string, string>>

const kebab = (name: string): string =>
	name.replace(/[A-Z]/g, (c, i: number) => (i === 0 ? "" : "-") + c.toLowerCase())

/** The rule for a foldkit attribute helper, or `undefined` when the name is not one. */
export const attributeRule = (helper: string): AttributeRule | undefined => {
	const method = lookup(METHODS, helper)
	if (method !== undefined) return { kind: "method", method }
	const todo = lookup(TODO, helper)
	if (todo !== undefined) return { kind: "todo", reason: todo }
	if (!/^[A-Z][A-Za-z0-9]*$/.test(helper) || helper.startsWith("On")) return undefined
	const value: ValueKind = NUMBERS.has(helper)
		? "number"
		: BOOL_TEXT.has(helper)
			? "bool-text"
			: PRESENCE.has(helper)
				? "presence"
				: "string"
	const name = helper.startsWith("Aria")
		? `aria-${helper.slice(4).toLowerCase()}`
		: (lookup(NAMES, helper) ?? (KEBAB.has(helper) ? kebab(helper) : helper.toLowerCase()))
	return { kind: "attr", name, value }
}
