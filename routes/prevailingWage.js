const express = require('express');
const router  = express.Router();
const { supabaseAdmin } = require('../lib/supabase');
const { requireAuth, requireRole } = require('../middleware/auth');

// Prevailing wage — the wage determination and its classifications.
//
// A determination is company-level and reusable: one development is covered by
// one determination, but a builder working several public jobs holds several.
// Rates are stored exactly as published (base and fringe kept apart, because
// every Davis-Bacon check needs them separately — overtime multiplies the base
// and not the fringe).
//
// Nothing here decides coverage. That is pw_coverage, which comes next.

const TYPES = ['residential', 'building', 'heavy', 'highway'];

function cleanHeader(body){
  const t = String(body.construction_type || 'residential').toLowerCase();
  return {
    wd_number:         String(body.wd_number == null ? '' : body.wd_number).trim().slice(0, 64),
    mod_number:        Math.max(0, parseInt(body.mod_number, 10) || 0),
    construction_type: TYPES.includes(t) ? t : 'residential',
    decision_date:     body.decision_date || null,
    source_url:        String(body.source_url == null ? '' : body.source_url).trim().slice(0, 500) || null,
    active:            body.active === false ? false : true,
  };
}

// GET /wage-determinations — all of this company's, newest first
router.get('/', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('wage_determinations')
      .select('*, wage_classifications(id)')
      .eq('company_id', req.companyId)
      .order('created_at', { ascending: false });
    if(error) return res.status(400).json({ error: error.message });

    // Hand back a count rather than the ids; the list view only needs the number.
    res.json((data || []).map(d => {
      const n = (d.wage_classifications || []).length;
      delete d.wage_classifications;
      return Object.assign(d, { classification_count: n });
    }));
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// ---------------------------------------------------------------------------
// Coverage: which work is subject to a determination.
//
// Declared BEFORE the '/:id' routes on purpose. Express matches in the order
// routes are declared and '/:id' matches any single segment, so '/coverage'
// would be read as a determination id called "coverage" if it came second.
// ---------------------------------------------------------------------------

function coverageScope(q){
  const group_id   = q.group_id   ? String(q.group_id).trim()   : null;
  const project_id = q.project_id ? String(q.project_id).trim() : null;
  if(!!group_id === !!project_id) return null;   // exactly one, never both
  return { group_id, project_id };
}

// GET /wage-determinations/coverage?group_id=… | ?project_id=…
router.get('/coverage', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    const scope = coverageScope(req.query);
    if(!scope) return res.status(400).json({ error: 'Pass exactly one of group_id or project_id' });

    let q = supabaseAdmin.from('pw_coverage')
      .select('*, wage_determinations(id, wd_number, mod_number, construction_type, source_url, wage_classifications(id, title, base_rate, fringe_rate, sort_order))')
      .eq('company_id', req.companyId);
    q = scope.group_id ? q.eq('group_id', scope.group_id) : q.eq('project_id', scope.project_id);

    const { data, error } = await q.maybeSingle();
    if(error) return res.status(400).json({ error: error.message });
    if(!data) return res.json(null);          // not covered is an answer, not an error

    const wd = data.wage_determinations;
    if(wd && Array.isArray(wd.wage_classifications)){
      wd.wage_classifications.sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
    }
    res.json(data);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// PUT /wage-determinations/coverage — mark covered, or change the terms
router.put('/coverage', requireAuth, requireRole('owner','builder'), async (req, res) => {
  try {
    const scope = coverageScope(req.body);
    if(!scope) return res.status(400).json({ error: 'Pass exactly one of group_id or project_id' });

    const wdId = String(req.body.wd_id || '').trim();
    if(!wdId) return res.status(400).json({ error: 'Pick a wage determination' });

    // The determination has to be this company's, or coverage becomes a way to
    // read another company's rates.
    const { data: wd, error: wdErr } = await supabaseAdmin
      .from('wage_determinations').select('id')
      .eq('id', wdId).eq('company_id', req.companyId).maybeSingle();
    if(wdErr) return res.status(400).json({ error: wdErr.message });
    if(!wd)   return res.status(404).json({ error: 'Wage determination not found' });

    const row = {
      company_id:         req.companyId,
      group_id:           scope.group_id,
      project_id:         scope.project_id,
      wd_id:              wdId,
      agency_name:        String(req.body.agency_name || '').trim().slice(0, 200) || null,
      funding_source:     String(req.body.funding_source || '').trim().slice(0, 200) || null,
      requires_weekly_cp: req.body.requires_weekly_cp === false ? false : true,
      cp_gate:            req.body.cp_gate === 'warn' ? 'warn' : 'block',
      contract_date:      req.body.contract_date || null,
      lock_in_date:       req.body.lock_in_date  || null,
    };

    const onConflict = scope.group_id ? 'group_id' : 'project_id';
    const { data, error } = await supabaseAdmin
      .from('pw_coverage').upsert(row, { onConflict }).select('*');
    if(error) return res.status(400).json({ error: error.message });
    if(!data || !data.length){
      return res.status(500).json({ error: 'The coverage row was accepted but nothing was stored.' });
    }
    res.json(data[0]);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// DELETE /wage-determinations/coverage?group_id=… — no longer covered
router.delete('/coverage', requireAuth, requireRole('owner','builder'), async (req, res) => {
  try {
    const scope = coverageScope(req.query);
    if(!scope) return res.status(400).json({ error: 'Pass exactly one of group_id or project_id' });

    let q = supabaseAdmin.from('pw_coverage').delete().eq('company_id', req.companyId);
    q = scope.group_id ? q.eq('group_id', scope.group_id) : q.eq('project_id', scope.project_id);
    const { error } = await q;
    if(error) return res.status(400).json({ error: error.message });
    res.json({ success: true });
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// ---------------------------------------------------------------------------
// Crew roster: who each sub may put on this job.
//
// Declared before '/:id' for the same reason /coverage is - Express matches in
// declaration order and '/:id' swallows any single literal segment.
//
// A roster entry is never deleted. Removing a worker stamps removed_at, so
// "who was on site in March" stays answerable after they leave.
// ---------------------------------------------------------------------------

const CREW_SELECT =
  'id, group_id, project_id, contractor_id, worker_name, worker_id_last4, ' +
  'crew_label, preferred_language, default_classification_id, pay_basis, is_apprentice, ' +
  'apprentice_program, added_at, removed_at, note, ' +
  'contractors(id, company_name, trade), ' +
  'wage_classifications(id, title, base_rate, fringe_rate)';

function crewScope(q){
  const group_id   = q.group_id   ? String(q.group_id).trim()   : null;
  const project_id = q.project_id ? String(q.project_id).trim() : null;
  if(!!group_id === !!project_id) return null;
  return { group_id, project_id };
}

// GET /wage-determinations/crew?group_id=… [&include_removed=1]
router.get('/crew', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    const scope = crewScope(req.query);
    if(!scope) return res.status(400).json({ error: 'Pass exactly one of group_id or project_id' });

    let q = supabaseAdmin.from('pw_crew').select(CREW_SELECT).eq('company_id', req.companyId);
    q = scope.group_id ? q.eq('group_id', scope.group_id) : q.eq('project_id', scope.project_id);
    if(req.query.include_removed !== '1') q = q.is('removed_at', null);

    const { data, error } = await q
      .order('crew_label', { ascending: true, nullsFirst: true })
      .order('worker_name');
    if(error) return res.status(400).json({ error: error.message });
    res.json(data || []);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

function cleanWorker(body){
  const lang  = String(body.preferred_language || 'en').toLowerCase();
  const basis = String(body.pay_basis || 'hourly').toLowerCase();
  const last4 = String(body.worker_id_last4 == null ? '' : body.worker_id_last4).trim();
  return {
    worker_name:        String(body.worker_name == null ? '' : body.worker_name).trim().slice(0, 160),
    // Last four digits only. Anything longer is almost certainly a whole SSN
    // being pasted in, and that must never land in this table.
    worker_id_last4:    /^[0-9]{4}$/.test(last4) ? last4 : null,
    crew_label:         String(body.crew_label || '').trim().slice(0, 80) || null,
    preferred_language: ['en','es'].includes(lang) ? lang : 'en',
    pay_basis:          ['hourly','salary','piece'].includes(basis) ? basis : 'hourly',
    is_apprentice:      body.is_apprentice === true,
    apprentice_program: String(body.apprentice_program || '').trim().slice(0, 200) || null,
    default_classification_id: body.default_classification_id || null,
    note:               String(body.note || '').trim().slice(0, 500) || null,
    _last4_raw:         last4,
  };
}

// POST /wage-determinations/crew
router.post('/crew', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    const scope = crewScope(req.body);
    if(!scope) return res.status(400).json({ error: 'Pass exactly one of group_id or project_id' });

    const w = cleanWorker(req.body);
    if(!w.worker_name) return res.status(400).json({ error: 'A worker name is required' });
    if(w._last4_raw && !w.worker_id_last4){
      return res.status(400).json({
        error: 'The ID field takes the LAST FOUR digits of the SSN only, nothing longer.',
      });
    }
    delete w._last4_raw;

    const contractorId = String(req.body.contractor_id || '').trim();
    if(!contractorId) return res.status(400).json({ error: 'Pick the subcontractor this worker belongs to' });

    const { data: sub, error: subErr } = await supabaseAdmin
      .from('contractors').select('id').eq('id', contractorId)
      .eq('company_id', req.companyId).maybeSingle();
    if(subErr) return res.status(400).json({ error: subErr.message });
    if(!sub)   return res.status(404).json({ error: 'Subcontractor not found' });

    const row = Object.assign({}, w, {
      company_id:    req.companyId,
      group_id:      scope.group_id,
      project_id:    scope.project_id,
      contractor_id: contractorId,
    });

    const { data, error } = await supabaseAdmin
      .from('pw_crew').insert(row).select(CREW_SELECT);
    if(error){
      if(/duplicate key|unique/i.test(error.message || '')){
        return res.status(409).json({
          error: '"' + row.worker_name + '" is already on that subcontractor\'s crew for this job.',
        });
      }
      return res.status(400).json({ error: error.message });
    }
    if(!data || !data.length){
      return res.status(500).json({ error: 'The worker was accepted but nothing was stored.' });
    }
    res.status(201).json(data[0]);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// PUT /wage-determinations/crew/:id
router.put('/crew/:id', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    const w = cleanWorker(req.body);
    if(!w.worker_name) return res.status(400).json({ error: 'A worker name is required' });
    if(w._last4_raw && !w.worker_id_last4){
      return res.status(400).json({
        error: 'The ID field takes the LAST FOUR digits of the SSN only, nothing longer.',
      });
    }
    delete w._last4_raw;

    const { data, error } = await supabaseAdmin
      .from('pw_crew').update(w)
      .eq('id', req.params.id).eq('company_id', req.companyId)
      .select(CREW_SELECT);
    if(error) return res.status(400).json({ error: error.message });
    if(!data || !data.length) return res.status(404).json({ error: 'Worker not found' });
    res.json(data[0]);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// DELETE /wage-determinations/crew/:id — takes them OFF the job, keeps the row.
router.delete('/crew/:id', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('pw_crew').update({ removed_at: new Date().toISOString() })
      .eq('id', req.params.id).eq('company_id', req.companyId)
      .is('removed_at', null)
      .select('id');
    if(error) return res.status(400).json({ error: error.message });
    if(!data || !data.length){
      return res.status(404).json({ error: 'Worker not found, or already off the crew' });
    }
    res.json({ success: true, removed: data[0].id });
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// GET /wage-determinations/:id — one, with its full rate schedule
router.get('/:id', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('wage_determinations')
      .select('*, wage_classifications(id, title, code, base_rate, fringe_rate, notes, sort_order)')
      .eq('company_id', req.companyId)
      .eq('id', req.params.id)
      .maybeSingle();
    if(error) return res.status(400).json({ error: error.message });
    if(!data)  return res.status(404).json({ error: 'Wage determination not found' });

    data.wage_classifications = (data.wage_classifications || [])
      .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) ||
                      String(a.title).localeCompare(String(b.title)));
    res.json(data);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// POST /wage-determinations — create
router.post('/', requireAuth, requireRole('owner','builder'), async (req, res) => {
  try {
    const row = cleanHeader(req.body);
    if(!row.wd_number) return res.status(400).json({ error: 'A determination number is required' });
    row.company_id = req.companyId;

    const { data, error } = await supabaseAdmin
      .from('wage_determinations').insert(row).select('*').single();
    if(error) return res.status(400).json({ error: error.message });
    res.status(201).json(data);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// PUT /wage-determinations/:id — update the header only
router.put('/:id', requireAuth, requireRole('owner','builder'), async (req, res) => {
  try {
    const row = cleanHeader(req.body);
    if(!row.wd_number) return res.status(400).json({ error: 'A determination number is required' });

    // .select() so a write that matched nothing is an error rather than a
    // silent success — an update whose .eq() misses returns no error at all.
    const { data, error } = await supabaseAdmin
      .from('wage_determinations')
      .update(row)
      .eq('id', req.params.id)
      .eq('company_id', req.companyId)
      .select('*');
    if(error) return res.status(400).json({ error: error.message });
    if(!data || !data.length) return res.status(404).json({ error: 'Wage determination not found' });
    res.json(data[0]);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// PUT /wage-determinations/:id/classifications — replace the whole schedule.
//
// One request, not one per row. A residential determination carries thirty-odd
// classifications and the limiter is 500 requests per 15 minutes per IP; a
// row-at-a-time save is how the build phase loader hit that wall.
router.put('/:id/classifications', requireAuth, requireRole('owner','builder'), async (req, res) => {
  try {
    const { data: wd, error: wdErr } = await supabaseAdmin
      .from('wage_determinations').select('id')
      .eq('id', req.params.id).eq('company_id', req.companyId).maybeSingle();
    if(wdErr) return res.status(400).json({ error: wdErr.message });
    if(!wd)   return res.status(404).json({ error: 'Wage determination not found' });

    const items = Array.isArray(req.body.classifications) ? req.body.classifications : [];
    if(items.length > 500) return res.status(400).json({ error: 'Too many classifications (max 500)' });

    const seen = new Set();
    const rows = [];
    for(let i = 0; i < items.length; i++){
      const it    = items[i] || {};
      const title = String(it.title == null ? '' : it.title).trim().slice(0, 200);
      if(!title) continue;
      const key = title.toLowerCase();
      if(seen.has(key)){
        return res.status(400).json({ error: '"' + title + '" is listed twice' });
      }
      seen.add(key);

      const base   = Math.round((parseFloat(it.base_rate)   || 0) * 100) / 100;
      const fringe = Math.round((parseFloat(it.fringe_rate) || 0) * 100) / 100;
      if(base < 0 || fringe < 0){
        return res.status(400).json({ error: '"' + title + '" has a negative rate' });
      }
      rows.push({
        wd_id:       req.params.id,
        title:       title,
        code:        String(it.code == null ? '' : it.code).trim().slice(0, 64) || null,
        base_rate:   base,
        fringe_rate: fringe,
        notes:       String(it.notes == null ? '' : it.notes).trim().slice(0, 1000) || null,
        sort_order:  i,
      });
    }

    // Keep the old rows in hand: if the insert fails the schedule has to come
    // back, not vanish. Same approach as PUT /phases/replace.
    const { data: prev, error: readErr } = await supabaseAdmin
      .from('wage_classifications')
      .select('title, code, base_rate, fringe_rate, notes, sort_order')
      .eq('wd_id', req.params.id);
    if(readErr) return res.status(400).json({ error: readErr.message });

    const { error: delErr } = await supabaseAdmin
      .from('wage_classifications').delete().eq('wd_id', req.params.id);
    if(delErr) return res.status(400).json({ error: delErr.message });

    if(rows.length){
      const { error: insErr } = await supabaseAdmin.from('wage_classifications').insert(rows);
      if(insErr){
        if(prev && prev.length){
          await supabaseAdmin.from('wage_classifications')
            .insert(prev.map(p => Object.assign({}, p, { wd_id: req.params.id })));
        }
        return res.status(400).json({
          error: 'Could not save the rate schedule: ' + insErr.message +
                 (prev && prev.length ? ' The previous schedule was put back.' : ''),
        });
      }
    }

    const { data: fresh, error: freshErr } = await supabaseAdmin
      .from('wage_classifications')
      .select('id, title, code, base_rate, fringe_rate, notes, sort_order')
      .eq('wd_id', req.params.id).order('sort_order');
    if(freshErr) return res.status(400).json({ error: freshErr.message });
    res.json(fresh || []);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// DELETE /wage-determinations/:id
router.delete('/:id', requireAuth, requireRole('owner','builder'), async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('wage_determinations')
      .delete()
      .eq('id', req.params.id)
      .eq('company_id', req.companyId)
      .select('id');
    if(error) return res.status(400).json({ error: error.message });
    if(!data || !data.length) return res.status(404).json({ error: 'Wage determination not found' });
    res.json({ success: true });
  } catch(e){ res.status(500).json({ error: e.message }); }
});

module.exports = router;
