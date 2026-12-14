const express = require('express');
const multer  = require('multer');
const router  = express.Router({ mergeParams: true });
const { supabaseAdmin } = require('../lib/supabase');
const { uploadFile, getSignedUrl, deleteFile } = require('../lib/storage');
const { requireAuth, requireRole, requireProjectAccess } = require('../middleware/auth');
const { calendarFromSettings, makeIsWorkDay, addDays, iso } = require('../lib/workdays');
// computePhaseDates lives in lib/ so the group Gantt can use the same one.
const { computePhaseDates } = require('../lib/phaseDates');


// GET /projects/:projectId/phases
router.get('/', requireAuth, requireProjectAccess, async (req, res) => {
  const { data, error } = await req.db
    .from('phases')
    .select('*')
    .eq('project_id', req.params.projectId)
    .order('sort_order');

  if(error) return res.status(400).json({ error: error.message });

  // Look up the project's schedule start date to anchor the cascade, and the
  // company's working calendar so durations skip weekends and holidays.
  let scheduleStart = null;
  let calendar = calendarFromSettings(null);
  try {
    const { data: proj } = await supabaseAdmin
      .from('projects').select('schedule_start_date, company_id').eq('id', req.params.projectId).maybeSingle();
    scheduleStart = proj && proj.schedule_start_date ? proj.schedule_start_date : null;
    if(proj && proj.company_id){
      const { data: co } = await supabaseAdmin
        .from('companies').select('settings').eq('id', proj.company_id).maybeSingle();
      calendar = calendarFromSettings(co && co.settings);
    }
  } catch(e){}

  // Total the days logged against each phase. Without this the delay log
  // was a note nothing read.
  const delayDays = {};
  try {
    const { data: logged } = await supabaseAdmin.from('delay_log')
      .select('phase_id, days_delayed').eq('project_id', req.params.projectId);
    (logged || []).forEach(function(d){
      if(!d.phase_id) return;
      delayDays[d.phase_id] = (delayDays[d.phase_id] || 0) + (parseInt(d.days_delayed, 10) || 0);
    });
  } catch(e){}

  // Dates cascade through the whole ordered list, so compute against every phase
  // BEFORE any filtering — otherwise a trimmed list produces a schedule with holes
  // and the wrong dates.
  const computed = computePhaseDates(data || [], scheduleStart, calendar, delayDays);

  // A contractor sees only the phases for the trades they hold on this project.
  // Done here rather than in the portal: filtering in the browser would still have
  // sent them the entire schedule. Trades are free text entered on two different
  // screens, so match trimmed and case-insensitively.
  if(req.userRole === 'contractor'){
    try {
      const { data: mine } = await supabaseAdmin
        .from('project_contractors')
        .select('trade')
        .eq('project_id', req.params.projectId)
        .eq('user_id', req.userId);
      const trades = new Set(
        (mine || [])
          .map(function(r){ return String(r.trade || '').trim().toLowerCase(); })
          .filter(Boolean)
      );
      const mineOnly = computed.filter(function(p){
        return trades.has(String(p.assignee || '').trim().toLowerCase());
      });
      return res.json(mineOnly);
    } catch(e){
      // Can't establish which trades are theirs — send nothing rather than
      // everything. An empty list is a visible bug; a leaked schedule is not.
      console.warn('[Phases] contractor trade scope failed:', e && e.message);
      return res.json([]);
    }
  }

  res.json(computed);
});

// POST /projects/:projectId/phases
router.post('/', requireAuth, requireRole('owner','builder','pm'), requireProjectAccess, async (req, res) => {
  const { name, status, start_date, end_date, notes, sort_order, tasks, completed_tasks, progress, days, color, simultaneous, assignee, contractor } = req.body;
  if(!name) return res.status(400).json({ error: 'Phase name required' });

  const { data, error } = await supabaseAdmin
    .from('phases')
    .insert({ project_id: req.params.projectId, name, status: status||'pending', start_date, end_date, notes, sort_order: sort_order||0, tasks: tasks||[], completed_tasks: completed_tasks||[], progress: progress||0, days: days||7, color: color||'#128995', simultaneous: simultaneous||false, assignee: assignee||'', contractor: contractor||'' })
    .select()
    .single();

  if(error) return res.status(400).json({ error: error.message });
  res.status(201).json(data);
});

// Status is derived in one place so the browser and the API cannot disagree.
const { applyDerivedStatus, syncProjectStatus } = require('../lib/phaseStatus');

// PUT /projects/:projectId/phases/replace - swap the whole list in one request.
// Declared BEFORE '/:id' on purpose: Express matches in declaration order, and
// below it the word "replace" would be read as a phase id.
//
// This exists because doing it from the browser cost ~52 requests per project
// (read, 25 deletes, re-read, 25 creates), which exhausted the rate limiter
// partway through setting up a multi-lot development.
router.put('/replace', requireAuth, requireRole('owner','builder','pm'), requireProjectAccess, async (req, res) => {
  const { phases } = req.body;
  if(!Array.isArray(phases)) return res.status(400).json({ error: 'phases array required' });
  if(phases.length > 200)    return res.status(400).json({ error: 'too many phases (max 200)' });

  const rows = phases.map((p, i) => ({
    project_id:      req.params.projectId,
    name:            String(p.name == null ? '' : p.name).trim().slice(0, 200),
    status:          p.status || 'pending',
    start_date:      p.start_date || null,
    end_date:        p.end_date || null,
    notes:           p.notes || null,
    sort_order:      Number.isFinite(Number(p.sort_order)) ? Number(p.sort_order) : i,
    tasks:           Array.isArray(p.tasks) ? p.tasks : [],
    completed_tasks: Array.isArray(p.completed_tasks) ? p.completed_tasks : [],
    progress:        Number(p.progress) || 0,
    days:            Number(p.days) || 7,
    color:           p.color || '#128995',
    simultaneous:    !!p.simultaneous,
    assignee:        p.assignee || '',
    contractor:      p.contractor || '',
  }));
  if(rows.some(r => !r.name)) return res.status(400).json({ error: 'every phase needs a name' });

  // Keep the current rows in hand. The delete and the insert are two separate
  // statements, so if the insert fails this is the only way back.
  const { data: previous, error: readErr } = await supabaseAdmin
    .from('phases').select('*').eq('project_id', req.params.projectId);
  if(readErr) return res.status(400).json({ error: readErr.message });

  const { error: delErr } = await supabaseAdmin
    .from('phases').delete().eq('project_id', req.params.projectId);
  if(delErr) return res.status(400).json({ error: delErr.message });

  if(!rows.length){
    syncProjectStatus(req.params.projectId).catch(function(){});
    return res.json([]);
  }

  const { data, error } = await supabaseAdmin
    .from('phases').insert(rows).select().order('sort_order');

  if(error){
    // Put the old schedule back, ids and all, so anything keyed to a phase id
    // still points at something real.
    if(previous && previous.length){
      const { error: backErr } = await supabaseAdmin.from('phases').insert(previous);
      if(backErr){
        console.error('[Phases] replace failed AND restore failed for project',
          req.params.projectId, backErr.message);
        return res.status(500).json({
          error: 'Could not save the phases, and the previous ones could not be put back. ' +
                 'Nothing was written in their place - reload before editing this schedule.' });
      }
    }
    return res.status(400).json({ error: error.message });
  }

  syncProjectStatus(req.params.projectId).catch(function(){});
  res.json(data);
});

// PUT /projects/:projectId/phases/:id
router.put('/:id', requireAuth, requireRole('owner','builder','pm'), requireProjectAccess, async (req, res) => {
  // PRESENCE, not value, decides who owns status on this request. The builder's
  // autosave sends status for every phase on every checkbox click, so comparing
  // values would hand the browser authority over all of them. The edit modal and
  // "mark complete" set it deliberately; the autosave omits it entirely.
  const explicitStatus = Object.prototype.hasOwnProperty.call(req.body, 'status');
  // qc_items is the phase's QC checklist. It must be named here or it is
  // dropped without a word — the same way tasks and contractor were.
  const { name, status, start_date, end_date, actual_end, notes, sort_order, tasks, completed_tasks, progress, days, color, simultaneous, assignee, contractor, qc_items } = req.body;

  const { data, error } = await supabaseAdmin
    .from('phases')
    // Undefined fields are omitted by supabase-js, so a caller that doesn't send
    // qc_items leaves the stored checklist alone.
    .update({ name, status, start_date, end_date, actual_end, notes, sort_order, tasks, completed_tasks, progress, days, color, simultaneous, assignee, contractor, qc_items, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .eq('project_id', req.params.projectId)
    .select()
    .single();

  if(error) return res.status(400).json({ error: error.message });

  const out = explicitStatus ? data : await applyDerivedStatus(data, req.params.projectId);
  syncProjectStatus(req.params.projectId).catch(function(){});
  res.json(out);
});

// PUT /projects/:projectId/phases — bulk update (reorder + status)
router.put('/', requireAuth, requireRole('owner','builder','pm'), requireProjectAccess, async (req, res) => {
  const { phases } = req.body;
  if(!Array.isArray(phases)) return res.status(400).json({ error: 'phases array required' });

  const updates = await Promise.all(phases.map(ph =>
    supabaseAdmin.from('phases')
      .update({ name: ph.name, status: ph.status, start_date: ph.start_date, end_date: ph.end_date, sort_order: ph.sort_order, tasks: ph.tasks, completed_tasks: ph.completed_tasks, progress: ph.progress, updated_at: new Date().toISOString() })
      .eq('id', ph.id)
      .eq('project_id', req.params.projectId)
      .select()
  ));

  const errors = updates.filter(u => u.error);
  if(errors.length) return res.status(400).json({ error: errors[0].error.message });
  res.json(updates.map(u => u.data));
});

// DELETE /projects/:projectId/phases/:id
router.delete('/:id', requireAuth, requireRole('owner','builder'), async (req, res) => {
  const { error } = await supabaseAdmin
    .from('phases')
    .delete()
    .eq('id', req.params.id)
    .eq('project_id', req.params.projectId);

  if(error) return res.status(400).json({ error: error.message });
  res.json({ success: true });
});

// Phase templates
// GET /projects/:projectId/phases/templates
router.get('/templates', requireAuth, async (req, res) => {
  const { data, error } = await req.db
    .from('phase_templates')
    .select('*')
    .eq('company_id', req.companyId)
    .order('created_at');

  if(error) return res.status(400).json({ error: error.message });
  res.json(data);
});

// POST /projects/:projectId/phases/templates
router.post('/templates', requireAuth, requireRole('owner','builder','pm'), async (req, res) => {
  const { name, phases } = req.body;
  if(!name || !phases) return res.status(400).json({ error: 'name and phases required' });

  const { data, error } = await supabaseAdmin
    .from('phase_templates')
    .insert({ company_id: req.companyId, name, phases, created_by: req.userId })
    .select()
    .single();

  if(error) return res.status(400).json({ error: error.message });
  res.status(201).json(data);
});


// ── Task photos ──────────────────────────────────────────────────────────────
// A task is identified by (project_id, phase_id, task_idx), the same key
// project_inspections already uses, rather than a second scheme.

const PHOTO_MIN_TO_COMPLETE = 5;   // the gate the portal's design always implied
const PHOTO_MAX_PER_TASK    = 12;  // matches the original modal's cap

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },  // 25MB — phone photos, not plan sets
});

// Load the phase and, for a contractor, confirm it is one of their trades on
// this project. requireProjectAccess only proves they are ON the project; it
// says nothing about which trade's work is theirs to touch.
async function loadPhaseForCaller(req, phaseId){
  const { data: phase } = await supabaseAdmin
    .from('phases').select('*')
    .eq('id', phaseId).eq('project_id', req.params.projectId)
    .maybeSingle();
  if(!phase) return { status: 404, message: 'Phase not found' };

  if(req.userRole === 'contractor'){
    const { data: mine } = await supabaseAdmin
      .from('project_contractors').select('trade')
      .eq('project_id', req.params.projectId).eq('user_id', req.userId);
    const trades = new Set(
      (mine || [])
        .map(function(r){ return String(r.trade || '').trim().toLowerCase(); })
        .filter(Boolean)
    );
    if(!trades.has(String(phase.assignee || '').trim().toLowerCase())){
      return { status: 403, message: 'That phase is not your trade on this project' };
    }
  }
  return { phase: phase };
}

function taskNameAt(phase, idx){
  const tasks = Array.isArray(phase.tasks) ? phase.tasks : [];
  const raw = tasks[idx];
  if(typeof raw === 'string') return raw;
  return (raw && raw.name) || null;
}

async function countTaskPhotos(projectId, phaseId, taskIdx){
  const { count } = await supabaseAdmin
    .from('task_photos').select('id', { count: 'exact', head: true })
    .eq('project_id', projectId).eq('phase_id', phaseId).eq('task_idx', taskIdx);
  return count || 0;
}

// GET /projects/:projectId/phases/:id/photos[?task_idx=]
router.get('/:id/photos', requireAuth, requireProjectAccess, async (req, res) => {
  const scope = await loadPhaseForCaller(req, req.params.id);
  if(scope.status) return res.status(scope.status).json({ error: scope.message });

  let q = supabaseAdmin.from('task_photos').select('*')
    .eq('project_id', req.params.projectId).eq('phase_id', scope.phase.id)
    .order('uploaded_at', { ascending: true });
  if(req.query.task_idx != null && req.query.task_idx !== ''){
    q = q.eq('task_idx', parseInt(req.query.task_idx, 10));
  }

  const { data, error } = await q;
  if(error) return res.status(400).json({ error: error.message });

  const withUrls = await Promise.all((data || []).map(async function(p){
    try { return Object.assign({}, p, { signed_url: await getSignedUrl('files', p.storage_url) }); }
    catch(e){ return Object.assign({}, p, { signed_url: null }); }
  }));
  res.json(withUrls);
});

// POST /projects/:projectId/phases/:id/photos  (multipart: photos[], task_idx)
router.post('/:id/photos', requireAuth, requireProjectAccess,
  photoUpload.array('photos', PHOTO_MAX_PER_TASK), async (req, res) => {
  const scope = await loadPhaseForCaller(req, req.params.id);
  if(scope.status) return res.status(scope.status).json({ error: scope.message });

  if(!req.files || !req.files.length) return res.status(400).json({ error: 'No photos uploaded' });

  const taskIdx = parseInt(req.body.task_idx, 10);
  if(isNaN(taskIdx)) return res.status(400).json({ error: 'task_idx required' });
  const taskName = taskNameAt(scope.phase, taskIdx);
  if(!taskName) return res.status(400).json({ error: 'No such task on this phase' });

  const already = await countTaskPhotos(req.params.projectId, scope.phase.id, taskIdx);
  const room = Math.max(0, PHOTO_MAX_PER_TASK - already);
  if(room === 0){
    return res.status(400).json({ error: 'This task already has the maximum of ' + PHOTO_MAX_PER_TASK + ' photos' });
  }

  const uploaded = [];
  const rejected = [];
  for(const file of req.files.slice(0, room)){
    // Photos, not documents. The gate exists so the builder can see the work.
    if(!/^image\//.test(file.mimetype || '')){
      rejected.push({ name: file.originalname, reason: 'not an image' });
      continue;
    }
    const safe = String(file.originalname || 'photo').replace(/[^a-zA-Z0-9.-]/g, '_');
    const path = req.params.projectId + '/tasks/' + scope.phase.id + '/' + taskIdx + '/' + Date.now() + '-' + safe;
    try {
      const storagePath = await uploadFile('files', path, file.buffer, file.mimetype);
      const { data, error } = await supabaseAdmin.from('task_photos').insert({
        project_id:  req.params.projectId,
        phase_id:    scope.phase.id,
        task_idx:    taskIdx,
        task_name:   taskName,
        storage_url: storagePath,
        name:        file.originalname,
        file_size:   file.size,
        mime_type:   file.mimetype,
        uploaded_by: req.userId,
      }).select().single();
      if(error) rejected.push({ name: file.originalname, reason: error.message });
      else uploaded.push(data);
    } catch(e){
      console.error('[TaskPhotos] upload failed:', e && e.message);
      rejected.push({ name: file.originalname, reason: 'storage error' });
    }
  }

  if(!uploaded.length){
    return res.status(400).json({ error: 'No photos could be stored', rejected: rejected });
  }
  res.status(201).json({
    uploaded: uploaded,
    rejected: rejected,
    total: already + uploaded.length,
    required: PHOTO_MIN_TO_COMPLETE,
  });
});

// DELETE /projects/:projectId/phases/:id/photos/:photoId
router.delete('/:id/photos/:photoId', requireAuth, requireProjectAccess, async (req, res) => {
  const scope = await loadPhaseForCaller(req, req.params.id);
  if(scope.status) return res.status(scope.status).json({ error: scope.message });

  const { data: photo } = await supabaseAdmin.from('task_photos')
    .select('id, storage_url, uploaded_by, task_idx, task_name')
    .eq('id', req.params.photoId).eq('phase_id', scope.phase.id)
    .maybeSingle();
  if(!photo) return res.status(404).json({ error: 'Photo not found' });

  const isAdmin = ['owner','builder','pm'].includes(req.userRole);
  if(!isAdmin && photo.uploaded_by !== req.userId){
    return res.status(403).json({ error: 'You can only remove photos you uploaded' });
  }

  try { await deleteFile('files', photo.storage_url); }
  catch(e){ console.warn('[TaskPhotos] storage delete failed:', e && e.message); }
  await supabaseAdmin.from('task_photos').delete().eq('id', photo.id);

  // A completed task that drops below the minimum stops being complete. Work
  // should not stay marked done on evidence that is no longer there.
  let uncompleted = false;
  const left = await countTaskPhotos(req.params.projectId, scope.phase.id, photo.task_idx);
  const done = (Array.isArray(scope.phase.completed_tasks) ? scope.phase.completed_tasks : [])
    .filter(function(v){ return typeof v === 'number'; });
  const at = done.indexOf(photo.task_idx);
  if(at >= 0 && left < PHOTO_MIN_TO_COMPLETE){
    done.splice(at, 1);
    const total = Array.isArray(scope.phase.tasks) ? scope.phase.tasks.length : 0;
    await supabaseAdmin.from('phases').update({
      completed_tasks: done,
      progress: total ? Math.round((done.length / total) * 100) : 0,
      updated_at: new Date().toISOString(),
    }).eq('id', scope.phase.id).eq('project_id', req.params.projectId);
    uncompleted = true;
  }

  res.json({ success: true, remaining: left, required: PHOTO_MIN_TO_COMPLETE, uncompleted: uncompleted });
});

// PUT /projects/:projectId/phases/:id/task-complete  { task_idx, complete }
// The photo minimum is enforced here. In the original design it lived only in
// the browser, which means it was advisory — anyone calling the API directly
// could mark work complete with nothing to show for it.
router.put('/:id/task-complete', requireAuth, requireProjectAccess, async (req, res) => {
  const scope = await loadPhaseForCaller(req, req.params.id);
  if(scope.status) return res.status(scope.status).json({ error: scope.message });

  const taskIdx = parseInt(req.body.task_idx, 10);
  if(isNaN(taskIdx)) return res.status(400).json({ error: 'task_idx required' });
  const taskName = taskNameAt(scope.phase, taskIdx);
  if(!taskName) return res.status(400).json({ error: 'No such task on this phase' });

  const complete = req.body.complete !== false;

  if(complete){
    const have = await countTaskPhotos(req.params.projectId, scope.phase.id, taskIdx);
    if(have < PHOTO_MIN_TO_COMPLETE){
      return res.status(400).json({
        error: 'Upload at least ' + PHOTO_MIN_TO_COMPLETE + ' photos to mark this task complete',
        photos: have, required: PHOTO_MIN_TO_COMPLETE,
      });
    }
  }

  const tasks = Array.isArray(scope.phase.tasks) ? scope.phase.tasks : [];
  // The builder stores task INDICES here (BPD:3216, :3859) and re-maps them when
  // a task is deleted. Storing names produced a list it could not read. Filtering
  // to numbers also drops any names written before this was fixed.
  const done = (Array.isArray(scope.phase.completed_tasks) ? scope.phase.completed_tasks : [])
    .filter(function(v){ return typeof v === 'number'; });
  const at = done.indexOf(taskIdx);
  if(complete && at < 0) done.push(taskIdx);
  if(!complete && at >= 0) done.splice(at, 1);

  // Keep phases.progress in step, so the builder's progress bar reflects the
  // work instead of having to be set by hand.
  const progress = tasks.length ? Math.round((done.length / tasks.length) * 100) : 0;

  const { data, error } = await supabaseAdmin.from('phases')
    .update({ completed_tasks: done, progress: progress, updated_at: new Date().toISOString() })
    .eq('id', scope.phase.id).eq('project_id', req.params.projectId)
    .select().single();
  if(error) return res.status(400).json({ error: error.message });

  // The omission that caused the Drywall defect: this route updated progress and
  // left status untouched, so a phase a contractor finished stayed `pending`.
  const out = await applyDerivedStatus(data, req.params.projectId);
  syncProjectStatus(req.params.projectId).catch(function(){});

  res.json({
    success: true,
    completed_tasks: out.completed_tasks,
    progress: out.progress,
    status: out.status,
    all_complete: tasks.length > 0 && done.length === tasks.length,
  });
});

module.exports = router;
