import { type IconNode, strokeIcon } from "./icon-node.helpers"

/**
 * The trees the kit's own controls draw (a dialog's close, an input's magnifier, a spinner, a menu's
 * chevrons, a select's check) and the brand mark, apart from `ICON_TREES` so a page that renders only
 * those does not ship every icon.
 */

export const ChevronExpandYIcon = strokeIcon(
	"M12 2.01001L12 2.00001",
	"M12 22L12 22.01",
	"M10 4.01001L10 4.00001",
	"M10 20L10 20.01",
	"M14 4.01001L14 4.00001",
	"M14 20L14 20.01",
	"M16 6.01001L16 6.00001",
	"M16 18L16 18.01",
	"M18 8.01001L18 8.00001",
	"M18 16L18 16.01",
	"M8 6.01001L8 6.00001",
	"M8 18L8 18.01",
	"M6 8.01001L6 8.00001",
	"M6 16L6 16.01",
)

export const LoaderIcon = [
	"svg",
	[
		["xmlns", "http://www.w3.org/2000/svg"],
		["viewBox", "0 0 24 24"],
		["width", "7777"],
		["height", "7777"],
		["class", "__icon_class__"],
		["fill", "none"],
		["aria-hidden", "true"],
	],
	[
		[
			"path",
			[
				["d", "M12 19V22"],
				["opacity", "0.5"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M19.01 19L19 19"],
				["opacity", "0.63"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M5.01001 19L5.00001 19"],
				["opacity", "0.38"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M17.01 17L17 17"],
				["opacity", "0.63"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M7.01001 17L7.00001 17"],
				["opacity", "0.38"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M22.005 11.995L19.005 11.995"],
				["opacity", "0.75"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M5.005 11.995L2.005 11.995"],
				["opacity", "0.25"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M17.01 7L17 7"],
				["opacity", "0.88"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M7.01001 7L7.00001 7"],
				["opacity", "0.13"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M19.01 5L19 5"],
				["opacity", "0.88"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M5.01001 5L5.00001 5"],
				["opacity", "0.13"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M12 2V5"],
				["opacity", "1"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
	],
] as const satisfies IconNode

export const MagnifierIcon = strokeIcon(
	"M15 19H7",
	"M15 3L7 3",
	"M3 15L3 7",
	"M19 15L19 7",
	"M19 19L19 19.01",
	"M21 21L21 21.01",
	"M5 17L5 17.01",
	"M17 17L17 17.01",
	"M17 5L17 5.01",
	"M5 5L5 5.01",
)

export const XmarkIcon = strokeIcon(
	"M20.0001 20L20 20",
	"M4.00006 20L4.00006 20.0001",
	"M18.0001 18L18 18",
	"M6.00006 18L6.00006 18.0001",
	"M16.0001 16L16 16",
	"M8.00006 16L8.00006 16.0001",
	"M14.0001 14L14 14",
	"M10.0001 14L10.0001 14.0001",
	"M12.0001 12L12 12",
	"M14.0001 10L14.0001 10.0001",
	"M10.0001 10L10 10",
	"M16.0001 8L16.0001 8.0001",
	"M8.00012 8L8.00002 8",
	"M18.0001 6L18.0001 6.0001",
	"M6.00012 6L6.00002 6",
	"M20.0001 4L20.0001 4.0001",
	"M4.00012 4L4.00002 4",
)

export const ChevronDownIcon = strokeIcon(
	"M12 16.99L12 17",
	"M10 14.99L10 15",
	"M14 14.99L14 15",
	"M16 12.99L16 13",
	"M8 12.99L8 13",
	"M6 10.99L6 11",
	"M18 10.99L18 11",
	"M20 8.98999L20 8.99999",
	"M4 8.98999L4 8.99999",
)

export const ChevronUpIcon = strokeIcon(
	"M12 7.01001L12 7.00001",
	"M10 9.01001L10 9.00001",
	"M14 9.01001L14 9.00001",
	"M16 11.01L16 11",
	"M8 11.01L8 11",
	"M6 13.01L6 13",
	"M18 13.01L18 13",
	"M20 15.01L20 15",
	"M4 15.01L4 15",
)

export const CheckIcon = strokeIcon(
	"M9.99999 18H10.01",
	"M12 16H12.01",
	"M7.99999 16H8.00999",
	"M14 14H14.01",
	"M5.99999 14H6.00999",
	"M3.99999 12H4.00999",
	"M22 6H22.01",
	"M16 12H16.01",
	"M18 10H18.01",
	"M20 8H20.01",
)

export const ChevronRightIcon = strokeIcon(
	"M16.99 12H17",
	"M14.99 10H15",
	"M14.99 14H15",
	"M12.99 16H13",
	"M12.99 8H13",
	"M10.99 6H11",
	"M10.99 18H11",
	"M8.99 20H9",
	"M8.99 4H9",
)

export const MapleMark = [
	"svg",
	[
		["xmlns", "http://www.w3.org/2000/svg"],
		["viewBox", "0 0 739 739"],
		["width", "7777"],
		["height", "7777"],
		["class", "__icon_class__"],
		["role", "img"],
		["aria-label", "Maple"],
	],
	[
		[
			"path",
			[
				["fill-rule", "evenodd"],
				["clip-rule", "evenodd"],
				["fill", "currentColor"],
				[
					"d",
					"M369.38 0C480.324 2.908e-08 572.686 76.542 592.669 177.775C681.438 222.749 738.763 293.878 738.765 373.942C738.763 482.538 633.316 574.71 486.96 607.449C499.978 645.591 508.455 690.397 510.789 738.765L227.967 738.764C229.399 709.074 233.146 680.725 238.834 654.436C269.538 661.732 306.949 666.785 347.396 664.859L345.194 618.741C208.102 625.268 0.005 528.243 0 373.948C2.099e-08 293.883 57.322 222.751 146.093 177.775C166.076 76.543 258.436 0.001 369.38 0ZM202.322 258.434C174.48 255.016 149.271 273.738 146.015 300.254L133.046 405.874C129.791 432.389 149.721 456.662 177.563 460.08C205.404 463.499 230.614 444.769 233.87 418.254L246.839 312.633C250.095 286.118 230.163 261.853 202.322 258.434ZM367.3 278.691C339.459 275.273 314.117 295.071 310.699 322.913L298.319 423.736C294.902 451.576 314.7 476.918 342.541 480.337C370.382 483.755 395.724 463.955 399.143 436.115L411.523 335.292C414.941 307.451 395.142 282.109 367.3 278.691Z",
				],
			],
			[],
		],
	],
] as const satisfies IconNode
