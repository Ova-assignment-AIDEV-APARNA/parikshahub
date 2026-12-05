// All configuration comes from the environment so that every component can be
// started, scaled and pointed at different infrastructure without code changes.

const env = (k: string, d: string) => process.env[k] ?? d;
const num = (k: string, d: number) => Number(process.env[k] ?? d);

export const config = {
  databaseUrl: env('DATABASE_URL', 'postgres://postgres@localhost:5432/pariksha'),
  redisUrl: env('REDIS_URL', 'redis://localhost:6379'),
  amqpUrl: env('AMQP_URL', 'amqp://guest:guest@localhost:5672'),
  s3: {
    endpoint: env('S3_ENDPOINT', 'http://localhost:9000'),
    region: env('S3_REGION', 'us-east-1'),
    accessKeyId: env('S3_ACCESS_KEY', 'minioadmin'),
    secretAccessKey: env('S3_SECRET_KEY', 'minioadmin'),
    bucket: env('S3_BUCKET', 'parikshahub'),
  },
  authSecret: env('AUTH_SECRET', 'dev-only-secret-change-me'),
  gatewayCallbackSecret: env('GATEWAY_CALLBACK_SECRET', 'gw-dev-secret'),
  allowReset: env('ALLOW_RESET', 'true') === 'true',
  publicBaseUrl: env('PUBLIC_BASE_URL', 'http://localhost:8080'),
  urls: {
    registration: env('REGISTRATION_URL', 'http://localhost:3001'),
    allocation: env('ALLOCATION_URL', 'http://localhost:3002'),
    scanning: env('SCANNING_URL', 'http://localhost:3003'),
    scoring: env('SCORING_URL', 'http://localhost:3004'),
    results: env('RESULTS_URL', 'http://localhost:3005'),
    notification: env('NOTIFICATION_URL', 'http://localhost:3006'),
    simulators: env('SIMULATORS_URL', 'http://localhost:4000'),
  },
  ports: {
    registration: num('REGISTRATION_PORT', 3001),
    allocation: num('ALLOCATION_PORT', 3002),
    scanning: num('SCANNING_PORT', 3003),
    scoring: num('SCORING_PORT', 3004),
    results: num('RESULTS_PORT', 3005),
    notification: num('NOTIFICATION_PORT', 3006),
    simulators: num('SIMULATORS_PORT', 4000),
    gateway: num('GATEWAY_PORT', 8080),
  },
  // Exam constants (versioned data such as keys/normalisation live in the DB).
  exam: {
    questions: 150,
    shifts: ['S1', 'S2', 'S3'] as const,
    feePaise: 50000,
    objectionFeePaise: 10000,
  },
  smsRatePerSec: num('SMS_RATE_PER_SEC', 100), // the vendor's limit (the simulator enforces it)
  // What we send: 10% headroom, because our second boundaries and the vendor's
  // never line up exactly (latency moves a send into the next second).
  smsSendRatePerSec: num('SMS_SEND_RATE_PER_SEC', 90),
  waRatePerSec: num('WA_RATE_PER_SEC', 300),
  smsReceiptTimeoutMs: num('SMS_RECEIPT_TIMEOUT_MS', 120_000),
  pendingPaymentRecheckMs: num('PENDING_PAYMENT_RECHECK_MS', 30_000),
  relayBatch: num('OUTBOX_RELAY_BATCH', 500),
  prefetch: num('PREFETCH', 20),
};

export type Shift = (typeof config.exam.shifts)[number];
