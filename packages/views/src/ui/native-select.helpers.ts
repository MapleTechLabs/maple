// The framework-free part of `./native-select`: what Effect UI code takes from it.

// `NativeSelect`: the browser's own select in the kit's frame, for long or plain option lists.

export type NativeSelectOption = Readonly<{ value: string; label: string }>
export type NativeSelectEntry =
	| Readonly<{ _tag: "Option"; option: NativeSelectOption }>
	| Readonly<{ _tag: "Group"; label: string; options: ReadonlyArray<NativeSelectOption> }>

export const nativeOption = (value: string, label: string): NativeSelectEntry => ({
	_tag: "Option",
	option: { value, label },
})
export const nativeOptGroup = (
	label: string,
	options: ReadonlyArray<NativeSelectOption>,
): NativeSelectEntry => ({
	_tag: "Group",
	label,
	options,
})
