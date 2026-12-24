import type { DelegationChain } from '@icp-sdk/core/identity';
import { Signer, SignerError } from '@icp-sdk/signer';
import { PostMessageTransport } from '@icp-sdk/signer/web';
import { SignInBlocked, SignInCancelled, SignInClock } from '../backend';

// Asking Internet Identity for a delegation, in a window of its own (ICRC-29 and ICRC-34, spoken by @icp-sdk/signer).

/** One request to Internet Identity. The window opens in the call that creates it. */
export interface Ceremony {
  /** Resolves with a delegation to `publicKey`. Rejects with SignInCancelled when the window was closed. */
  delegation(publicKey: PublicKeyLike): Promise<DelegationChain>;
  close(): void;
}

type PublicKeyLike = Parameters<Signer['requestDelegation']>[0]['publicKey'];

// Eight hours, asked for; Internet Identity decides.
const SESSION_NS = BigInt(8 * 60 * 60) * BigInt(1_000_000_000);
// The longest a browser timer can wait.
const NEVER_MS = 2 ** 31 - 1;
// The library's code for "no connection to the window (any more)".
const NETWORK_ERROR = 4000;

function popupFeatures(): string | undefined {
  // A centered window keeps the app visible behind it. Phones ignore features and open a tab.
  if (window.matchMedia('(pointer: coarse)').matches) return undefined;
  const width = 500;
  const height = 720;
  const left = Math.round(window.screenX + (window.outerWidth - width) / 2);
  const top = Math.round(window.screenY + (window.outerHeight - height) / 2);
  return `width=${width},height=${height},left=${left},top=${top},toolbar=0,location=0,menubar=0`;
}

/** @icp-sdk/signer calls this; Safari has it from 17.4, Chrome from 119, Firefox from 121. */
function ensureWithResolvers() {
  const promise = Promise as unknown as { withResolvers?: () => unknown };
  promise.withResolvers ??= () => {
    let resolve, reject;
    const made = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise: made, resolve, reject };
  };
}

/** Must be called synchronously from a click handler, so the window is not blocked as a pop-up. */
export function openInternetIdentity(identityProvider: string): Ceremony {
  ensureWithResolvers();
  const provider = new URL(identityProvider).origin;
  let asked = false;
  let opened: Window | null = null;
  const filters = new Map<unknown, (event: MessageEvent) => void>();

  // This page's window as the library sees it, with three differences:
  const view = {
    // One window per request. The library would open another when it finds the first one closed; by then the click is
    // over, so that would be blocked, or worse, appear after the user had closed it.
    open: (...args: Parameters<Window['open']>) => {
      if (asked) return null;
      asked = true;
      return (opened = window.open(...args));
    },
    // Only the provider's own origin is heard. The library adopts whichever origin answers its first message.
    addEventListener: (type: string, listener: (event: MessageEvent) => void) => {
      const filter = (event: MessageEvent) => {
        if (event.origin === provider) listener(event);
      };
      filters.set(listener, filter);
      window.addEventListener(type as 'message', filter);
    },
    removeEventListener: (type: string, listener: (event: MessageEvent) => void) => {
      const filter = filters.get(listener);
      filters.delete(listener);
      if (filter) window.removeEventListener(type as 'message', filter);
    },
    focus: () => window.focus(),
  };

  const signer = new Signer({
    transport: new PostMessageTransport({
      url: identityProvider,
      windowOpenerFeatures: popupFeatures(),
      window: view as unknown as Window,
      // The browser is the judge of whether this is a click.
      detectNonClickEstablishment: false,
      // The library must not close the window for a silence: a phone suspends the timers of a page in the background,
      // which this one is while the user is at Internet Identity. It also keeps "closed" meaning "closed by the user".
      establishTimeout: NEVER_MS,
      disconnectTimeout: NEVER_MS,
      pendingTimeout: NEVER_MS,
    }),
  });
  const channel = signer.openChannel();
  // Reported by delegation(), which may be called after this has failed.
  channel.catch(() => undefined);
  const current = () => opened as Window | null;

  return {
    async delegation(publicKey) {
      try {
        await channel;
        return await signer.requestDelegation({ publicKey, maxTimeToLive: SESSION_NS });
      } catch (err) {
        if (!current()) throw new SignInBlocked();
        // An error Internet Identity reported before its window closed is not a cancellation.
        if (current()?.closed && err instanceof SignerError && err.code === NETWORK_ERROR) throw new SignInCancelled();
        // The library allows five minutes; the replica corrects for a slow clock, but this check cannot.
        if (err instanceof Error && /expires later than the requested/i.test(err.message)) throw new SignInClock();
        throw err;
      }
    },
    close: () => current()?.close(),
  };
}
