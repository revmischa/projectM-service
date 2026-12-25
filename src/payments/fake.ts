import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { html } from 'hono/html';
import { ServiceError } from '../service/errors.ts';
import { CREDIT_PACK, type PaymentEvent, type Payments, type Purchase } from './payments.ts';

/** Sells credits for nothing, for trying things out without a Stripe account. */
export class FakePayments implements Payments {
  readonly #publicUrl: string;
  readonly #secret = randomBytes(32);

  constructor(publicUrl: string) {
    this.#publicUrl = publicUrl;
  }

  async createCheckout(accountId: string): Promise<{ url: string }> {
    const payment = `fake:${randomUUID()}`;
    const { credits, usdCents: amount } = CREDIT_PACK;
    const purchase = { accountId, credits, amount, reference: payment, payment };
    const url = new URL('/fake-checkout', this.#publicUrl);
    const body = JSON.stringify(purchase);
    url.searchParams.set('body', body);
    url.searchParams.set('signature', this.#sign(body).toString('hex'));
    return { url: url.href };
  }

  readWebhook(body: string, signature: string): PaymentEvent & { type: 'purchase' } {
    const given = Buffer.from(signature, 'hex');
    const expected = this.#sign(body);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new ServiceError('invalid_request', 'The webhook signature is not valid');
    }
    return { type: 'purchase', ...JSON.parse(body) };
  }

  #sign(body: string): Buffer {
    return createHmac('sha256', this.#secret).update(body).digest();
  }

  /** The payment page. Paying sends the same request a real provider would. */
  routes(onPurchase: (purchase: Purchase) => void) {
    return new Hono()
      .get('/fake-checkout', (c) => {
        const { credits, usdCents } = CREDIT_PACK;
        return c.html(html`<!doctype html>
          <html lang="en">
            <title>Fake checkout</title>
            <h1>Fake checkout</h1>
            <p>${credits} credits for $${(usdCents / 100).toFixed(2)}. No money is involved.</p>
            <form method="post"><button>Pay</button></form>
          </html>`);
      })
      .post('/fake-checkout', (c) => {
        const { body = '', signature = '' } = c.req.query();
        const purchase = this.readWebhook(body, signature);
        onPurchase(purchase);
        return c.redirect(`/?paid=${purchase.accountId}`, 303);
      });
  }
}
