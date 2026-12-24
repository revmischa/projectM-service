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
  metadata: { accountId: 'acc_1', credits: '5' },
};

function webhook(type: string, object: object, secret = webhookSecret) {
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object } });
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
      'line_items[0][price_data][unit_amount]': '500',
      'line_items[0][price_data][currency]': 'usd',
      success_url: 'https://example.com/?paid',
    });
  });

  it.each(['checkout.session.completed', 'checkout.session.async_payment_succeeded'])(
    'reads %s',
    (type) => {
      expect(webhook(type, session)).toEqual({
        ...{ accountId: 'acc_1', credits: 5, reference: 'stripe:cs_test_1' },
      });
    },
  );

  it('ignores unpaid sessions and other events', () => {
    const unpaid = { ...session, payment_status: 'unpaid' };
    expect(webhook('checkout.session.completed', unpaid)).toBeNull();
    expect(webhook('checkout.session.expired', session)).toBeNull();
  });

  it('refuses a webhook signed with another secret', () => {
    expect(() => webhook('checkout.session.completed', session, 'whsec_other')).toThrow(
      expect.objectContaining({ code: 'invalid_request' }),
    );
  });
});
