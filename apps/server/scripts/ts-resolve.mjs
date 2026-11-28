// Dev-only resolve hook: maps relative `./x.js` imports to `./x.ts` when only the .ts exists,
// so `node --experimental-transform-types` can run the TS sources directly (no extra deps).
// The production build (P8) compiles instead.
import { existsSync } from 'node:fs';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';

if (!globalThis.__tsResolveHook) {
  globalThis.__tsResolveHook = true;
  register(import.meta.url);
}

export async function resolve(specifier, context, next) {
  if (specifier.endsWith('.js') && (specifier.startsWith('.') || specifier.startsWith('/'))) {
    const tsUrl = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL);
    const jsUrl = new URL(specifier, context.parentURL);
    if (!existsSync(fileURLToPath(jsUrl)) && existsSync(fileURLToPath(tsUrl))) {
      return next(tsUrl.href, context);
    }
  }
  return next(specifier, context);
}
