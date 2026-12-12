// Cascaded phase dates, in one place.
//
// This used to live inside routes/phases.js, which meant the project page could
// compute a schedule and the group Gantt could not. Both read it from here now,
// so the dates on the chart and the dates inside a project cannot disagree.

const { makeIsWorkDay, addDays, iso, calendarFromSettings } = require('./workdays');

// Compute cascaded start/end dates for phases from a project start date.
// Phases run sequentially in sort_order; phases flagged simultaneous run
// parallel to the previous phase (share its start), not after it.
// An explicit start_date already on a phase re-anchors the chain from there.
function computePhaseDates(phases, scheduleStart, calendar, delays){
  const cal = calendar || calendarFromSettings(null);
  const anchorYear = scheduleStart ? parseInt(scheduleStart.slice(0,4), 10) : new Date().getUTCFullYear();
  // Enough span for a long build plus its holidays either side.
  const isWorkDay = makeIsWorkDay(cal, anchorYear, anchorYear + 5);
  const nextWorkDay = d => { let x = new Date(d); while(!isWorkDay(x)) x = addDays(x, 1); return x; };
  // Advance n WORKING days from a working day (n=1 is the next one).
  const addWorkDays = (d, n) => { let x = new Date(d); for(let i=0;i<n;i++){ do { x = addDays(x,1); } while(!isWorkDay(x)); } return x; };

  let anchor = scheduleStart ? new Date(scheduleStart+'T00:00:00Z') : null;
  let prevStart = null, prevEnd = null;
  return phases.map(p => {
    // A logged delay lengthens the phase. The delay form asks for actual
    // days against scheduled days, so it is work that took longer, not work
    // that started late — and everything downstream moves with it.
    const lost = (delays && delays[p.id]) ? delays[p.id] : 0;
    const days = Math.max(1, (parseInt(p.days,10) || 7) + lost);
    // If this phase has an explicitly set start_date, re-anchor to it.
    if(p.start_date){ anchor = new Date(p.start_date+'T00:00:00Z'); }
    if(!anchor){
      // No anchor available yet — leave dates null.
      return { ...p, start_date: p.start_date || null, end_date: p.end_date || null };
    }
    let start;
    if(p.simultaneous && prevStart){
      start = new Date(prevStart);            // parallel to previous phase
    } else {
      start = prevEnd ? addWorkDays(prevEnd, 1) : nextWorkDay(anchor);
    }
    // A duration is a count of WORK days, so the last day is days-1 working
    // days after the first — weekends and holidays in between don't count.
    const end = addWorkDays(start, days - 1);
    prevStart = start;
    // For simultaneous phases, don't advance the sequential cursor past a
    // longer preceding phase — keep the later of the two ends as the cursor.
    prevEnd = (p.simultaneous && prevEnd && prevEnd > end) ? prevEnd : end;
    return { ...p, start_date: iso(start), end_date: iso(end) };
  });
}

module.exports = { computePhaseDates };
