// The provider's own list of refunds for one payment (GET /v1/refunds), for webhook tests. A test that delivers events in the
// order they happened needs nothing more: every event is first noted here. A test about late or lost events sets `refunds` itself
// and `follow = false`: the list then says what is true now, whatever an old event says.
export function providerRefunds() {
  const live = one => !['failed', 'canceled'].includes(one.status);
  let made = 0;
  const provider = {
    refunds: [], follow: true, listed: 0,
    /** Awaited before every answer; a test can change the list or hold one request back. */
    beforeList: async () => {},
    observe(type, object) {
      if (!provider.follow) return;
      if (type === 'charge.refunded') {
        const sum = provider.refunds.filter(live).reduce((total, one) => total + one.amount, 0);
        if (object.amount_refunded > sum) provider.refunds.push({ id: `re_auto_${++made}`, amount: object.amount_refunded - sum, status: 'succeeded', created: ++made });
      } else if (/^(charge\.)?refund\./.test(type)) {
        const known = provider.refunds.find(one => one.id === object.id) ?? provider.refunds.find(one => one.id.startsWith('re_auto_') && live(one) && one.amount === object.amount);
        if (known) Object.assign(known, { id: object.id, status: object.status, failedAt: known.failedAt ?? ++made });
        else provider.refunds.push({ id: object.id, amount: object.amount, status: object.status, created: object.created ?? ++made });
      }
    },
    async list({ limit = 10, starting_after, expand = [] }) {
      provider.listed++;
      // When a refund failed is only in the booking of the returned money, and only for who asks for it (expand).
      const newestFirst = structuredClone(provider.refunds).reverse().map(({ failedAt, ...one }) => live(one) ? one
        : { ...one, failure_balance_transaction: expand.includes('data.failure_balance_transaction') && failedAt ? { id: `txn_${one.id}`, created: failedAt } : `txn_${one.id}` });
      await provider.beforeList(provider.listed);
      const from = starting_after ? newestFirst.findIndex(one => one.id === starting_after) + 1 : 0;
      return { object: 'list', data: newestFirst.slice(from, from + limit), has_more: newestFirst.length > from + limit };
    },
  };
  return provider;
}
