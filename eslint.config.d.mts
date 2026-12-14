// Types for eslint.config.mjs, which tests read (tests/package-boundaries.test.ts).
import type { Linter } from 'eslint';

declare const config: Linter.Config[];
export default config;
export declare const FAKE_OR_REAL_CHOOSERS: readonly string[];
