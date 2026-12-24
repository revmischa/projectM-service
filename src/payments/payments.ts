/** Suggested price, not decided yet: see docs/PLAN.md. */
export const CREDIT_PACK = { credits: 5, usdCents: 500 } as const;

export interface Purchase {
  accountId: string;
  credits: number;
  /** What was paid, in cents. */
  amount: number;
  /** Unique per purchase, so hearing about it twice adds the credits once. */
  reference: string;
  /** What a later refund or dispute refers to. */
  payment: string;
}

/** What a payment provider can tell us. `id` is unique per message, so a repeated one is ignored. */
export type PaymentEvent =
  | ({ type: 'purchase' } & Purchase)
  /**
   * One of possibly several refunds, in cents. It can fail days later, and then the money is ours
   * again. A failed one stays failed.
   */
  | {
      type: 'refund';
      id: string;
      refund: string;
      payment: string;
      amount: number;
      failed: boolean;
    }
  /** The buyer's bank took the money, or gave it back if `held` is false. */
  | {
      type: 'dispute';
      id: string;
      dispute: string;
      payment: string;
      held: boolean;
      at: number;
    };

export interface Payments {
  /** Returns the page where a person pays. */
  createCheckout(accountId: string): Promise<{ url: string }>;
  /**
   * Reads what the payment provider sent. Null if it doesn't change anyone's
   * credits. Throws a ServiceError if it doesn't really come from the provider.
   */
  readWebhook(body: string, signature: string): PaymentEvent | null;
}
