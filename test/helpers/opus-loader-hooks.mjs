/* Node module-resolution hook: redirect `opus-stream-decoder` (WASM, not
 * installed in node_modules) to the in-memory test stub.
 */
const stubUrl = new URL('./opus-stream-decoder-stub.mjs', import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'opus-stream-decoder') {
    return { url: stubUrl, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
