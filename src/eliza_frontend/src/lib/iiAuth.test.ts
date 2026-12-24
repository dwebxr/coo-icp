import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Identity } from '@icp-sdk/core/agent';
import { DelegationChain, Ed25519KeyIdentity } from '@icp-sdk/core/identity';
import type { Auth } from '../backend';
import type { Ceremony } from './iiWindow';

// Storage and the order of events, with Internet Identity's window replaced. A "tab" is a separate load of the module
// (its state is its own); all of them share one IndexedDB and one localStorage, as tabs do.

const HOUR = 3600_000;
const NEVER = new Promise<never>(() => {});

class Person {
  root = Ed25519KeyIdentity.generate();
  closed = 0;
  options: Parameters<typeof DelegationChain.create>[3] = {};
  ms = 8 * HOUR;
  /** What the person waits for before approving. */
  until: Promise<unknown> = Promise.resolve();
  principal = this.root.getPrincipal().toText();
  open = (): Ceremony => ({
    delegation: async (publicKey) => {
      await this.until;
      return DelegationChain.create(this.root, publicKey, new Date(Date.now() + this.ms), this.options);
    },
    close: () => void (this.closed += 1),
  });
}

async function tab(person: Person): Promise<Auth> {
  vi.resetModules();
  const { internetIdentityAuth } = await import('./iiAuth');
  return internetIdentityAuth('https://id.ai/authorize', person.open);
}
const restored = async () => principalOf(await (await tab(new Person())).restore());
// By name: each tab has loaded its own copy of the error classes.
const failureOf = (attempt: Promise<unknown>) =>
  attempt.then(
    () => 'no failure',
    (err: Error) => err.constructor.name,
  );
const principalOf = (identity: Identity | null) => identity?.getPrincipal().toText() ?? null;

async function signedInTab(person = new Person()) {
  const auth = await tab(person);
  await auth.restore();
  await auth.signIn();
  await auth.keep();
  return { auth, person };
}

function db<T>(work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('auth-client-db', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('ic-keyval');
    open.onsuccess = () => {
      const tx = open.result.transaction('ic-keyval', 'readwrite');
      const request = work(tx.objectStore('ic-keyval'));
      tx.oncomplete = () => (open.result.close(), resolve(request.result));
      tx.onerror = () => reject(tx.error);
    };
  });
}
const keys = async () => (await db((s) => s.getAllKeys())).map(String).sort();

/** Makes deletions fail, as a full or damaged disk would. */
const breakDeletes = () =>
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
    throw new DOMException('broken', 'UnknownError');
  });

beforeEach(async () => {
  const local = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => local.get(k) ?? null,
    setItem: (k: string, v: string) => void local.set(k, v),
    removeItem: (k: string) => void local.delete(k),
    key: (i: number) => [...local.keys()][i] ?? null,
    get length() {
      return local.size;
    },
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await db((s) => s.clear() as IDBRequest<undefined>);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('keeping a session', () => {
  it('is restored by the next page load, as the same person', async () => {
    const { person } = await signedInTab();
    expect(await restored()).toBe(person.principal);
  });

  it('stores nothing before the app accepts the session', async () => {
    const auth = await tab(new Person());
    await auth.signIn();
    expect(await keys()).toEqual([]);
  });

  it('stores exactly what @dfinity/auth-client 2.4.1 reads', async () => {
    await signedInTab();
    expect(await keys()).toEqual(['delegation', 'identity']);
    const pair = (await db((s) => s.get('identity'))) as CryptoKeyPair;
    expect(pair.privateKey.extractable).toBe(false);
    const json = JSON.parse((await db((s) => s.get('delegation'))) as string);
    expect(Object.keys(json).sort()).toEqual(['delegations', 'publicKey']);
    expect(json.publicKey).toMatch(/^[0-9a-f]+$/);
    expect(json.delegations).toEqual([
      {
        delegation: { expiration: expect.stringMatching(/^[0-9a-f]+$/), pubkey: expect.stringMatching(/^[0-9a-f]+$/) },
        signature: expect.stringMatching(/^[0-9a-f]+$/),
      },
    ]);
  });

  it('that cannot be stored does not leave an earlier account to be restored', async () => {
    await signedInTab();
    const auth = await tab(new Person());
    await auth.signIn();
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    await auth.keep();
    put.mockRestore();
    expect(await restored()).toBeNull();
  });
});

describe('restoring', () => {
  it.each([
    ['expired', (p: Person) => void (p.ms = -1000)],
    ['for queries only', (p: Person) => void (p.options = { permissions: 'queries' })],
  ])('refuses and deletes a session that is %s', async (_name, change) => {
    const person = new Person();
    await signedInTab(person);
    const pair = (await db((s) => s.get('identity'))) as CryptoKeyPair;
    change(person);
    const der = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
    const chain = await person.open().delegation({ toDer: () => der } as never);
    await db((s) => s.put(JSON.stringify(chain.toJSON()), 'delegation'));
    expect(await restored()).toBeNull();
    expect(await keys()).toEqual([]);
  });

  it('refuses a delegation that is for another key (an old tab writes the delegation alone)', async () => {
    await signedInTab();
    const old = (await db((s) => s.get('delegation'))) as string;
    await signedInTab();
    await db((s) => s.put(old, 'delegation'));
    expect(await restored()).toBeNull();
  });

  it('without storage, signing in and out still works', async () => {
    const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    const person = new Person();
    const auth = await tab(person);
    expect(await auth.restore()).toBeNull();
    expect(principalOf(await auth.signIn())).toBe(person.principal);
    await auth.keep();
    vi.stubGlobal('localStorage', undefined);
    await expect(auth.signOut('browser')).resolves.toBeUndefined();
    open.mockRestore();
  });
});

describe('signing out', () => {
  it('deletes the session', async () => {
    const { auth } = await signedInTab();
    await auth.signOut('browser');
    expect(await keys()).toEqual([]);
    expect(await restored()).toBeNull();
  });

  it('holds when the deletion fails, or the page closes before it: nothing is restored, and it is deleted later', async () => {
    const { auth } = await signedInTab();
    const broken = breakDeletes();
    await auth.signOut('browser');
    expect(await restored()).toBeNull();
    broken.mockRestore();
    expect(await keys()).toEqual(['delegation', 'identity']);
    expect(await restored()).toBeNull();
    expect(await keys()).toEqual([]);
    const { person } = await signedInTab();
    expect(await restored()).toBe(person.principal);
  });

  it('counts at once for a tab that is restoring', async () => {
    const { auth } = await signedInTab();
    const other = await tab(new Person());
    const restoring = other.restore();
    const ended = auth.signOut('browser');
    expect(await restoring).toBeNull();
    await ended;
  });

  it('counts when the session is still being stored', async () => {
    const auth = await tab(new Person());
    await auth.signIn();
    const kept = auth.keep();
    const ended = auth.signOut('browser');
    await kept;
    // As if the page closed here: the session was stored, and not deleted yet.
    expect(localStorage.length).toBe(1);
    await ended;
    expect(await restored()).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it('holds when another tab stores its session at the same moment', async () => {
    const { auth } = await signedInTab();
    const other = await tab(new Person());
    await other.signIn();
    // The other tab is about to take away the marks it saw; this one signs out now, and cannot delete.
    localStorage.setItem('coo:session-ended:earlier', '1');
    const kept = other.keep();
    const broken = breakDeletes();
    await auth.signOut('browser');
    await kept;
    broken.mockRestore();
    expect(await restored()).toBeNull();
  });

  it('of the page only leaves what is stored', async () => {
    const { person } = await signedInTab();
    const other = await tab(new Person());
    await other.restore();
    await other.signOut('page');
    expect(await restored()).toBe(person.principal);
  });

  it('is reported when the session can neither be deleted nor marked', async () => {
    const { auth } = await signedInTab();
    vi.stubGlobal('localStorage', undefined);
    breakDeletes();
    await expect(auth.signOut('browser')).rejects.toThrow();
  });

  it('of one tab only (expired, or told by another) leaves a newer session alone', async () => {
    const { auth: old } = await signedInTab();
    const { person } = await signedInTab();
    await old.signOut('tab');
    expect(await restored()).toBe(person.principal);
  });

  it('of one tab only deletes its own session', async () => {
    const { auth } = await signedInTab();
    await auth.signOut('tab');
    expect(await keys()).toEqual([]);
  });
});

describe('a sign-in given up', () => {
  it('ends at once, closes its window and is never stored, even if it is approved later', async () => {
    const person = new Person();
    let approve = () => {};
    person.until = new Promise<void>((resolve) => (approve = resolve));
    const auth = await tab(person);
    const attempt = auth.signIn();
    auth.cancelSignIn();
    expect(person.closed).toBe(1);
    approve();
    expect(await failureOf(attempt)).toBe('SignInCancelled');
    await auth.keep();
    expect(await keys()).toEqual([]);
  });

  it('after it was approved but before it was accepted is not stored', async () => {
    const auth = await tab(new Person());
    await auth.signIn();
    auth.cancelSignIn();
    await auth.keep();
    expect(await keys()).toEqual([]);
  });

  it('for a newer one leaves the newer one in place', async () => {
    const first = new Person();
    const second = new Person();
    let approve = () => {};
    first.until = new Promise<void>((resolve) => (approve = resolve));
    const people = [first, second];
    vi.resetModules();
    const { internetIdentityAuth } = await import('./iiAuth');
    const auth = internetIdentityAuth('', () => people.shift()!.open());
    const abandoned = auth.signIn();
    const current = auth.signIn();
    approve();
    expect(await failureOf(abandoned)).toBe('SignInCancelled');
    expect(principalOf(await current)).toBe(second.principal);
    await auth.keep();
    expect(await restored()).toBe(second.principal);
  });

  it('by signing out rejects it', async () => {
    const person = new Person();
    person.until = Promise.race([NEVER, new Promise((r) => setTimeout(r, 20))]);
    const auth = await tab(person);
    const attempt = auth.signIn();
    void auth.signOut('browser');
    expect(await failureOf(attempt)).toBe('SignInCancelled');
  });
});

it('a delegation for queries only is refused', async () => {
  const person = new Person();
  person.options = { permissions: 'queries' };
  const auth = await tab(person);
  expect(await failureOf(auth.signIn())).toBe('SignInRestricted');
  await auth.keep();
  expect(await keys()).toEqual([]);
});

describe('at an awkward moment for another tab', () => {
  /** Holds back the next opening of the database until the returned function is called. */
  function holdNextOpen() {
    const open = indexedDB.open.bind(indexedDB);
    let release = () => {};
    vi.spyOn(indexedDB, 'open').mockImplementationOnce((name, version) => {
      const held = {} as { result: IDBDatabase; onsuccess: () => void };
      release = () => {
        const request = open(name, version);
        request.onsuccess = () => {
          held.result = request.result;
          held.onsuccess();
        };
      };
      return held as unknown as IDBOpenDBRequest;
    });
    return () => release();
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  async function approvedTab() {
    const person = new Person();
    const auth = await tab(person);
    await auth.restore();
    await auth.signIn();
    return { auth, person };
  }

  it('a page load finishing an old sign-out leaves a session stored meanwhile', async () => {
    const { auth, person } = await approvedTab();
    localStorage.setItem('coo:session-ended:left', '1');
    const other = await tab(new Person());
    const release = holdNextOpen();
    const restoring = other.restore();
    await settle();
    await auth.keep();
    release();
    await restoring;
    expect(await restored()).toBe(person.principal);
  });

  it('a slow sign-out leaves sessions stored after it began', async () => {
    const { auth: out } = await signedInTab();
    const first = await approvedTab();
    const second = await approvedTab();
    const release = holdNextOpen();
    const ended = out.signOut('browser');
    await settle();
    await first.auth.keep();
    localStorage.setItem('coo:session-ended:another', '1');
    await second.auth.keep();
    release();
    await ended;
    expect(await restored()).toBe(second.person.principal);
  });

  it.each([true, false])('a session is not stored after another tab has signed out (announced: %s)', async (announced) => {
    const { auth: out } = await signedInTab();
    const { auth } = await approvedTab();
    const release = holdNextOpen();
    const kept = auth.keep();
    await settle();
    const broken = announced ? null : breakDeletes();
    const ended = out.signOut('browser');
    if (announced) localStorage.setItem('coo:signed-out', 'new');
    await ended;
    release();
    await kept;
    broken?.mockRestore();
    expect(await restored()).toBeNull();
  });

  it('a slow page load leaves a session stored after another page load finished the old sign-out', async () => {
    const { auth, person } = await approvedTab();
    localStorage.setItem('coo:session-ended:left', '1');
    const slow = await tab(new Person());
    const release = holdNextOpen();
    const restoring = slow.restore(); // captured [left], waits for the database
    await settle();
    const quick = await tab(new Person());
    expect(await quick.restore()).toBeNull(); // finishes the old sign-out, clears the mark
    expect(localStorage.length).toBe(0);
    await auth.keep(); // sees no mark
    expect(await keys()).toContain('delegation');
    release();
    await restoring;
    expect(await restored()).toBe(person.principal);
  });

  it('a slow sign-out leaves a session stored after another tab signed out too', async () => {
    const { auth: a } = await signedInTab();
    const { auth: c } = await signedInTab();
    const b = await approvedTab();
    const release = holdNextOpen();
    const ended = a.signOut('browser'); // mark M1, captured, waits
    await settle();
    await c.signOut('browser'); // M2 replaces M1, deletes, clears M2
    expect(localStorage.length).toBe(0);
    await b.auth.keep(); // signed in after both sign-outs; sees no mark
    release();
    await ended;
    expect(await restored()).toBe(b.person.principal);
  });

  it('a sign-out that cannot be marked deletes, also while another tab is taking marks away', async () => {
    const { auth: a } = await signedInTab();
    const b = await approvedTab();
    localStorage.setItem('coo:session-ended:old', '1');
    // b stores, superseding "old"; before it clears the mark, a signs out and cannot set a mark.
    const realRemove = localStorage.removeItem;
    let signedOut: Promise<void> | null = null;
    (localStorage as { removeItem: (k: string) => void }).removeItem = (k: string) => {
      if (!signedOut) {
        const set = localStorage.setItem;
        (localStorage as { setItem: unknown }).setItem = () => {
          throw new DOMException('full', 'QuotaExceededError');
        };
        signedOut = a.signOut('browser');
        (localStorage as { setItem: unknown }).setItem = set;
      }
      realRemove(k);
    };
    await b.auth.keep();
    await signedOut;
    expect(await restored()).toBeNull();
  });

  it('a sign-out that begins while a session is being checked is seen', async () => {
    const { auth: out } = await signedInTab();
    const other = await tab(new Person());
    const exportKey = crypto.subtle.exportKey.bind(crypto.subtle);
    const broken = breakDeletes();
    vi.spyOn(crypto.subtle, 'exportKey').mockImplementationOnce((async (...args: [never, never]) => {
      await out.signOut('browser');
      return exportKey(...args);
    }) as never);
    expect(await other.restore()).toBeNull();
    broken.mockRestore();
  });
});

it('marks do not pile up where there is no database', async () => {
  vi.spyOn(indexedDB, 'open').mockImplementation(() => {
    throw new DOMException('denied', 'SecurityError');
  });
  const auth = await tab(new Person());
  for (let i = 0; i < 3; i++) {
    await auth.signIn();
    await auth.keep();
    await auth.signOut('browser');
  }
  expect(localStorage.length).toBe(1);
});
