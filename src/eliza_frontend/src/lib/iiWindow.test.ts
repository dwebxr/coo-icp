import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DelegationChain, Ed25519KeyIdentity } from '@icp-sdk/core/identity';
import { SignInBlocked, SignInCancelled, SignInClock } from '../backend';
import { openInternetIdentity } from './iiWindow';

// The real signer library against a window that is only an object here. e2e/auth.mjs does it with real windows.

const PROVIDER = 'https://id.ai';
const root = Ed25519KeyIdentity.generate();
const key = Ed25519KeyIdentity.generate().getPublicKey();
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
let listeners: Set<(event: unknown) => void>;
let popup: ReturnType<typeof makePopup> | null;
let opened: number;

function makePopup(origin: string, answer: 'approve' | 'silent' | number) {
  const self = {
    closed: false,
    asked: 0,
    close: () => void (self.closed = true),
    focus: () => {},
    postMessage: async (request: { id: string; method: string }) => {
      const reply = (result: unknown) =>
        listeners.forEach((l) => l({ source: self, origin, data: { jsonrpc: '2.0', id: request.id, result } }));
      if (request.method === 'icrc29_status') return void setTimeout(() => reply('ready'));
      self.asked += 1;
      if (answer === 'silent') return;
      const ms = answer === 'approve' ? 8 * 3600_000 : answer;
      const chain = await DelegationChain.create(root, key, new Date(Date.now() + ms));
      const [{ delegation, signature }] = chain.delegations;
      reply({
        publicKey: base64(chain.publicKey),
        signerDelegation: [
          {
            delegation: { pubkey: base64(delegation.pubkey), expiration: String(delegation.expiration) },
            signature: base64(signature),
          },
        ],
      });
    },
  };
  return self;
}

beforeEach(() => {
  listeners = new Set();
  opened = 0;
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: false }),
    open: () => ((opened += 1), popup),
    focus: () => {},
    addEventListener: (_type: string, l: (event: unknown) => void) => listeners.add(l),
    removeEventListener: (_type: string, l: (event: unknown) => void) => listeners.delete(l),
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('hands over the delegation, also in a browser without Promise.withResolvers', async () => {
  const native = Object.getOwnPropertyDescriptor(Promise, 'withResolvers');
  delete (Promise as { withResolvers?: unknown }).withResolvers;
  try {
    popup = makePopup(PROVIDER, 'approve');
    const chain = await openInternetIdentity(`${PROVIDER}/authorize`).delegation(key);
    expect(chain.delegations).toHaveLength(1);
  } finally {
    if (native) Object.defineProperty(Promise, 'withResolvers', native);
  }
});

it('hears only the origin it was told to open', async () => {
  popup = makePopup('https://evil.example', 'approve');
  const ceremony = openInternetIdentity(`${PROVIDER}/authorize`);
  const result = ceremony.delegation(key).catch((err: unknown) => err);
  await new Promise((r) => setTimeout(r, 1000));
  expect(popup.asked).toBe(0);
  ceremony.close();
  expect(await result).toBeInstanceOf(SignInCancelled);
  expect(listeners.size).toBe(0);
});

it('opens one window only, and says cancelled when it is closed before the request is made', async () => {
  popup = makePopup(PROVIDER, 'approve');
  const ceremony = openInternetIdentity(`${PROVIDER}/authorize`);
  await new Promise((r) => setTimeout(r, 500));
  popup.closed = true;
  await expect(ceremony.delegation(key)).rejects.toBeInstanceOf(SignInCancelled);
  expect(opened).toBe(1);
});

it('says blocked when no window opens', async () => {
  popup = null;
  await expect(openInternetIdentity(`${PROVIDER}/authorize`).delegation(key)).rejects.toBeInstanceOf(SignInBlocked);
});

it('leaves a silent window open: the user may be busy in it, with this page suspended', async () => {
  vi.useFakeTimers();
  popup = makePopup(PROVIDER, 'silent');
  const ceremony = openInternetIdentity(`${PROVIDER}/authorize`);
  const result = ceremony.delegation(key).catch((err: unknown) => err);
  await vi.advanceTimersByTimeAsync(1000);
  popup.postMessage = async () => {};
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(popup.closed).toBe(false);
  popup.closed = true;
  await vi.advanceTimersByTimeAsync(1000);
  expect(await result).toBeInstanceOf(SignInCancelled);
});

it('waits as long as the window is open for Internet Identity to load', async () => {
  vi.useFakeTimers();
  popup = makePopup(PROVIDER, 'approve');
  const { postMessage } = popup;
  popup.postMessage = async () => {};
  const result = openInternetIdentity(`${PROVIDER}/authorize`).delegation(key);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  popup.postMessage = postMessage;
  await vi.advanceTimersByTimeAsync(1000);
  vi.useRealTimers();
  expect((await result).delegations).toHaveLength(1);
});

it('points at the clock when the delegation seems to last too long', async () => {
  popup = makePopup(PROVIDER, 9 * 3600_000);
  await expect(openInternetIdentity(`${PROVIDER}/authorize`).delegation(key)).rejects.toBeInstanceOf(SignInClock);
});
