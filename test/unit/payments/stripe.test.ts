import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Stripe from 'stripe';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StripePayments } from '../../../src/payments/stripe.ts';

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
  payments = new StripePayments({
    ...{ secretKey: 'sk_test_x', webhookSecret, publicUrl: 'https://example.com' },
    client: {
      ...{ host: '127.0.0.1', port: (server.address() as AddressInfo).port, protocol: 'http' },
      telemetry: false,
    },
  });
});
afterEach(() => server.close());

const session = {
  ...{ id: 'cs_test_1', object: 'checkout.session', payment_status: 'paid' },
  payment_intent: 'pi_1',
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
      success_url: 'https://example.com/?paid',
    });
  });

  it.each(['checkout.session.completed', 'checkout.session.async_payment_succeeded'])(
    'reads %s',
    (type) => {
      expect(webhook(type, session)).toEqual({
        ...{ type: 'purchase', accountId: 'acc_1', credits: 5 },
        ...{ reference: 'stripe:cs_test_1', payment: 'pi_1' },
      });
    },
  );

  it('ignores unpaid sessions and other events', () => {
    const unpaid = { ...session, payment_status: 'unpaid' };
    expect(webhook('checkout.session.completed', unpaid)).toBeNull();
    expect(webhook('checkout.session.expired', session)).toBeNull();
  });

  it('reads how much has been refunded', () => {
    const { metadata } = session;
    const charge = { amount: 500, amount_refunded: 200, payment_intent: 'pi_1', metadata };
    const refund = { type: 'refund', id: 'evt_1', payment: 'pi_1', share: 0.4 };
    expect(webhook('charge.refunded', charge)).toEqual(refund);
  });

  it.each([
    ['charge.dispute.created', 'needs_response', true],
    ['charge.dispute.closed', 'lost', true],
    ['charge.dispute.closed', 'won', false],
  ])('reads %s with status %s', (type, status, held) => {
    const dispute = { type: 'dispute', id: 'evt_1', payment: 'pi_1', held, at: 7000 };
    expect(webhook(type, { status, payment_intent: { id: 'pi_1' } })).toEqual(dispute);
  });

  it('ignores warnings, and what other products on the same Stripe account do', () => {
    const warning = { status: 'warning_needs_response', payment_intent: 'pi_1' };
    expect(webhook('charge.dispute.created', warning)).toBeNull();
    const other = { ...session, metadata: {} };
    expect(webhook('checkout.session.completed', other)).toBeNull();
    const charge = { amount: 500, amount_refunded: 500, payment_intent: 'pi_2', metadata: {} };
    expect(webhook('charge.refunded', charge)).toBeNull();
  });

  it('refuses a webhook signed with another secret', () => {
    expect(() => webhook('checkout.session.completed', session, 'whsec_other')).toThrow(
      expect.objectContaining({ code: 'invalid_request' }),
    );
  });
});
