import { Request, Response } from 'express';
import crypto from 'crypto';
import { SubscriptionService } from '../services/SubscriptionService';
import { ApplicationFeeService } from '../../applicationFee/services/ApplicationFeeService';
import { config } from '../../../config';

export interface WebhookControllerDeps {
  subscriptionService?: SubscriptionService;
  applicationFeeService?: ApplicationFeeService;
}

/**
 * Paystack webhook signature is a lowercase hex SHA-512 (128 chars / 64 bytes).
 */
const HEX_SHA512_LENGTH = 128;
const HEX_RE = /^[a-f0-9]+$/i;

export class WebhookController {
  private subscriptionService: SubscriptionService;
  private applicationFeeService: ApplicationFeeService;

  constructor(deps?: WebhookControllerDeps) {
    this.subscriptionService = deps?.subscriptionService ?? new SubscriptionService();
    this.applicationFeeService = deps?.applicationFeeService ?? new ApplicationFeeService();
  }

  /**
   * Verify the Paystack webhook signature over the exact raw request bytes.
   * Returns true only when the signature is well-formed and matches the HMAC.
   */
  private verifySignature(rawBody: Buffer, signatureHeader: unknown): boolean {
    if (typeof signatureHeader !== 'string' || signatureHeader.length === 0) {
      return false;
    }
    // Strict validation: must be a lowercase hex SHA-512 of the correct length.
    if (signatureHeader.length !== HEX_SHA512_LENGTH || !HEX_RE.test(signatureHeader)) {
      return false;
    }

    const digest = crypto
      .createHmac('sha512', config.paystack.secretKey)
      .update(rawBody)
      .digest('hex');

    const digestBuffer = Buffer.from(digest, 'hex');
    const signatureBuffer = Buffer.from(signatureHeader, 'hex');

    // Lengths must match before timingSafeEqual (it throws otherwise).
    if (digestBuffer.length !== signatureBuffer.length) {
      return false;
    }
    return crypto.timingSafeEqual(digestBuffer, signatureBuffer);
  }

  /**
   * Handle Paystack webhook events.
   *
   * Contract:
   *  - 400 when the raw body is missing or the signature is missing/invalid.
   *  - 500/503 when a verified event fails to process (so Paystack retries).
   *  - 200 only for successfully processed, already processed, or intentionally
   *    ignored verified events.
   *
   * No PII or metadata is logged — only event type and reference.
   */
  public handlePaystackWebhook = async (req: Request, res: Response): Promise<void> => {
    // 1. Require the exact raw bytes captured by express.raw.
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).send('Raw body required');
      return;
    }
    const rawBody = req.body;

    // 2. Verify the signature BEFORE parsing (avoids processing untrusted JSON).
    const signature = req.headers['x-paystack-signature'];
    if (!this.verifySignature(rawBody, signature)) {
      res.status(400).send('Invalid signature');
      return;
    }

    // 3. Signature verified — safe to parse.
    let event: any;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      res.status(400).send('Invalid JSON payload');
      return;
    }

    const eventType: string = event?.event;
    const reference: string | undefined = event?.data?.reference;

    // 4. Dispatch. Processing errors propagate to a non-2xx response so Paystack
    //    retries. charge.success specifically must not swallow errors.
    try {
      switch (eventType) {
        case 'charge.success':
          await this.handleChargeSuccess(event);
          break;

        case 'charge.failed':
          // Intentionally ignored — failed charges are tracked via Paystack
          // verify calls from the redirect flow. Acknowledge so Paystack stops
          // retrying.
          console.log('Paystack webhook: charge.failed acknowledged', { reference });
          break;

        case 'transfer.success':
        case 'transfer.failed':
          // Not applicable to the current payment model — acknowledge to stop
          // retries. Safe to ignore.
          console.log('Paystack webhook: transfer event ignored', { eventType, reference });
          break;

        default:
          // Unknown verified event — acknowledge so Paystack does not retry.
          console.log('Paystack webhook: unhandled event acknowledged', { eventType, reference });
      }

      res.status(200).send('Webhook received');
    } catch (error) {
      // Transient/processing failure — signal Paystack to retry.
      console.error('Paystack webhook processing error', {
        eventType,
        reference,
        message: error instanceof Error ? error.message : 'Unknown error',
      });
      res.status(500).send('Webhook processing failed');
    }
  };

  /**
   * Handle a verified charge.success event.
   *
   * Routes to the application-fee or subscription payment service based on the
   * payment metadata. Both services are idempotent, so duplicate deliveries are
   * safe. Errors propagate to the caller (and thus to Paystack as a non-2xx) —
   * they are NOT swallowed.
   */
  private async handleChargeSuccess(event: any): Promise<void> {
    const { reference, metadata } = event?.data ?? {};
    if (!reference) {
      throw new Error('charge.success missing reference');
    }

    const paymentType = metadata?.paymentType || 'subscription';

    if (paymentType === 'application_fee' || (typeof reference === 'string' && reference.startsWith('APP-'))) {
      await this.applicationFeeService.verifyPayment(reference);
      console.log('Paystack webhook: application fee processed', { reference });
    } else {
      await this.subscriptionService.verifyPayment(reference);
      console.log('Paystack webhook: subscription payment processed', { reference });
    }
  }
}