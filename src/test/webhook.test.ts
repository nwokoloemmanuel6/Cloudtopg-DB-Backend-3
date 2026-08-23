import crypto from 'crypto';
import express from 'express';
import request, { Test } from 'supertest';
import { config } from '../config';
import { createApp } from '../app';
// Most tests mount a minimal app with an injected controller. Focused integration
// checks use createApp to cover the global parser and rate-limiter ordering.

// Patch the secret key for the test process so signature verification is
// deterministic regardless of any real env value. The controller reads
// `config.paystack.secretKey` at call time from the same singleton.
const TEST_SECRET = 'test_paystack_secret_key_for_webhook_tests_only';
(config as any).paystack.secretKey = TEST_SECRET;

import { WebhookController } from '../modules/subscription/controllers/WebhookController';

const sign = (payload: Buffer): string =>
  crypto.createHmac('sha512', TEST_SECRET).update(payload).digest('hex');

function makeChargeSuccessEvent(reference: string, paymentType: 'subscription' | 'application_fee', amountKobo: number, currency = 'NGN') {
  return {
    event: 'charge.success',
    data: {
      reference,
      amount: amountKobo,
      currency,
      status: 'success',
      paid_at: new Date().toISOString(),
      gateway_response: 'Successful',
      channel: 'card',
      customer: { email: 'tester@example.com', first_name: 'T', last_name: 'E' },
      metadata: { paymentType },
    },
  };
}

const WEBHOOK = '/api/v1/subscriptions/webhook/paystack';

/**
 * Send the EXACT raw bytes to the webhook with a custom superagent serializer
 * so the json content-type does not re-encode the Buffer (which would change
 * the bytes the server hashes against the signature).
 */
function postRaw(app: express.Application, payload: Buffer, signature?: string): Test {
  const req = request(app)
    .post(WEBHOOK)
    .type('application/json')
    // Bypass superagent's JSON.stringify serializer — send the Buffer verbatim.
    .serialize((data: any) => data as unknown as string);
  if (signature) req.set('x-paystack-signature', signature);
  return req.send(payload);
}

describe('Paystack webhook endpoint', () => {
  function buildApp(controller: WebhookController): express.Application {
    const app = express();
    app.use(WEBHOOK, express.raw({ type: 'application/json', limit: '1mb' }));
    app.use((req: express.Request, _res: express.Response, next: express.NextFunction) => {
      if (req.path === WEBHOOK) return next();
      express.json({ limit: '10mb' })(req, _res, next);
    });
    app.post(WEBHOOK, controller.handlePaystackWebhook);
    return app;
  }

  function buildControllerMocks() {
    const subscriptionService = { verifyPayment: jest.fn() };
    const applicationFeeService = { verifyPayment: jest.fn() };
    const controller = new WebhookController({
      subscriptionService: subscriptionService as any,
      applicationFeeService: applicationFeeService as any,
    });
    return { subscriptionService, applicationFeeService, controller };
  }

  it('returns 400 when the signature header is missing', async () => {
    const { controller } = buildControllerMocks();
    const app = buildApp(controller);
    const payload = Buffer.from(JSON.stringify(makeChargeSuccessEvent('SUB-1', 'subscription', 500000)));

    const res = await postRaw(app, payload);

    expect(res.status).toBe(400);
  });

  it('returns 400 when the signature is invalid', async () => {
    const { controller } = buildControllerMocks();
    const app = buildApp(controller);
    const payload = Buffer.from(JSON.stringify(makeChargeSuccessEvent('SUB-1', 'subscription', 500000)));

    const res = await postRaw(app, payload, 'deadbeef');

    expect(res.status).toBe(400);
  });

  it('returns 400 when the signature is not a valid hex SHA-512 length', async () => {
    const { controller } = buildControllerMocks();
    const app = buildApp(controller);
    const payload = Buffer.from(JSON.stringify(makeChargeSuccessEvent('SUB-1', 'subscription', 500000)));

    // 64 hex chars (256-bit) — wrong length for SHA-512.
    const badSig = crypto.createHash('sha256').update(payload).digest('hex');

    const res = await postRaw(app, payload, badSig);

    expect(res.status).toBe(400);
  });

  it('accepts a valid signature over the exact raw bytes and routes to the subscription service', async () => {
    const { subscriptionService, applicationFeeService, controller } = buildControllerMocks();
    subscriptionService.verifyPayment.mockResolvedValue({});
    const app = buildApp(controller);

    const payload = Buffer.from(JSON.stringify(makeChargeSuccessEvent('SUB-abc', 'subscription', 500000)));
    const signature = sign(payload);

    const res = await postRaw(app, payload, signature);

    expect(res.status).toBe(200);
    expect(subscriptionService.verifyPayment).toHaveBeenCalledWith('SUB-abc');
    expect(applicationFeeService.verifyPayment).not.toHaveBeenCalled();
  });

  it('routes application-fee payments (APP- prefix) to the application fee service', async () => {
    const { subscriptionService, applicationFeeService, controller } = buildControllerMocks();
    applicationFeeService.verifyPayment.mockResolvedValue({});
    const app = buildApp(controller);

    const payload = Buffer.from(JSON.stringify(makeChargeSuccessEvent('APP-xyz', 'application_fee', 2000000)));
    const signature = sign(payload);

    const res = await postRaw(app, payload, signature);

    expect(res.status).toBe(200);
    expect(applicationFeeService.verifyPayment).toHaveBeenCalledWith('APP-xyz');
    expect(subscriptionService.verifyPayment).not.toHaveBeenCalled();
  });

  it('returns 200 for a verified delivery and invokes the service once per delivery', async () => {
    const { subscriptionService, controller } = buildControllerMocks();
    subscriptionService.verifyPayment.mockResolvedValue({});
    const app = buildApp(controller);

    const payload = Buffer.from(JSON.stringify(makeChargeSuccessEvent('SUB-dup', 'subscription', 500000)));
    const signature = sign(payload);

    const res = await postRaw(app, payload, signature);

    expect(res.status).toBe(200);
    expect(subscriptionService.verifyPayment).toHaveBeenCalledTimes(1);
  });

  it('returns 500 when the verified event fails to process (transient failure -> non-2xx)', async () => {
    const { subscriptionService, controller } = buildControllerMocks();
    subscriptionService.verifyPayment.mockRejectedValue(new Error('DB down'));
    const app = buildApp(controller);

    const payload = Buffer.from(JSON.stringify(makeChargeSuccessEvent('SUB-fail', 'subscription', 500000)));
    const signature = sign(payload);

    const res = await postRaw(app, payload, signature);

    expect(res.status).toBe(500);
  });

  it('returns 200 for an intentionally ignored verified event (charge.failed)', async () => {
    const { subscriptionService, applicationFeeService, controller } = buildControllerMocks();
    const app = buildApp(controller);

    const event = {
      event: 'charge.failed',
      data: { reference: 'SUB-failed', amount: 500000, currency: 'NGN', status: 'failed', gateway_response: 'Declined' },
    };
    const payload = Buffer.from(JSON.stringify(event));
    const signature = sign(payload);

    const res = await postRaw(app, payload, signature);

    expect(res.status).toBe(200);
    expect(subscriptionService.verifyPayment).not.toHaveBeenCalled();
    expect(applicationFeeService.verifyPayment).not.toHaveBeenCalled();
  });

  it('does not log PII (email) or metadata from verified events', async () => {
    const { subscriptionService, controller } = buildControllerMocks();
    subscriptionService.verifyPayment.mockResolvedValue({});
    const app = buildApp(controller);

    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const event = makeChargeSuccessEvent('SUB-pii', 'subscription', 500000);
    event.data.customer.email = 'secret@example.com';
    (event.data.metadata as any).secret = 'leak-me';
    const payload = Buffer.from(JSON.stringify(event));
    const signature = sign(payload);

    await postRaw(app, payload, signature);

    const allCalls = [...consoleSpy.mock.calls.flat(), ...errorSpy.mock.calls.flat()].map(String);
    const joined = allCalls.join(' ');
    expect(joined).not.toContain('secret@example.com');
    expect(joined).not.toContain('leak-me');

    consoleSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('verifies the signature over the exact bytes sent (a single byte change invalidates it)', async () => {
    const { subscriptionService, controller } = buildControllerMocks();
    subscriptionService.verifyPayment.mockResolvedValue({});
    const app = buildApp(controller);

    const payload = Buffer.from(JSON.stringify(makeChargeSuccessEvent('SUB-exact', 'subscription', 500000)));
    const signature = sign(payload);

    // Tamper with one byte (change the reference) after signing.
    const tampered = Buffer.from(payload.toString('utf8').replace('SUB-exact', 'SUB-exay'));

    const res = await postRaw(app, tampered, signature);

    expect(res.status).toBe(400);
    expect(subscriptionService.verifyPayment).not.toHaveBeenCalled();
  });

  it('exempts Paystack retries from the global API rate limiter', async () => {
    const previousMax = config.rateLimit.maxRequests;
    (config.rateLimit as any).maxRequests = 1;

    try {
      const app = createApp();
      const payload = Buffer.from(JSON.stringify(makeChargeSuccessEvent('SUB-retry', 'subscription', 500000)));
      const invalidSignature = '0'.repeat(128);

      const first = await postRaw(app, payload, invalidSignature);
      const second = await postRaw(app, payload, invalidSignature);

      expect(first.status).toBe(400);
      expect(second.status).toBe(400);
    } finally {
      (config.rateLimit as any).maxRequests = previousMax;
    }
  });

  it('does not expose the retired public webhook test endpoint', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/api/v1/subscriptions/webhook/test')
      .send({ customer: { email: 'private@example.com' } });

    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('private@example.com');
  });
});