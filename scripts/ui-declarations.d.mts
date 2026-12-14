export const MASK_PROPERTIES: ReadonlySet<string>
export function checkDeclaration(
	prop: string,
	value: string,
	mask: boolean,
	counts: string[] | undefined,
	report: (rule: string, message: string) => void,
): void
