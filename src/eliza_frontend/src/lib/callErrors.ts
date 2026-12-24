import {
  AgentError,
  CertifiedRejectErrorCode,
  HttpErrorCode,
  UncertifiedRejectUpdateErrorCode,
} from '@icp-sdk/core/agent';

// The replica rejects a request whose user signature or delegation it does not accept with an HTTP 4xx body
// such as "Invalid signature: Invalid basic signature: …" or "Invalid delegation: Invalid delegation expiry: …".
// Only that body is looked at: the error's message also holds the response headers. Failures to verify the replica's
// own response are other error codes, and not session problems; signing in again would not fix them.
const AUTH_REJECTION = /invalid (basic )?signature:|invalid delegation|delegation.{0,40}expir/i;

export function isAuthError(err: unknown): boolean {
  if (!(err instanceof AgentError) || !(err.code instanceof HttpErrorCode)) return false;
  const { status, bodyText } = err.code;
  return status >= 400 && status < 500 && AUTH_REJECTION.test(bodyText ?? '');
}

/**
 * The canister refused or failed an update call (it trapped, or was stopped or out of cycles), as opposed to a
 * network failure, so the rejected request saved nothing. (Only meaningful for an agent that does not re-submit
 * calls on its own; see backend.ts.) A reject is certified by the subnet, except where the node that took the call
 * refused it before consensus (canister_inspect_message): that is one node's word. "Marked as done, but the reply is
 * gone" is another error code and not a reject: the call did run.
 */
export function isCanisterReject(err: unknown): boolean {
  if (!(err instanceof AgentError)) return false;
  const { code } = err;
  if (code instanceof CertifiedRejectErrorCode) return true;
  // The agent takes any answer with a `reject_code` field for a refusal; only one with a real code is.
  return (
    code instanceof UncertifiedRejectUpdateErrorCode &&
    Number.isInteger(code.rejectCode) &&
    code.rejectCode >= 1 &&
    code.rejectCode <= 6
  );
}
