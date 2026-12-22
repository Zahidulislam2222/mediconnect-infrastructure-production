import type Stripe from 'stripe';

/** Provider statuses after which Stripe never charges again. */
const ENDED = new Set<Stripe.Subscription.Status>(['canceled', 'incomplete_expired']);

type SubscriptionProvider = {
  customers: { search(params: { query: string; limit: number; page?: string }): PromiseLike<{ data: { id: string }[]; next_page?: string | null }> };
  subscriptions: {
    list(params: { customer: string; status: 'all'; limit: number; starting_after?: string }): PromiseLike<{ data: { id: string; status: Stripe.Subscription.Status }[]; has_more: boolean }>;
    cancel(id: string): PromiseLike<{ status: Stripe.Subscription.Status }>;
  };
};

/**
 * Ends every subscription of an erased patient at the provider, at once and without a refund, so that nobody is charged
 * after their account is gone. The stored row stays as a financial record and may not exist yet (it is written by a
 * webhook), so the provider is asked as well. Any doubt throws: the erasure stage is then retried. Safe to repeat.
 */
export async function endErasedPatientSubscriptions(provider: SubscriptionProvider, patientId: string, storedCustomerId: string | undefined, maxPages: number): Promise<number> {
  if (!/^[\w:.-]+$/.test(patientId)) throw new Error('PRIVACY_SUBSCRIPTION_SUBJECT_INVALID');
  const customers = new Set<string>(storedCustomerId ? [storedCustomerId] : []);
  for (let page: string | undefined, count = 0; ; count++) {
    if (count >= maxPages) throw new Error('PRIVACY_SUBSCRIPTION_RECONCILIATION_REQUIRED');
    const found = await provider.customers.search({ query: `metadata['patientId']:'${patientId}'`, limit: 100, ...(page ? { page } : {}) });
    for (const customer of found.data) customers.add(customer.id);
    if (!found.next_page) break;
    page = found.next_page;
  }
  let ended = 0;
  for (const customer of customers) {
    for (let cursor: string | undefined, count = 0; ; count++) {
      if (count >= maxPages) throw new Error('PRIVACY_SUBSCRIPTION_RECONCILIATION_REQUIRED');
      const page = await provider.subscriptions.list({ customer, status: 'all', limit: 100, ...(cursor ? { starting_after: cursor } : {}) });
      for (const subscription of page.data) {
        if (ENDED.has(subscription.status)) continue;
        const result = await provider.subscriptions.cancel(subscription.id);
        if (!ENDED.has(result.status)) throw new Error('PRIVACY_SUBSCRIPTION_RECONCILIATION_REQUIRED');
        ended++;
      }
      if (!page.has_more) break;
      const next = page.data.at(-1)?.id;
      if (!next || next === cursor) throw new Error('PRIVACY_SUBSCRIPTION_PAGINATION_STALLED');
      cursor = next;
    }
  }
  return ended;
}
