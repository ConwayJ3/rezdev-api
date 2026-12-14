const express = require('express');
const router  = express.Router();
const { supabaseAdmin } = require('../lib/supabase');
const { requireAuth, requireRole, requireProjectAccess } = require('../middleware/auth');
const { calendarFromSettings } = require('../lib/workdays');
const { computePhaseDates } = require('../lib/phaseDates');

// GET /projects — list all projects for this company
router.get('/', requireAuth, async (req, res) => {
  try {
    const role = req.user?.role;

    // Contractor: only return projects they are assigned to
    if(role === 'contractor'){
      const { data: assignments } = await supabaseAdmin
        .from('project_contractors')
        .select('project_id')
        .eq('user_id', req.userId);
      const projectIds = (assignments||[]).map(a => a.project_id);
      if(!projectIds.length) return res.json([]);
      const { data, error } = await supabaseAdmin
        .from('projects')
        .select('id, project_key, name, address, city, state, status, project_type, beds, baths, livable_sf, total_sf, company_id, created_at, updated_at, phases(id, name, status, progress, start_date, end_date, sort_order)')
        .in('id', projectIds)
        .order('created_at', { ascending: false });
      if(error) return res.status(400).json({ error: error.message });

      // A contractor's "client" is the BUILDER, not the homeowner. The same sub
      // can be working for several builders at once, so whose job this is
      // matters to them; who owns the house is the builder's business and is
      // deliberately not sent.
      //
      // Wrapped on its own: if these lookups fail the contractor still gets
      // their projects without contact details, rather than an error where a
      // task list should be.
      try {
        const companyIds = [...new Set((data||[]).map(p => p.company_id).filter(Boolean))];
        if(companyIds.length){
          const { data: companies } = await supabaseAdmin
            .from('companies').select('id, name, phone').in('id', companyIds);
          const byCompany = {};
          (companies||[]).forEach(c => { byCompany[c.id] = c; });
          (data||[]).forEach(p => {
            const c = byCompany[p.company_id];
            if(c) p.builder = { name: c.name || '', phone: c.phone || '' };
          });
        }

        // The assigned PM, so a sub on site has someone to call. Earliest
        // assignment wins when a project has more than one.
        const { data: pmRows } = await supabaseAdmin
          .from('pm_assignments')
          .select('project_id, user_id, assigned_at')
          .in('project_id', projectIds)
          .order('assigned_at', { ascending: true });
        const pmUserIds = [...new Set((pmRows||[]).map(r => r.user_id).filter(Boolean))];
        if(pmUserIds.length){
          const { data: pmUsers } = await supabaseAdmin
            .from('users').select('id, first_name, last_name, phone').in('id', pmUserIds);
          const byUser = {};
          (pmUsers||[]).forEach(u => { byUser[u.id] = u; });
          // Compare assigned_at rather than trusting row order. The query asks
          // for it ascending, but "earliest wins" is the rule and the rule
          // should not depend on the ordering surviving the round trip.
          const firstPmFor = {}, firstPmAt = {};
          (pmRows||[]).forEach(r => {
            if(!r.project_id || !r.user_id) return;
            const at = r.assigned_at || '';
            if(firstPmFor[r.project_id] === undefined || at < firstPmAt[r.project_id]){
              firstPmFor[r.project_id] = r.user_id;
              firstPmAt[r.project_id]  = at;
            }
          });
          (data||[]).forEach(p => {
            const u = byUser[firstPmFor[p.id]];
            if(!u) return;
            const name = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
            if(name || u.phone) p.pm = { name: name, phone: u.phone || '' };
          });
        }
      } catch(e){
        console.log('[projects] contractor contact lookup failed:', e && e.message);
      }

      return res.json(data);
    }

    // Client: only return linked projects
    if(role === 'client'){
      const { data: linked } = await supabaseAdmin
        .from('project_clients')
        .select('project_id')
        .eq('user_id', req.userId);
      const projectIds = (linked||[]).map(l => l.project_id);
      if(!projectIds.length) return res.json([]);
      const { data, error } = await supabaseAdmin
        .from('projects')
        .select('id, project_key, name, address, city, state, status, project_type, beds, baths, livable_sf, total_sf, group_id, created_at, updated_at, phases(id, name, status, progress, start_date, end_date, sort_order), budget_configs(total_budget, build_budget)')
        .in('id', projectIds)
        .order('created_at', { ascending: false });
      if(error) return res.status(400).json({ error: error.message });
      // Attach group names
      const cGroupIds = [...new Set((data||[]).map(p => p.group_id).filter(Boolean))];
      if(cGroupIds.length){
        const { data: cGroups } = await supabaseAdmin.from('lot_groups').select('id, name, client').in('id', cGroupIds);
        const cMap = {};
        (cGroups||[]).forEach(g => { cMap[g.id] = g; });
        (data||[]).forEach(p => { if(p.group_id && cMap[p.group_id]){ p.group_name = cMap[p.group_id].name; p.group_client = cMap[p.group_id].client; } });
      }
      return res.json(data);
    }

    // PM: only projects assigned to them via pm_assignments
    if(req.userRole === 'pm'){
      const { data: pmRows } = await supabaseAdmin
        .from('pm_assignments')
        .select('project_id')
        .eq('user_id', req.userId);
      const pmProjectIds = [...new Set((pmRows||[]).map(r => r.project_id).filter(Boolean))];
      if(!pmProjectIds.length) return res.json([]);
      const { data: pmData, error: pmErr } = await supabaseAdmin
        .from('projects')
        .select('id, project_key, name, address, city, state, status, project_type, beds, baths, livable_sf, total_sf, group_id, created_at, updated_at, phases(id, name, status, progress, start_date, end_date, sort_order), budget_configs(total_budget, build_budget)')
        .in('id', pmProjectIds)
        .eq('company_id', req.companyId)
        .order('created_at', { ascending: false });
      if(pmErr) return res.status(400).json({ error: pmErr.message });
      const pmGroupIds = [...new Set((pmData||[]).map(p => p.group_id).filter(Boolean))];
      if(pmGroupIds.length){
        const { data: pmGroups } = await supabaseAdmin.from('lot_groups').select('id, name, client').in('id', pmGroupIds);
        const pmMap = {}; (pmGroups||[]).forEach(g => { pmMap[g.id] = g; });
        (pmData||[]).forEach(p => { if(p.group_id && pmMap[p.group_id]){ p.group_name = pmMap[p.group_id].name; p.group_client = pmMap[p.group_id].client; } });
      }
      return res.json(pmData);
    }

    // Builder/Owner: return all company projects
    const { data, error } = await req.db
      .from('projects')
      .select('id, project_key, name, address, city, state, status, project_type, beds, baths, livable_sf, total_sf, group_id, created_at, updated_at, phases(id, name, status, progress, start_date, end_date, sort_order), budget_configs(total_budget, build_budget)')
      .eq('company_id', req.companyId)
      .order('created_at', { ascending: false });
    if(error) return res.status(400).json({ error: error.message });

    // Attach group names for grouped projects
    const groupIds = [...new Set((data||[]).map(p => p.group_id).filter(Boolean))];
    if(groupIds.length){
      const { data: groups } = await supabaseAdmin.from('lot_groups').select('id, name, client').in('id', groupIds);
      const groupMap = {};
      (groups||[]).forEach(g => { groupMap[g.id] = g; });
      (data||[]).forEach(p => { if(p.group_id && groupMap[p.group_id]){ p.group_name = groupMap[p.group_id].name; p.group_client = groupMap[p.group_id].client; } });
    }
    res.json(data);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// GET /projects/groups — lot groups with members
router.get('/groups', requireAuth, async (req, res) => {
  // Role scope. Company-scoped is not enough: without this, any signed-in
  // member of the company who hits this URL gets every development in it,
  // budgets included. The builder pages being the only callers is not a
  // control - the URL is the boundary.
  const role = req.userRole || (req.user && req.user.role);

  // A sub's work reaches them through the project routes; a development
  // overview is not theirs.
  if(role === 'contractor') return res.json([]);

  // null means no restriction (owner / builder).
  let allowedProjectIds = null;
  if(role === 'client' || role === 'pm'){
    const linkTable = role === 'client' ? 'project_clients' : 'pm_assignments';
    const { data: links, error: linkErr } = await supabaseAdmin
      .from(linkTable).select('project_id').eq('user_id', req.userId);
    if(linkErr) return res.status(400).json({ error: linkErr.message });
    allowedProjectIds = new Set((links || []).map(l => l.project_id).filter(Boolean));
    if(!allowedProjectIds.size) return res.json([]);
  }

  // A client's own profile may not carry the builder's company_id, so scoping
  // their read by company could return nothing at all. For those roles the
  // link tables above are the authority instead, and the filter below is
  // strict: a group survives only if it holds a project they are on.
  let q = (allowedProjectIds ? supabaseAdmin : req.db)
    .from('lot_groups')
    .select(`
      id, name, area, client, budget_per_lot, created_at,
      build_phases(id, name, sort_order, planned_start, planned_end, status, notes, start_mode, depends_on_id, offset_days, trigger_phase_name, lot_stagger_days, kind, stages),
      lot_group_members(
        id, lot_name, lot_number, status, progress, budget, address, sort_order,
        build_phase_id,
        project_id,
        projects(id, project_key, name, address, status, schedule_start_date, phases(id, name, sort_order, status, progress, days, color, simultaneous))
      )
    `)
  if(!allowedProjectIds) q = q.eq('company_id', req.companyId);
  let { data, error } = await q.order('created_at', { ascending: false });

  if(error) return res.status(400).json({ error: error.message });

  // Narrow what came back to the lots this person is actually on, and drop any
  // group left with none. Done here rather than in the query because the join
  // is already fetched and these lists are small - a company has developments,
  // not thousands of them.
  if(allowedProjectIds){
    data = (data || []).map(g => {
      const members = (g.lot_group_members || [])
        .filter(m => m.project_id && allowedProjectIds.has(m.project_id));
      if(!members.length) return null;
      const phaseIds = new Set(members.map(m => m.build_phase_id).filter(Boolean));
      return Object.assign({}, g, {
        lot_group_members: members,
        build_phases: (g.build_phases || []).filter(p => phaseIds.has(p.id)),
        // What the builder prices a lot at is not one lot owner's business.
        budget_per_lot: role === 'client' ? null : g.budget_per_lot,
      });
    }).filter(Boolean);
    if(!data.length) return res.json([]);
  }

  // Date every lot's construction phases the way the project page does, so the
  // Gantt can draw a real schedule per lot instead of one flat bar. Two extra
  // queries in total - the company calendar and the delay log - however many
  // lots the developments hold.
  try {
    const projectIds = [];
    (data || []).forEach(function(g){
      (g.lot_group_members || []).forEach(function(m){
        if(m.projects && m.projects.id) projectIds.push(m.projects.id);
      });
    });

    if(projectIds.length){
      const { data: co } = await supabaseAdmin
        .from('companies').select('settings').eq('id', req.companyId).maybeSingle();
      const calendar = calendarFromSettings(co && co.settings);

      // Logged delays lengthen a phase, and the project page already shows
      // that. Leaving them out here would put the chart a week ahead of the job.
      const delaysBy = {};
      const { data: logged } = await supabaseAdmin
        .from('delay_log').select('project_id, phase_id, days_delayed')
        .in('project_id', projectIds);
      (logged || []).forEach(function(d){
        if(!d.project_id || !d.phase_id) return;
        if(!delaysBy[d.project_id]) delaysBy[d.project_id] = {};
        delaysBy[d.project_id][d.phase_id] =
          (delaysBy[d.project_id][d.phase_id] || 0) + (parseInt(d.days_delayed, 10) || 0);
      });

      (data || []).forEach(function(g){
        (g.lot_group_members || []).forEach(function(m){
          const proj = m.projects;
          if(!proj || !Array.isArray(proj.phases) || !proj.phases.length) return;
          proj.phases.sort(function(a, b){ return (a.sort_order || 0) - (b.sort_order || 0); });
          proj.phases = computePhaseDates(
            proj.phases, proj.schedule_start_date, calendar, delaysBy[proj.id] || {});
        });
      });
    }
  } catch(e){
    // A chart without per-phase dates is the old behaviour, not an outage.
    console.warn('[Groups] phase date pass failed:', e && e.message);
  }

  // Who is actually linked to these lots.
  //
  // lot_groups.client is a display copy written at assign time. project_clients
  // is what really decides who can open the portal, so report that instead of
  // trusting the copy - a builder page that disagrees with who can log in is
  // worse than one that shows nothing. The copy is still used as a fallback for
  // developments whose client was named before anyone was linked.
  //
  // Scoped to the lots already in `data`, which for a client role has been cut
  // down to their own, so this adds nothing they could not see.
  try {
    const linkIds = [];
    (data || []).forEach(function(g){
      (g.lot_group_members || []).forEach(function(m){
        if(m.project_id) linkIds.push(m.project_id);
      });
    });
    if(linkIds.length){
      const { data: links, error: linkErr } = await supabaseAdmin
        .from('project_clients').select('project_id, client_name, email').in('project_id', linkIds);
      if(linkErr){
        console.warn('[Groups] client link pass failed:', linkErr.message);
      } else {
        const byProject = {};
        (links || []).forEach(function(l){
          if(!l.project_id) return;
          (byProject[l.project_id] = byProject[l.project_id] || []).push(l);
        });
        (data || []).forEach(function(g){
          const seen = {}, names = [];
          (g.lot_group_members || []).forEach(function(m){
            (byProject[m.project_id] || []).forEach(function(l){
              const nm = String(l.client_name || '').trim();
              if(!nm) return;
              const key = String(l.email || '').trim().toLowerCase() + '|' + nm;
              if(seen[key]) return;
              seen[key] = true;
              names.push({ name: nm, email: l.email || null });
            });
          });
          g.clients = names;
          // The page shows group.client. Make that the truth.
          if(names.length) g.client = names.map(function(n){ return n.name; }).join(', ');
        });
      }
    }
  } catch(e){
    console.warn('[Groups] client link pass failed:', e && e.message);
  }

  res.json(data);
});

// ===========================================================================
// BUILD PHASES
//
// A build phase is a set of LOTS released together - Phase 1 is lots 1-10.
// NOT the same thing as `phases`, which is construction stages (framing,
// roofing) inside one project. Two concepts, two names, on purpose.
//
// These routes are declared here, after GET /groups and before GET /:id.
// Express matches in declaration order, so anything after /:id would have
// the literal "groups" captured as an id instead.
// ===========================================================================

// Every build-phase route confirms the group belongs to the caller's company.
// The older group routes don't (F3/F4) - not fixed here, not repeated either.
async function groupInCompany(groupId, companyId){
  const { data } = await supabaseAdmin
    .from('lot_groups').select('id')
    .eq('id', groupId).eq('company_id', companyId).maybeSingle();
  return !!data;
}

// Scheduling rules on a build phase. Returns an error STRING, or null when
// the rules are sound.
//
// The cycle check matters more than it looks: Phase 2 depending on Phase 3
// depending on Phase 2 would make the chart's date resolution recurse
// forever, and the symptom would be a hung browser rather than anything that
// points at bad data.
const BUILD_PHASE_START_MODES = ['fixed','offset','milestone'];
const BUILD_PHASE_KINDS = ['lots','prebuild'];

// A pre-build phase carries its own stages instead of lots: platting, streets,
// utilities, ordering. Kept as a plain list on the row rather than a table of
// its own - there is one of these per development, not thousands, and the
// chart only ever reads the whole list at once.
function cleanStages(raw){
  if(raw == null) return null;                 // not supplied: leave as-is
  if(!Array.isArray(raw)) return 'stages must be a list';
  if(raw.length > 60) return 'too many stages (max 60)';
  const out = [];
  for(const s of raw){
    if(!s || typeof s !== 'object') return 'each stage must be an object';
    const name = String(s.name == null ? '' : s.name).trim().slice(0, 120);
    if(!name) return 'every stage needs a name';
    const days = Number(s.days);
    if(!Number.isFinite(days) || days < 0 || days > 3650){
      return 'stage "' + name + '" needs a day count between 0 and 3650';
    }
    out.push({ name: name, days: Math.round(days), color: s.color || '#128995' });
  }
  return out;
}

async function validateSchedule(groupId, selfId, body){
  if(body.start_mode !== undefined && body.start_mode !== null){
    if(BUILD_PHASE_START_MODES.indexOf(body.start_mode) < 0){
      return 'start_mode must be one of: ' + BUILD_PHASE_START_MODES.join(', ');
    }
  }
  if(body.lot_stagger_days !== undefined && body.lot_stagger_days !== null){
    const n = Number(body.lot_stagger_days);
    if(!isFinite(n) || n < 0) return 'lot_stagger_days must be zero or more';
  }
  if(body.offset_days !== undefined && body.offset_days !== null){
    const n = Number(body.offset_days);
    if(!isFinite(n)) return 'offset_days must be a number';
  }

  const dep = body.depends_on_id;
  if(!dep) return null;
  if(selfId && dep === selfId) return 'A build phase cannot depend on itself';

  const { data: all } = await supabaseAdmin
    .from('build_phases').select('id, depends_on_id').eq('group_id', groupId);
  const rows = all || [];
  if(!rows.some(function(r){ return r.id === dep; })){
    return 'That build phase is not in this group';
  }

  // Walk the chain from the proposed parent. If we arrive back at this phase,
  // the edge would close a loop.
  const byId = {};
  rows.forEach(function(r){ byId[r.id] = r; });
  let cur = byId[dep], hops = 0;
  while(cur && hops++ < 500){
    if(selfId && cur.id === selfId) return 'That would create a loop of build phases depending on each other';
    cur = cur.depends_on_id ? byId[cur.depends_on_id] : null;
  }
  return null;
}

// DELETE /projects/groups/:groupId - remove an empty lot group
//
// Refuses while the group still has lots. Deleting a subdivision should take
// as many deliberate steps as it took to build one, and `deleteGroup()` in the
// dashboard has only ever edited localStorage - it would report success and
// change nothing on the server.
//
// Build phases go with the group: build_phases.group_id is ON DELETE CASCADE,
// and a build phase without its group means nothing.
router.delete('/groups/:groupId', requireAuth, requireRole('owner','builder'), async (req, res) => {
  try {
    if(!await groupInCompany(req.params.groupId, req.companyId)){
      return res.status(404).json({ error: 'Group not found' });
    }
    const { data: members, error: memErr } = await supabaseAdmin
      .from('lot_group_members').select('id').eq('group_id', req.params.groupId);
    if(memErr) return res.status(400).json({ error: memErr.message });
    if((members||[]).length){
      return res.status(409).json({
        error: 'This group still has ' + members.length + ' lot(s). Remove them first.'
      });
    }
    const { error } = await supabaseAdmin
      .from('lot_groups').delete().eq('id', req.params.groupId);
    if(error) return res.status(400).json({ error: error.message });
    res.json({ success: true });
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// GET /projects/groups/:groupId/build-phases
router.get('/groups/:groupId/build-phases', requireAuth, async (req, res) => {
  try {
    if(!await groupInCompany(req.params.groupId, req.companyId)){
      return res.status(404).json({ error: 'Group not found' });
    }
    const { data, error } = await supabaseAdmin
      .from('build_phases').select('*')
      .eq('group_id', req.params.groupId)
      .order('sort_order', { ascending: true });
    if(error) return res.status(400).json({ error: error.message });
    res.json(data);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// POST /projects/groups/:groupId/build-phases
router.post('/groups/:groupId/build-phases', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    if(!await groupInCompany(req.params.groupId, req.companyId)){
      return res.status(404).json({ error: 'Group not found' });
    }
    const { name, planned_start, planned_end, status, notes,
            start_mode, depends_on_id, offset_days, trigger_phase_name,
            lot_stagger_days, kind, stages } = req.body;
    if(!name) return res.status(400).json({ error: 'Build phase name is required' });

    if(kind != null && BUILD_PHASE_KINDS.indexOf(kind) < 0){
      return res.status(400).json({ error: 'kind must be one of: ' + BUILD_PHASE_KINDS.join(', ') });
    }
    const cleanedStages = cleanStages(stages);
    if(typeof cleanedStages === 'string') return res.status(400).json({ error: cleanedStages });

    const schedErr = await validateSchedule(req.params.groupId, null, req.body);
    if(schedErr) return res.status(400).json({ error: schedErr });

    const { data: existing } = await supabaseAdmin
      .from('build_phases').select('sort_order').eq('group_id', req.params.groupId);
    const nextSort = (existing||[]).reduce((m,x)=>Math.max(m, x.sort_order||0), -1) + 1;

    const { data, error } = await supabaseAdmin
      .from('build_phases')
      .insert({
        group_id:      req.params.groupId,
        name:          name,
        sort_order:    nextSort,
        kind:          kind || 'lots',
        stages:        cleanedStages || [],
        planned_start: planned_start || null,
        planned_end:   planned_end   || null,
        status:        status || 'planning',
        notes:         notes  || null,
        start_mode:        start_mode || 'fixed',
        depends_on_id:     depends_on_id || null,
        offset_days:       (offset_days === 0 || offset_days) ? offset_days : null,
        trigger_phase_name: trigger_phase_name || null,
        lot_stagger_days:  (lot_stagger_days === 0 || lot_stagger_days) ? lot_stagger_days : 0,
      })
      .select().single();
    if(error) return res.status(400).json({ error: error.message });
    res.status(201).json(data);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// PUT /projects/groups/:groupId/build-phases/:id
router.put('/groups/:groupId/build-phases/:id', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    if(!await groupInCompany(req.params.groupId, req.companyId)){
      return res.status(404).json({ error: 'Group not found' });
    }
    // planned_start / planned_end are a BASELINE. They are set deliberately and
    // do NOT track actual dates - the gap between them and the lots' real dates
    // is the slip, which is the whole point of the Gantt.
    const allowed = ['name','sort_order','planned_start','planned_end','status','notes',
                     'start_mode','depends_on_id','offset_days','trigger_phase_name',
                     'lot_stagger_days','kind','stages'];
    const updates = {};
    for(const k of allowed){ if(k in req.body) updates[k] = req.body[k]; }
    if(!Object.keys(updates).length) return res.status(400).json({ error: 'Nothing to update' });

    if('kind' in updates && BUILD_PHASE_KINDS.indexOf(updates.kind) < 0){
      return res.status(400).json({ error: 'kind must be one of: ' + BUILD_PHASE_KINDS.join(', ') });
    }
    if('stages' in updates){
      const st = cleanStages(updates.stages);
      if(typeof st === 'string') return res.status(400).json({ error: st });
      updates.stages = st || [];
    }

    const schedErr = await validateSchedule(req.params.groupId, req.params.id, req.body);
    if(schedErr) return res.status(400).json({ error: schedErr });

    const { data, error } = await supabaseAdmin
      .from('build_phases').update(updates)
      .eq('id', req.params.id)
      .eq('group_id', req.params.groupId)
      .select().single();
    if(error) return res.status(400).json({ error: error.message });
    res.json(data);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// DELETE /projects/groups/:groupId/build-phases/:id
// Lots are UNASSIGNED, never deleted: build_phase_id is ON DELETE SET NULL.
router.delete('/groups/:groupId/build-phases/:id', requireAuth, requireRole('owner','builder'), async (req, res) => {
  try {
    if(!await groupInCompany(req.params.groupId, req.companyId)){
      return res.status(404).json({ error: 'Group not found' });
    }
    const { error } = await supabaseAdmin
      .from('build_phases').delete()
      .eq('id', req.params.id)
      .eq('group_id', req.params.groupId);
    if(error) return res.status(400).json({ error: error.message });
    res.json({ success: true });
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// PUT /projects/groups/:groupId/lots/:memberId - update one lot row
//
// Keyed by lot_group_members.id, NOT project_id. The DELETE route further down
// is keyed by project_id, which only works while every lot has a project. An
// unstarted lot does not, and that is the point of this work.
router.put('/groups/:groupId/lots/:memberId', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    if(!await groupInCompany(req.params.groupId, req.companyId)){
      return res.status(404).json({ error: 'Group not found' });
    }
    const allowed = ['build_phase_id','lot_name','lot_number','address','budget','sort_order','status'];
    const updates = {};
    for(const k of allowed){ if(k in req.body) updates[k] = req.body[k]; }
    if(!Object.keys(updates).length) return res.status(400).json({ error: 'Nothing to update' });

    // A lot may only be assigned to a build phase in its OWN group.
    if(updates.build_phase_id){
      const { data: bp } = await supabaseAdmin
        .from('build_phases').select('id')
        .eq('id', updates.build_phase_id)
        .eq('group_id', req.params.groupId).maybeSingle();
      if(!bp) return res.status(400).json({ error: 'That build phase is not in this group' });
    }

    const { data, error } = await supabaseAdmin
      .from('lot_group_members').update(updates)
      .eq('id', req.params.memberId)
      .eq('group_id', req.params.groupId)
      .select().single();
    if(error) return res.status(400).json({ error: error.message });
    res.json(data);
  } catch(e){ res.status(500).json({ error: e.message }); }
});

// POST /projects/groups — create a new lot group
router.post('/groups', requireAuth, requireRole('owner','builder'), async (req, res) => {
  const { name, area, client, budget_per_lot, lots } = req.body;
  if(!name) return res.status(400).json({ error: 'Group name is required' });

  // Create the group
  const { data: group, error: groupErr } = await supabaseAdmin
    .from('lot_groups')
    .insert({ name, area, client, budget_per_lot: budget_per_lot||0, company_id: req.companyId })
    .select()
    .single();

  if(groupErr) return res.status(400).json({ error: groupErr.message });

  // Create individual lot projects and group members
  if(lots && lots.length) {
    for(let i=0; i<lots.length; i++) {
      const lot = lots[i];
      // Create the project
      const { data: proj, error: projErr } = await supabaseAdmin
        .from('projects')
        .insert({
          company_id:   req.companyId,
          name:         lot.name || `Lot ${i+1}`,
          address:      lot.address || '',
          status:       'planning',
          created_by:   req.userId,
          group_id:     group.id,
        })
        .select()
        .single();
      if(projErr) continue;

      // Link to group
      await supabaseAdmin.from('lot_group_members').insert({
        group_id:   group.id,
        project_id: proj.id,
        lot_name:   lot.name || `Lot ${i+1}`,
        lot_number: i+1,
        status:     'planning',
        budget:     lot.budget || budget_per_lot || 0,
        sort_order: i,
      });
    }
  }

  const { data: full } = await supabaseAdmin
    .from('lot_groups')
    .select(`id, name, area, client, budget_per_lot, lot_group_members(*)`)
    .eq('id', group.id)
    .single();

  res.status(201).json(full);
});

// POST /projects/groups/:groupId/client — assign a client to an entire lot group (all member projects)
router.post('/groups/:groupId/client', requireAuth, requireRole('owner','builder'), async (req, res) => {
  const name = String(req.body.client_name == null ? '' : req.body.client_name).trim();
  if(!name) return res.status(400).json({ error: 'Client name required' });

  // Blank is not an email address and not a phone number. Storing '' makes the
  // row impossible to find again, so an empty field becomes null.
  const mail = String(req.body.email == null ? '' : req.body.email).trim().toLowerCase() || null;
  const tel  = String(req.body.phone == null ? '' : req.body.phone).trim() || null;

  try {
    // Match the client to a user account, if the email belongs to one. Not
    // finding one is normal - the client may not have signed up yet.
    let userId = null;
    if(mail){
      const { data: userRows, error: uErr } = await supabaseAdmin
        .from('users').select('id').eq('email', mail).eq('role','client').limit(1);
      if(uErr) return res.status(400).json({ error: 'Could not look up that email: ' + uErr.message });
      userId = (userRows && userRows.length) ? userRows[0].id : null;
    }

    const { data: members, error: memErr } = await supabaseAdmin
      .from('lot_group_members').select('project_id').eq('group_id', req.params.groupId);
    if(memErr) return res.status(400).json({ error: memErr.message });

    const projectIds = [...new Set((members || []).map(m => m.project_id).filter(Boolean))];
    if(!projectIds.length){
      return res.status(400).json({ error: 'This development has no lots to link a client to yet.' });
    }

    // Link the client to every lot. Matching is done here rather than in the
    // query because an existing row's email may be null OR '' depending on when
    // it was written, and a blank email has to fall back to the name.
    let linked = 0;
    for(const pid of projectIds){
      const { data: rows, error: findErr } = await supabaseAdmin
        .from('project_clients').select('id, email, client_name').eq('project_id', pid);
      if(findErr) return res.status(400).json({ error: 'Could not read the clients on a lot: ' + findErr.message });

      const hit = (rows || []).find(r => mail
        ? String(r.email || '').trim().toLowerCase() === mail
        : (!String(r.email || '').trim() && String(r.client_name || '').trim() === name));

      // .select() makes the write report the rows it actually changed. Without
      // it, an update matching nothing comes back clean and a save that did
      // nothing looks exactly like one that worked.
      if(hit){
        const { data: upRows, error: upErr } = await supabaseAdmin.from('project_clients')
          .update({ client_name: name, email: mail, phone: tel, user_id: userId })
          .eq('id', hit.id).select('id');
        if(upErr) return res.status(400).json({ error: 'Could not update the client on a lot: ' + upErr.message });
        if(!upRows || !upRows.length){
          return res.status(500).json({ error: 'The database accepted the client update on lot ' + pid +
            ' but changed no row. The write is being blocked rather than failing.' });
        }
      } else {
        const { data: insRows, error: insErr } = await supabaseAdmin.from('project_clients')
          .insert({ project_id: pid, client_name: name, email: mail, phone: tel, user_id: userId })
          .select('id');
        if(insErr) return res.status(400).json({ error: 'Could not link the client to a lot: ' + insErr.message });
        if(!insRows || !insRows.length){
          return res.status(500).json({ error: 'The database accepted the client link on lot ' + pid +
            ' but stored no row. The write is being blocked rather than failing.' });
        }
      }
      linked++;
    }

    // The display copy on the group. The page no longer depends on this - the
    // read above reports the real links - so a failure here is logged and
    // reported in the response rather than throwing the whole save away.
    let copyNote = null;
    const { data: grpRows, error: grpErr } = await supabaseAdmin
      .from('lot_groups').update({ client: name }).eq('id', req.params.groupId).select('id, client');
    if(grpErr){
      copyNote = 'the name could not be saved on the development row: ' + grpErr.message;
    } else if(!grpRows || !grpRows.length){
      copyNote = 'no development row with id ' + req.params.groupId + ' was updated - ' +
                 'either that id is not in lot_groups, or the write is being blocked';
    }
    if(copyNote) console.warn('[AssignClient]', copyNote);

    res.json({ success: true, client: name, linked_projects: linked, copy_warning: copyNote });
  } catch(e){
    res.status(500).json({ error: e.message });
  }
});

// GET /projects/groups/:groupId/budget-rollup — every lot's budget, in one call
//
// Four queries no matter how many lots. The arithmetic matches the client
// portal's per-lot tracker exactly; if these two ever disagree, the formula
// below and the one in client-portal.html have drifted and one of them is
// wrong.
router.get('/groups/:groupId/budget-rollup', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  try {
    if(!(await groupInCompany(req.params.groupId, req.companyId))){
      return res.status(404).json({ error: 'Development not found' });
    }

    const { data: members, error: memErr } = await supabaseAdmin
      .from('lot_group_members')
      .select('project_id, lot_name, lot_number, sort_order, budget')
      .eq('group_id', req.params.groupId);
    if(memErr) return res.status(400).json({ error: memErr.message });

    const ids = (members || []).map(m => m.project_id).filter(Boolean);
    if(!ids.length){
      return res.json({ total_budget: 0, total_spent: 0, remaining: 0,
                        lots: [], lots_with_budget: 0, lots_total: 0 });
    }

    const [cfgRes, secRes, txRes] = await Promise.all([
      supabaseAdmin.from('budget_configs')
        .select('project_id, living_sqft, finish_cost_sqft, contingency_pct, gc_fee_amount').in('project_id', ids),
      supabaseAdmin.from('budget_sections')
        .select('project_id, section_id, budget_items(budget_amount)').in('project_id', ids),
      supabaseAdmin.from('transactions').select('project_id, amount').in('project_id', ids),
    ]);
    for(const r of [cfgRes, secRes, txRes]){
      if(r.error) return res.status(400).json({ error: r.error.message });
    }

    const cfgBy = {};
    (cfgRes.data || []).forEach(c => { cfgBy[c.project_id] = c; });

    // project_id -> section_id -> dollar total of its items
    const secBy = {};
    (secRes.data || []).forEach(s => {
      if(!s.project_id || !s.section_id) return;
      const sum = (s.budget_items || [])
        .reduce((t, it) => t + (parseFloat(it.budget_amount) || 0), 0);
      if(!secBy[s.project_id]) secBy[s.project_id] = {};
      secBy[s.project_id][s.section_id] = (secBy[s.project_id][s.section_id] || 0) + sum;
    });

    const spentBy = {};
    (txRes.data || []).forEach(t => {
      if(!t.project_id) return;
      spentBy[t.project_id] = (spentBy[t.project_id] || 0) + (parseFloat(t.amount) || 0);
    });

    let totalBudget = 0, totalSpent = 0, withBudget = 0;

    const lots = (members || [])
      .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) || (a.lot_number || 0) - (b.lot_number || 0))
      .map(m => {
        const pid = m.project_id;
        const cfg = cfgBy[pid] || {};
        const sec = secBy[pid] || {};
        const dollars = id => sec[id] || 0;

        const living = parseFloat(cfg.living_sqft) || 0;
        const finish = parseFloat(cfg.finish_cost_sqft) || 0;
        // Selections are whatever the finish allowance leaves after the three
        // hard-cost sections, never below zero.
        const selPool = Math.max(0, living * finish - dollars('meps') - dollars('struct') - dollars('site'));

        const catsTotal = dollars('soft') + dollars('site') + dollars('meps') + dollars('struct') + selPool;
        const contAmt = catsTotal * ((parseFloat(cfg.contingency_pct) || 0) / 100);
        const feeAmt = parseFloat(cfg.gc_fee_amount) || 0;

        const budget = catsTotal + contAmt + feeAmt;
        const spent = spentBy[pid] || 0;

        // A lot with no budget set is reported as such rather than as zero, so
        // the page can say how much of the development is actually costed.
        const configured = !!cfgBy[pid] && budget > 0;
        if(configured) withBudget++;

        totalBudget += budget;
        totalSpent += spent;

        return {
          project_id: pid,
          lot_name: m.lot_name || ('Lot ' + (m.lot_number || '')),
          lot_number: m.lot_number || null,
          budget: Math.round(budget * 100) / 100,
          spent: Math.round(spent * 100) / 100,
          remaining: Math.round((budget - spent) * 100) / 100,
          configured: configured,
        };
      });

    res.json({
      total_budget: Math.round(totalBudget * 100) / 100,
      total_spent:  Math.round(totalSpent * 100) / 100,
      remaining:    Math.round((totalBudget - totalSpent) * 100) / 100,
      lots_with_budget: withBudget,
      lots_total: lots.length,
      lots: lots,
    });
  } catch(e){
    res.status(500).json({ error: e.message });
  }
});

// POST /projects/groups/:groupId/lots — add a new lot (project) to an existing group
router.post('/groups/:groupId/lots', requireAuth, requireRole('owner','builder'), async (req, res) => {
  const gid = req.params.groupId;
  const { data: group, error: gErr } = await supabaseAdmin
    .from('lot_groups').select('id, area, budget_per_lot').eq('id', gid).single();
  if(gErr || !group) return res.status(404).json({ error: 'Group not found' });

  // Determine next lot number
  const { data: members } = await supabaseAdmin
    .from('lot_group_members').select('lot_number').eq('group_id', gid);
  const nextNum = (members||[]).reduce((m,x)=>Math.max(m, x.lot_number||0), 0) + 1;
  const lotName = req.body.name || ('Lot ' + nextNum);
  const address = req.body.address || (group.area ? `Lot ${nextNum} — ${group.area}` : `Lot ${nextNum}`);

  // Create the project
  const { data: proj, error: pErr } = await supabaseAdmin
    .from('projects')
    .insert({ company_id: req.companyId, name: lotName, address, status: 'planning', created_by: req.userId, group_id: gid })
    .select().single();
  if(pErr) return res.status(400).json({ error: pErr.message });

  // Link to group
  await supabaseAdmin.from('lot_group_members').insert({
    group_id: gid, project_id: proj.id, lot_name: lotName, lot_number: nextNum,
    status: 'planning', budget: req.body.budget || group.budget_per_lot || 0, sort_order: nextNum - 1,
  });

  // Inherit the group's existing client links: any client linked to other lots in this group
  // should also be linked to this new lot.
  const { data: siblingMembers } = await supabaseAdmin
    .from('lot_group_members').select('project_id').eq('group_id', gid).neq('project_id', proj.id);
  const siblingIds = (siblingMembers||[]).map(m => m.project_id).filter(Boolean);
  if(siblingIds.length){
    const { data: clientLinks } = await supabaseAdmin
      .from('project_clients').select('client_name, email, phone, user_id').in('project_id', siblingIds);
    // Dedup by email so we don't double-link the same client
    const seen = new Set();
    const uniqueClients = [];
    (clientLinks||[]).forEach(c => {
      const key = (c.email||'') + '|' + (c.user_id||'');
      if(!seen.has(key)){ seen.add(key); uniqueClients.push(c); }
    });
    for(const c of uniqueClients){
      await supabaseAdmin.from('project_clients').insert({
        project_id: proj.id, client_name: c.client_name, email: c.email, phone: c.phone, user_id: c.user_id,
      });
    }
  }

  res.status(201).json({ success: true, project: proj });
});

// PUT /projects/groups/:groupId — update group name/area/client/budget
router.put('/groups/:groupId', requireAuth, requireRole('owner','builder'), async (req, res) => {
  const { name, area, client, budget_per_lot } = req.body;
  const updates = {};
  if(name !== undefined) updates.name = name;
  if(area !== undefined) updates.area = area;
  if(client !== undefined) updates.client = client;
  if(budget_per_lot !== undefined) updates.budget_per_lot = budget_per_lot;
  const { data, error } = await supabaseAdmin
    .from('lot_groups').update(updates).eq('id', req.params.groupId).select().single();
  if(error) return res.status(400).json({ error: error.message });
  res.json(data);
});

// DELETE /projects/groups/:groupId/lots/:projectId — remove a lot from a group (deletes the project)
router.delete('/groups/:groupId/lots/:projectId', requireAuth, requireRole('owner','builder'), async (req, res) => {
  const { groupId, projectId } = req.params;
  await supabaseAdmin.from('lot_group_members').delete().eq('group_id', groupId).eq('project_id', projectId);
  await supabaseAdmin.from('project_clients').delete().eq('project_id', projectId);
  await supabaseAdmin.from('projects').delete().eq('id', projectId);
  res.json({ success: true });
});

// GET /projects/:id
router.get('/:id', requireAuth, requireProjectAccess, async (req, res) => {
  const { data, error } = await req.db
    .from('projects')
    .select('*')
    .eq('id', req.params.id)
    .single();

  if(error) return res.status(404).json({ error: 'Project not found' });
  res.json(data);
});

// POST /projects
router.post('/', requireAuth, requireRole('owner','builder'), async (req, res) => {
  const { name, address, city, state, zip, county, project_type, notes } = req.body;
  if(!name) return res.status(400).json({ error: 'Project name is required' });

  const { data, error } = await supabaseAdmin
    .from('projects')
    .insert({
      company_id: req.companyId,
      name, address, city, state, zip, county, project_type, notes,
      created_by: req.userId,
    })
    .select()
    .single();

  if(error) return res.status(400).json({ error: error.message });
  res.status(201).json(data);
});

// PUT /projects/:id — update project info
router.put('/:id', requireAuth, requireRole('owner','builder','pm'), requireProjectAccess, async (req, res) => {
  const allowed = ['name','address','city','state','zip','county','neighborhood',
    'status','project_type','beds','baths','livable_sf','total_sf','lot_area',
    'site_width','site_depth','lot','block','zoning_district','coverage_ratio',
    'front_setback','rear_setback','side_setback','max_height','notes','schedule_start_date',
    'client_2_name','client_2_email'];
  const updates = {};
  allowed.forEach(k => { if(req.body[k] !== undefined) updates[k] = req.body[k]; });
  updates.updated_at = new Date().toISOString();

  const { data, error } = await supabaseAdmin
    .from('projects')
    .update(updates)
    .eq('id', req.params.id)
    .eq('company_id', req.companyId)
    .select()
    .single();

  if(error) return res.status(400).json({ error: error.message });
  res.json(data);
});

// DELETE /projects/:id
router.delete('/:id', requireAuth, requireRole('owner','builder'), async (req, res) => {
  const { error } = await supabaseAdmin
    .from('projects')
    .delete()
    .eq('id', req.params.id)
    .eq('company_id', req.companyId);

  if(error) return res.status(400).json({ error: error.message });
  res.json({ success: true });
});

// GET /projects/:id/clients — clients linked to project
router.get('/:id/clients', requireAuth, requireRole('owner','builder','pm'), requireProjectAccess, async (req, res) => {
  const { data, error } = await req.db
    .from('project_clients')
    .select('*')
    .eq('project_id', req.params.id);

  if(error) return res.status(400).json({ error: error.message });
  res.json(data);
});

// POST /projects/:id/clients — link a client to a project
router.post('/:id/clients', requireAuth, requireRole('owner','builder'), async (req, res) => {
  const { client_name, email, phone } = req.body;
  if(!client_name) return res.status(400).json({ error: 'Client name required' });

  // Look up the client user by email so portal access (requireProjectAccess) works
  let userId = null;
  if(email){
    const { data: userRow } = await supabaseAdmin
      .from('users')
      .select('id')
      .eq('email', email)
      .eq('role', 'client')
      .maybeSingle();
    userId = userRow ? userRow.id : null;
  }

  // Dedup: if this client (by email) is already linked to the project, update instead of inserting
  let existing = null;
  if(email){
    const { data: existRow } = await supabaseAdmin
      .from('project_clients')
      .select('id')
      .eq('project_id', req.params.id)
      .eq('email', email)
      .maybeSingle();
    existing = existRow;
  }

  if(existing){
    const { data, error } = await supabaseAdmin
      .from('project_clients')
      .update({ client_name, phone, user_id: userId })
      .eq('id', existing.id)
      .select()
      .single();
    if(error) return res.status(400).json({ error: error.message });
    return res.json(data);
  }

  const { data, error } = await supabaseAdmin
    .from('project_clients')
    .insert({ project_id: req.params.id, client_name, email, phone, user_id: userId })
    .select()
    .single();

  if(error) return res.status(400).json({ error: error.message });
  res.status(201).json(data);
});

module.exports = router;
