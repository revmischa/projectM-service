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
  /** Hears of each payment page, so that it can be closed later. */
  onCheckout?: (accountId: string, checkout: string) => Promise<void>;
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
      // Stripe copies these to the payment, so its dashboard shows whose it is.
      payment_intent_data: { metadata: { accountId, credits } },
      success_url: `${publicUrl}/?paid=${accountId}`,
      cancel_url: publicUrl,
    });
    if (!session.url) throw new Error(`Checkout session ${session.id} has no URL`);
    await this.#options.onCheckout?.(accountId, session.id);
    return { url: session.url };
  }

  /** Closes a payment page. Throws if it was paid or has expired. */
  async expireCheckout(checkout: string): Promise<void> {
    await this.#stripe.checkout.sessions.expire(checkout);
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
        const amount = session.amount_total;
        if (session.payment_status !== 'paid' || !metadata.success) return null;
        if (!payment || !amount) return null;
        const reference = `stripe:${session.id}`;
        return { type: 'purchase', ...metadata.data, amount, reference, payment };
      }
      // Refunds and disputes don't say what was sold. The service knows which payments are ours.
      case 'refund.created':
      case 'refund.updated':
      case 'refund.failed': {
        const { id: refund, amount, status, payment_intent } = event.data.object;
        const payment = idOf(payment_intent);
        if (!payment) return null;
        const failed = status === 'failed' || status === 'canceled';
        return { type: 'refund', id: event.id, refund, payment, amount, failed };
      }
      case 'charge.dispute.created':
      case 'charge.dispute.closed': {
        // These are also sent for a question from the bank, or a dispute that was averted. No money
        // has moved then. If the question becomes a dispute, `funds_withdrawn` says so.
        const { status } = event.data.object;
        if (status.startsWith('warning_') || status === 'prevented') return null;
        return readDispute(event.id, event.created, event.data.object, status !== 'won');
      }
      case 'charge.dispute.funds_withdrawn':
        return readDispute(event.id, event.created, event.data.object, true);
      case 'charge.dispute.funds_reinstated': {
        // Also sent for a lost dispute, when only what had been refunded before comes back.
        const { status } = event.data.object;
        return readDispute(event.id, event.created, event.data.object, status !== 'won');
      }
      default:
        return null;
    }
  }
}

function readDispute(
  id: string,
  created: number,
  { id: dispute, payment_intent }: Stripe.Dispute,
  held: boolean,
): PaymentEvent | null {
  const payment = idOf(payment_intent);
  return payment ? { type: 'dispute', id, dispute, payment, held, at: created * 1000 } : null;
}

const idOf = (value: string | { id: string } | null) =>
  typeof value === 'string' ? value : value?.id;
