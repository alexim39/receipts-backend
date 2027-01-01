/**
 * Default platform configuration (plans, templates, platform settings).
 *
 * These values are the safe fallback used until an admin publishes a configuration
 * from the console (stored in MongoDB via PlatformConfig). Keep this file dependency-free
 * so it can be loaded from models, utils/templates.js and services without cycles.
 */

function defaultProPriceNgn() {
  const n = Number(process.env.PRO_PRICE_NGN);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 2500;
}

function defaultPlans() {
  const proPrice = defaultProPriceNgn();
  return {
    free: {
      id: 'free',
      name: 'Free',
      tagline: 'For getting started',
      monthlyPriceNgn: 0,
      annualPriceNgn: 0,
      monthlyInvoiceLimit: 10,
      features: [
        'Up to 10 invoices or receipts each month',
        'All 3 base receipt designs',
        'Share by WhatsApp, email or link',
        'Public customer view with PDF download',
      ],
      entitlements: {
        customBranding: false,
        smsSharing: false,
        automatedReminders: false,
        hideFooter: false,
        csvExport: false,
        prioritySupport: false,
        premiumTemplates: false,
        businessTemplates: false,
        teamManagement: false,
        onlinePayments: true,
        onlineFeeBps: 125,
        reminderSmsPerMonth: 0,
      },
    },
    starter: {
      id: 'starter',
      name: 'Starter',
      tagline: 'For a growing shop',
      monthlyPriceNgn: 1000,
      annualPriceNgn: 10000,
      monthlyInvoiceLimit: 50,
      features: [
        'All free tier features',
        'Up to 50 invoices or receipts each month',
        'Share by SMS too',
        'Your custom logo, stamp or signature image',
        'Automatic payment reminders by email & SMS',
        'Online payments on invoice links (1% fee)',
      ],
      entitlements: {
        customBranding: true,
        smsSharing: true,
        automatedReminders: true,
        hideFooter: false,
        csvExport: false,
        prioritySupport: false,
        premiumTemplates: false,
        businessTemplates: false,
        teamManagement: false,
        onlinePayments: true,
        onlineFeeBps: 100,
        reminderSmsPerMonth: 30,
      },
    },
    pro: {
      id: 'pro',
      name: 'Pro',
      tagline: 'For busy businesses that invoice every day',
      monthlyPriceNgn: proPrice,
      annualPriceNgn: proPrice * 10,
      monthlyInvoiceLimit: null,
      features: [
        'All free tier features',
        'Unlimited invoices & receipts',
        '8 receipt designs incl. Metro Minimal, Emerald Bold, Executive Letterhead, Global Invoice & Studio Serif',
        'Share by SMS too',
        'Your custom logo, stamp or signature image',
        'Payment reminders',
        'Priority WhatsApp support',
        'No “Powered by Receipts.online” footer on your receipts',
        'Higher reminder SMS allowance (100 a month)',
        'Lower online payment fee (0.75%)',
      ],
      entitlements: {
        customBranding: true,
        smsSharing: true,
        automatedReminders: true,
        hideFooter: true,
        csvExport: false,
        prioritySupport: true,
        premiumTemplates: true,
        businessTemplates: false,
        teamManagement: false,
        onlinePayments: true,
        onlineFeeBps: 75,
        reminderSmsPerMonth: 100,
      },
    },
    business: {
      id: 'business',
      name: 'Business',
      tagline: 'For teams & multi-location businesses',
      monthlyPriceNgn: 7500,
      annualPriceNgn: 75000,
      monthlyInvoiceLimit: null,
      features: [
        'All Pro features',
        'Team & locations: staff logins & multiple branches (up to 5 staff, 3 locations)',
        'All 10 receipt designs incl. exclusive Heritage Booklet & Noir Prestige',
        'CSV export of invoices & payments',
        'Higher reminder SMS allowance (300 a month)',
        'Lowest online payment fee (0.55%)',
        'Priority WhatsApp support',
      ],
      entitlements: {
        customBranding: true,
        smsSharing: true,
        automatedReminders: true,
        hideFooter: true,
        csvExport: true,
        prioritySupport: true,
        premiumTemplates: true,
        businessTemplates: true,
        teamManagement: true,
        onlinePayments: true,
        onlineFeeBps: 55,
        reminderSmsPerMonth: 300,
      },
    },
  };
}

function defaultTemplates() {
  return [
    {
      id: 'classic-booklet',
      name: 'Classic receipt booklet',
      short: 'Booklet',
      description:
        'Refined traditional booklet with clean ruled tables, signature boxes and a bold total — a familiar receipt format that works in any shop.',
      requiredPlan: 'free',
      badge: '',
      printFamily: 'a4',
      enabled: true,
      sortOrder: 0,
    },
    {
      id: 'modern-corporate',
      name: 'Modern corporate',
      short: 'Modern',
      description:
        'Clean corporate layout with a colour accent bar, structured document details and a sleek summary box.',
      requiredPlan: 'free',
      badge: '',
      printFamily: 'a4',
      enabled: true,
      sortOrder: 1,
    },
    {
      id: 'thermal-pos',
      name: 'Shop slip (thermal)',
      short: 'Shop slip',
      description: 'Narrow, high-clarity shop slip sized for phone screens and 80mm thermal printers.',
      requiredPlan: 'free',
      badge: '',
      printFamily: 'thermal',
      enabled: true,
      sortOrder: 2,
    },
    {
      id: 'metro-minimal',
      name: 'Metro Minimal',
      short: 'Metro',
      description:
        'Airy, gallery-style layout with fine rules, a framed customer block and a large clean total — for modern shops, salons and consultants.',
      requiredPlan: 'pro',
      badge: 'PRO',
      printFamily: 'a4',
      enabled: true,
      sortOrder: 3,
    },
    {
      id: 'emerald-bold',
      name: 'Emerald Bold',
      short: 'Bold',
      description:
        'Full-colour brand header and a bold total block — built for electronics, appliance and retail counters.',
      requiredPlan: 'pro',
      badge: 'PRO',
      printFamily: 'a4',
      enabled: true,
      sortOrder: 4,
    },
    {
      id: 'executive-letterhead',
      name: 'Executive Letterhead',
      short: 'Executive',
      description:
        'Formal serif letterhead with double rules and a boxed summary for corporate suppliers, contractors and professional firms.',
      requiredPlan: 'pro',
      badge: 'PRO',
      printFamily: 'a4',
      enabled: true,
      sortOrder: 5,
    },
    {
      id: 'global-invoice',
      name: 'Global Invoice',
      short: 'Global',
      description:
        'Structured international invoice with a dedicated document panel, clear tax summary and payment details — ready for cross-border and B2B billing.',
      requiredPlan: 'pro',
      badge: 'PRO',
      printFamily: 'a4',
      enabled: true,
      sortOrder: 6,
    },
    {
      id: 'studio-serif',
      name: 'Studio Serif',
      short: 'Studio',
      description:
        'Editorial serif design with elegant typography and generous spacing — for boutiques, creative studios, hospitality and premium services.',
      requiredPlan: 'pro',
      badge: 'PRO',
      printFamily: 'a4',
      enabled: true,
      sortOrder: 7,
    },
    {
      id: 'heritage-booklet',
      name: 'Heritage Booklet',
      short: 'Heritage',
      description:
        'Ornamental double-rule booklet with an embossed monogram and premium summary — for established retailers, dealers and high-value businesses.',
      requiredPlan: 'business',
      badge: 'BUSINESS',
      printFamily: 'a4',
      enabled: true,
      sortOrder: 8,
    },
    {
      id: 'noir-prestige',
      name: 'Noir Prestige',
      short: 'Noir',
      description:
        'Luxury dark-panel design with refined serif accents and a statement total — for high-end retail, hospitality and private practices.',
      requiredPlan: 'business',
      badge: 'BUSINESS',
      printFamily: 'a4',
      enabled: true,
      sortOrder: 9,
    },
  ];
}

function defaultSettings() {
  return {
    trialDays: 14,
    trialPlan: 'pro',
    trialSmsFairUse: 20,
    trialEnabled: true,
    supportWhatsapp: process.env.SUPPORT_WHATSAPP || '',
    maintenance: { enabled: false, message: '' },
    announcement: { enabled: false, message: '', type: 'info', linkLabel: '', linkUrl: '' },
    featureFlags: {
      signupEnabled: true,
      buyerWalletEnabled: true,
      onlinePaymentsEnabled: true,
      automatedRemindersEnabled: true,
      teamManagementEnabled: true,
    },
    notificationTemplates: {
      reminderEmailSubject: 'Payment reminder: {{number}} from {{business}} — {{balance}} due',
      reminderEmailBody:
        'Hello {{customer}},\n\nThis is a friendly reminder that {{number}} from {{business}} has an outstanding balance of {{balance}}. {{duePart}}\n\nView the invoice and pay here: {{link}}\n\nThank you,\n{{business}}',
      reminderSms:
        'Payment reminder: Invoice {{number}} from {{business}} for {{balance}}{{dueSuffix}}. View & pay: {{link}}',
      shareEmailSubject: '{{business}} sent you {{docLabel}} {{number}}',
      shareEmailIntro: 'Please find your {{docLabel}} from {{business}} below.',
    },
  };
}

module.exports = { defaultPlans, defaultTemplates, defaultSettings, defaultProPriceNgn };
