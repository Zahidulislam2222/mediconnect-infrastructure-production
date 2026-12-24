import type Stripe from 'stripe';

/** What is known about a booking payment after asking Stripe to take it. */
export type CaptureOutcome = 'captured' | 'released' | 'unknown';

/**
 * Takes the authorised payment. When the answer is an error or never arrives, the money may still have been taken, so
 * the hold is released and, if that is refused, the payment itself is read. "released" is reported only when Stripe says
 * the payment is cancelled: the patient must never be told "not charged" on a guess.
 */
export async function captureBookingPayment(payments: Pick<Stripe.PaymentIntentsResource, 'capture' | 'cancel' | 'retrieve'>, id: string,
    onError: (step: string, error: unknown) => void): Promise<CaptureOutcome> {
    const outcomeOf = ({ status }: { status: string }): CaptureOutcome => status === 'succeeded' ? 'captured' : status === 'canceled' ? 'released' : 'unknown';
    try {
        const outcome = outcomeOf(await payments.capture(id));
        if (outcome !== 'unknown') return outcome;
    } catch (error) { onError('capture', error); }
    for (const step of ['cancel', 'retrieve'] as const) {
        try {
            const outcome = outcomeOf(await payments[step](id));
            if (outcome !== 'unknown') return outcome;
        } catch (error) { onError(step, error); }
    }
    return 'unknown';
}

/** The card was refused, as opposed to a fault of the provider, the network or our configuration. */
export const isCardDecline = (error: unknown): boolean => (error as { type?: string })?.type === 'StripeCardError';
