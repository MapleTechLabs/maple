import type { OnboardingScreen } from "./onboarding-view"
import { lazyModule } from "./pages"

export type OnboardingRenderer = typeof OnboardingScreen

/** Lazily loaded onboarding and auth screens (`onboarding-view.ts` and QuickStart connect flows). */
export const onboardingScreen = lazyModule<OnboardingRenderer>(() =>
	import("./onboarding-view").then((m) => m.OnboardingScreen),
)
