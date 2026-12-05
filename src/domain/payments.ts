// Payment attempt state machine (pure). The registration service persists
// these states with row locks; this module decides transitions.
//
// Decisions (docs/solution.md, "Payments"):
//  - The gateway's STATUS QUERY is the source of truth. A callback is only a
//    hint that triggers a status query; a callback alone never captures.
//  - Order ids are deterministic per attempt (FEE-<applicant>-<n>), and the
//    gateway captures at most once per order id.
//  - A new attempt may be started only when every earlier attempt is
//    definitively FAILED. A timed-out (pending) attempt blocks new ones until
//    the reconciler resolves it. This is what stops double charging.
//  - Defence in depth: if a second attempt is somehow captured while another
//    is already captured, the later capture is refunded automatically.

export type AttemptStatus = 'created' | 'pending' | 'captured' | 'failed';
export interface Attempt {
  orderId: string;
  status: AttemptStatus;
  txnId?: string;
}
export type GatewayStatus = { status: 'captured'; txnId: string } | { status: 'failed' } | { status: 'pending' } | { status: 'unknown' };

export type Action = { kind: 'none' } | { kind: 'captured'; first: boolean } | { kind: 'refund-duplicate'; txnId: string } | { kind: 'failed' };

export function canStartAttempt(attempts: Attempt[]) {
  return attempts.every((a) => a.status === 'failed');
}

/** Apply an authoritative status-query result to one attempt. */
export function applyStatus(attempt: Attempt, others: Attempt[], s: GatewayStatus): { next: Attempt; action: Action } {
  if (attempt.status === 'captured') return { next: attempt, action: { kind: 'none' } }; // terminal
  switch (s.status) {
    case 'captured': {
      const alreadyPaid = others.some((o) => o.status === 'captured');
      const next = { ...attempt, status: 'captured' as const, txnId: s.txnId };
      return alreadyPaid ? { next, action: { kind: 'refund-duplicate', txnId: s.txnId } } : { next, action: { kind: 'captured', first: true } };
    }
    case 'failed':
      // A failed attempt can still become captured later only if the gateway
      // lies; captured always wins and is handled above.
      return attempt.status === 'failed' ? { next: attempt, action: { kind: 'none' } } : { next: { ...attempt, status: 'failed' }, action: { kind: 'failed' } };
    default:
      return { next: attempt.status === 'created' ? { ...attempt, status: 'pending' } : attempt, action: { kind: 'none' } };
  }
}
