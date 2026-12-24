import { expectTypeOf, it } from 'vitest';
import type { Principal } from '@icp-sdk/core/principal';
import type { _SERVICE } from './eliza_backend';

// These are assertions for tsc (`npm run build`, `make test`), not for vitest. The generated bindings import their types
// from the SDK, and with skipLibCheck an import that does not resolve is no error: every type made from it silently
// becomes `any`.
it('the generated bindings have types (checked by tsc)', () => {
  expectTypeOf<Principal>().not.toBeAny();
  expectTypeOf<_SERVICE['send_message']>().not.toBeAny();
  expectTypeOf<Awaited<ReturnType<_SERVICE['send_message']>>>().not.toBeAny();
});
