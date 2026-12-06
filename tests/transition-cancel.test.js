// Node runner for the cancellable auto-mix transition scenarios.
//
//   node tests/transition-cancel.test.js
//   npm run test:transitions
//
// The fakes and scenarios themselves live in transition-scenarios.js so the
// browser harness (transition-cancel.html) can run them unchanged.

import assert from "node:assert/strict";
import { createScenarios } from "./transition-scenarios.js";

const tests = createScenarios(assert);

let passed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (error) {
    console.error(`FAIL - ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}
console.log(`\n${passed}/${tests.length} transition cancellation tests passed`);
