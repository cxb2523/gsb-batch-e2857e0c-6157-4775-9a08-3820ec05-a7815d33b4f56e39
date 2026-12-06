// Local verification entry point for the shutdown / underrun fixes.
// Runs entirely under Node (no browser needed) against the compiled library
// in ../../dist, comparing the automatic (filler-driven) and manual stop()
// paths and checking processor-side underrun settlement.
//
// Usage from the repository root:
//   npm run build
//   node --loader ./example/stop-verification/loader.mjs \
//        --import ./example/stop-verification/preload.mjs \
//        ./example/stop-verification/run.mjs
//
// Or from the example directory:
//   npm run verify:stop
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const distEntry = new URL('../../dist/index.js', import.meta.url)
if (!existsSync(distEntry)) {
  console.error('Library build not found. Run "npm run build" at the repository root first.')
  process.exit(1)
}

// Resolve everything relative to this file so the runner works regardless of
// the current working directory (root, example/, or via an npm script).
// Children run with this directory as cwd and relative module paths, which
// keeps Windows drive letters out of the ESM entry/loader arguments.
const suites = ['node-test.mjs', 'processor-test.mjs']

let failures = 0
for (const suite of suites) {
  await new Promise((resolve) => {
    const child = spawn(process.execPath,
      ['--loader', './loader.mjs', '--import', './preload.mjs', `./${suite}`], {
        cwd: scriptDir,
        stdio: 'inherit',
      })
    child.on('exit', (code) => {
      if (code !== 0) {
        failures += 1
      }
      resolve()
    })
  })
  console.log()
}

if (failures > 0) {
  console.error(`Verification failed: ${failures}/${suites.length} suite(s) reported failures.`)
  process.exit(1)
}
console.log('All stop/underrun verification suites passed.')
