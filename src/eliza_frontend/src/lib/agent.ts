import { AgentError, HttpAgent, type HttpAgentOptions } from '@icp-sdk/core/agent';
import { Principal } from '@icp-sdk/core/principal';

/** The call was accepted, and asking for its answer failed (`cause`): it may have run. */
export class AnswerLost extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

type KeyStore = NonNullable<HttpAgentOptions['subnetNodeKeyExpirableStore']>;

/**
 * The nodes' public keys, for checking query signatures, kept in memory: the SDK's default is IndexedDB, and where
 * that is blocked every query would fail.
 */
function nodeKeysInMemory(): KeyStore {
  const expirationTime = 5 * 60 * 1000; // the default store's
  const keys = new Map<string, { value: Parameters<KeyStore['set']>[1]; at: number }>();
  return {
    expirationTime,
    async get(key) {
      const entry = keys.get(key);
      return entry && Date.now() - entry.at < expirationTime ? entry.value : undefined;
    },
    async set(key, value) {
      keys.set(key, { value, at: Date.now() });
    },
    async delete(key) {
      keys.delete(key);
    },
  };
}

/** The SDK's agent, with what the app needs different. */
export class CooAgent extends HttpAgent {
  constructor(options: HttpAgentOptions = {}) {
    super({ subnetNodeKeyExpirableStore: nodeKeysInMemory(), ...options });
  }

  async update(...args: Parameters<HttpAgent['update']>): ReturnType<HttpAgent['update']> {
    const [canisterId, { methodName }] = args;
    // Set once the call was submitted and accepted for processing.
    let polling = false;
    const fields = { ...args[1], onPollingStarted: () => ((polling = true), args[1].onPollingStarted?.()) };
    try {
      return await super.update(args[0], fields, args[2]);
    } catch (err) {
      if (err instanceof AgentError && 'rejectCode' in err.code) {
        // @icp-sdk/core 6.1.5 and before: a rejection found by polling has no call context, and the actor then fails
        // with a TypeError while describing it, which hides that the canister refused the call.
        const target = Principal.from(canisterId);
        err.code.callContext ??= { canisterId: target, methodName, effectiveTarget: { canisterId: target } };
        throw err;
      }
      throw polling ? new AnswerLost(err) : err;
    }
  }
}
