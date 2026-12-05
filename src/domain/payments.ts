// Payment attempt states. The gateway status query decides; a new attempt is only
// allowed once earlier ones have failed; a second capture is refunded.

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

export function applyStatus(attempt: Attempt, others: Attempt[], s: GatewayStatus): { next: Attempt; action: Action } {
  if (attempt.status === 'captured') return { next: attempt, action: { kind: 'none' } }; // terminal
  switch (s.status) {
    case 'captured': {
      const alreadyPaid = others.some((o) => o.status === 'captured');
      const next = { ...attempt, status: 'captured' as const, txnId: s.txnId };
      return alreadyPaid ? { next, action: { kind: 'refund-duplicate', txnId: s.txnId } } : { next, action: { kind: 'captured', first: true } };
    }
    case 'failed':
      return attempt.status === 'failed' ? { next: attempt, action: { kind: 'none' } } : { next: { ...attempt, status: 'failed' }, action: { kind: 'failed' } };
    default:
      return { next: attempt.status === 'created' ? { ...attempt, status: 'pending' } : attempt, action: { kind: 'none' } };
  }
}
