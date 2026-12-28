// ===========================================================================
// SITE ACCESS - the per-lot sign-in log (prevailing wage step 4)
//
// A QR code per lot, not one at the entrance: a 31-lot subdivision has no
// gate, and a code at each house yields worker -> sub -> LOT -> hours, which
// lines up with the cost codes and the Gantt for free.
//
// This is an ACCESS LOG, not a time clock. The subcontractor is the employer
// and their payroll is the legal record. The log exists to contradict a
// payroll that omits people, which is the single most cited violation in this
// domain - not to compute anyone's pay.
//
// Two routers are exported:
//   siteRouter        mounted at /site-access, authenticated
//   publicSiteRouter  mounted at /site, NO AUTH - the worker scanning a code
//                     has no account and never will. The token IS the
//                     credential, so every public handler re-derives scope
//                     from the token and trusts nothing in the body.
// ===========================================================================
const express  = require('express');
const crypto   = require('crypto');
const { supabaseAdmin } = require('../lib/supabase');
const { requireAuth, requireRole } = require('../middleware/auth');

const siteRouter       = express.Router();
const publicSiteRouter = express.Router();

// A scan left open overnight is the norm, not the exception - within two weeks
// half the days will have no out-scan. Rather than run a job to close them
// (this API has no scheduler), an open scan older than the limit is REPORTED
// as auto-closed and flagged. Nothing is written, so the moment someone
// supplies the real out time it wins, and changing the limit re-reads history
// correctly instead of leaving old rows wrong.
const DEFAULT_AUTO_CLOSE_HOURS = 12;

function deriveHours(scan, autoCloseHours){
  const limit = Number(autoCloseHours) > 0 ? Number(autoCloseHours) : DEFAULT_AUTO_CLOSE_HOURS;
  const inAt  = scan.in_at ? new Date(scan.in_at) : null;
  if(!inAt) return { hours: 0, out_at: null, out_method: null, auto_closed: false };
  if(scan.out_at){
    const outAt = new Date(scan.out_at);
    return {
      hours: Math.max(0, (outAt - inAt) / 3600000),
      out_at: scan.out_at,
      out_method: scan.out_method || 'qr',
      auto_closed: false,
    };
  }
  const cap = new Date(inAt.getTime() + limit * 3600000);
  if(new Date() > cap){
    return { hours: limit, out_at: cap.toISOString(), out_method: 'auto', auto_closed: true };
  }
  // Still on site. Hours so far, but not presented as a finished day.
  return { hours: Math.max(0, (new Date() - inAt) / 3600000), out_at: null,
           out_method: null, auto_closed: false, open: true };
}

// A scan at 6:30pm in Texas is 00:30 UTC the NEXT day, so a UTC work_date
// would file half of every evening on tomorrow's certified payroll. Rather
// than add a timezone column, the page sends its own local date and the
// server sanity-checks it against now: a real worker's phone is within a day
// of correct, and anything further out falls back to UTC.
function workDateFrom(src){
  const given = String((src && src.local_date) || '').trim();
  if(/^\d{4}-\d{2}-\d{2}$/.test(given)){
    const g = new Date(given + 'T12:00:00Z');
    if(!isNaN(g) && Math.abs(g - new Date()) < 36 * 3600000) return given;
  }
  return new Date().toISOString().slice(0, 10);
}

function jobScope(q){
  const group_id   = q.group_id   ? String(q.group_id).trim()   : null;
  const project_id = q.project_id ? String(q.project_id).trim() : null;
  if(!!group_id === !!project_id) return null;
  return { group_id, project_id };
}

// Every lot of a job, as project ids. A development's lots are its
// lot_group_members; a standalone build is its own single lot.
async function jobLots(scope){
  if(scope.project_id) return [scope.project_id];
  const { data, error } = await supabaseAdmin
    .from('lot_group_members').select('project_id').eq('group_id', scope.group_id);
  if(error) return [];
  return [...new Set((data || []).map(function(m){ return m.project_id; }).filter(Boolean))];
}

async function autoCloseHoursFor(scope){
  let q = supabaseAdmin.from('pw_coverage').select('auto_close_hours');
  q = scope.group_id ? q.eq('group_id', scope.group_id) : q.eq('project_id', scope.project_id);
  const { data } = await q;
  const v = data && data.length ? data[0].auto_close_hours : null;
  return Number(v) > 0 ? Number(v) : DEFAULT_AUTO_CLOSE_HOURS;
}

// ---------------------------------------------------------------------------
// BUILDER
// ---------------------------------------------------------------------------

// GET /site-access/tokens?group_id=…|project_id=…
siteRouter.get('/tokens', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    const scope = jobScope(req.query);
    if(!scope) return res.status(400).json({ error: 'Pass exactly one of group_id or project_id' });
    const lots = await jobLots(scope);
    if(!lots.length) return res.json([]);

    const { data, error } = await supabaseAdmin.from('pw_site_tokens')
      .select('id, project_id, group_id, label, token, posted_at, revoked_at, created_at, ' +
              'projects(id, name, address)')
      .eq('company_id', req.companyId).in('project_id', lots)
      .is('revoked_at', null)
      .order('label');
    if(error) return res.status(400).json({ error: error.message });
    res.json(data || []);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// POST /site-access/tokens/ensure  { group_id | project_id }
// One request for every lot. Thirty-one separate POSTs is how the rate limiter
// got hit in December; bulk by default.
siteRouter.post('/tokens/ensure', requireAuth, requireRole('owner','builder'), async (req, res) => {
  try {
    const scope = jobScope(req.body);
    if(!scope) return res.status(400).json({ error: 'Pass exactly one of group_id or project_id' });
    const lots = await jobLots(scope);
    if(!lots.length) return res.status(400).json({ error: 'That job has no lots yet' });

    const { data: existing } = await supabaseAdmin.from('pw_site_tokens')
      .select('project_id').eq('company_id', req.companyId)
      .in('project_id', lots).is('revoked_at', null);
    const have = new Set((existing || []).map(function(t){ return t.project_id; }));
    const need = lots.filter(function(p){ return !have.has(p); });
    if(!need.length) return res.json({ created: 0, total: lots.length });

    const { data: projects } = await supabaseAdmin
      .from('projects').select('id, name').in('id', need);
    const nameOf = {};
    (projects || []).forEach(function(p){ nameOf[p.id] = p.name || 'Lot'; });

    const rows = need.map(function(pid){
      return {
        company_id: req.companyId,
        project_id: pid,
        group_id:   scope.group_id || null,
        label:      nameOf[pid] || 'Lot',
        // 16 bytes, same as the RFP public token. This is the only credential
        // standing between a passer-by and the sign-in page, so it is not a
        // short code someone can type at a guess.
        token:      crypto.randomBytes(16).toString('hex'),
      };
    });
    const { data, error } = await supabaseAdmin.from('pw_site_tokens').insert(rows).select('id');
    if(error) return res.status(400).json({ error: error.message });
    res.json({ created: (data || []).length, total: lots.length });
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// POST /site-access/tokens/:id/revoke
siteRouter.post('/tokens/:id/revoke', requireAuth, requireRole('owner','builder'), async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('pw_site_tokens')
      .update({ revoked_at: new Date().toISOString() })
      .eq('id', req.params.id).eq('company_id', req.companyId)
      .is('revoked_at', null).select('id');
    if(error) return res.status(400).json({ error: error.message });
    if(!data || !data.length) return res.status(404).json({ error: 'That code was not found, or is already revoked' });
    res.json({ ok: true });
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// GET /site-access/log?group_id=…|project_id=…[&from=&to=&lot=]
siteRouter.get('/log', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    const scope = jobScope(req.query);
    if(!scope) return res.status(400).json({ error: 'Pass exactly one of group_id or project_id' });
    const lots = await jobLots(scope);
    if(!lots.length) return res.json({ scans: [], auto_close_hours: DEFAULT_AUTO_CLOSE_HOURS });

    let q = supabaseAdmin.from('pw_site_scans')
      .select('id, project_id, crew_id, contractor_id, work_date, in_at, out_at, ' +
              'in_method, out_method, device_hash, note, ' +
              'pw_crew(id, worker_name, crew_label, default_classification_id), ' +
              'contractors(id, company_name, trade), projects(id, name)')
      .eq('company_id', req.companyId)
      .in('project_id', req.query.lot ? [String(req.query.lot)] : lots);
    if(req.query.from) q = q.gte('work_date', String(req.query.from));
    if(req.query.to)   q = q.lte('work_date', String(req.query.to));

    const { data, error } = await q.order('work_date', { ascending: false }).order('in_at');
    if(error) return res.status(400).json({ error: error.message });

    const hrs = await autoCloseHoursFor(scope);
    res.json({
      auto_close_hours: hrs,
      scans: (data || []).map(function(s){ return Object.assign({}, s, deriveHours(s, hrs)); }),
    });
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// POST /site-access/scans  - the man with no phone, entered by hand.
// Stored with in_method 'manual' on purpose: it is visibly weaker evidence
// than a scan, and a sub whose crew is mostly hand-entered is a pattern worth
// seeing rather than hiding.
siteRouter.post('/scans', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    const crewId  = String(req.body.crew_id || '').trim();
    const lotId   = String(req.body.project_id || '').trim();
    const workDay = String(req.body.work_date || '').trim();
    if(!crewId || !lotId) return res.status(400).json({ error: 'A worker and a lot are required' });
    if(!/^\d{4}-\d{2}-\d{2}$/.test(workDay)) return res.status(400).json({ error: 'work_date must be YYYY-MM-DD' });

    const { data: worker } = await supabaseAdmin.from('pw_crew')
      .select('id, company_id, contractor_id, group_id, project_id, removed_at')
      .eq('id', crewId).maybeSingle();
    if(!worker || worker.company_id !== req.companyId){
      return res.status(404).json({ error: 'That worker is not on this job' });
    }
    if(worker.removed_at) return res.status(400).json({ error: 'That worker has come off the job' });

    const row = {
      company_id:    req.companyId,
      project_id:    lotId,
      group_id:      worker.group_id || null,
      crew_id:       crewId,
      contractor_id: worker.contractor_id,
      work_date:     workDay,
      in_at:         req.body.in_at  || new Date(workDay + 'T12:00:00Z').toISOString(),
      out_at:        req.body.out_at || null,
      in_method:     'manual',
      out_method:    req.body.out_at ? 'manual' : null,
      added_by:      req.userId,
      note:          String(req.body.note || '').trim().slice(0, 300) || null,
    };
    const { data, error } = await supabaseAdmin.from('pw_site_scans').insert(row).select('id');
    if(error) return res.status(400).json({ error: error.message });
    if(!data || !data.length) return res.status(500).json({ error: 'The entry was accepted but nothing was stored.' });
    res.status(201).json(data[0]);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// GET /site-access/my-log - a sub's own crew, in the contractor portal.
siteRouter.get('/my-log', requireAuth, requireRole('contractor'), async (req, res) => {
  try {
    const scope = jobScope(req.query);
    if(!scope) return res.status(400).json({ error: 'Pass exactly one of group_id or project_id' });

    const { data: mine } = await supabaseAdmin
      .from('contractors').select('id').eq('user_id', req.userId);
    if(!mine || !mine.length) return res.json({ scans: [], auto_close_hours: DEFAULT_AUTO_CLOSE_HOURS });
    const ids = mine.map(function(c){ return c.id; });

    const lots = await jobLots(scope);
    if(!lots.length) return res.json({ scans: [], auto_close_hours: DEFAULT_AUTO_CLOSE_HOURS });

    let q = supabaseAdmin.from('pw_site_scans')
      .select('id, project_id, crew_id, work_date, in_at, out_at, in_method, out_method, ' +
              'pw_crew(id, worker_name, crew_label), projects(id, name)')
      .in('contractor_id', ids).in('project_id', lots);
    if(req.query.from) q = q.gte('work_date', String(req.query.from));
    if(req.query.to)   q = q.lte('work_date', String(req.query.to));

    const { data, error } = await q.order('work_date', { ascending: false }).order('in_at');
    if(error) return res.status(400).json({ error: error.message });
    const hrs = await autoCloseHoursFor(scope);
    res.json({
      auto_close_hours: hrs,
      scans: (data || []).map(function(s){ return Object.assign({}, s, deriveHours(s, hrs)); }),
    });
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// ---------------------------------------------------------------------------
// PUBLIC - the worker at the lot. No account, no token header; the QR is it.
// ---------------------------------------------------------------------------

async function liveToken(tok){
  const { data } = await supabaseAdmin.from('pw_site_tokens')
    .select('id, company_id, project_id, group_id, label, revoked_at, projects(id, name)')
    .eq('token', String(tok || '')).maybeSingle();
  if(!data || data.revoked_at) return null;
  return data;
}

// GET /site/:token - what this code is for, and who works here.
// Deliberately returns SUBCONTRACTORS only. Worker names come one sub at a
// time from the next call, and no identifying number is ever sent: anyone can
// photograph a code taped to a stud, so this page must not be a roster dump.
publicSiteRouter.get('/:token', async (req, res) => {
  try {
    const t = await liveToken(req.params.token);
    if(!t) return res.status(404).json({ error: 'This code is not active' });

    const scopeCol = t.group_id ? { group_id: t.group_id } : { project_id: t.project_id };
    let cq = supabaseAdmin.from('pw_crew').select('contractor_id, contractors(id, company_name, trade)')
      .is('removed_at', null);
    cq = t.group_id ? cq.eq('group_id', t.group_id) : cq.eq('project_id', t.project_id);
    const { data: crew } = await cq;

    const subs = {};
    (crew || []).forEach(function(w){
      const c = w.contractors;
      if(c && !subs[c.id]) subs[c.id] = { id: c.id, company_name: c.company_name, trade: c.trade || '' };
    });

    let pw = false;
    let covq = supabaseAdmin.from('pw_coverage').select('id');
    covq = t.group_id ? covq.eq('group_id', t.group_id) : covq.eq('project_id', t.project_id);
    const { data: cov } = await covq;
    pw = !!(cov && cov.length);

    res.json({
      lot:   { label: t.label, name: (t.projects && t.projects.name) || t.label },
      prevailing_wage: pw,
      contractors: Object.keys(subs).map(function(k){ return subs[k]; })
        .sort(function(a, b){ return String(a.company_name).localeCompare(String(b.company_name)); }),
    });
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// GET /site/:token/crew?contractor_id=…
publicSiteRouter.get('/:token/crew', async (req, res) => {
  try {
    const t = await liveToken(req.params.token);
    if(!t) return res.status(404).json({ error: 'This code is not active' });
    const cid = String(req.query.contractor_id || '').trim();
    if(!cid) return res.status(400).json({ error: 'Pick a subcontractor first' });

    // Names and language only. worker_id_last4 never leaves the builder side.
    let q = supabaseAdmin.from('pw_crew')
      .select('id, worker_name, crew_label, preferred_language')
      .eq('contractor_id', cid).is('removed_at', null);
    q = t.group_id ? q.eq('group_id', t.group_id) : q.eq('project_id', t.project_id);
    const { data, error } = await q.order('worker_name');
    if(error) return res.status(400).json({ error: error.message });

    // Who is already signed in here today, so the page can offer the right button.
    const today = workDateFrom(req.query);
    const { data: open } = await supabaseAdmin.from('pw_site_scans')
      .select('crew_id, in_at').eq('project_id', t.project_id)
      .eq('work_date', today).is('out_at', null);
    const onSite = {};
    (open || []).forEach(function(s){ onSite[s.crew_id] = s.in_at; });

    res.json((data || []).map(function(w){
      return Object.assign({}, w, { on_site_since: onSite[w.id] || null });
    }));
  } catch(e){ res.status(500).json({ error: e.message }); }
});

async function resolveWorker(t, crewId){
  const { data } = await supabaseAdmin.from('pw_crew')
    .select('id, company_id, contractor_id, group_id, project_id, removed_at, worker_name')
    .eq('id', String(crewId || '')).maybeSingle();
  if(!data || data.removed_at) return null;
  // The worker must belong to THIS job. A crew id from another job is not a
  // valid sign-in here even though it is a real worker somewhere.
  if(t.group_id ? data.group_id !== t.group_id : data.project_id !== t.project_id) return null;
  return data;
}

// POST /site/:token/in   { crew_id, device_hash }
publicSiteRouter.post('/:token/in', async (req, res) => {
  try {
    const t = await liveToken(req.params.token);
    if(!t) return res.status(404).json({ error: 'This code is not active' });
    const w = await resolveWorker(t, req.body.crew_id);
    if(!w) return res.status(404).json({ error: 'That worker is not registered on this job' });

    const today = workDateFrom(req.body);
    const { data: already } = await supabaseAdmin.from('pw_site_scans')
      .select('id, in_at').eq('crew_id', w.id).eq('project_id', t.project_id)
      .eq('work_date', today).is('out_at', null).maybeSingle();
    if(already) return res.json({ ok: true, already_in: true, in_at: already.in_at });

    const row = {
      company_id:    t.company_id,
      project_id:    t.project_id,
      group_id:      t.group_id || null,
      token_id:      t.id,
      crew_id:       w.id,
      contractor_id: w.contractor_id,
      work_date:     today,
      in_at:         new Date().toISOString(),
      in_method:     'qr',
      // The phone that scanned. A soft signal only: several workers signed in
      // repeatedly from one device is the obvious attack, and it is flagged as
      // a pattern rather than blocked - blocking it would just push the crew
      // leader to borrow phones.
      device_hash:   String(req.body.device_hash || '').trim().slice(0, 64) || null,
    };
    const { data, error } = await supabaseAdmin.from('pw_site_scans').insert(row).select('id, in_at');
    if(error) return res.status(400).json({ error: error.message });
    if(!data || !data.length) return res.status(500).json({ error: 'Sign-in was accepted but nothing was stored.' });
    res.status(201).json({ ok: true, worker_name: w.worker_name, in_at: data[0].in_at });
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// POST /site/:token/out  { crew_id, device_hash }
publicSiteRouter.post('/:token/out', async (req, res) => {
  try {
    const t = await liveToken(req.params.token);
    if(!t) return res.status(404).json({ error: 'This code is not active' });
    const w = await resolveWorker(t, req.body.crew_id);
    if(!w) return res.status(404).json({ error: 'That worker is not registered on this job' });

    const today = workDateFrom(req.body);
    const { data, error } = await supabaseAdmin.from('pw_site_scans')
      .update({ out_at: new Date().toISOString(), out_method: 'qr' })
      .eq('crew_id', w.id).eq('project_id', t.project_id)
      .eq('work_date', today).is('out_at', null)
      .select('id, in_at, out_at');
    if(error) return res.status(400).json({ error: error.message });
    // An update that matches nothing returns NO error in Supabase, so the
    // empty result is the only way to know they were never signed in.
    if(!data || !data.length) return res.status(409).json({ error: 'You are not signed in here today' });
    res.json({ ok: true, worker_name: w.worker_name, out_at: data[0].out_at });
  } catch(e){ res.status(500).json({ error: e.message }); }
});

module.exports = { siteRouter, publicSiteRouter };
