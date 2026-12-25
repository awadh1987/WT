export type AppLocale = 'en' | 'ar';
export type TextDirection = 'ltr' | 'rtl';

export const LOCALE_STORAGE_KEY = 'wts_ui_locale';

export function getLocaleDirection(locale: AppLocale): TextDirection {
  return locale === 'ar' ? 'rtl' : 'ltr';
}

export function normalizeLocale(raw?: string | null): AppLocale | null {
  if (!raw) return null;
  const clean = raw.trim().toLowerCase();
  if (clean === 'ar' || clean.startsWith('ar-')) return 'ar';
  if (clean === 'en' || clean.startsWith('en-')) return 'en';
  return null;
}

export function detectInitialLocale(params?: {
  search?: string;
  stored?: string | null;
  browserLang?: string | null;
  tenantDefault?: string | null;
}): AppLocale {
  if (params?.search) {
    const q = new URLSearchParams(params.search).get('lang');
    const fromQuery = normalizeLocale(q);
    if (fromQuery) return fromQuery;
  }
  const fromStored = normalizeLocale(params?.stored);
  if (fromStored) return fromStored;
  const fromTenant = normalizeLocale(params?.tenantDefault);
  if (fromTenant) return fromTenant;
  const fromBrowser = normalizeLocale(params?.browserLang);
  if (fromBrowser) return fromBrowser;
  return 'en';
}

const EN = {
  // Brand & Common
  'brand.name': 'Water Trucking ERP',
  'brand.short': 'WTS',
  'lang.switchLabel': 'Language',
  'lang.en': 'EN',
  'lang.ar': 'العربية',
  'common.cancel': 'Cancel',
  'common.close': 'Close',
  'common.dismiss': 'Dismiss',
  'common.save': 'Save',
  'common.submit': 'Submit',
  'common.open': 'Open',
  'common.export': 'Export',
  'common.import': 'Import',
  'common.print': 'Print / PDF',
  'common.search': 'Search',
  'common.status': 'Status',
  'common.actions': 'Actions',
  'common.all': 'All',
  'common.other': 'Other (Specify)',
  'common.backHome': 'Portal Home',
  'common.returnTo': 'Return to {host}',
  'common.previewHost': 'PREVIEW HOST',
  'common.previewApexLabel': 'Apex: {domain}',
  'common.previewVendorLabel': 'Vendor: {host}',
  'common.excelSync': 'Excel Sync',
  'common.lockedSession': 'Locked Session',
  'common.invitePrefix': 'Invite',
  'common.dbPrefix': 'DB',
  'common.openMenu': 'Open navigation menu',
  'common.closeMenu': 'Close navigation menu',
  'common.activeClientFilter': 'Client',
  'common.activeSubFilter': 'Vendor',
  'common.allClients': 'All Clients ({count})',
  'common.allVendors': 'All Vendors ({count})',
  'common.portalInviteDenied': 'Portal invite denied: {error}',
  'common.unapprovedHostTitle': 'Access Denied',
  'common.unapprovedHostBadge': 'HTTP 403 · Unapproved Host',
  'common.unapprovedHostFallback': 'Requests must target the approved {domain} domain hierarchy.',

  // Apex Landing (wts-ye.online)
  'apex.kicker': '{domain} · Multi-Tenant Water Trucking SaaS',
  'apex.heroTitle': 'Isolated multi-tenant operations ERP for humanitarian water trucking vendors.',
  'apex.heroSubtitle':
    'Every approved operator runs on a dedicated subdomain ({placeholder}) with isolated database storage, zero-knowledge role firewalls, compliance checklists, digital forms, and invite-only partner access.',
  'apex.registerCta': 'Register/login',
  'apex.trust.zeroKnowledge': 'Zero-Knowledge Portals',
  'apex.trust.isolatedDb': 'Isolated DB per Vendor',
  'apex.trust.inviteOnly': 'Invite-Only Partner Links',
  'apex.trust.bilingual': 'EN/AR RTL',
  'authModal.title': 'Register/login',
  'authModal.subtitle': 'Sign in to an existing isolated vendor workspace or submit a new pending_review request.',
  'authModal.tabLogin': 'Login (Workspace Redirect)',
  'authModal.tabRegister': 'Register Workspace',
  'authModal.loginHint': 'Enter your assigned vendor slug to redirect directly to your isolated sign-in host. No shared operator login is hosted on this apex domain.',
  'authModal.loginPlaceholder': 'e.g. wac or wac.{domain}',
  'authModal.loginSubmit': 'Continue to Workspace',
  'apex.lookupTitle': 'Go to Existing Vendor Workspace',
  'apex.lookupSubtitle':
    'Already provisioned? Enter your assigned workspace slug or subdomain to redirect directly to your isolated sign-in host.',
  'apex.lookupLabel': 'Workspace Slug or Subdomain',
  'apex.lookupPlaceholder': 'your-slug or your-slug.{domain}',
  'apex.lookupButton': 'Redirect to Workspace',
  'apex.lookupErrorEmpty': 'Enter your workspace slug or <slug>.{domain} host.',
  'apex.lookupErrorInvalid': 'Enter a valid lowercase slug or <slug>.{domain} host.',
  'apex.lookupNote':
    'External partner portals are never listed on this page. Partners must use the time-bounded invite link issued directly by their Prime Vendor.',
  'apex.feature1Title': '01. Database-Per-Tenant Isolation',
  'apex.feature1Body':
    'Each approved vendor receives an independent {db} database with zero shared operational tables or cross-tenant data access.',
  'apex.feature2Title': '02. Host-Bound Sessions',
  'apex.feature2Body':
    'Authentication tokens are locked strictly to the issuing subdomain and tenant ID. Cross-host or cross-tenant replay attempts are denied and audited.',
  'apex.feature3Title': '03. Review-Gated Onboarding',
  'apex.feature3Body':
    'New vendor applications enter {status} status and cannot sign in or claim a subdomain until approved and provisioned.',
  'apex.footer': 'Water Trucking ERP · Platform Root ({domain})',

  // Vendor Registration Modal
  'reg.title': 'Register/login',
  'reg.subtitle': 'Submissions enter pending_review and cannot sign in until approved and provisioned.',
  'reg.orgName': 'Legal Company / Vendor Name',
  'reg.orgNamePlaceholder': 'e.g. Coastal Water Logistics Ltd',
  'reg.slug': 'Desired Vendor Slug',
  'reg.slugPlaceholder': 'e.g. coastal-water',
  'reg.taxId': 'Tax ID / Commercial / UNGM Registration No.',
  'reg.taxIdPlaceholder': 'e.g. UNGM-842910',
  'reg.adminName': 'Primary Admin Full Name',
  'reg.adminNamePlaceholder': 'Full name',
  'reg.adminEmail': 'Primary Admin Email',
  'reg.adminEmailPlaceholder': 'admin@company.com',
  'reg.authPref': 'Initial Admin Access Method',
  'reg.authPassword': 'Set Initial Password',
  'reg.authInvite': 'Send Activation Invite Link',
  'reg.password': 'Initial Admin Password (min 10 chars)',
  'reg.plan': 'Plan Tier',
  'reg.billingCycle': 'Billing Cycle',
  'reg.bankName': 'Primary Bank Name (Optional)',
  'reg.accountNumber': 'Account Number (Optional)',
  'reg.iban': 'IBAN / SWIFT (Optional)',
  'reg.primaryColor': 'Primary Brand Color',
  'reg.secondaryColor': 'Secondary Color',
  'reg.accentColor': 'Accent Color',
  'reg.logoUrl': 'Logo URL (Optional)',
  'reg.submit': 'Submit for Review',
  'reg.successTitle': 'Registration Submitted (pending_review)',
  'reg.successBody':
    'Workspace request for {subdomain} is queued for review. Sign-in stays blocked until approved and provisioned into {db}.',
  'reg.done': 'Done',

  // Standalone Vendor Home Landing (<slug>.wts-ye.online)
  'vendorHome.signInBtn': 'Vendor Sign In',
  'vendorHome.dedicatedWorkspace': 'Dedicated Workspace',
  'vendorHome.taxId': 'Tax ID: {taxId}',
  'vendorHome.title': '{name} Prime Vendor Control Plane',
  'vendorHome.subtitle':
    'Authorized vendor sign-in for operations, contracts, compliance, and partner access governance. Sessions are strictly host-bound to {host}.',
  'vendorHome.cardTitle': 'Vendor Control Plane Sign In',
  'vendorHome.cardBody':
    'Core orchestration engine for {name}: executive KPIs, contracts and rate cards, dispatch & compliance gates, AR/AP settlements, and issuing hidden invite links for external partners.',
  'vendorHome.enterCta': 'Enter Vendor Control Plane',
  'vendorHome.inviteTitle': 'Invite-Only External Portals',
  'vendorHome.inviteBody':
    'External partner workspaces are not publicly listed or selectable from this home screen. Each partner receives a time-bounded, scope-locked link from {name} under this tenant’s isolated subdomain hierarchy:',
  'vendorHome.inviteClients': 'Clients',
  'vendorHome.inviteSubs': 'Subcontractors',
  'vendorHome.inviteSources': 'Water Sources',
  'vendorHome.inviteBeneficiaries': 'Beneficiaries',
  'vendorHome.inviteHelp': 'Need access? Contact your Prime Vendor coordinator for a signed invite link.',
  'vendorHome.support': 'Support',
  'vendorHome.footer': '{name} · Isolated Tenant Host ({host})',

  // Navigation Groups & Items
  'nav.group.portal': 'Portal',
  'nav.group.tools': 'Operational Tools',
  'nav.group.governance': 'Forms & Admin',
  'nav.control-plane': 'Control Plane (5-Portal)',
  'nav.source-home': 'Water Source Portal',
  'nav.subcontractor-home': 'Subcontractor Fleet',
  'nav.client-home': 'Client Portal',
  'nav.beneficiary-home': 'Beneficiary Receipt',
  'nav.dashboard': 'Executive Dashboard',
  'nav.sub-rate-card': 'Subcontractor Rate Card',
  'nav.matrix': 'Daily Delivery Log',
  'nav.periodic-reports': 'Periodic Reports',
  'nav.waybill-log': 'Waybill & Trip Log',
  'nav.year-calendar': 'Year Calendar',
  'nav.facilities': 'Facilities & Rate Cards',
  'nav.data-control': 'Data Control Panel',
  'nav.settings': 'Workspace Settings',
  'nav.client-invoices': 'Client Invoices',
  'nav.sub-invoices': 'Payment Certificates',
  'nav.forms': 'Forms (F-01 to F-09)',
  'nav.chat': 'Scoped Chat & Evidence',
  'nav.comms': 'Comms & Webhooks',
  'nav.branding': 'White-Label Branding',
  'nav.billing': 'Billing & Subscription',
  'nav.provisioner': 'Tenant Provisioner',
  'nav.schema': 'Schema Explorer',

  // 5 Portal Role Labels
  'role.vendor_admin': 'Vendor Control Plane',
  'role.vendor_admin.short': 'Admin',
  'role.water_source_portal': 'Water Sources Portal',
  'role.water_source_portal.short': 'Source',
  'role.subcontractor_portal': 'Subcontractor Portal',
  'role.subcontractor_portal.short': 'Sub',
  'role.client_portal': 'Client Portal',
  'role.client_portal.short': 'Client',
  'role.beneficiary_portal': 'Beneficiary Portal',
  'role.beneficiary_portal.short': 'Site',

  // Forms F-01 to F-09
  'form.F-01': 'F-01: Quarterly Tanker Inspection',
  'form.F-02': 'F-02: Water Source Agreement & Approval',
  'form.F-03': 'F-03: Implementation Plan & Monthly Targets',
  'form.F-04': 'F-04: Transport Truck Readiness Checklist',
  'form.F-05': 'F-05: Filling & SOP-01 Chlorination Record',
  'form.F-06': 'F-06: Delivery & Beneficiary Receipt',
  'form.F-07': 'F-07: Transport & Movement Log',
  'form.F-08': 'F-08: Daily / Monthly Achievement Mapping',
  'form.F-09': 'F-09: Official Service Invoice',

  // Compliance, Billing Gate, CAPA & Hidden Links
  'gate.pastDueTitle': 'Subscription Past Due',
  'gate.suspendedTitle': 'Workspace Suspended (HTTP 402 Read-Only)',
  'gate.goToBilling': 'Go to Billing',
  'capa.alertTitle': 'Corrective & Preventive Action (CAPA)',
  // Vendor Control Plane Tabs & KPIs
  'vcp.title': 'Five-Portal Control Plane',
  'vcp.subtitle': 'End-to-end orchestration of water sources, fleet compliance, dispatches, CAPA alerts, settlements, and invite-only partner access.',
  'vcp.tab.pipeline': 'Live Pipeline',
  'vcp.tab.users': 'Portal Users',
  'vcp.tab.invites': 'Hidden Links',
  'vcp.tab.sources': 'Water Sources',
  'vcp.tab.dispatch': 'Dispatch Desk',
  'vcp.tab.capa': 'CAPA Alerts',
  'vcp.tab.settlements': 'Settlements',
  'vcp.tab.audit': 'Audit Logs',
  'vcp.tab.media': 'Media & Slides',
  'vcp.tab.comms': 'Comms & Webhooks',
  'common.commandPalette': 'Quick Jump',
  'common.profileSecurity': 'Profile & Theme',
  'vcp.kpi.sources': 'Approved Sources',
  'vcp.kpi.fleet': 'Active Tankers',
  'vcp.kpi.greenLit': 'Green-Lit Trips',
  'vcp.kpi.openCapa': 'Open CAPAs',
  'vcp.kpi.margin': 'Gross Margin',

  // External Portals
  'srcPortal.badge': 'Water Sources Portal',
  'srcPortal.extracted': 'Total Extracted',
  'srcPortal.submitLab': 'Submit Lab Certificate',
  'subPortal.badge': 'Subcontractor Fleet Portal',
  'subPortal.addTanker': 'Add Tanker',
  'subPortal.chlorination': 'SOP-01 Chlorination Calculator',
  'clientPortal.badge': 'Client Governance Portal',
  'clientPortal.labQueue': 'Water Quality Lab Queue',
  'clientPortal.greenLight': 'Green-Light Queue',
  'benPortal.badge': 'Beneficiary Receipt Portal',
  'benPortal.confirmBtn': 'Confirm Safe Delivery',
  'benPortal.rejectBtn': 'Reject Delivery',

  // Hidden Invites Manager
  'invites.title': 'Hidden Portal Invite Links',
  'invites.subtitle': 'Issue time-bounded, scope-locked invite links for external partners. Links are never listed publicly.',
  'invites.create': 'Issue Hidden Invite Link',
  'invites.revoke': 'Revoke',
  'invites.copy': 'Copy Link',
  'invites.copied': 'Copied',
  'invites.activeList': 'Issued Links',

  // 6 Operational Tools
  'tool.dashboard.title': 'Executive Dashboard',
  'tool.dashboard.subtitle': 'KPI rollups, budget utilization, and monthly volume performance.',
  'tool.rateCard.title': 'Facilities & Rate Cards',
  'tool.rateCard.subtitle': 'Contracted drop points, client LTA rates, and subcontractor rate cards.',
  'tool.matrix.title': 'Daily Delivery Log (365-Day Matrix)',
  'tool.matrix.subtitle': 'Daily tanker volumes, POD verification, and workbook-compatible matrix editing.',
  'tool.reports.title': 'Periodic Reports',
  'tool.reports.subtitle': 'Monthly, quarterly, and annual delivery volume and fulfillment rollups.',
  'tool.waybill.title': 'Waybill & Trip Log',
  'tool.waybill.subtitle': 'Waybill numbers, tanker plates, FRC readings, security seals, and sign-offs.',
  'tool.calendar.title': 'Year Calendar (2026–2028)',
  'tool.calendar.subtitle': 'Yemen Fri–Sat weekend shaded operational delivery schedule.',

  // Forms Hub
  'forms.title': 'Operational Forms (F-01 to F-09)',
  'forms.subtitle': 'Role-gated printable and exportable compliance, inspection, delivery, and billing records.',

  // Excel Sync Modal
  'excel.title': 'Firewall-Safe Excel Sync',
  'excel.profileGeneric': 'Generic WTS Template',
  'excel.profileV9': 'Client Budget Breakdown (v9_2)',
  'excel.profileV1': 'Subcontractor Template (v1_2)',
  'excel.profileBeneficiary': 'Beneficiary Receipt Adapter',
  'excel.exportBtn': 'Export Workbook (.xlsx)',
  'excel.importBtn': 'Validate & Import (.xlsx)',
  'excel.quarantineNotice': 'Invalid or cross-scope rows are quarantined and audited',
  'excel.adapterImportHint':
    'Upload a matching workbook (.xlsx) — tolerant header aliases and Excel serial/DMY dates are normalized while invalid or unauthorized rows are quarantined and audited',
  'excel.beneficiaryImportHint':
    'Upload your completed Beneficiary Receipt Log (.xlsx) — out-of-scope or malformed rows are quarantined and audited',
  'excel.validatedSummary': 'Validated {sheet} ({sheets} sheets): {accepted} accepted, {quarantined} quarantined',
  'excel.templateDetectedWarning':
    'Template workbook recognized ({sheets} sheets, {facilities} facilities detected in {summarySheet}) with 0 logged deliveries yet — import detected facilities below or enter daily volumes first',
  'excel.emptyDeliveriesWarning':
    'Workbook recognized ({sheets} sheets) from {sheet}, with 0 delivery rows logged yet',
  'excel.budgetLinesDetected': '{count} Budget Breakdown facilities detected and ready to import into budget_lines',
  'excel.subRateLinesDetected': '{count} Subcontractor Rate Card facilities detected in workbook',
  'excel.importBudgetLinesBtn': 'Import {count} Budget Lines',
  'excel.budgetLinesImported': 'Imported {count} Budget Breakdown lines into workspace and budget_lines',
  'excel.unsupportedSheetsError':
    'Workbook must include a supported WHO v9_2 sheet (Budget Breakdown, Daily Delivery Log, Executive Dashboard, Periodic Reports, Year Calendar, UNICEF LTA Rates (Ref)), Subcontractor v1 sheet (Subcontractor Rate Card, Daily Delivery Log, Waybill & Trip Log), or legacy sheet (Waybill & FRC Log, Waybill & FRC Compliance, 365-Day Delivery Matrix)',

  // Schema Tabs
  'schema.tabData': 'Tenant Data Plane (tenant_<slug>)',
  'schema.tabControl': 'Platform Control Plane (Master DB)',

  // Tenant Authentication Gate
  'vendorLogin.emailLabel': 'Work Email',
  'vendorLogin.emailPlaceholder': 'admin@{host}',
  'vendorLogin.passwordLabel': 'Password',
  'vendorLogin.passwordPlaceholder': 'Enter your password',
  'vendorLogin.submitBtn': 'Sign In',
  'vendorLogin.signingIn': 'Signing in...',
  'vendorLogin.verifyingSession': 'Verifying authenticated session...',
  'vendorLogin.errorRequired': 'Please enter both your email address and password.',
  'vendorLogin.securityNotice': 'Session is secured with an HttpOnly cookie bound strictly to {host}.',
  'vendorLogin.signOut': 'Sign Out',
  'vendorLogin.devPreviewBypass': 'Enter Preview Mode (Dev Only)',

  // Branded Processing Feedback & 12-Segment Cycle Overlay
  'feedback.processingTitle': 'Processing Request',
  'feedback.signingIn': 'Signing into workspace...',
  'feedback.signingOut': 'Securing session & signing out...',
  'feedback.saving': 'Saving changes...',
  'feedback.amending': 'Recording audited amendment...',
  'feedback.deleting': 'Archiving record safely...',
  'feedback.restoring': 'Restoring record...',
  'feedback.switchingSection': 'Opening section...',
  'feedback.loadingWindow': 'Loading workspace view...',
  'feedback.syncingExcel': 'Syncing & validating Excel workbook...',
  'feedback.verifyingPayment': 'Verifying payment settlement...',
  'feedback.submittingPayment': 'Recording payment & FX snapshot...',
  'feedback.backingUpDb': 'Running PostgreSQL database backup...',
  'feedback.verifyingDomain': 'Verifying DNS, TLS & subdomain health...',
  'feedback.provisioningTenant': 'Provisioning isolated tenant database...',
  'feedback.updatingPassword': 'Updating account security credentials...',
  'feedback.verifyingTotp': 'Verifying 2FA authentication code...',
  'feedback.creatingInvite': 'Issuing hidden partner invite link...',
  'feedback.success': 'Completed successfully',
  'feedback.error': 'Action could not be completed',
  'feedback.timeout': 'Request timed out after 30s. Check your connection and retry.',
  'feedback.retry': 'Retry',
  'feedback.dismiss': 'Close',
  'feedback.copyRef': 'Copy Request ID',
  'feedback.copiedRef': 'Copied',
  'feedback.elapsed': 'Elapsed: {sec}s',
  'feedback.offlineTitle': 'Connection interrupted',
  'feedback.offlineSubtitle': 'You appear offline or the server returned repeated 5xx errors.',
  'feedback.reconnect': 'Check Connection',

  // Sticky Save Bar & Party RBAC Badges
  'saveBar.unsavedSingle': '1 unsaved edit',
  'saveBar.unsavedPlural': '{count} unsaved edits',
  'saveBar.saveChanges': 'Save Changes',
  'saveBar.discard': 'Discard / Reset',
  'saveBar.shortcutHint': 'Ctrl+S / ⌘S',
  'rbac.whoInput': 'WHO Input',
  'rbac.wacInput': 'WAC Input',
  'rbac.ltaLocked': 'LTA Locked',
  'rbac.autoCalc': 'Auto-Calculated',
  'rbac.readOnlyRole': 'Read-only for your role',

  // Row Audit Controls (Amend / Soft-Delete / Restore / History)
  'rowActions.actions': 'Actions',
  'rowActions.amend': 'Amend',
  'rowActions.softDelete': 'Soft Delete',
  'rowActions.restore': 'Restore',
  'rowActions.history': 'History',
  'rowActions.showDeleted': 'Show Deleted',
  'rowActions.reasonLabel': 'Amendment / Audit Reason',
  'rowActions.reasonPlaceholder': 'Describe why this record is being amended or soft-deleted',
  'rowActions.beforeAfterDiff': 'Before → After Diff Preview',
  'rowActions.lockedLtaHint': 'Contract-locked UNICEF LTA Rate (LRPS-9176019) — read-only; direct inline amendments are blocked (HTTP 403)',
  'rowActions.noHistory': 'No formal amendments recorded for this item yet',
  'rowActions.confirmDeleteTitle': 'Confirm Soft Delete',
  'rowActions.confirmDeleteBody': 'Soft-delete "{name}"? Hard deletion is blocked if referenced by posted invoices or signed waybills; soft-deleted rows can be restored via Show Deleted',
  'empty.facilitiesTitle': 'No health facilities configured yet',
  'empty.facilitiesBody': 'Start by registering your first contracted health facility or importing your 6-sheet v9 Excel workbook.',
  'empty.addFirstFacility': 'Add First Health Facility',
  'empty.importV9Workbook': 'Import v9 Excel Workbook',
  'matrix.copyYesterday': 'Copy Yesterday',
  'matrix.quickFill': 'Quick-Fill Selected Days',
  'matrix.yemenWeekend': 'Yemen Weekend (Fri–Sat)',
  'settings.title': 'Workspace Settings & Controls',
  'settings.subtitle': 'Configure regional defaults, FX regime, operational tolerances, wallet contacts, and review the v9 role permissions matrix.',
} as const;

export type TranslationKey = keyof typeof EN;

const AR: Record<TranslationKey, string> = {
  // Brand & Common
  'brand.name': 'نظام إدارة نقل المياه',
  'brand.short': 'WTS',
  'lang.switchLabel': 'اللغة',
  'lang.en': 'EN',
  'lang.ar': 'العربية',
  'common.cancel': 'إلغاء',
  'common.close': 'إغلاق',
  'common.dismiss': 'إخفاء',
  'common.save': 'حفظ',
  'common.submit': 'إرسال',
  'common.open': 'فتح',
  'common.export': 'تصدير',
  'common.import': 'استيراد',
  'common.print': 'طباعة / PDF',
  'common.search': 'بحث',
  'common.status': 'الحالة',
  'common.actions': 'الإجراءات',
  'common.all': 'الكل',
  'common.other': 'أخرى (حدد)',
  'common.backHome': 'الصفحة الرئيسية للبوابة',
  'common.returnTo': 'العودة إلى {host}',
  'common.previewHost': 'مضيف المعاينة',
  'common.previewApexLabel': 'النطاق الرئيسي: {domain}',
  'common.previewVendorLabel': 'المورد: {host}',
  'common.excelSync': 'مزامنة Excel',
  'common.lockedSession': 'جلسة مقفلة',
  'common.invitePrefix': 'دعوة',
  'common.dbPrefix': 'قاعدة البيانات',
  'common.openMenu': 'فتح قائمة التنقل',
  'common.closeMenu': 'إغلاق قائمة التنقل',
  'common.activeClientFilter': 'العميل',
  'common.activeSubFilter': 'المقاول',
  'common.allClients': 'جميع العملاء ({count})',
  'common.allVendors': 'جميع المقاولين ({count})',
  'common.portalInviteDenied': 'تم رفض رابط الدعوة: {error}',
  'common.unapprovedHostTitle': 'تم رفض الوصول',
  'common.unapprovedHostBadge': 'HTTP 403 · نطاق غير معتمد',
  'common.unapprovedHostFallback': 'يجب أن تستخدم الطلبات التسلسل الهرمي المعتمد للنطاق {domain}.',

  // Apex Landing (wts-ye.online)
  'apex.kicker': '{domain} · منصة سحابية متعددة المستأجرين لنقل المياه',
  'apex.heroTitle': 'نظام تشغيل معزول متعدد المستأجرين لمشغلي وشركات نقل المياه الإنساني.',
  'apex.heroSubtitle':
    'يعمل كل مورد معتمد على نطاق فرعي مستقل ({placeholder}) مع قاعدة بيانات معزولة بالكامل، وجدران حماية صفرية المعرفة للأدوار، وقوائم امتثال، ونماذج رقمية، ودخول خاص للشركاء عبر روابط دعوة فقط.',
  'apex.registerCta': 'تسجيل / دخول',
  'apex.trust.zeroKnowledge': 'بوابات صفرية المعرفة',
  'apex.trust.isolatedDb': 'قاعدة بيانات معزولة لكل مورد',
  'apex.trust.inviteOnly': 'روابط دعوة للشركاء فقط',
  'apex.trust.bilingual': 'عربي / إنجليزي (RTL)',
  'authModal.title': 'تسجيل / دخول',
  'authModal.subtitle': 'انتقل إلى مساحة عمل مورد قائم أو قدّم طلب تسجيل جديد قيد المراجعة.',
  'authModal.tabLogin': 'دخول (توجيه لمساحة العمل)',
  'authModal.tabRegister': 'تسجيل مساحة عمل',
  'authModal.loginHint': 'أدخل معرّف المورد المخصص لك للتوجيه مباشرة إلى صفحة تسجيل الدخول المعزولة. لا توجد صفحة دخول مشتركة على النطاق الرئيسي.',
  'authModal.loginPlaceholder': 'مثال: wac أو wac.{domain}',
  'authModal.loginSubmit': 'الانتقال إلى مساحة العمل',
  'apex.lookupTitle': 'الانتقال إلى مساحة عمل مورد قائم',
  'apex.lookupSubtitle':
    'هل لديك مساحة عمل مفعلة؟ أدخل المعرّف أو النطاق الفرعي المخصص لإعادة التوجيه مباشرة إلى صفحة تسجيل الدخول المعزولة.',
  'apex.lookupLabel': 'معرّف المورد أو النطاق الفرعي',
  'apex.lookupPlaceholder': 'your-slug أو your-slug.{domain}',
  'apex.lookupButton': 'الانتقال إلى مساحة العمل',
  'apex.lookupErrorEmpty': 'أدخل معرّف مساحة العمل أو النطاق <slug>.{domain}.',
  'apex.lookupErrorInvalid': 'أدخل معرّفاً صحيحاً بأحرف إنجليزية صغيرة أو <slug>.{domain}.',
  'apex.lookupNote':
    'لا يتم عرض بوابات الشركاء الخارجيين في هذه الصفحة مطلقاً. يدخل الشركاء عبر رابط دعوة مؤقت صادر مباشرة من المورد الرئيسي.',
  'apex.feature1Title': '01. عزل قاعدة بيانات لكل مورد',
  'apex.feature1Body':
    'يحصل كل مورد معتمد على قاعدة بيانات مستقلة {db} دون أي جداول تشغيلية مشتركة أو وصول متقاطع بين المستأجرين.',
  'apex.feature2Title': '02. جلسات مرتبطة بالنطاق',
  'apex.feature2Body':
    'ترتبط رموز المصادقة بصرامة بالنطاق الفرعي ومعرّف المستأجر المُصدر. يتم رفض أي محاولة إعادة استخدام عبر نطاق مختلف وتوثيقها في سجل التدقيق.',
  'apex.feature3Title': '03. تسجيل خاضع للمراجعة والاعتماد',
  'apex.feature3Body':
    'تدخل الطلبات الجديدة حالة {status} ولا يمكن تسجيل الدخول أو حجز نطاق فرعي قبل الاعتماد والتهيئة.',
  'apex.footer': 'نظام إدارة نقل المياه · النطاق الرئيسي للمنصة ({domain})',

  // Vendor Registration Modal
  'reg.title': 'تسجيل / دخول',
  'reg.subtitle': 'تدخل الطلبات حالة pending_review ولا يُسمح بتسجيل الدخول قبل الاعتماد والتهيئة.',
  'reg.orgName': 'الاسم القانوني للشركة / المورد',
  'reg.orgNamePlaceholder': 'مثال: شركة الساحل لخدمات نقل المياه',
  'reg.slug': 'معرّف النطاق المطلوب (Slug)',
  'reg.slugPlaceholder': 'مثال: coastal-water',
  'reg.taxId': 'الرقم الضريبي / السجل التجاري / رقم UNGM',
  'reg.taxIdPlaceholder': 'مثال: UNGM-842910',
  'reg.adminName': 'الاسم الكامل للمسؤول الرئيسي',
  'reg.adminNamePlaceholder': 'الاسم الكامل',
  'reg.adminEmail': 'البريد الإلكتروني للمسؤول الرئيسي',
  'reg.adminEmailPlaceholder': 'admin@company.com',
  'reg.authPref': 'طريقة الوصول الأولية للمسؤول',
  'reg.authPassword': 'تعيين كلمة مرور أولية',
  'reg.authInvite': 'إرسال رابط تفعيل عبر الدعوة',
  'reg.password': 'كلمة مرور المسؤول (10 أحرف على الأقل)',
  'reg.plan': 'باقة الاشتراك',
  'reg.billingCycle': 'دورة الفوترة',
  'reg.bankName': 'اسم البنك الرئيسي (اختياري)',
  'reg.accountNumber': 'رقم الحساب (اختياري)',
  'reg.iban': 'IBAN / SWIFT (اختياري)',
  'reg.primaryColor': 'لون العلامة الرئيسي',
  'reg.secondaryColor': 'اللون الثانوي',
  'reg.accentColor': 'لون التمييز',
  'reg.logoUrl': 'رابط الشعار (اختياري)',
  'reg.submit': 'إرسال للمراجعة',
  'reg.successTitle': 'تم إرسال الطلب بنجاح (pending_review)',
  'reg.successBody':
    'تم إدراج طلب مساحة العمل {subdomain} في قائمة المراجعة. يبقى تسجيل الدخول محظوراً حتى الاعتماد والتهيئة في {db}.',
  'reg.done': 'تم',

  // Standalone Vendor Home Landing (<slug>.wts-ye.online)
  'vendorHome.signInBtn': 'دخول المورد',
  'vendorHome.dedicatedWorkspace': 'مساحة عمل مخصصة',
  'vendorHome.taxId': 'الرقم الضريبي: {taxId}',
  'vendorHome.title': 'لوحة تحكم المورد الرئيسي — {name}',
  'vendorHome.subtitle':
    'دخول مصرح به لإدارة العمليات والعقود والامتثال وحوكمة صلاحيات الشركاء. ترتبط الجلسات حصرياً بالنطاق {host}.',
  'vendorHome.cardTitle': 'تسجيل دخول لوحة تحكم المورد',
  'vendorHome.cardBody':
    'المحرك المركزي لإدارة عمليات {name}: المؤشرات التنفيذية، العقود وقوائم الأسعار، الإرسال وبوابات الامتثال، التسويات المالية، وإصدار روابط الدعوة المخفية للشركاء الخارجيين.',
  'vendorHome.enterCta': 'الدخول إلى لوحة تحكم المورد',
  'vendorHome.inviteTitle': 'بوابات الشركاء عبر الدعوة فقط',
  'vendorHome.inviteBody':
    'لا تُعرض مساحات عمل الشركاء الخارجيين للعموم في هذه الصفحة. يحصل كل شريك على رابط مؤقت ومقيد الصلاحية من {name} ضمن النطاقات الفرعية المعزولة التالية:',
  'vendorHome.inviteClients': 'العملاء / الجهات المانحة',
  'vendorHome.inviteSubs': 'مقاولو الباطن',
  'vendorHome.inviteSources': 'مصادر المياه',
  'vendorHome.inviteBeneficiaries': 'الجهات المستفيدة',
  'vendorHome.inviteHelp': 'هل تحتاج إلى وصول؟ تواصل مع منسق المورد الرئيسي للحصول على رابط دعوة موقّع.',
  'vendorHome.support': 'الدعم الفني',
  'vendorHome.footer': '{name} · مضيف مستأجر معزول ({host})',

  // Navigation Groups & Items
  'nav.group.portal': 'البوابة',
  'nav.group.tools': 'الأدوات التشغيلية',
  'nav.group.governance': 'النماذج والإدارة',
  'nav.control-plane': 'لوحة التحكم (5 بوابات)',
  'nav.source-home': 'بوابة مصادر المياه',
  'nav.subcontractor-home': 'أسطول المقاول الفرعي',
  'nav.client-home': 'بوابة العميل',
  'nav.beneficiary-home': 'استلام المستفيد',
  'nav.dashboard': 'لوحة المؤشرات التنفيذية',
  'nav.sub-rate-card': 'بطاقة أسعار المقاولين',
  'nav.matrix': 'سجل التوريد اليومي',
  'nav.periodic-reports': 'التقارير الدورية',
  'nav.waybill-log': 'سجل البوالص والرحلات',
  'nav.year-calendar': 'التقويم السنوي',
  'nav.facilities': 'المرافق وقوائم الأسعار',
  'nav.data-control': 'لوحة التحكم بالبيانات',
  'nav.settings': 'إعدادات مساحة العمل',
  'nav.client-invoices': 'فواتير العملاء',
  'nav.sub-invoices': 'شهادات الدفع',
  'nav.forms': 'النماذج (F-01 إلى F-09)',
  'nav.chat': 'المحادثات والأدلة',
  'nav.comms': 'الاتصالات والروابط',
  'nav.branding': 'الهوية البصرية',
  'nav.billing': 'الفوترة والاشتراك',
  'nav.provisioner': 'تهيئة المستأجرين',
  'nav.schema': 'مستكشف المخطط',

  // 5 Portal Role Labels
  'role.vendor_admin': 'لوحة تحكم المورد',
  'role.vendor_admin.short': 'إدارة',
  'role.water_source_portal': 'بوابة مصادر المياه',
  'role.water_source_portal.short': 'مصدر',
  'role.subcontractor_portal': 'بوابة المقاول الفرعي',
  'role.subcontractor_portal.short': 'مقاول',
  'role.client_portal': 'بوابة العميل',
  'role.client_portal.short': 'عميل',
  'role.beneficiary_portal': 'بوابة المستفيد',
  'role.beneficiary_portal.short': 'موقع',

  // Forms F-01 to F-09
  'form.F-01': 'F-01: فحص الصهاريج ربع السنوي',
  'form.F-02': 'F-02: اتفاقية مصدر المياه والاعتماد الرسمي',
  'form.F-03': 'F-03: خطة التنفيذ والأهداف الشهرية',
  'form.F-04': 'F-04: قائمة جاهزية شاحنة النقل',
  'form.F-05': 'F-05: سجل التعبئة والكلورة (SOP-01)',
  'form.F-06': 'F-06: إشعار التسليم واستلام المستفيد',
  'form.F-07': 'F-07: سجل النقل والحركة',
  'form.F-08': 'F-08: مطابقة الإنجاز اليومي / الشهري',
  'form.F-09': 'F-09: الفاتورة الرسمية للخدمة',

  // Compliance, Billing Gate, CAPA & Hidden Links
  'gate.pastDueTitle': 'اشتراك متأخر السداد',
  'gate.suspendedTitle': 'مساحة العمل موقوفة (HTTP 402 للقراءة فقط)',
  'gate.goToBilling': 'الذهاب إلى الفوترة',
  'capa.alertTitle': 'إجراء تصحيحي ووقائي (CAPA)',
  // Vendor Control Plane Tabs & KPIs
  'vcp.title': 'لوحة التحكم ذات الخمس بوابات',
  'vcp.subtitle': 'تنسيق شامل لمصادر المياه وامتثال الأسطول والرحلات وتنبيهات CAPA والتسويات وروابط الشركاء المخفية.',
  'vcp.tab.pipeline': 'سير العمليات',
  'vcp.tab.users': 'مستخدمو البوابات',
  'vcp.tab.invites': 'الروابط المخفية',
  'vcp.tab.sources': 'مصادر المياه',
  'vcp.tab.dispatch': 'مكتب الإرسال',
  'vcp.tab.capa': 'تنبيهات CAPA',
  'vcp.tab.settlements': 'التسويات المالية',
  'vcp.tab.audit': 'سجلات التدقيق',
  'vcp.tab.media': 'الوسائط والشرائح',
  'vcp.tab.comms': 'الاتصالات والروابط',
  'common.commandPalette': 'انتقال سريع',
  'common.profileSecurity': 'الملف والمظهر',
  'vcp.kpi.sources': 'مصادر معتمدة',
  'vcp.kpi.fleet': 'صهاريج نشطة',
  'vcp.kpi.greenLit': 'رحلات معتمدة للفوترة',
  'vcp.kpi.openCapa': 'بلاغات CAPA مفتوحة',
  'vcp.kpi.margin': 'إجمالي الهامش',

  // External Portals
  'srcPortal.badge': 'بوابة مصادر المياه',
  'srcPortal.extracted': 'إجمالي الكمية المسحوبة',
  'srcPortal.submitLab': 'إرسال شهادة المختبر',
  'subPortal.badge': 'بوابة أسطول المقاول الفرعي',
  'subPortal.addTanker': 'إضافة صهريج',
  'subPortal.chlorination': 'حاسبة الكلورة (SOP-01)',
  'clientPortal.badge': 'بوابة حوكمة العميل',
  'clientPortal.labQueue': 'طابور فحوصات جودة المياه',
  'clientPortal.greenLight': 'طابور اعتماد الفوترة',
  'benPortal.badge': 'بوابة استلام المستفيد',
  'benPortal.confirmBtn': 'تأكيد الاستلام الآمن',
  'benPortal.rejectBtn': 'رفض الشحنة',

  // Hidden Invites Manager
  'invites.title': 'روابط الدعوة المخفية للبوابات',
  'invites.subtitle': 'إصدار روابط دعوة مؤقتة ومقيدة الصلاحية للشركاء الخارجيين. لا تظهر هذه الروابط للعموم.',
  'invites.create': 'إصدار رابط دعوة مخفي',
  'invites.revoke': 'إلغاء الرابط',
  'invites.copy': 'نسخ الرابط',
  'invites.copied': 'تم النسخ',
  'invites.activeList': 'الروابط الصادرة',

  // 6 Operational Tools
  'tool.dashboard.title': 'لوحة المؤشرات التنفيذية',
  'tool.dashboard.subtitle': 'ملخصات الأداء واستخدام الموازنة وحجم التوريد الشهري.',
  'tool.rateCard.title': 'المرافق وقوائم الأسعار',
  'tool.rateCard.subtitle': 'نقاط التسليم المتعاقد عليها وأسعار العملاء وبطاقات أسعار المقاولين.',
  'tool.matrix.title': 'سجل التوريد اليومي (مصفوفة 365 يوماً)',
  'tool.matrix.subtitle': 'كميات الصهاريج اليومية والتحقق من إثبات التسليم والتعديل المتوافق مع Excel.',
  'tool.reports.title': 'التقارير الدورية',
  'tool.reports.subtitle': 'ملخصات حجم التوريد ونسب الإنجاز الشهرية والربع سنوية والسنوية.',
  'tool.waybill.title': 'سجل البوالص والرحلات',
  'tool.waybill.subtitle': 'أرقام البوالص ولوحات الصهاريج وقراءات الكلور الحر والأختام والتوقيعات.',
  'tool.calendar.title': 'التقويم السنوي (2026–2028)',
  'tool.calendar.subtitle': 'جدول التوريد التشغيلي مع تظليل عطلة نهاية الأسبوع في اليمن (الجمعة والسبت).',

  // Forms Hub
  'forms.title': 'النماذج التشغيلية (F-01 إلى F-09)',
  'forms.subtitle': 'سجلات الامتثال والفحص والتسليم والفوترة المقيدة حسب الدور والقابلة للطباعة والتصدير.',

  // Excel Sync Modal
  'excel.title': 'مزامنة Excel المحمية بجدار البيانات',
  'excel.profileGeneric': 'قالب WTS العام',
  'excel.profileV9': 'موازنة العميل التفصيلية (v9_2)',
  'excel.profileV1': 'قالب المقاول الفرعي (v1_2)',
  'excel.profileBeneficiary': 'محول إيصال المستفيد',
  'excel.exportBtn': 'تصدير ملف العمل (.xlsx)',
  'excel.importBtn': 'فحص واستيراد (.xlsx)',
  'excel.quarantineNotice': 'يتم عزل الصفوف غير الصالحة أو خارج النطاق وتوثيقها في سجل التدقيق',
  'excel.adapterImportHint':
    'ارفع ملف عمل مطابق (.xlsx) — تتم مطابقة العناوين وتواريخ Excel تلقائياً مع عزل الصفوف غير الصالحة وتوثيقها في سجل التدقيق',
  'excel.beneficiaryImportHint':
    'ارفع سجل استلام المستفيد المكتمل (.xlsx) — يتم عزل الصفوف خارج النطاق أو غير الصالحة وتوثيقها في سجل التدقيق',
  'excel.validatedSummary': 'تم فحص {sheet} ({sheets} أوراق): {accepted} مقبول، {quarantined} معزول',
  'excel.templateDetectedWarning':
    'تم التعرف على قالب العمل ({sheets} أوراق، تم اكتشاف {facilities} مرفقاً في {summarySheet}) مع 0 توريدات يومية مسجلة بعد — يمكنك استيراد المرافق المكتشفة أدناه أو تسجيل الكميات اليومية أولاً',
  'excel.emptyDeliveriesWarning':
    'تم التعرف على ملف العمل ({sheets} أوراق) من {sheet}، ولا توجد صفوف توريد مسجلة بعد',
  'excel.budgetLinesDetected': 'تم اكتشاف {count} مرافق في جدول الموازنة وجاهزة للاستيراد إلى سجل الموازنة',
  'excel.subRateLinesDetected': 'تم اكتشاف {count} بنود مرافق في بطاقة أسعار المقاول الفرعي',
  'excel.importBudgetLinesBtn': 'استيراد {count} بنود موازنة',
  'excel.budgetLinesImported': 'تم استيراد {count} بنود موازنة إلى مساحة العمل وسجل الموازنة',
  'excel.unsupportedSheetsError':
    'يجب أن يحتوي ملف العمل على إحدى أوراق قالب WHO v9_2 (Budget Breakdown، Daily Delivery Log، Executive Dashboard، Periodic Reports، Year Calendar، UNICEF LTA Rates (Ref)) أو أوراق المقاول الفرعي v1 (Subcontractor Rate Card، Daily Delivery Log، Waybill & Trip Log) أو الأوراق القياسية السابقة (Waybill & FRC Log، Waybill & FRC Compliance، 365-Day Delivery Matrix)',

  // Schema Tabs
  'schema.tabData': 'مخطط بيانات المستأجر (tenant_<slug>)',
  'schema.tabControl': 'مخطط التحكم المركزي (Master DB)',

  // Tenant Authentication Gate
  'vendorLogin.emailLabel': 'البريد الإلكتروني للعمل',
  'vendorLogin.emailPlaceholder': 'admin@{host}',
  'vendorLogin.passwordLabel': 'كلمة المرور',
  'vendorLogin.passwordPlaceholder': 'أدخل كلمة المرور',
  'vendorLogin.submitBtn': 'تسجيل الدخول',
  'vendorLogin.signingIn': 'جارٍ التحقق من الدخول...',
  'vendorLogin.verifyingSession': 'جارٍ التحقق من الجلسة المصادق عليها...',
  'vendorLogin.errorRequired': 'يرجى إدخال البريد الإلكتروني وكلمة المرور.',
  'vendorLogin.securityNotice': 'الجلسة محمية بملف تعريف ارتباط HttpOnly مرتبط حصراً بالنطاق {host}.',
  'vendorLogin.signOut': 'تسجيل الخروج',
  'vendorLogin.devPreviewBypass': 'الدخول بوضع المعاينة (للتطوير فقط)',

  // Branded Processing Feedback & 12-Segment Cycle Overlay
  'feedback.processingTitle': 'جاري تنفيذ العملية',
  'feedback.signingIn': 'جاري تسجيل الدخول إلى مساحة العمل...',
  'feedback.signingOut': 'جاري تأمين الجلسة وتسجيل الخروج...',
  'feedback.saving': 'جاري حفظ التغييرات...',
  'feedback.amending': 'جاري توثيق التصحيح الرسمي في سجل التدقيق...',
  'feedback.deleting': 'جاري أرشفة السجل بأمان...',
  'feedback.restoring': 'جاري استعادة السجل...',
  'feedback.switchingSection': 'جاري الانتقال إلى القسم...',
  'feedback.loadingWindow': 'جاري تحميل النافذة...',
  'feedback.syncingExcel': 'جاري فحص ومزامنة ملف Excel...',
  'feedback.verifyingPayment': 'جاري التحقق من الدفعة واعتمادها...',
  'feedback.submittingPayment': 'جاري تسجيل الدفعة ولقطة سعر الصرف...',
  'feedback.backingUpDb': 'جاري إنشاء نسخة احتياطية لقاعدة البيانات...',
  'feedback.verifyingDomain': 'جاري فحص النطاق وشهادة الأمان...',
  'feedback.provisioningTenant': 'جاري تهيئة قاعدة بيانات المستأجر المعزولة...',
  'feedback.updatingPassword': 'جاري تحديث بيانات أمان الحساب...',
  'feedback.verifyingTotp': 'جاري التحقق من رمز المصادقة الثنائية...',
  'feedback.creatingInvite': 'جاري إنشاء رابط الدعوة المخفي...',
  'feedback.success': 'تمت العملية بنجاح',
  'feedback.error': 'تعذر إكمال العملية',
  'feedback.timeout': 'انتهت مهلة الطلب (30 ثانية). تحقق من الاتصال وأعد المحاولة.',
  'feedback.retry': 'إعادة المحاولة',
  'feedback.dismiss': 'إغلاق',
  'feedback.copyRef': 'نسخ رقم الطلب',
  'feedback.copiedRef': 'تم النسخ',
  'feedback.elapsed': 'الوقت المنقضي: {sec} ث',
  'feedback.offlineTitle': 'انقطع الاتصال بالشبكة',
  'feedback.offlineSubtitle': 'يبدو أنك غير متصل بالإنترنت أو أن الخادم يواجه أخطاء مؤقتة.',
  'feedback.reconnect': 'فحص الاتصال',

  // Sticky Save Bar & Party RBAC Badges
  'saveBar.unsavedSingle': 'تعديل واحد غير محفوظ',
  'saveBar.unsavedPlural': '{count} تعديلات غير محفوظة',
  'saveBar.saveChanges': 'حفظ التغييرات',
  'saveBar.discard': 'تجاهل / إعادة تعيين',
  'saveBar.shortcutHint': 'Ctrl+S / ⌘S',
  'rbac.whoInput': 'إدخال العميل (WHO)',
  'rbac.wacInput': 'إدخال المقاول (WAC)',
  'rbac.ltaLocked': 'تسعيرة LTA مقفلة',
  'rbac.autoCalc': 'محسوب تلقائياً',
  'rbac.readOnlyRole': 'للقراءة فقط حسب صلاحيتك',

  // Row Audit Controls (Amend / Soft-Delete / Restore / History)
  'rowActions.actions': 'الإجراءات',
  'rowActions.amend': 'تعديل رسمي',
  'rowActions.softDelete': 'حذف آمن',
  'rowActions.restore': 'استعادة',
  'rowActions.history': 'السجل',
  'rowActions.showDeleted': 'إظهار المحذوفات',
  'rowActions.reasonLabel': 'سبب التعديل / الحذف التدقيقي',
  'rowActions.reasonPlaceholder': 'اذكر سبب إجراء التعديل الرسمي أو الحذف الآمن',
  'rowActions.beforeAfterDiff': 'معاينة الفروقات (قبل ← بعد)',
  'rowActions.lockedLtaHint': 'سعر اتفاقية اليونيسف (LRPS-9176019) مقفل تعاقدياً للقراءة فقط؛ التعديل المباشر محظور (HTTP 403)',
  'rowActions.noHistory': 'لا توجد تعديلات رسمية مسجلة لهذا العنصر حتى الآن',
  'rowActions.confirmDeleteTitle': 'تأكيد الحذف الآمن',
  'rowActions.confirmDeleteBody': 'هل تريد تنفيذ الحذف الآمن لـ «{name}»؟ يُمنع الحذف عند ارتباط العنصر بفواتير مرحلة أو بوالص موقعة، ويمكن الاستعادة عبر خيار إظهار المحذوفات',
  'empty.facilitiesTitle': 'لا توجد مرافق صحية مسجلة حالياً',
  'empty.facilitiesBody': 'ابدأ بتسجيل أول مرفق صحي متعاقد عليه أو استيراد مصنف Excel (v9) المكوّن من 6 أوراق عمل.',
  'empty.addFirstFacility': 'إضافة أول مرفق صحي',
  'empty.importV9Workbook': 'استيراد مصنف Excel (v9)',
  'matrix.copyYesterday': 'نسخ كمية الأمس',
  'matrix.quickFill': 'تعبئة سريعة للأيام المحددة',
  'matrix.yemenWeekend': 'عطلة نهاية الأسبوع (الجمعة–السبت)',
  'settings.title': 'إعدادات وضوابط مساحة العمل',
  'settings.subtitle': 'تهيئة الإعدادات الإقليمية وسعر الصرف وحدود المطابقة ومعلومات المحافظ واستعراض مصفوفة صلاحيات v9.',
};

export const TRANSLATIONS: Record<AppLocale, Record<TranslationKey, string>> = {
  en: EN,
  ar: AR,
};

export function translate(
  locale: AppLocale,
  key: TranslationKey | string,
  vars?: Record<string, string | number>,
): string {
  const table = TRANSLATIONS[locale] as Record<string, string>;
  const fallback = TRANSLATIONS.en as Record<string, string>;
  let text = table[key] ?? fallback[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}
