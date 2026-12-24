import Stripe from 'stripe';
import { z } from 'zod';
import { ServiceError } from '../service/errors.ts';
import { CREDIT_PACK, type PaymentEvent, type Payments } from './payments.ts';

const metadataSchema = z.object({
  accountId: z.string().min(1),
  credits: z.coerce.number().int().positive(),
});

export interface StripeOptions {
  secretKey: string;
  webhookSecret: string;
  publicUrl: string;
  /** For tests. */
  client?: Stripe.StripeConfig;
}

export class StripePayments implements Payments {
  readonly #stripe: Stripe;
  readonly #options: StripeOptions;

  constructor(options: StripeOptions) {
    this.#options = options;
    this.#stripe = new Stripe(options.secretKey, options.client);
  }

  async createCheckout(accountId: string): Promise<{ url: string }> {
    const { credits, usdCents } = CREDIT_PACK;
    const { publicUrl } = this.#options;
    const session = await this.#stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: usdCents,
            product_data: { name: `${credits} video credits` },
          },
        },
      ],
      metadata: { accountId, credits },
      // Stripe copies these to the charge, so that a refund can be recognized as ours.
      payment_intent_data: { metadata: { accountId, credits } },
      success_url: `${publicUrl}/?paid`,
      cancel_url: publicUrl,
    });
    if (!session.url) throw new Error(`Checkout session ${session.id} has no URL`);
    return { url: session.url };
  }

  readWebhook(body: string, signature: string): PaymentEvent | null {
    let event: Stripe.Event;
    try {
      event = this.#stripe.webhooks.constructEvent(body, signature, this.#options.webhookSecret);
    } catch {
      throw new ServiceError('invalid_request', 'The webhook signature is not valid');
    }
    // The Stripe account may sell other things too. Those are none of our business.
    switch (event.type) {
      // Slow payment methods complete the session first and pay later.
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object;
        const metadata = metadataSchema.safeParse(session.metadata);
        const payment = idOf(session.payment_intent);
        if (session.payment_status !== 'paid' || !metadata.success || !payment) return null;
        return { type: 'purchase', ...metadata.data, reference: `stripe:${session.id}`, payment };
      }
      case 'charge.refunded': {
        const { amount, amount_refunded, metadata, payment_intent } = event.data.object;
        const payment = idOf(payment_intent);
        if (!metadataSchema.safeParse(metadata).success || !payment) return null;
        return { type: 'refund', id: event.id, payment, share: amount_refunded / amount };
      }
      case 'charge.dispute.created':
      case 'charge.dispute.closed': {
        const { status, payment_intent } = event.data.object;
        const payment = idOf(payment_intent);
        // A warning is only a question from the bank. No money has moved.
        if (!payment || status.startsWith('warning_')) return null;
        const at = event.created * 1000;
        return { type: 'dispute', id: event.id, payment, held: status !== 'won', at };
      }
      default:
        return null;
    }
  }
}

const idOf = (value: string | { id: string } | null) =>
  typeof value === 'string' ? value : value?.id;
