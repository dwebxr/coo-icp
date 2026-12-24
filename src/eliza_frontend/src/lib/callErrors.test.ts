import { describe, expect, it } from 'vitest';
import {
  AgentError,
  CertifiedRejectErrorCode,
  HttpErrorCode,
  ProtocolError,
  RejectError,
  RequestStatusDoneNoReplyErrorCode,
  TransportError,
  HttpFetchErrorCode,
  TrustError,
  UncertifiedRejectUpdateErrorCode,
  UnknownError,
  CertificateVerificationErrorCode,
} from '@icp-sdk/core/agent';
import { IDL } from '@icp-sdk/core/candid';
import { isAuthError, isCanisterReject } from './callErrors';

// The library's own error classes; backend.test.ts has the real agent produce the ones a stubbed network can cause.

const id = new Uint8Array(32) as ConstructorParameters<typeof CertifiedRejectErrorCode>[0];
const http = (status: number, body: string, headers: [string, string][] = []) =>
  ProtocolError.fromCode(new HttpErrorCode(status, 'Bad Request', headers, body));

describe('isAuthError', () => {
  it('detects rejected user signatures and delegations', () => {
    expect(isAuthError(http(400, 'Invalid signature: Invalid basic signature: EcdsaP256 signature could not be verified'))).toBe(true);
    expect(isAuthError(http(403, 'Invalid delegation: Invalid delegation expiry: Specified sender delegation has expired'))).toBe(true);
  });

  it('looks at the answer itself, not at its headers or at who else says so', () => {
    expect(isAuthError(http(400, 'Invalid delegation: expired', [['ic-certificate', 'x']]))).toBe(true);
    expect(isAuthError(http(400, 'Forbidden', [['x-note', 'invalid delegation']]))).toBe(false);
    expect(isAuthError(http(502, 'invalid delegation'))).toBe(false);
    expect(isAuthError(new Error('Invalid delegation: expired'))).toBe(false);
  });

  it("ignores failures to verify the replica's response", () => {
    expect(isAuthError(TrustError.fromCode(new CertificateVerificationErrorCode('Invalid signature: from replica')))).toBe(false);
  });

  it('ignores ordinary failures', () => {
    expect(isAuthError(TransportError.fromCode(new HttpFetchErrorCode(new TypeError('Failed to fetch'))))).toBe(false);
    expect(isAuthError(http(403, 'Forbidden'))).toBe(false);
    expect(isAuthError('IC LLM canister is temporarily unavailable.')).toBe(false);
  });
});

describe('isCanisterReject', () => {
  it('detects both shapes the agent uses for a rejected update call', () => {
    for (const code of [
      new CertifiedRejectErrorCode(id, 5, 'Canister trapped', 'IC0503'),
      new UncertifiedRejectUpdateErrorCode(id, 4, 'refused', 'IC0406'),
    ]) {
      const err: AgentError = RejectError.fromCode(code);
      expect(isCanisterReject(err), code.name).toBe(true);
    }
  });

  it('does not treat transport failures or a done call as rejects', () => {
    expect(isCanisterReject(TransportError.fromCode(new HttpFetchErrorCode(new TypeError('Failed to fetch'))))).toBe(false);
    expect(isCanisterReject(http(500, 'Call was rejected:'))).toBe(false);
    expect(isCanisterReject(UnknownError.fromCode(new RequestStatusDoneNoReplyErrorCode(id)))).toBe(false);
    expect(isCanisterReject(new Error('Call was rejected:'))).toBe(false);
  });
});

describe('clear_conversation result', () => {
  it('is ignored by clients built when it returned nothing', () => {
    // The canister now returns the new revision; candid lets an older client expecting no result skip it.
    const reply = IDL.encode([IDL.Nat64], [BigInt(3)]);
    expect(IDL.decode([], reply)).toEqual([]);
  });
});
