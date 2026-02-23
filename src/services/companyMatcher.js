const db = require('../database/db');
const Company = require('../models/Company');

// Common free email providers — leads with these domains won't create/match companies by email alone
const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'aol.com',
  'icloud.com', 'mail.com', 'protonmail.com', 'zoho.com', 'yandex.com',
  'live.com', 'msn.com', 'me.com', 'comcast.net', 'att.net',
  'verizon.net', 'sbcglobal.net', 'cox.net', 'charter.net',
  'earthlink.net', 'optonline.net', 'frontier.com', 'windstream.net',
]);

// Generic hosting/platform domains that aren't real company domains
const GENERIC_WEBSITE_DOMAINS = new Set([
  'sites.google.com', 'wix.com', 'squarespace.com', 'wordpress.com',
  'weebly.com', 'godaddy.com', 'shopify.com', 'blogspot.com',
  'tumblr.com', 'facebook.com', 'instagram.com', 'linkedin.com',
  'twitter.com', 'x.com', 'yelp.com', 'yellowpages.com',
  'bbb.org', 'manta.com', 'homeadvisor.com', 'angi.com',
  'thumbtack.com', 'nextdoor.com',
]);

/**
 * Extract domain from an email address
 * e.g. "john@acme.com" → "acme.com"
 */
function extractEmailDomain(email) {
  if (!email || !email.includes('@')) return null;
  const domain = email.split('@')[1].toLowerCase().trim();
  if (FREE_EMAIL_DOMAINS.has(domain)) return null;
  return domain || null;
}

/**
 * Extract domain from a website URL
 * e.g. "https://www.acme.com/about" → "acme.com"
 */
function extractWebsiteDomain(website) {
  if (!website) return null;
  let url = website.toLowerCase().trim();
  // Remove protocol
  url = url.replace(/^https?:\/\//, '');
  // Remove www.
  url = url.replace(/^www\./, '');
  // Remove path/query
  url = url.split('/')[0].split('?')[0];
  if (!url) return null;
  // Skip generic hosting/platform domains
  if (GENERIC_WEBSITE_DOMAINS.has(url)) return null;
  // Also check if host is a subdomain of a generic domain (e.g. sites.google.com/mysite)
  for (const gd of GENERIC_WEBSITE_DOMAINS) {
    if (url.endsWith('.' + gd) || url === gd) return null;
  }
  return url;
}

/**
 * Match a single lead to a company. Creates the company if it doesn't exist.
 * Returns the company or null if no domain could be extracted.
 */
function matchLeadToCompany(lead) {
  if (!lead) return null;
  // Already matched?
  if (lead.company_id) return Company.findById(lead.company_id);

  // Try to extract a domain — email first, then website
  const emailDomain = extractEmailDomain(lead.email);
  const websiteDomain = extractWebsiteDomain(lead.website);
  const domain = emailDomain || websiteDomain;

  // Need at least a domain or a company name to match
  if (!domain && !lead.company_name) return null;

  let company = null;

  // 1. Try matching by domain
  if (domain) {
    company = Company.findByDomain(domain);
    if (!company && emailDomain && websiteDomain && emailDomain !== websiteDomain) {
      company = Company.findByDomain(websiteDomain);
    }
  }

  // 2. Try matching by company name
  if (!company && lead.company_name) {
    company = Company.findByName(lead.company_name);
    if (company && domain && !company.domain) {
      Company.update(company.id, { domain });
    }
  }

  // 3. Create new company if no match found
  if (!company) {
    const companyName = lead.company_name || (domain ? domain.split('.')[0].charAt(0).toUpperCase() + domain.split('.')[0].slice(1) : null);
    if (!companyName) return null;

    company = Company.create({
      name: companyName,
      domain: domain || '',
      website: lead.website || (domain ? `https://${domain}` : ''),
      phone: lead.phone || '',
      email: lead.email || '',
      address: lead.address || '',
      city: lead.city || '',
      state: lead.state || '',
      industry: lead.industry || '',
      employee_count: lead.employee_count || 0,
      rating: lead.rating || 0,
      review_count: lead.review_count || 0,
    });
    console.log(`[COMPANY-MATCHER] Created company: "${company.name}" (${domain || 'no domain'})`);
  }

  // Sync lead data to company — fill any blank company fields from the lead
  const companyUpdates = {};
  if (!company.phone && lead.phone) companyUpdates.phone = lead.phone;
  if (!company.email && lead.email) companyUpdates.email = lead.email;
  if (!company.website && lead.website) companyUpdates.website = lead.website;
  if (!company.address && lead.address) companyUpdates.address = lead.address;
  if (!company.city && lead.city) companyUpdates.city = lead.city;
  if (!company.state && lead.state) companyUpdates.state = lead.state;
  if (!company.industry && lead.industry) companyUpdates.industry = lead.industry;
  if ((!company.rating || company.rating === 0) && lead.rating > 0) companyUpdates.rating = lead.rating;
  if ((!company.review_count || company.review_count === 0) && lead.review_count > 0) companyUpdates.review_count = lead.review_count;
  if (!company.domain && domain) companyUpdates.domain = domain;
  if (Object.keys(companyUpdates).length > 0) {
    company = Company.update(company.id, companyUpdates);
  }

  // Link lead to company
  db.prepare('UPDATE leads SET company_id = ?, updated_at = datetime(\'now\') WHERE id = ?').run(company.id, lead.id);
  Company.refreshLeadsCount(company.id);

  return company;
}

/**
 * Run bulk matching — find all leads without a company_id and try to match them.
 * Returns stats about the matching run.
 */
function runBulkMatch() {
  const unmatched = db.prepare(`
    SELECT * FROM leads WHERE company_id IS NULL
    ORDER BY created_at DESC
  `).all();

  let matched = 0;
  let created = 0;
  let skipped = 0;

  const existingBefore = db.prepare('SELECT COUNT(*) as c FROM companies').get().c;

  for (const lead of unmatched) {
    const company = matchLeadToCompany(lead);
    if (company) {
      matched++;
    } else {
      skipped++;
    }
  }

  const existingAfter = db.prepare('SELECT COUNT(*) as c FROM companies').get().c;
  created = existingAfter - existingBefore;

  console.log(`[COMPANY-MATCHER] Bulk match complete: ${matched} matched, ${created} new companies, ${skipped} skipped (no domain)`);

  return {
    total_processed: unmatched.length,
    matched,
    new_companies: created,
    skipped,
  };
}

/**
 * Backfill company records from their linked leads.
 * For each company, find the best lead data and fill blank company fields.
 */
function syncCompanyData() {
  const companies = db.prepare('SELECT * FROM companies').all();
  let updated = 0;

  for (const company of companies) {
    // Get the best lead for this company (highest data_completeness)
    const bestLead = db.prepare(`
      SELECT * FROM leads WHERE company_id = ?
      ORDER BY data_completeness DESC, updated_at DESC LIMIT 1
    `).get(company.id);

    if (!bestLead) continue;

    const updates = {};
    if (!company.phone && bestLead.phone) updates.phone = bestLead.phone;
    if (!company.email && bestLead.email) updates.email = bestLead.email;
    if (!company.website && bestLead.website) updates.website = bestLead.website;
    if (!company.address && bestLead.address) updates.address = bestLead.address;
    if (!company.city && bestLead.city) updates.city = bestLead.city;
    if (!company.state && bestLead.state) updates.state = bestLead.state;
    if (!company.industry && bestLead.industry) updates.industry = bestLead.industry;
    if ((!company.rating || company.rating === 0) && bestLead.rating > 0) updates.rating = bestLead.rating;
    if ((!company.review_count || company.review_count === 0) && bestLead.review_count > 0) updates.review_count = bestLead.review_count;
    if (!company.domain) {
      const d = extractEmailDomain(bestLead.email) || extractWebsiteDomain(bestLead.website);
      if (d) updates.domain = d;
    }

    if (Object.keys(updates).length > 0) {
      Company.update(company.id, updates);
      updated++;
    }
  }

  console.log(`[COMPANY-MATCHER] Sync complete: ${updated} of ${companies.length} companies updated`);
  return { total: companies.length, updated };
}

module.exports = {
  extractEmailDomain,
  extractWebsiteDomain,
  matchLeadToCompany,
  runBulkMatch,
  syncCompanyData,
};
