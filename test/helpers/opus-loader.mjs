/* Entry point for `node --import`: registers the resolve hook in the worker
 * thread used by module customization.
 *
 * Usage: node --import ./test/helpers/opus-loader.mjs --test ...
 */
import { register } from 'node:module';

register(new URL('./opus-loader-hooks.mjs', import.meta.url), import.meta.url);
