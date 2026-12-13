// vitest setup for the `unit-unlocked` project (vite.config.ts): its specs fake timers, which lockdown forbids, or test a
// host without the part sandbox, so part code compiles unsandboxed here. Node refuses that anywhere else
// (core/parts/partSandbox.ts unconfinedRefusal).
import { allowUnconfinedPartsInNode } from './parts/partSandbox'

allowUnconfinedPartsInNode()
