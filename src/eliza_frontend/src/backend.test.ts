import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cbor, HttpAgent, HttpErrorCode, LookupPathStatus, ProtocolError, type Identity } from '@icp-sdk/core/agent';
import { DelegationChain, DelegationIdentity, Ed25519KeyIdentity } from '@icp-sdk/core/identity';
import { createIcBackend, SessionInvalid, type Auth } from './backend';

// The real client (agent, candid, delegation) with only `fetch` replaced: what the send/re-send logic (lib/delivery)
// relies on is how often the agent submits a call, and which answers mean "nothing was saved".

vi.mock('./network', () => ({
  network: {
    local: false,
    backendCanisterId: '4wfup-gqaaa-aaaas-qdqca-cai',
    host: 'https://icp-api.io',
    identityProvider: 'https://id.ai/authorize',
  },
}));

interface Submission {
  url: string;
  body: string;
}
let submissions: Submission[];
let otherRequests: string[];

/** Answers the n-th submission of an update call with `answers[n]` (the last one repeats). */
function serve(...answers: (() => Response | Promise<Response>)[]) {
  const fetch = async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith('/call')) {
      otherRequests.push(url);
      throw new TypeError('Failed to fetch');
    }
    submissions.push({ url, body: Buffer.from(init!.body as Uint8Array).toString('hex') });
    const response = await answers[Math.min(submissions.length, answers.length) - 1]();
    // A response made by hand has no url; the agent looks at it to tell which endpoint is missing.
    return Object.defineProperty(response, 'url', { value: url });
  };
  vi.stubGlobal('fetch', fetch);
}

async function identity(expiresInMs = 60 * 60 * 1000): Promise<Identity> {
  const session = Ed25519KeyIdentity.generate();
  const chain = await DelegationChain.create(
    Ed25519KeyIdentity.generate(),
    session.getPublicKey(),
    new Date(Date.now() + expiresInMs),
  );
  return DelegationIdentity.fromDelegation(session, chain);
}

async function signedIn(expiresInMs?: number) {
  const id = await identity(expiresInMs);
  const auth: Auth = { restore: async () => id, signIn: async () => id, cancelSignIn() {}, keep: async () => {}, signOut: async () => {} };
  const backend = createIcBackend(auth);
  await backend.signIn();
  return backend;
}

const status = (code: number, body: BodyInit = '') => () => new Response(body, { status: code });
const send = async (backend: Awaited<ReturnType<typeof signedIn>>) => backend.send('request-1', 0, 'hello');

beforeEach(() => {
  submissions = [];
  otherRequests = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sending a message', () => {
  it('submits once and reports an unknown outcome when the connection fails', async () => {
    serve(() => Promise.reject(new TypeError('Failed to fetch')));
    const backend = await signedIn();
    await expect(send(backend)).rejects.toThrow(/fetch/i);
    expect(submissions).toHaveLength(1);
  });

  it.each([500, 502, 503, 429])('submits once and reports an unknown outcome on HTTP %i', async (code) => {
    serve(status(code, 'unavailable'));
    const backend = await signedIn();
    const failure = await send(backend).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SessionInvalid);
    expect(submissions).toHaveLength(1);
  });

  it('submits again only where the first endpoint does not exist, so the first was never processed', async () => {
    serve(status(404, 'not found'), status(500));
    const backend = await signedIn();
    await expect(send(backend)).rejects.toThrow();
    expect(submissions).toHaveLength(2);
    expect(submissions[1].url).toContain('/api/v2/');
    expect(submissions[1].body, 'the same signed request').toBe(submissions[0].body);
  });

  it('reports a rejected delegation as an invalid session', async () => {
    serve(status(400, 'Invalid delegation: Invalid delegation expiry: Specified sender delegation has expired'));
    const backend = await signedIn();
    const failure = await send(backend).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(SessionInvalid);
    expect((failure as SessionInvalid).mayHaveRun).toBe(false);
    expect(submissions).toHaveLength(1);
  });

  it('does not mistake another 4xx answer for an invalid session', async () => {
    serve(status(400, 'Canister 4wfup-gqaaa-aaaas-qdqca-cai is not on this subnet'));
    const backend = await signedIn();
    const failure = await send(backend).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SessionInvalid);
  });

  it('reports a call the node refused (canister_inspect_message) as rejected: nothing was saved', async () => {
    const refusal = Cbor.encode({
      status: 'non_replicated_rejection',
      reject_code: 4,
      reject_message: 'refused',
      error_code: 'IC0406',
    });
    serve(status(200, refusal as BodyInit));
    const backend = await signedIn();
    await expect(send(backend)).resolves.toEqual({ rejected: true });
    expect(submissions).toHaveLength(1);
  });

  it.each([null, 0, 7, 'x'])('does not take an answer with the reject code %j for a refusal', async (reject_code) => {
    serve(status(200, Cbor.encode({ status: 'replied', reject_code, reject_message: '' }) as BodyInit));
    const backend = await signedIn();
    await expect(send(backend)).rejects.toThrow();
  });

  describe('that is accepted first and answered later', () => {
    const accepted = status(202);

    /** The certificate the agent polls, as far as the polling reads it. */
    const certificate = (values: Record<string, Uint8Array>) => ({
      certificate: new Uint8Array(),
      verifiedCertificate: {
        lookup_path: (path: (string | Uint8Array)[]) => {
          const last = path[path.length - 1];
          const value = values[typeof last === 'string' ? last : new TextDecoder().decode(last)];
          return value ? { status: LookupPathStatus.Found, value } : { status: LookupPathStatus.Absent };
        },
      },
    });
    const text = (value: string) => new TextEncoder().encode(value);

    it('is reported as rejected when the canister trapped', async () => {
      serve(accepted);
      const rejection = { status: text('rejected'), reject_code: new Uint8Array([5]), reject_message: text('trapped') };
      vi.spyOn(HttpAgent.prototype, 'readState').mockResolvedValue(certificate(rejection) as never);
      const backend = await signedIn();
      await expect(send(backend)).resolves.toEqual({ rejected: true });
      expect(submissions).toHaveLength(1);
    });

    it('may have run when the session expires before the answer is read', async () => {
      serve(accepted);
      const refusal = ProtocolError.fromCode(new HttpErrorCode(400, '', [], 'Invalid delegation: expired'));
      vi.spyOn(HttpAgent.prototype, 'readState').mockRejectedValue(refusal);
      const backend = await signedIn();
      const failure = await backend.clear().catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(SessionInvalid);
      expect((failure as SessionInvalid).mayHaveRun).toBe(true);
    });
  });

  it('submits nothing with an expired session', async () => {
    serve(status(500));
    const backend = await signedIn(-1000);
    await expect(send(backend)).rejects.toBeInstanceOf(SessionInvalid);
    expect(submissions).toHaveLength(0);
  });
});
