// The codemod's tests: bunx vitest run --config scripts/effect-ui-codemod/vitest.config.mts
export default {
	test: {
		root: import.meta.dirname,
		include: ["*.test.ts"],
	},
}
