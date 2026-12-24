// End-to-end tests of signing in (src/lib/iiAuth.ts) with the real client, against the canister on a local replica.
//
// Internet Identity's page is replaced by a small one that speaks the same protocol (ICRC-29 and ICRC-34) and hands
// over a real delegation, signed by a key made here: the replica verifies it like any other. What this cannot show is
// that Internet Identity itself still behaves this way, and that people keep their principal: check both by hand
// before a release (README, "Known gaps").
//
// `make e2e-local` runs them against the local asset canister, under the production Content-Security-Policy.
// Usage: node e2e/auth.mjs [--webkit]   BASE=<url of the app>   PW_CHANNEL=chrome to use an installed Chrome
import { chromium, webkit } from 'playwright';
import { DelegationChain, Ed25519KeyIdentity } from '@icp-sdk/core/identity';

const BASE = process.env.BASE ?? 'http://localhost:5173';
const useWebkit = process.argv.includes('--webkit');
const browser = useWebkit
  ? await webkit.launch()
  : await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});
const HOUR = 60 * 60 * 1000;
const results = [];

const PROVIDER_PAGE = `<!doctype html><title>Fake Internet Identity</title><script>
  addEventListener('message', async ({ data, source, origin }) => {
    const reply = (body) => source.postMessage({ jsonrpc: '2.0', id: data.id, ...body }, origin);
    if (data?.method === 'icrc29_status') reply({ result: 'ready' });
    if (data?.method === 'icrc34_delegation') reply(await window.__authorize(data.params));
  });
</script>`;

const base64 = (bytes) => Buffer.from(bytes).toString('base64');

/** A person at the fake Internet Identity: `root` is who they are; `answer` is what they do when asked. */
function person() {
  const me = {
    root: Ed25519KeyIdentity.generate(),
    asked: [],
    answer: (params) => me.approve(params),
    async delegate(publicKeyDer, ms = 8 * HOUR, options = {}) {
      return DelegationChain.create(me.root, { toDer: () => publicKeyDer }, new Date(Date.now() + ms), options);
    },
    async approve(params, options) {
      const ms = Number(BigInt(params.maxTimeToLive) / 1_000_000n);
      const chain = await me.delegate(new Uint8Array(Buffer.from(params.publicKey, 'base64')), ms, options);
      return {
        result: {
          publicKey: base64(chain.publicKey),
          signerDelegation: chain.delegations.map(({ delegation, signature }) => ({
            delegation: {
              pubkey: base64(delegation.pubkey),
              expiration: String(delegation.expiration),
              ...(delegation.permissions ? { permissions: delegation.permissions } : {}),
            },
            signature: base64(signature),
          })),
        },
      };
    },
  };
  return me;
}

async function test(name, fn, expected) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  const me = person();
  await ctx.exposeBinding('__cspViolation', (_source, text) => errors.push(`CSP violation: ${text}`));
  await ctx.exposeBinding('__authorize', (_source, params) => {
    me.asked.push(params);
    return me.answer(params);
  });
  await ctx.addInitScript(() =>
    document.addEventListener('securitypolicyviolation', (e) =>
      window.__cspViolation(`${e.effectiveDirective} blocked ${e.blockedURI || '(inline)'}`),
    ),
  );
  await ctx.route(
    (url) => url.pathname === '/authorize',
    (route) => route.fulfill({ contentType: 'text/html', body: PROVIDER_PAGE }),
  );
  // Every page of the test, a second tab and Internet Identity's window included. `expected`: what a test provokes.
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      // WebKit says it does not know a viewport setting other browsers use.
      if (m.type() !== 'error' || m.text().startsWith('Viewport argument')) return;
      if (!expected?.test(m.text())) errors.push(`console: ${m.text()}`);
    });
  });
  const page = await ctx.newPage();
  try {
    await fn(page, me, ctx);
    if (errors.length) throw new Error('page errors: ' + errors.join('; '));
    results.push(`PASS ${name}`);
  } catch (e) {
    results.push(`FAIL ${name}: ${e.message.split('\n')[0]}${errors.length ? ` (on the page: ${errors[0]})` : ''}`);
  } finally {
    await ctx.close();
  }
}

const expect = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const button = (p) => p.getByRole('button', { name: /sign in/i });
/** Signed in, and the conversation was read: a failed read ends in the same thread element, with an alert in it. */
const loaded = async (p) => {
  await p.waitForSelector('.thread[aria-busy="false"]', { timeout: 20000 });
  expect((await p.locator('.state-card[role="alert"]').count()) === 0, 'the conversation could be read');
};
/** Signed out, and ready for another sign-in. */
const signedOut = (p) => p.waitForSelector('.signin-actions:not(.is-hidden) .btn-primary:enabled', { timeout: 20000 });
const signIn = async (p) => {
  await button(p).click();
  await loaded(p);
};
const signOut = async (p) => {
  await p.getByRole('button', { name: 'Account' }).click();
  await p.getByRole('menuitem', { name: /sign out/i }).click();
  await signedOut(p);
};
const send = async (p, text) => {
  await p.locator('textarea').fill(text);
  await p.locator('.send-btn').click();
  await p.waitForSelector('.msg-assistant:not(.thinking)', { timeout: 30000 });
};
const stored = (p) =>
  p.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('auth-client-db', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('ic-keyval');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const keys = open.result.transaction('ic-keyval').objectStore('ic-keyval').getAllKeys();
          keys.onsuccess = () => {
            open.result.close();
            resolve(keys.result.sort());
          };
        };
      }),
  );
const until = async (check, msg) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(msg);
};

await test('Signing in, a message, a reload, and signing out for good', async (p, me, ctx) => {
  await p.goto(BASE);
  await signIn(p);
  expect(me.asked.length === 1 && me.asked[0].maxTimeToLive === String(8n * 3600n * 1_000_000_000n), 'asked once, for 8 hours');
  await until(() => ctx.pages().length === 1, 'the Internet Identity window closes');
  await send(p, 'hello');
  await p.reload();
  await loaded(p);
  expect((await p.locator('.msg-user .bubble').count()) === 1, 'the session and the conversation are restored');
  await signOut(p);
  expect((await stored(p)).length === 0, 'nothing of the session is left in storage');
  await p.reload();
  await signedOut(p);
});

await test('A session stored by @dfinity/auth-client 2.4.1 is used', async (p, me) => {
  await p.goto(BASE);
  await signedOut(p);
  const der = await p.evaluate(async () => {
    window.pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    return [...new Uint8Array(await crypto.subtle.exportKey('spki', window.pair.publicKey))];
  });
  // Its JSON, field by field, rather than what today's library writes.
  const chain = await me.delegate(new Uint8Array(der));
  const hex = (bytes) => Buffer.from(bytes).toString('hex');
  const json = JSON.stringify({
    delegations: chain.delegations.map(({ delegation, signature }) => ({
      delegation: { expiration: delegation.expiration.toString(16), pubkey: hex(delegation.pubkey) },
      signature: hex(signature),
    })),
    publicKey: hex(chain.publicKey),
  });
  await p.evaluate(
    (text) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('auth-client-db', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('ic-keyval');
        open.onsuccess = () => {
          const tx = open.result.transaction('ic-keyval', 'readwrite');
          tx.objectStore('ic-keyval').put(window.pair, 'identity');
          tx.objectStore('ic-keyval').put(text, 'delegation');
          tx.oncomplete = () => (open.result.close(), resolve());
          tx.onerror = () => reject(tx.error);
        };
      }),
    json,
  );
  await p.reload();
  await loaded(p);
  await send(p, 'still me');
  expect(me.asked.length === 0, 'nobody had to sign in');
});

await test('Closing the window cancels, and signing in works afterwards', async (p, me, ctx) => {
  me.answer = () => new Promise(() => {});
  await p.goto(BASE);
  const popup = ctx.waitForEvent('page');
  await button(p).click();
  await until(() => me.asked.length === 1, 'the window asks');
  await (await popup).close();
  await signedOut(p);
  expect((await p.getByText(/sign-in failed/i).count()) === 0, 'no error is shown');
  expect((await stored(p)).length === 0, 'nothing is stored');
  me.answer = (params) => me.approve(params);
  await signIn(p);
});

await test('A blocked window is explained', async (p) => {
  await p.addInitScript(() => (window.open = () => null));
  await p.goto(BASE);
  await button(p).click();
  await p.getByText(/allow pop-ups/i).waitFor({ timeout: 5000 });
}, /^Login error/);

await test('A delegation for questions only is refused, and not kept', async (p, me) => {
  me.answer = (params) => me.approve(params, { permissions: 'queries' });
  await p.goto(BASE);
  await button(p).click();
  await p.getByText(/actions & questions/i).waitFor({ timeout: 10000 });
  expect((await stored(p)).length === 0, 'nothing is stored');
}, /^Login error/);

await test('An error from Internet Identity is shown', async (p, me) => {
  me.answer = async () => ({ error: { code: 1000, message: 'no' } });
  await p.goto(BASE);
  await button(p).click();
  await p.getByText(/sign-in failed/i).waitFor({ timeout: 10000 });
}, /^Login error/);

await test('A cancelled sign-in that is answered later signs nobody in', async (p, me, ctx) => {
  let answerLate;
  me.answer = (params) => new Promise((resolve) => (answerLate = async () => resolve(await me.approve(params))));
  await p.goto(BASE);
  await button(p).click();
  await until(() => answerLate, 'the window asks');
  await p.getByRole('button', { name: /cancel/i }).click();
  await signedOut(p);
  expect(ctx.pages().length === 1, 'cancelling closes the window');
  await answerLate();
  expect((await p.locator('.chat').count()) === 0, 'still signed out');
  expect((await stored(p)).length === 0, 'nothing is stored');
  me.answer = (params) => me.approve(params);
  await signIn(p);
  await p.reload();
  await loaded(p);
});

await test('A second attempt replaces a cancelled one, and is the one that counts', async (p, me, ctx) => {
  me.answer = () => new Promise(() => {});
  await p.goto(BASE);
  await button(p).click();
  await until(() => me.asked.length === 1, 'the window asks');
  await p.getByRole('button', { name: /cancel/i }).click();
  me.root = Ed25519KeyIdentity.generate(); // someone else, this time
  me.answer = (params) => me.approve(params);
  await signIn(p);
  await until(() => ctx.pages().length === 1, 'both windows are closed');
  await p.getByRole('button', { name: 'Account' }).click();
  const who = await p.locator('.menu-identity .mono').getAttribute('title');
  expect(who === me.root.getPrincipal().toText(), `signed in as the second (${who})`);
  await p.keyboard.press('Escape');
  await p.reload();
  await loaded(p);
});

await test('A sign-out whose deletion fails still holds after a reload', async (p) => {
  await p.goto(BASE);
  await signIn(p);
  await p.evaluate(() => {
    IDBObjectStore.prototype.delete = () => {
      throw new DOMException('broken', 'UnknownError');
    };
  });
  await signOut(p);
  expect((await stored(p)).length === 2, 'the session is still in storage');
  await p.reload();
  await signedOut(p);
  expect((await stored(p)).length === 0, 'deleted by the next page load');
}, /^Session (not deleted yet|storage)/);

await test('Without IndexedDB, signing in, a message and signing out work', async (p) => {
  await p.addInitScript(() => {
    IDBFactory.prototype.open = () => {
      throw new DOMException('denied', 'SecurityError');
    };
  });
  await p.goto(BASE);
  await signIn(p);
  await send(p, 'hello');
  await signOut(p);
  await signIn(p);
}, /storage|Session not/i);

await test('Signing out in one tab signs out the other', async (p, me, ctx) => {
  await p.goto(BASE);
  await signIn(p);
  const other = await ctx.newPage();
  await other.goto(BASE);
  await loaded(other);
  await signOut(p);
  await signedOut(other);
  await other.reload();
  await signedOut(other);
});

await browser.close();
console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('FAIL')).length;
console.log(`\n${useWebkit ? 'WebKit' : 'Chromium'}: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
