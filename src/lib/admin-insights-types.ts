/** Owner-only response models. Never forward these records to third-party analytics. */
export type AdminInsightsDays = 7 | 30 | 90;
export type AdminSourceCoverage = {
  status: "available" | "partial" | "unavailable";
  fetched: number;
  total: number | null;
  warning: string | null;
};
export type AdminRegistration = {
  id: string;
  email: string | null;
  createdAt: string;
  verified: boolean;
  lastSignInAt: string | null;
  keyCount: number | null;
  billingStates: string[];
};
export type AdminFeedback = {
  id: string;
  ownerUserId: string;
  category: string;
  message: string;
  contactEmail: string | null;
  page: string | null;
  createdAt: string;
  classification: "qa" | "unclassified";
};
export type AdminInsights = {
  generatedAt: string;
  days: AdminInsightsDays;
  sources: {
    registrations: AdminSourceCoverage;
    keys: AdminSourceCoverage;
    events: AdminSourceCoverage;
    feedback: AdminSourceCoverage;
  };
  summary: {
    totalRegistrations: number | null;
    verifiedRegistrations: number | null;
    unverifiedRegistrations: number | null;
    registrationsInPeriod: number | null;
    verifiedInPeriod: number | null;
    unverifiedInPeriod: number | null;
    keysCreatedInPeriod: number | null;
    checkoutSessionsInPeriod: number | null;
    activePaidPlanAccounts: number | null;
    stripeTrialAccounts: number | null;
    reverseTrialAccounts: number | null;
    unclassifiedFeedbackInPeriod: number | null;
    qaFeedbackInPeriod: number | null;
    paymentVerification: "not_reconciled";
  };
  funnel: {
    registrations: number | null;
    withKeys: number | null;
    connected: number | null;
    published: number | null;
  };
  activity: {
    signupViews: number | null; signupSubmitAttempts: number | null; checkoutClicks: number | null;
    landingViews: number | null; landingCtaClicks: number | null; connectionEvents: number | null;
    publishSuccessEvents: number | null; publishAcceptedEvents: number | null; fanoutCompletedEvents: number | null;
  };
  registrations: AdminRegistration[];
  feedback: AdminFeedback[];
  notes: string[];
};
