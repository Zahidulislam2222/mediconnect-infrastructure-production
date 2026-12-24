/** Patient-facing subscription responses (T3-9). */
export const SUBSCRIPTION_COPY = {
    unavailable: "Subscriptions are not available right now. Please try again later.",
    patientsOnly: "Only patient accounts can manage a subscription.",
    profileRequired: "A complete patient profile is required before subscribing.",
    ageUnverified: "Your date of birth is needed to confirm you are old enough to subscribe.",
    minimumAge: (years: number) => `You must be at least ${years} years old to subscribe.`,
    exists: "You already have a subscription. Change or cancel it instead.",
    inProgress: "A subscription request is already being processed. Please wait a moment and refresh.",
    notActive: "Your subscription is not active, so the plan cannot be changed now.",
    frozen: "Your subscription is under review, so the plan cannot be changed now.",
    samePlan: "You are already on this plan.",
    changePending: "A plan change is already waiting for payment confirmation.",
    changeRequested: "Your plan changes once the payment is confirmed.",
    familyUnavailable: "Family sharing is not available yet.",
};
