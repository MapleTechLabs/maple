import type { IconName } from "@maple/views/kit/icons.generated"

export const repository = "https://github.com/MapleTechLabs/maple"

export interface Page {
	slug: string
	name: string
	icon: IconName
	description: string
}

export interface ComponentPage extends Page {
	module: string
	usage: string
	variants: string
	accessibility: string
}

export const foundations = [
	{
		slug: "colors",
		name: "Colors",
		icon: "PaletteIcon",
		description: "Copy interface, severity and chart colors in either theme.",
	},
	{
		slug: "typography",
		name: "Typography",
		icon: "LineHeightIcon",
		description: "Compare the type styles for headings, body text and data.",
	},
	{
		slug: "spacing",
		name: "Spacing & radius",
		icon: "AspectRatioIcon",
		description: "Explore the spacing scale and see how corners fit together.",
	},
	{
		slug: "elevation",
		name: "Elevation",
		icon: "LayersIcon",
		description: "Compare the shadows used for controls, floating actions and popups.",
	},
	{
		slug: "icons",
		name: "Icons",
		icon: "GridSquareCirclePlusIcon",
		description: "Search Maple’s interface icons and copy individual SVGs.",
	},
	{
		slug: "motion",
		name: "Motion",
		icon: "ArrowPathIcon",
		description: "Compare easing curves for controls, sidebars and sheets.",
	},
] as const satisfies readonly Page[]

export const resources = [
	{
		slug: "brand",
		name: "Brand assets",
		icon: "MapleMark",
		description: "Download Maple’s tree mark, wordmark and brand kit.",
	},
	{
		slug: "tokens",
		name: "Design tokens",
		icon: "BracketsCurlyIcon",
		description: "Use Maple’s shared CSS tokens in a Tailwind project.",
	},
] as const satisfies readonly Page[]

export const components = [
	{
		slug: "button",
		name: "Button",
		icon: "CursorPointerIcon",
		module: "Button",
		description: "Start an action with a short verb and a clear outcome.",
		usage: "Give the main action the primary fill. Use outline for a secondary choice and reserve destructive styling for removing data. Try a leading or trailing icon. A loading button keeps its width while the request runs.",
		variants:
			"Use ghost for a quiet toolbar action, dashed for adding an item to an empty slot and chip for a filter. A destructive outline keeps a delete action visible beside a more important save action.",
		accessibility:
			"Use a native button for actions and a link for navigation. Keep the label in place while loading so assistive technology still has a name to announce.",
	},
	{
		slug: "icon-button",
		name: "Icon button",
		icon: "SquarePlusIcon",
		module: "IconButton",
		description: "Fit familiar actions into dense toolbars and table rows.",
		usage: "Use a familiar glyph for a repeated action. Mark the trace as a favorite. The star fills in and the button stays in place.",
		variants:
			"Start with ghost at icon-sm in a toolbar. Use outline when the button stands alone and pill for a round control floating over content.",
		accessibility:
			"Supply a label that names the action. For a toggle, keep the same name and expose the state through aria-pressed.",
	},
	{
		slug: "input",
		name: "Input",
		icon: "PenWritingIcon",
		module: "Input",
		description: "Collect a single value such as a service name or latency threshold.",
		usage: "Keep the unit next to its value. Click the unit to focus the field, then enter a positive integer to clear the error.",
		variants:
			"Show addons to put the service icon and time unit inside the fields. Hide them to move the unit into the label.",
		accessibility:
			"Associate the label with the input and connect the error using aria-describedby. Mark invalid values with aria-invalid.",
	},
	{
		slug: "textarea",
		name: "Textarea",
		icon: "TextWrapIcon",
		module: "Textarea",
		description: "Give multiline notes, incident details and longer queries room to grow.",
		usage: "Size the field for a typical answer. Use the placeholder for a concrete example and preserve line breaks when saving.",
		variants:
			"Use sm in a compact panel and lg for a prominent writing area. Increase the number of rows when the answer itself needs more space.",
		accessibility:
			"Keep a visible label above the field. Leave Enter available for a new line and provide a separate action to submit.",
	},
	{
		slug: "checkbox",
		name: "Checkbox",
		icon: "CheckIcon",
		module: "Checkbox",
		description: "Choose any combination of independent options.",
		usage: "Use a checkbox for each item in a set. A parent checkbox can show a mixed state when only some children are selected.",
		variants:
			"Use cards for larger targets or inline labels for compact lists. The “All alerts” checkbox starts in the mixed state. Select it to check both groups, then clear either child to see the mixed state again.",
		accessibility:
			'Make the label clickable. Tab moves between choices and Space toggles each one. A partially selected group uses aria-checked="mixed".',
	},
	{
		slug: "switch",
		name: "Switch",
		icon: "SlidersIcon",
		module: "Switch",
		description: "Turn a setting on or off immediately.",
		usage: "Name the setting itself and keep that label stable. Use a checkbox when people need to review several choices before saving.",
		variants:
			"Use a small switch in a toolbar or a card to explain a setting. Turn off email notifications to see why the weekly summary becomes unavailable.",
		accessibility:
			"Expose the current state with aria-checked. A focused switch responds to Space, and its thumb position reinforces the color change.",
	},
	{
		slug: "radio-group",
		name: "Radio group",
		icon: "RadioCheckedIcon",
		module: "RadioGroup",
		description: "Pick one option from a short list that stays visible.",
		usage: "Use a common label to explain the choice. Keep the options mutually exclusive and choose a sensible default where possible.",
		variants:
			"Try cards to explain each percentile. Make p99 unavailable to see how the arrow keys skip it. Keep an option visible when users need to know it exists.",
		accessibility:
			"Tab enters at the selected radio. Arrow keys move focus and selection together, skipping unavailable options.",
	},
	{
		slug: "select",
		name: "Select",
		icon: "ChevronExpandYIcon",
		module: "SelectControl",
		description: "Choose one value from a list that opens on demand.",
		usage: "Use a select when space is limited or the list is long. Keep a short label visible above the current selection.",
		variants:
			"Use a placeholder when there is no safe default. Add headings to group related options. Keep the same icon beside each option and its selected value.",
		accessibility:
			"Name the trigger and expose the chosen value. Use arrow keys to browse options, Enter to confirm and Escape to close.",
	},
	{
		slug: "segmented-select",
		name: "Segmented select",
		icon: "CompactLinesIcon",
		module: "SegmentedSelect",
		description: "Switch between a few closely related values in place.",
		usage: "Keep options short enough to fit on one line. Use segments for a change to the same chart, such as a time range. Use tabs for distinct panels.",
		variants:
			"A time range takes one value. Percentiles can be combined, so each segment toggles independently. The multi-select supports default and sm sizes.",
		accessibility:
			"Name the group and expose which option is pressed. Give every segment a text label that makes sense on its own.",
	},
	{
		slug: "tabs",
		name: "Tabs",
		icon: "LayoutLeftIcon",
		module: "Tabs",
		description: "Organize related views into panels that share the same space.",
		usage: "Group peer views of the same subject. Selecting a tab updates the panel while keeping the surrounding context in place.",
		variants:
			"The default style groups a few compact views. Use underline when the tabs sit along the edge of a larger content panel.",
		accessibility:
			"Arrow keys move focus along the tab list. Enter or Space activates the focused tab. Link each tab to its panel.",
	},
	{
		slug: "breadcrumb",
		name: "Breadcrumb",
		icon: "ChevronRightIcon",
		module: "Breadcrumb",
		description: "Show the current page’s place in a hierarchy and link back to its parents.",
		usage: "Use the same names as the navigation. Start at the nearest useful root, then end with the current page as plain text.",
		variants:
			"Keep the full path when it fits. Collapse intermediate levels on narrow layouts while preserving the root and the current page.",
		accessibility:
			"Put the ordered list inside a named navigation landmark. Hide separators and mark the current page with aria-current.",
	},
	{
		slug: "badge",
		name: "Badge",
		icon: "TagIcon",
		module: "Display",
		description: "Summarize status or category in a few words.",
		usage: "Keep status labels consistent across tables, filters and detail views. Pair each tone with an explicit label such as Healthy or Degraded.",
		variants:
			"Use status tones for outcomes, neutral styles for metadata and chart colors to connect labels with their series. The tag style has a fixed compact size.",
		accessibility:
			"Use text to communicate the state. If a badge performs an action, use the button or link version so it works from the keyboard.",
	},
	{
		slug: "avatar",
		name: "Avatar",
		icon: "UserIcon",
		module: "PersonAvatar",
		description: "Identify a teammate by photo or initials.",
		usage: "Use a small avatar beside a name or in a row of owners. Maple derives initials and a stable fallback color from each person’s name.",
		variants:
			"Round frames identify people. Square corners distinguish a workspace or organization. Use a muted fill when initials need separation from the page.",
		accessibility:
			"Show the full name alongside initials when identity matters. Avoid announcing a decorative image twice.",
	},
	{
		slug: "card",
		name: "Card",
		icon: "BoxIcon",
		module: "Card",
		description: "Group the title, context, value and actions for a single subject.",
		usage: "Lead with a title that names the subject. Place its main value in the panel and keep related actions together in the footer.",
		variants:
			"Put a short action in the header when it applies to the whole card. Use the footer for a next step after reading the value.",
		accessibility:
			"Keep the heading hierarchy meaningful. Give any links or buttons inside the card their own explicit names.",
	},
	{
		slug: "alert",
		name: "Alert",
		icon: "AlertWarningIcon",
		module: "Alert",
		description: "Explain an outcome, its impact and what someone can do next.",
		usage: "Keep the message close to the affected content. Use a warning when action may be needed and a critical alert when a task has failed.",
		variants:
			"Choose info for context, ok for a healthy state and done for a completed task. Use the small size inside forms and keep a description when the next step needs explaining.",
		accessibility:
			"Reserve interrupting announcements for urgent changes. Static examples on this page are silent so the entire list is never announced on arrival.",
	},
	{
		slug: "dialog",
		name: "Dialog",
		icon: "UiLayersIcon",
		module: "Dialog",
		description: "Focus attention on a short task or decision before returning to the page.",
		usage: "Use a concise title and one clear way to finish. Open the example to inspect the backdrop and how focus moves.",
		variants:
			"Use a dialog for a focused task, an alert dialog for a warning that needs acknowledgment and a sheet for details alongside the original view.",
		accessibility:
			"Move focus inside the dialog when it opens. Keep Tab inside, support Escape to dismiss and restore focus to the trigger.",
	},
	{
		slug: "tooltip",
		name: "Tooltip",
		icon: "CircleInfoIcon",
		module: "TooltipTrigger",
		description: "Reveal a short explanation when a control is hovered or focused.",
		usage: "Add a single line of context to a familiar label. Hover or focus the percentile to see its definition. Keep essential instructions visible.",
		variants:
			"Start with a short explanation. Add a title when the trigger needs a definition, and an icon when the topic has a familiar visual cue. Placement can shift near a screen edge.",
		accessibility:
			"Make the trigger keyboard accessible. Keep links and other controls outside the tooltip, and allow Escape to dismiss it.",
	},
	{
		slug: "skeleton",
		name: "Skeleton",
		icon: "UnorderedListIcon",
		module: "Skeleton",
		description: "Reserve space for content while its first result loads.",
		usage: "Match the expected shape and number of rows. Replace the placeholder when data arrives, including when the result is empty.",
		variants:
			"A line reserves room for text. A block fits a chart or panel. Use a meter or switch placeholder to match the dimensions of the control that will replace it.",
		accessibility:
			"Give the loading region one accessible label. Keep individual shapes decorative and respect reduced motion.",
	},
	{
		slug: "spinner",
		name: "Spinner",
		icon: "LoaderIcon",
		module: "Spinner",
		description: "Indicate a pending action when the time to completion is unknown.",
		usage: "Keep the spinner near the action that started the work. Use a skeleton for a whole panel and a progress indicator for measurable work.",
		variants:
			"Use a small spinner next to a label and a larger one for an empty region. A spinner shown alone needs its own accessible name.",
		accessibility:
			"Announce loading once. When visible text already explains the state, hide the decorative spinner from assistive technology.",
	},
	{
		slug: "keyboard-key",
		name: "Keyboard key",
		icon: "KeyboardIcon",
		module: "Display",
		description: "Show the keys that activate a command.",
		usage: "Use one keycap per physical key. Group simultaneous keys together and separate alternative shortcuts with words.",
		variants:
			"Show Esc as a single key. Group the modifier and letter for a shortcut, and give the macOS and Windows combinations separately when they differ.",
		accessibility:
			"Describe what each command does in text. Keep a visible control available for people using a pointer or a touch screen.",
	},
	{
		slug: "inline-code",
		name: "Inline code",
		icon: "CodeIcon",
		module: "InlineCode",
		description: "Set an identifier, attribute or short command apart within a sentence.",
		usage: "Use the chip style for a short identifier and plain monospace when a sentence has several values. Move multiline code into a block.",
		variants:
			"Inherit the size in prose. Use a smaller size for identifiers in a dense grid. Reserve the stronger hover surface for code that can be clicked.",
		accessibility:
			"Use semantic code markup and preserve the original spelling, capitalization and punctuation for copying.",
	},
	{
		slug: "separator",
		name: "Separator",
		icon: "MinusIcon",
		module: "Display",
		description: "Separate related groups without adding another container.",
		usage: "Use a horizontal rule between stacked groups or a short vertical rule in a toolbar. Keep more space around a group than between its items.",
		variants:
			"Use the default line between sections. Choose subtle within a group where spacing already separates the items.",
		accessibility:
			"Match aria-orientation to the direction of the rule. Hide purely decorative lines from assistive technology.",
	},
] as const satisfies readonly ComponentPage[]

export const dataDisplay = [
	{
		slug: "table",
		name: "Table",
		icon: "UnorderedListIcon",
		module: "Table",
		description: "Compare attributes and measurements across a set of records.",
		usage: "Align numbers to the right and keep units consistent. Sort the checkout spans by duration to compare slow operations, then use the waterfall to see which ones overlap.",
		variants:
			"Use default for a standalone table, card to frame the body and bare inside an existing panel. The sm and xs sizes reduce row spacing for dense comparisons.",
		accessibility:
			"Give the table a name and use column headers. Keep sorting on a button in the header and expose its direction with aria-sort.",
	},
	{
		slug: "chart",
		name: "Chart",
		icon: "ChartLineIcon",
		module: "charts/Chart",
		description: "Explore latency trends and conversion through a sequence of steps.",
		usage: "Keep percentile colors consistent across dashboards. The median shows a typical request, while p95 and p99 reveal how long the slowest requests take.",
		variants:
			"Use a line to follow latency over time. Switch the funnel between drop-off and bars to compare step losses and the number of people reaching each step.",
		accessibility:
			"Pair every series color with a label and a value. Include the time range and units in the accessible chart name.",
	},
	{
		slug: "trace-waterfall",
		name: "Trace waterfall",
		icon: "BranchForkIcon",
		module: "traces/Waterfall",
		description: "Follow a request through nested spans and concurrent work.",
		usage: "Indent child spans under their parent. On wide screens, align the bars to the same clock so overlapping work is visible. Expand or collapse a span in the checkout trace.",
		variants:
			"Compare the checkout request with an agent run. Collapse a branch to compare top-level work, then expand it to find the slowest child operation.",
		accessibility:
			"Keep operation names and durations readable alongside the bars. Expose which branches are expanded and which span is selected.",
	},
] as const satisfies readonly ComponentPage[]

export const sections = [
	{ label: "Foundations", pages: foundations, base: "/design-system/" },
	{ label: "Components", pages: components, base: "/design-system/components/" },
	{ label: "Data display", pages: dataDisplay, base: "/design-system/components/" },
	{ label: "Resources", pages: resources, base: "/design-system/" },
] as const

export const pages = sections.flatMap(({ label, pages, base }) =>
	pages.map((page: Page) => ({ ...page, group: label, href: `${base}${page.slug}/` })),
)
