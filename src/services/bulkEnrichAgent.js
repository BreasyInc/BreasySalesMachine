// ============================================
// Bulk Lead Research Agent
// Chains existing scrapers to auto-enrich leads
// missing key data (website, email, rating, etc.)
// ============================================

const db = require('../database/db');
const Lead = require('../models/Lead');
const Campaign = require('../models/Campaign');
const Activity = require('../models/Activity');
const { validateLead } = require('./leadValidator');
const { detectPhoneType, checkWebsite } = require('./leadEnrichChecks');
const { matchLeadToCompany } = require('./companyMatcher');

let currentRun = null;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function addSource(existingSources, newSource) {
  const sources = (existingSources || '').split(',').filter(Boolean);
  if (!sources.includes(newSource)) sources.push(newSource);
  return sources.join(',');
}

function mergeEnrichmentData(existingJson, key, newData) {
  let enrichData = {};
  try { enrichData = JSON.parse(existingJson || '{}'); } catch (e) {}
  enrichData[key] = newData;
  return JSON.stringify(enrichData);
}

// -----------------------------------------------------------------------
// Enrich a single lead through the full pipeline
// -----------------------------------------------------------------------
async function enrichSingleLead(leadId, campaignId) {
  let lead = Lead.findById(leadId);
  if (!lead) throw new Error('Lead not found');

  const result = {
    leadId,
    fieldsUpdated: 0,
    steps: {},
    updatedFields: [],
  };

  // Skip if already fully enriched
  if (lead.data_completeness >= 80 && lead.website && lead.email) {
    result.skipped = true;
    return result;
  }

  const query = lead.company_name || '';
  const location = [lead.city, lead.state].filter(Boolean).join(', ');

  if (!query) {
    result.steps.skip = 'no_company_name';
    return result;
  }

  // --- Step 1: Google Maps ---
  try {
    const googleMaps = require('../scrapers/googleMaps');
    const results = await googleMaps.scrape({ query, location, maxResults: 1 });
    if (results.length > 0) {
      const match = results[0];
      const updates = {};
      if (match.rating && (!lead.rating || lead.rating === 0)) { updates.rating = match.rating; result.updatedFields.push('rating'); }
      if (match.review_count && (!lead.review_count || lead.review_count === 0)) { updates.review_count = match.review_count; result.updatedFields.push('review_count'); }
      if (match.website && !lead.website) { updates.website = match.website; result.updatedFields.push('website'); }
      if (match.phone && !lead.phone) { updates.phone = match.phone; result.updatedFields.push('phone'); }
      if (match.address && !lead.address) { updates.address = match.address; result.updatedFields.push('address'); }
      if (match.city && !lead.city) { updates.city = match.city; }
      if (match.state && !lead.state) { updates.state = match.state; }
      if (match.industry && !lead.industry) { updates.industry = match.industry; result.updatedFields.push('industry'); }
      updates.enrichment_sources = addSource(lead.enrichment_sources, 'google_maps');
      updates.enrichment_data = mergeEnrichmentData(lead.enrichment_data, 'google_maps', {
        name: match.company_name, rating: match.rating, review_count: match.review_count,
        address: match.address, website: match.website, phone: match.phone, source_url: match.source_url,
      });
      Lead.update(lead.id, updates);
      lead = Lead.findById(lead.id);
      result.steps.google_maps = { found: true };
      result.fieldsUpdated += result.updatedFields.length;
    } else {
      result.steps.google_maps = { found: false };
    }
  } catch (err) {
    result.steps.google_maps = { error: err.message };
  }

  // --- Step 2: Yelp ---
  try {
    const yelp = require('../scrapers/yelp');
    const results = await yelp.scrape({ term: query, location, maxResults: 1 });
    if (results.length > 0) {
      const match = results[0];
      const updates = {};
      const beforeFields = result.updatedFields.length;
      // Upgrade rating if Yelp has more reviews
      const currentReviews = parseInt(lead.review_count || 0);
      if (match.review_count && match.review_count > currentReviews) {
        updates.rating = match.rating;
        updates.review_count = match.review_count;
        if (!result.updatedFields.includes('rating')) result.updatedFields.push('rating');
        if (!result.updatedFields.includes('review_count')) result.updatedFields.push('review_count');
      }
      if (match.industry && !lead.industry) { updates.industry = match.industry; result.updatedFields.push('industry'); }
      if (match.website && !lead.website) { updates.website = match.website; result.updatedFields.push('website'); }
      if (match.phone && !lead.phone) { updates.phone = match.phone; result.updatedFields.push('phone'); }
      updates.enrichment_sources = addSource(lead.enrichment_sources, 'yelp');
      updates.enrichment_data = mergeEnrichmentData(lead.enrichment_data, 'yelp', {
        name: match.company_name, rating: match.rating, review_count: match.review_count,
        categories: match.industry, website: match.website, phone: match.phone, source_url: match.source_url,
      });
      Lead.update(lead.id, updates);
      lead = Lead.findById(lead.id);
      result.steps.yelp = { found: true };
      result.fieldsUpdated += (result.updatedFields.length - beforeFields);
    } else {
      result.steps.yelp = { found: false };
    }
  } catch (err) {
    result.steps.yelp = { error: err.message };
  }

  // --- Step 3: Yellow Pages ---
  if (location) {
    try {
      const yellowPages = require('../scrapers/yellowPages');
      const results = await yellowPages.scrape({ query, location, maxResults: 1 });
      if (results.length > 0) {
        const match = results[0];
        const updates = {};
        const beforeFields = result.updatedFields.length;
        if (match.website && !lead.website) { updates.website = match.website; result.updatedFields.push('website'); }
        if (match.phone && !lead.phone) { updates.phone = match.phone; result.updatedFields.push('phone'); }
        if (match.address && !lead.address) { updates.address = match.address; result.updatedFields.push('address'); }
        updates.enrichment_sources = addSource(lead.enrichment_sources, 'yellow_pages');
        updates.enrichment_data = mergeEnrichmentData(lead.enrichment_data, 'yellow_pages', {
          name: match.company_name, phone: match.phone, address: match.address,
          categories: match.industry, website: match.website, source_url: match.source_url,
        });
        Lead.update(lead.id, updates);
        lead = Lead.findById(lead.id);
        result.steps.yellow_pages = { found: true };
        result.fieldsUpdated += (result.updatedFields.length - beforeFields);
      } else {
        result.steps.yellow_pages = { found: false };
      }
    } catch (err) {
      result.steps.yellow_pages = { error: err.message };
    }
  }

  // --- Step 4: Website scrape (if website now exists) ---
  lead = Lead.findById(lead.id); // refresh
  if (lead.website) {
    try {
      const { scrapeBusinessWebsite } = require('./websiteScraper');
      const wsResult = await scrapeBusinessWebsite(lead.website);
      if (!wsResult.error) {
        const updates = {};
        const beforeFields = result.updatedFields.length;
        if (wsResult.emails.length > 0 && !lead.email) {
          updates.email = wsResult.emails[0];
          result.updatedFields.push('email');
        }
        if (wsResult.owner_name) {
          const parts = wsResult.owner_name.split(/\s+/);
          if (!lead.first_name && !lead.last_name && parts.length >= 2) {
            updates.first_name = parts[0];
            updates.last_name = parts.slice(1).join(' ');
            result.updatedFields.push('owner_name');
          }
        }
        if (wsResult.services.length > 0 && !lead.service_type) {
          updates.service_type = wsResult.services[0];
          result.updatedFields.push('service_type');
        }
        if (wsResult.phones.length > 0 && !lead.phone) {
          updates.phone = wsResult.phones[0];
          result.updatedFields.push('phone');
        }
        updates.enrichment_sources = addSource(lead.enrichment_sources, 'website_scrape');
        updates.enrichment_data = mergeEnrichmentData(lead.enrichment_data, 'website_scrape', {
          emails: wsResult.emails, owner_name: wsResult.owner_name,
          services: wsResult.services, social_links: wsResult.social_links,
          phones: wsResult.phones, description: wsResult.description,
          scraped_at: new Date().toISOString(),
        });
        Lead.update(lead.id, updates);
        lead = Lead.findById(lead.id);
        result.steps.website_scrape = { found: true, emails: wsResult.emails.length, services: wsResult.services.length };
        result.fieldsUpdated += (result.updatedFields.length - beforeFields);
      } else {
        result.steps.website_scrape = { found: false, error: wsResult.error };
      }
    } catch (err) {
      result.steps.website_scrape = { error: err.message };
    }
  }

  // --- Step 5: Phone type detection ---
  if (lead.phone && !lead.phone_line_type) {
    try {
      const phoneType = await detectPhoneType(lead.phone);
      Lead.update(lead.id, { phone_line_type: phoneType });
      lead = Lead.findById(lead.id);
      result.steps.phone_check = { type: phoneType };
    } catch (err) {
      result.steps.phone_check = { error: err.message };
    }
  }

  // --- Step 6: Website reachability ---
  if (lead.website && (!lead.website_status || lead.website_status === '')) {
    try {
      const wsCheck = await checkWebsite(lead.website);
      Lead.update(lead.id, { website_status: wsCheck.live ? 'live' : 'dead' });
      lead = Lead.findById(lead.id);
      result.steps.website_check = { live: wsCheck.live };
    } catch (err) {
      result.steps.website_check = { error: err.message };
    }
  }

  // --- Step 7: Recalculate quality score ---
  try {
    const nicheConfig = Campaign.getNicheConfig(campaignId || lead.campaign_id || 1);
    const sources = (lead.enrichment_sources || '').split(',').filter(Boolean);
    const validation = validateLead({
      company_name: lead.company_name || '', phone: lead.phone || '',
      email: lead.email || '', city: lead.city || '', state: lead.state || '',
      industry: lead.industry || '', service_type: lead.service_type || '',
      website: lead.website || '', rating: lead.rating,
      review_count: lead.review_count, address: lead.address || '',
      employee_count: lead.employee_count,
    }, {
      nicheConfig,
      enrichmentData: {
        source_count: sources.length,
        phone_line_type: lead.phone_line_type || '',
        website_live: lead.website_status === 'live',
      },
    });
    Lead.update(lead.id, {
      quality_score: validation.quality_score,
      qualification_grade: validation.qualification_grade,
      data_completeness: validation.data_completeness,
    });
    result.steps.finalize = { score: validation.quality_score, grade: validation.qualification_grade, completeness: validation.data_completeness };
  } catch (err) {
    result.steps.finalize = { error: err.message };
  }

  // --- Step 8: Company matching ---
  try {
    lead = Lead.findById(lead.id);
    const company = matchLeadToCompany(lead);
    result.steps.company_match = company ? { name: company.name } : { matched: false };
  } catch (err) {
    result.steps.company_match = { error: err.message };
  }

  // Log activity
  try {
    const sourcesFound = Object.keys(result.steps).filter(k => result.steps[k]?.found).length;
    Activity.create({
      lead_id: lead.id,
      type: 'note_added',
      channel: 'system',
      content: `Research agent: ${result.updatedFields.length} fields updated (${result.updatedFields.join(', ') || 'none'}) from ${sourcesFound} source(s)`,
    });
  } catch (e) { /* ignore activity logging failures */ }

  return result;
}

// -----------------------------------------------------------------------
// Run bulk enrichment pipeline
// -----------------------------------------------------------------------
async function runBulkEnrichment(options, emitFn) {
  if (currentRun) throw new Error('Enrichment already running');

  const emit = emitFn || (() => {});

  // Resolve lead IDs
  let leadIds;
  if (options.leadIds && options.leadIds.length > 0) {
    leadIds = options.leadIds;
  } else {
    const q = options.query || { maxCompleteness: 50, limit: 200 };
    const rows = db.prepare(`
      SELECT id FROM leads
      WHERE status NOT IN ('do_not_call', 'bad_data', 'skipped', 'duplicate')
        AND (data_completeness < ? OR data_completeness IS NULL OR data_completeness = 0)
        AND (enrichment_sources IS NULL OR enrichment_sources = ''
             OR enrichment_sources NOT LIKE '%google_maps%')
      ORDER BY created_at DESC
      LIMIT ?
    `).all(q.maxCompleteness || 50, q.limit || 200);
    leadIds = rows.map(r => r.id);
  }

  if (leadIds.length === 0) {
    emit({ type: 'done', total: 0, completed: 0, updated: 0, failed: 0, fieldsFound: {} });
    return;
  }

  currentRun = {
    id: Date.now(),
    total: leadIds.length,
    completed: 0,
    updated: 0,
    failed: 0,
    cancelled: false,
    startedAt: new Date().toISOString(),
    fieldsFound: { website: 0, email: 0, rating: 0, owner_name: 0, address: 0 },
  };

  const campaignId = options.campaignId || 1;
  const delayMs = options.delayMs || 2000;

  console.log(`[RESEARCH-AGENT] Starting bulk enrichment of ${leadIds.length} leads`);

  for (const leadId of leadIds) {
    if (currentRun.cancelled) break;

    try {
      const result = await enrichSingleLead(leadId, campaignId);
      currentRun.completed++;

      if (result.skipped) {
        emit({ type: 'progress', ...currentRun, leadId, status: 'skipped' });
      } else if (result.updatedFields.length > 0) {
        currentRun.updated++;
        // Track fields found
        for (const f of result.updatedFields) {
          if (currentRun.fieldsFound[f] !== undefined) currentRun.fieldsFound[f]++;
        }
        emit({ type: 'progress', ...currentRun, leadId, status: 'ok', updatedFields: result.updatedFields });
      } else {
        emit({ type: 'progress', ...currentRun, leadId, status: 'ok', updatedFields: [] });
      }
    } catch (err) {
      currentRun.completed++;
      currentRun.failed++;
      emit({ type: 'progress', ...currentRun, leadId, status: 'error', error: err.message });
    }

    if (!currentRun.cancelled) await sleep(delayMs);
  }

  const summary = { ...currentRun };
  console.log(`[RESEARCH-AGENT] Complete: ${summary.completed} processed, ${summary.updated} updated, ${summary.failed} failed`);
  emit({ type: 'done', ...summary });
  currentRun = null;
}

function getRunStatus() {
  return currentRun;
}

function cancelRun() {
  if (currentRun) currentRun.cancelled = true;
}

module.exports = {
  runBulkEnrichment,
  enrichSingleLead,
  getRunStatus,
  cancelRun,
};
