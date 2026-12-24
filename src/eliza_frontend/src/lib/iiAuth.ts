import type { Identity } from '@icp-sdk/core/agent';
import { DelegationChain, DelegationIdentity, ECDSAKeyIdentity, isDelegationValid } from '@icp-sdk/core/identity';
import { SignInCancelled, SignInRestricted, type Auth } from '../backend';
import { within } from './async';
import { openInternetIdentity, type Ceremony } from './iiWindow';
import { signOutGeneration } from './sessionSync';

// Signing in with Internet Identity: a key made in this browser, and a delegation to it that Internet Identity hands
// over (iiWindow.ts). Both are kept in IndexedDB, from when the app accepts the session (keep) until sign-out.
//
// @icp-sdk/auth is not used on purpose: its delegations last 5 minutes and are judged by the device's clock, while the
// replica allows no difference at all, so a clock that is a little slow would have calls refused every few minutes.

// Where, and as what, @dfinity/auth-client 2.4.1 (used until 0.7.0) kept them: a session kept by either is read by the
// other, so nobody is signed out by an update or a rollback. A tab still running the old version writes the delegation
// alone, for a key it holds in memory: if this version stored another key meanwhile, the two do not belong together
// and are refused here, and that user signs in once more.
const DB_NAME = 'auth-client-db';
const STORE = 'ic-keyval';
const KEY = 'identity'; // CryptoKeyPair, not extractable
const DELEGATION = 'delegation'; // JSON text
const LEGACY = 'iv';
// The marks (below) of sign-outs that came before a session stored later; the old version does not look at it.
const SUPERSEDED = 'coo:superseded';
const SUPERSEDED_MAX = 50;
const OPEN_TIMEOUT_MS = 5000;
const DELETE_TIMEOUT_MS = 10_000;

/**
 * Marks (localStorage) that what is stored must not be restored although it may still be there: from the moment of a
 * sign-out until the deletion is confirmed, so a deletion that fails, or a page closed in the middle of it, cannot
 * bring the session back. Each is an entry of its own, so a tab only ever takes away marks it has seen.
 */
const ENDED_PREFIX = 'coo:session-ended:';

function endedMarks(): string[] {
  try {
    return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? '').filter((key) =>
      key.startsWith(ENDED_PREFIX),
    );
  } catch {
    return [];
  }
}

/** Whether the mark could be stored. It is always a new one, and stands for the earlier ones too. */
function markEnded(): boolean {
  try {
    const earlier = endedMarks();
    localStorage.setItem(`${ENDED_PREFIX}${Date.now()}-${Math.random()}`, '1');
    clearMarks(earlier);
    return true;
  } catch {
    return false;
  }
}

function clearMarks(marks: string[]) {
  try {
    marks.forEach((key) => localStorage.removeItem(key));
  } catch {
    // They stay, and the next session is not restored: the safe side.
  }
}

/** The browser gives this page no database (blocked, say), so there cannot be anything of ours in it. */
class NoStorage extends Error {}

let everOpened = false;

async function openDb(): Promise<IDBDatabase> {
  let late = false;
  let refused = true;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => (late ? request.result.close() : resolve(request.result));
    request.onerror = () => {
      refused = true;
      reject(request.error);
    };
    // Until it answers: a database that is only slow may well hold a session.
    refused = false;
  });
  try {
    const db = await within(opening, OPEN_TIMEOUT_MS);
    everOpened = true;
    return db;
  } catch (err) {
    late = true;
    if (everOpened || !refused) throw err;
    console.error('No session storage:', err);
    throw new NoStorage('No session storage');
  }
}

/** Runs `work` in one transaction, so a key and its delegation are only ever read, written and deleted together. */
async function inStore<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => () => T): Promise<T> {
  // Opened for each use: a connection kept open can be closed by the browser at any time.
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      tx.onabort = () => reject(tx.error ?? new Error('Storage transaction aborted'));
      const result = work(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(result());
    });
  } finally {
    db.close();
  }
}

/** Goes on in the same transaction with what was read. If that fails, nothing of the transaction is done. */
function andThen(request: IDBRequest, next: (value: unknown) => void) {
  request.onsuccess = () => {
    try {
      next(request.result);
    } catch (err) {
      console.error('Session storage:', err);
      request.transaction?.abort();
    }
  };
}

const read = () =>
  inStore('readonly', (store) => {
    const key = store.get(KEY);
    const delegation = store.get(DELEGATION);
    return () => ({ key: key.result as unknown, delegation: delegation.result as unknown });
  });

const markList = (value: unknown) => (Array.isArray(value) ? (value as string[]) : []);

/**
 * Stores a session accepted when `marks` were there and the sign-out generation was `generation`. Not if a tab has
 * signed out since: it may have deleted already, and would not delete this. Looked at inside the transaction, as
 * these run one after the other across tabs: a sign-out not seen here has its deletion still to come.
 */
const write = (key: CryptoKeyPair, delegation: string, marks: string[], generation: string | null) =>
  inStore('readwrite', (store) => {
    let stored = false;
    andThen(store.get(SUPERSEDED), (superseded) => {
      if (signOutGeneration() !== generation) return;
      stored = true;
      store.put(key, KEY);
      store.put(delegation, DELEGATION);
      if (marks.length > 0) store.put([...markList(superseded), ...marks].slice(-SUPERSEDED_MAX), SUPERSEDED);
    });
    return () => stored;
  });

const deleteSession = (store: IDBObjectStore) => [KEY, DELEGATION, LEGACY].forEach((name) => store.delete(name));

/**
 * Deletes what `marks` ask for, if it is still owed: a mark that is gone by now was dealt with by another tab (or
 * replaced by a newer one, which stands for it), and one that is superseded was seen by whoever stored a session since.
 */
const erase = (marks: string[]) =>
  inStore('readwrite', (store) => {
    andThen(store.get(SUPERSEDED), (superseded) => {
      const known = markList(superseded);
      const there = endedMarks();
      const owed = marks.filter((mark) => there.includes(mark) && !known.includes(mark));
      if (marks.length === 0 || owed.length > 0) deleteSession(store);
    });
    return () => undefined;
  });

/** Deletes the stored session only if it is this one; another tab may have stored a newer one. */
const eraseOnly = (delegation: string) =>
  inStore('readwrite', (store) => {
    andThen(store.get(DELEGATION), (stored) => {
      if (stored === delegation) deleteSession(store);
    });
    return () => undefined;
  });

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** Not good for every call the app makes: for queries only, or for certain canisters only (never asked for). */
const restricted = (chain: DelegationChain) =>
  chain.delegations.some(({ delegation }) => delegation.permissions || delegation.targets);

/** The identity of a stored session, or null if it cannot be used. */
async function usable(key: unknown, delegation: string): Promise<Identity | null> {
  try {
    const pair = key as CryptoKeyPair;
    if (!pair?.privateKey?.usages.includes('sign')) return null;
    const identity = await ECDSAKeyIdentity.fromKeyPair(pair);
    const chain = DelegationChain.fromJSON(delegation);
    const leaf = chain.delegations[chain.delegations.length - 1]?.delegation.pubkey;
    if (!leaf || !sameBytes(leaf, identity.getPublicKey().toDer())) return null;
    return isDelegationValid(chain) && !restricted(chain) ? DelegationIdentity.fromDelegation(identity, chain) : null;
  } catch (err) {
    console.error('Stored session unreadable:', err);
    return null;
  }
}

export function internetIdentityAuth(
  identityProvider: string,
  open: (identityProvider: string) => Ceremony = openInternetIdentity,
): Auth {
  // The sign-in under way.
  let attempt: { ceremony: Ceremony } | null = null;
  // The session this tab signed in to and has not stored yet, and the one it uses, as it is stored.
  let fresh: { key: CryptoKeyPair; delegation: string } | null = null;
  let mine: string | null = null;

  // Storage is used by one operation of this tab at a time, in the order they were asked for.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const done = last.then(work);
    last = done.catch(() => undefined);
    return done;
  };

  const cancel = () => {
    const cancelled = attempt;
    attempt = null;
    fresh = null;
    cancelled?.ceremony.close();
  };

  /** Deletes what is stored, then takes away the marks that asked for it. */
  const finishEnding = async (marks: string[]) => {
    await erase(marks);
    clearMarks(marks);
  };

  return {
    restore: () =>
      inTurn(async () => {
        try {
          // Looked at before and after reading: one that began in between and is not over yet is seen by the second
          // look. One that is over by then has changed the sign-out generation, which the app compares (useCoo.ts).
          const marks = endedMarks();
          if (marks.length > 0) await finishEnding(marks);
          const { key, delegation } = await read();
          if (typeof delegation !== 'string') return null;
          const identity = await usable(key, delegation);
          if (endedMarks().length > 0) return null;
          if (identity) mine = delegation;
          else await eraseOnly(delegation);
          return identity;
        } catch (err) {
          // Signing in still works, for as long as this page is open.
          console.error('Session storage unavailable:', err);
          return null;
        }
      }),

    async signIn() {
      cancel();
      // Opens the window, so everything up to here runs synchronously inside the caller's click.
      const current = { ceremony: open(identityProvider) };
      attempt = current;
      try {
        const key = await ECDSAKeyIdentity.generate({ extractable: false });
        const chain = await current.ceremony.delegation(key.getPublicKey());
        if (attempt !== current) throw new SignInCancelled();
        if (restricted(chain)) throw new SignInRestricted();
        fresh = { key: key.getKeyPair(), delegation: JSON.stringify(chain.toJSON()) };
        return DelegationIdentity.fromDelegation(key, chain);
      } catch (err) {
        throw attempt === current ? err : new SignInCancelled();
      } finally {
        if (attempt === current) attempt = null;
        current.ceremony.close();
      }
    },

    cancelSignIn: cancel,

    async keep() {
      if (!fresh) return;
      const { key, delegation } = fresh;
      fresh = null;
      mine = delegation;
      // Looked at now, not when its turn comes: the mark of a sign-out in between must survive this.
      const marks = endedMarks();
      const generation = signOutGeneration();
      await inTurn(async () => {
        try {
          if (await write(key, delegation, marks, generation)) clearMarks(marks);
        } catch (err) {
          // This session lasts as long as the page. An earlier one, perhaps someone else's, must not come back.
          console.error('Session not stored:', err);
          markEnded();
        }
      });
    },

    async signOut(scope) {
      cancel();
      const own = mine;
      mine = null;
      if (scope === 'page') return;
      if (scope === 'tab') {
        if (own === null) return;
        // Whoever signed out deletes for the whole browser, and an expired session is of no use to anyone.
        await inTurn(() => eraseOnly(own)).catch((err) => console.error('Session not deleted:', err));
        return;
      }
      // At once, before anything is awaited: from here on no tab restores what is stored.
      const marked = markEnded();
      // Without a mark of its own, it deletes whatever the others say.
      const marks = marked ? endedMarks() : [];
      try {
        // Bounded, so that a database that hangs does not keep the user from signing in again.
        await within(
          inTurn(() => finishEnding(marks)),
          DELETE_TIMEOUT_MS,
        );
      } catch (err) {
        if (!marked && !(err instanceof NoStorage)) throw err;
        console.error('Session not deleted yet:', err);
      }
    },
  };
}
