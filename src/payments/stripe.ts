import Stripe from 'stripe';
import { z } from 'zod';
import { ServiceError } from '../service/errors.ts';
import { CREDIT_PACK, type Payments, type Purchase } from './payments.ts';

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
      success_url: `${publicUrl}/?paid`,
      cancel_url: publicUrl,
    });
    if (!session.url) throw new Error(`Checkout session ${session.id} has no URL`);
    return { url: session.url };
  }

  readWebhook(body: string, signature: string): Purchase | null {
    let event: Stripe.Event;
    try {
      event = this.#stripe.webhooks.constructEvent(body, signature, this.#options.webhookSecret);
    } catch {
      throw new ServiceError('invalid_request', 'The webhook signature is not valid');
    }
    // Slow payment methods complete the session first and pay later.
    if (
      event.type !== 'checkout.session.completed' &&
      event.type !== 'checkout.session.async_payment_succeeded'
    ) {
      return null;
    }
    const session = event.data.object;
    if (session.payment_status !== 'paid') return null;
    return { ...metadataSchema.parse(session.metadata), reference: `stripe:${session.id}` };
  }
}
