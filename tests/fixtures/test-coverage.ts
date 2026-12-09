import test from 'node:test';

// Explicit, reviewed case-level exclusion for mixed native/integration suites.
// Only scripts/test.mjs --host-specific selects this scope. A direct node
// --test run and npm test retain every case. Never mark OS-sensitive behavior
// (path handling, file/lock/rename semantics, process lifecycle, transport,
// archive authentication, real provider integration) without a fresh review.
export const fullBehaviorTest =
  process.env.LOOM_TEST_COVERAGE === 'desktop' ? test.skip : test;
