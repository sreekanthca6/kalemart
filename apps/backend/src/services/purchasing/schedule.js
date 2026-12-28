// Store-clock date maths for ordering: cut-offs, lead times, delivery and order days.

const STORE_TZ     = 'America/Toronto'; // same clock as Montréal
const DEFAULT_LEAD = 3;                 // business days, when a supplier has none on file

function localParts(now, tz = STORE_TZ) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

// Store-local date (as a UTC-midnight Date) + minutes since local midnight
function storeNow(now = new Date()) {
  const p = localParts(now);
  return { date: new Date(Date.UTC(p.y, p.m - 1, p.d)), minutes: p.h * 60 + p.mi };
}

// The real instant of "HH:MM on this store-local date"
function storeTime(localDate, hhmm) {
  const [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(localDate.getUTCFullYear(), localDate.getUTCMonth(), localDate.getUTCDate(), h, mi);
  const p = localParts(new Date(guess));
  const offset = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - guess; // local − UTC at that moment
  return new Date(guess - offset);
}

const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const isWeekend = d => d.getUTCDay() === 0 || d.getUTCDay() === 6;
const isoDate = d => d.toISOString().slice(0, 10);
// pg returns DATE columns as local-midnight Dates; read them back with local getters
const localDate = d => d instanceof Date
  ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  : String(d).slice(0, 10);

const minutesOf = hhmm => (([h, m]) => h * 60 + m)(hhmm.split(':').map(Number));

function schedule(supplier, now = new Date()) {
  const { date: today, minutes } = storeNow(now);
  const pastCutoff = !!supplier.cutoff_time && minutes >= minutesOf(supplier.cutoff_time);

  // Orders placed after the cut-off (or on a weekend) are processed the next business day
  let orderDay = pastCutoff ? addDays(today, 1) : today;
  while (isWeekend(orderDay)) orderDay = addDays(orderDay, 1);

  let delivery = orderDay, lead = supplier.lead_days ?? DEFAULT_LEAD;
  while (lead > 0) { delivery = addDays(delivery, 1); if (!isWeekend(delivery)) lead--; }
  const days = supplier.delivery_weekdays || [];
  if (days.length) { while (!days.includes(delivery.getUTCDay())) delivery = addDays(delivery, 1); }

  return {
    expectedDate: isoDate(delivery),
    leadDays: Math.round((delivery - today) / 86400000),
    cutoffTime: supplier.cutoff_time || null,
    pastCutoff,
  };
}

// Business days elapsed between two instants (store clock), e.g. for follow-ups
function businessDaysSince(then, now = new Date()) {
  let d = storeNow(then).date, n = 0;
  const end = storeNow(now).date;
  while (d < end) { d = addDays(d, 1); if (!isWeekend(d)) n++; }
  return n;
}

module.exports = {
  STORE_TZ, DEFAULT_LEAD, storeNow, storeTime, addDays, isWeekend, isoDate, localDate, minutesOf,
  schedule, businessDaysSince,
};
