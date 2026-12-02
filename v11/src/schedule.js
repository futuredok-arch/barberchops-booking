'use strict';
// Who is free when. This is the single source of truth for availability; the browser never
// decides. Times are shop-local "HH:MM" strings.
const { dowOf, addDays, toHHMM, toMins } = require('./clock');

const LEAD_MINUTES = 30;     // can't book a slot that starts in less than 30 minutes
const MAX_DAYS_AHEAD = 60;
const LUNCH_MINUTES = 30;   // every barber's lunch break is 30 minutes

function rowToBarber(r) {
  return {
    id: r.id, name: r.name, title: r.title, lang: r.lang, email: r.email,
    daysOff: JSON.parse(r.days_off || '[]'), useCustomHours: !!r.use_custom_hours,
    hours: r.hours ? JSON.parse(r.hours) : null, active: !!r.active, sort: r.sort, hasPin: !!r.pin_hash,
    lunchStart: r.lunch_start || null,
  };
}
function loadBarbers(db, { activeOnly = true } = {}) {
  const rows = db.raw.prepare(`SELECT * FROM barbers ${activeOnly ? 'WHERE active = 1' : ''} ORDER BY sort, created_at`).all();
  return rows.map(rowToBarber);
}
function getBarber(db, id) {
  const r = db.raw.prepare('SELECT * FROM barbers WHERE id = ?').get(id);
  return r ? rowToBarber(r) : null;
}
function timeoffFor(db, barberId, date) {
  return db.raw.prepare('SELECT * FROM timeoff WHERE barber_id = ? AND date = ?').all(barberId, date);
}
function hasDayOff(db, barberId, date) { return timeoffFor(db, barberId, date).some((t) => t.all_day); }
function blockedRanges(db, barberId, date) {
  return timeoffFor(db, barberId, date).filter((t) => !t.all_day && t.from_t && t.to_t)
    .map((t) => ({ start: toMins(t.from_t), end: toMins(t.to_t) }));
}
function shopHoursFor(shopHours, date) { return (shopHours || {})[dowOf(date)] || null; }
function hoursFor(barber, date, shopHours) {
  if (barber.useCustomHours && barber.hours && barber.hours[dowOf(date)]) return barber.hours[dowOf(date)];
  return shopHoursFor(shopHours, date);
}
function works(db, barber, date, shopHours) {
  return !!shopHoursFor(shopHours, date) && !barber.daysOff.includes(dowOf(date)) && !hasDayOff(db, barber.id, date);
}
// Why an EXISTING appointment no longer fits the barber's schedule (null = it fits). Used to warn the owner
// when Days Working / time off / hours change after people already booked.
function conflictReason(db, barber, date, time, duration, shopHours) {
  if (!barber || !barber.active) return 'barber_removed';
  if (barber.daysOff.includes(dowOf(date))) return 'day_off';
  if (hasDayOff(db, barber.id, date)) return 'time_off';
  const hrs = shopHoursFor(shopHours, date) && hoursFor(barber, date, shopHours);
  if (!hrs) return 'shop_closed';
  const s = toMins(time), e = s + duration;
  if (s < hrs.open * 60 || e > hrs.close * 60) return 'outside_hours';
  if (blockedRanges(db, barber.id, date).some((x) => s < x.end && e > x.start)) return 'time_off';
  if (lunchRange(barber).some((x) => s < x.end && e > x.start)) return 'lunch';
  return null;
}
// the barber's lunch as a blocked range on every day they work (none if no lunch is set)
function lunchRange(barber) {
  if (!barber || !barber.lunchStart) return [];
  const start = toMins(barber.lunchStart);
  return [{ start, end: start + LUNCH_MINUTES }];
}
// "Starts late" on one day: block from the barber's opening time that day until the chosen start (15-minute steps).
// Returns { from, to } as HH:MM, or throws a plain-language Error.
function lateStartRange(db, barber, date, startAt, shopHours) {
  if (!/^([01]\d|2[0-3]):(00|15|30|45)$/.test(String(startAt || ''))) throw new Error('Pick a start time in 15-minute steps.');
  if (!works(db, barber, date, shopHours)) throw new Error('That day is already off, so there is nothing to start late.');
  const hrs = hoursFor(barber, date, shopHours);
  if (!hrs) throw new Error('The shop is closed that day.');
  const open = hrs.open * 60, start = toMins(startAt);
  if (start <= open) throw new Error('That is not later than the normal start (' + toHHMM(open) + ').');
  if (start > hrs.close * 60 - 30) throw new Error('That is too close to closing time. Use a whole day off instead.');
  return { from: toHHMM(open), to: toHHMM(start) };
}
function busyRanges(db, clock, barberId, date) {
  const rows = db.raw.prepare(
    `SELECT time, duration FROM bookings WHERE barber_id = ? AND date = ?
     AND (status IN ('upcoming','completed') OR (status = 'pending' AND hold_expires > ?))`
  ).all(barberId, date, clock.nowMs());
  return rows.map((r) => ({ start: toMins(r.time), end: toMins(r.time) + r.duration }));
}
function slotsFor(db, clock, shopHours, barber, date, duration) {
  if (!barber || !works(db, barber, date, shopHours)) return [];
  const hrs = hoursFor(barber, date, shopHours);
  if (!hrs) return [];
  const now = clock.parts();
  const isToday = date === now.date;
  if (date < now.date) return [];
  const busy = busyRanges(db, clock, barber.id, date).concat(blockedRanges(db, barber.id, date), lunchRange(barber));
  const out = [];
  for (let m = hrs.open * 60; m + duration <= hrs.close * 60; m += 30) {
    if (isToday && m <= now.minutes + LEAD_MINUTES) continue;
    if (busy.some((b) => m < b.end && m + duration > b.start)) continue;
    out.push(toHHMM(m));
  }
  return out;
}
function isSlotFree(db, clock, shopHours, barber, date, time, duration) {
  return slotsFor(db, clock, shopHours, barber, date, duration).includes(time);
}
function bookingsCountOn(db, barberId, date) {
  return db.raw.prepare(`SELECT COUNT(*) c FROM bookings WHERE barber_id = ? AND date = ? AND status IN ('upcoming','completed')`).get(barberId, date).c;
}
// "no preference": give the slot to the free barber with the lightest day so far
function assignBarber(db, clock, shopHours, date, time, duration) {
  const free = loadBarbers(db).filter((b) => isSlotFree(db, clock, shopHours, b, date, time, duration));
  if (!free.length) return null;
  free.sort((a, b) => bookingsCountOn(db, a.id, date) - bookingsCountOn(db, b.id, date) || a.sort - b.sort);
  return free[0].id;
}
// next N days: for each date the list of bookable start times (with the barber who would get it)
function availability(db, clock, shopHours, { barberId, duration, days = 14 }) {
  const today = clock.todayISO();
  const barbers = barberId ? [getBarber(db, barberId)].filter((b) => b && b.active) : loadBarbers(db);
  const out = [];
  for (let i = 0; i < Math.min(days, MAX_DAYS_AHEAD); i++) {
    const date = addDays(today, i);
    const byTime = new Map();
    for (const b of barbers) {
      for (const t of slotsFor(db, clock, shopHours, b, date, duration)) {
        if (!byTime.has(t)) byTime.set(t, []);
        byTime.get(t).push(b);
      }
    }
    const slots = [...byTime.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([time, list]) => {
      if (barberId) return { time, barberId };
      list.sort((a, b) => bookingsCountOn(db, a.id, date) - bookingsCountOn(db, b.id, date) || a.sort - b.sort);
      return { time, barberId: list[0].id };
    });
    out.push({ date, slots });
  }
  return out;
}

module.exports = { lateStartRange, LUNCH_MINUTES, lunchRange, conflictReason, loadBarbers, getBarber, slotsFor, isSlotFree, assignBarber, availability, hasDayOff, blockedRanges, hoursFor, works, shopHoursFor, timeoffFor, MAX_DAYS_AHEAD, LEAD_MINUTES };
