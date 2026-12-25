import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Stripe from 'stripe';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type StripeOptions, StripePayments } from '../../../src/payments/stripe.ts';

const webhookSecret = 'whsec_test';
let server: Server;
let payments: StripePayments;
let received: { path: string | undefined; form: URLSearchParams };

beforeEach(async () => {
  // Answers like Stripe does, so that nothing leaves this machine.
  server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    received = { path: request.url, form: new URLSearchParams(body) };
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/1' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  payments = new StripePayments(options());
});
afterEach(() => server.close());

const options = (): StripeOptions => ({
  ...{ secretKey: 'sk_test_x', webhookSecret, publicUrl: 'https://example.com' },
  client: {
    ...{ host: '127.0.0.1', port: (server.address() as AddressInfo).port, protocol: 'http' },
    telemetry: false,
  },
});

const session = {
  ...{ id: 'cs_test_1', object: 'checkout.session', payment_status: 'paid' },
  ...{ payment_intent: 'pi_1', amount_total: 500 },
  metadata: { accountId: 'acc_1', credits: '5' },
};

function webhook(type: string, object: object, secret = webhookSecret) {
  const payload = JSON.stringify({
    id: 'evt_1',
    object: 'event',
    created: 7,
    type,
    data: { object },
  });
  const header = new Stripe('sk_test_x').webhooks.generateTestHeaderString({ payload, secret });
  return payments.readWebhook(payload, header);
}

describe('StripePayments', () => {
  it('creates a checkout page for the account', async () => {
    const { url } = await payments.createCheckout('acc_1');
    expect(url).toBe('https://checkout.stripe.com/c/1');
    expect(received.path).toBe('/v1/checkout/sessions');
    expect(Object.fromEntries(received.form)).toMatchObject({
      mode: 'payment',
      'metadata[accountId]': 'acc_1',
      'metadata[credits]': '5',
      'payment_intent_data[metadata][accountId]': 'acc_1',
      'line_items[0][price_data][unit_amount]': '500',
      'line_items[0][price_data][currency]': 'usd',
      success_url: 'https://example.com/?paid=acc_1',
    });
  });

  it.each(['checkout.session.completed', 'checkout.session.async_payment_succeeded'])(
    'reads %s',
    (type) => {
      expect(webhook(type, session)).toEqual({
        ...{ type: 'purchase', accountId: 'acc_1', credits: 5, amount: 500 },
        ...{ reference: 'stripe:cs_test_1', payment: 'pi_1' },
      });
    },
  );

  it('ignores unpaid sessions and other events', () => {
    const unpaid = { ...session, payment_status: 'unpaid' };
    expect(webhook('checkout.session.completed', unpaid)).toBeNull();
    expect(webhook('checkout.session.expired', session)).toBeNull();
  });

  it('tells who made a page, and can close it', async () => {
    const made: string[][] = [];
    payments = new StripePayments({
      ...options(),
      onCheckout: async (...of) => void made.push(of),
    });
    await payments.createCheckout('acc_1');
    expect(made).toEqual([['acc_1', 'cs_test_1']]);
    await payments.expireCheckout('cs_test_1');
    expect(received.path).toBe('/v1/checkout/sessions/cs_test_1/expire');
  });

  it.each([
    ['refund.created', 'pending', false],
    ['refund.updated', 'succeeded', false],
    ['refund.updated', 'canceled', true],
    ['refund.failed', 'failed', true],
  ])('reads %s with status %s', (type, status, failed) => {
    const refund = { id: 're_1', amount: 200, payment_intent: 'pi_1', status };
    expect(webhook(type, refund)).toEqual({
      ...{ type: 'refund', id: 'evt_1', refund: 're_1', payment: 'pi_1', amount: 200, failed },
    });
  });

  it.each([
    ['charge.dispute.created', 'needs_response', true],
    // An inquiry that became a dispute.
    ['charge.dispute.funds_withdrawn', 'needs_response', true],
    ['charge.dispute.closed', 'lost', true],
    ['charge.dispute.closed', 'won', false],
    ['charge.dispute.funds_reinstated', 'won', false],
    // Only what had been refunded before came back.
    ['charge.dispute.funds_reinstated', 'lost', true],
  ])('reads %s with status %s', (type, status, held) => {
    const dispute = { id: 'dp_1', status, payment_intent: { id: 'pi_1' } };
    expect(webhook(type, dispute)).toEqual({
      ...{ type: 'dispute', id: 'evt_1', dispute: 'dp_1', payment: 'pi_1', held, at: 7000 },
    });
  });

  it.each([
    ['charge.dispute.created', 'warning_needs_response'],
    ['charge.dispute.closed', 'warning_closed'],
    ['charge.dispute.created', 'prevented'],
  ])('ignores %s with status %s, since no money moved', (type, status) => {
    expect(webhook(type, { id: 'dp_1', status, payment_intent: 'pi_1' })).toBeNull();
  });

  it('ignores other products, and payments that did not go through Checkout', () => {
    const other = { ...session, metadata: {} };
    expect(webhook('checkout.session.completed', other)).toBeNull();
    const old = { id: 'x', amount: 5, status: 'won', payment_intent: null };
    expect(webhook('refund.created', old)).toBeNull();
    expect(webhook('charge.dispute.closed', old)).toBeNull();
  });

  it('refuses a webhook signed with another secret', () => {
    expect(() => webhook('checkout.session.completed', session, 'whsec_other')).toThrow(
      expect.objectContaining({ code: 'invalid_request' }),
    );
  });
});
