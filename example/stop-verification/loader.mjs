// Minimal ESM loader so the verification harness can run the compiled library
// (../dist) under Node. The packages intentionally ship "module"-only entries
// without an "exports" map, so:
//   1. bare package specifiers are redirected to their dist entry,
//   2. extensionless relative imports emitted by TypeScript get a ".js" suffix,
//   3. every dist file is forced to the ESM module format.
import { existsSync } from 'node:fs'

const repoRoot = new URL('../../', import.meta.url)
const distRoot = new URL('./dist/', repoRoot)
const frameBufferDist = new URL('./node_modules/@ain1084/audio-frame-buffer/dist/', repoRoot)
const localPackages = new Map([
  ['@ain1084/audio-worklet-stream', new URL('./dist/index.js', repoRoot)],
  ['@ain1084/audio-frame-buffer', new URL('./index.js', frameBufferDist)],
])

function isUnderDist(url) {
  return url.startsWith(distRoot.href) || url.startsWith(frameBufferDist.href)
}

export async function resolve(specifier, context, nextResolve) {
  const target = localPackages.get(specifier)
  if (target) {
    return { url: target.href, shortCircuit: true }
  }
  // Subpath imports of the local library, e.g.
  // '@ain1084/audio-worklet-stream/dist/output-stream-node.js'.
  if (specifier.startsWith('@ain1084/audio-worklet-stream/')) {
    const subpath = specifier
      .slice('@ain1084/audio-worklet-stream/'.length)
      .replace(/^dist\//, '')
    return { url: new URL(`./${subpath}`, distRoot).href, shortCircuit: true }
  }
  if ((specifier.startsWith('./') || specifier.startsWith('../'))
    && context.parentURL && isUnderDist(context.parentURL)
    && !/\.[cm]?js$/.test(specifier)) {
    const candidate = new URL(`${specifier}.js`, context.parentURL)
    if (existsSync(candidate)) {
      return { url: candidate.href, shortCircuit: true }
    }
  }
  return nextResolve(specifier, context)
}

export async function load(url, context, nextLoad) {
  let fileUrl
  try {
    fileUrl = new URL(url)
  }
  catch {
    return nextLoad(url, context)
  }
  if (fileUrl.protocol !== 'file:') {
    return nextLoad(url, context)
  }
  if (isUnderDist(fileUrl.href) && existsSync(fileUrl)) {
    // The package .js files contain ESM syntax but their package.json does not
    // declare a module type, so force the ESM module format for them explicitly.
    return nextLoad(fileUrl.href, { ...context, format: 'module' })
  }
  return nextLoad(url, context)
}
