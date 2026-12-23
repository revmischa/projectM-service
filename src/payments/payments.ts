/** Suggested price, not decided yet: see docs/PLAN.md. */
export const CREDIT_PACK = { credits: 5, usdCents: 500 } as const;

export interface Purchase {
  accountId: string;
  credits: number;
  /** Unique per purchase, so hearing about it twice adds the credits once. */
  reference: string;
}

export interface Payments {
  /** Returns the page where a person pays. */
  createCheckout(accountId: string): Promise<{ url: string }>;
  /**
   * Reads what the payment provider sent. Null if it isn't about a completed
   * purchase. Throws a ServiceError if it doesn't really come from the provider.
   */
  readWebhook(body: string, signature: string): Purchase | null;
}
