// IST calendar days as UTC instants. `end` is exclusive.
const IST_MS = 5.5 * 60 * 60 * 1000, DAY_MS = 24 * 60 * 60 * 1000, MAX_RANGE_DAYS = 92;

const badRange = (message) => Object.assign(new Error(message), { status: 400 });
const istToday = (now = new Date()) => new Date(now.getTime() + IST_MS).toISOString().slice(0, 10);

function istDayBounds(dateStr = istToday()) {
  const utc = new Date(`${dateStr}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || Number.isNaN(utc.getTime()) || utc.toISOString().slice(0, 10) !== dateStr) {
    throw badRange('Dates must be YYYY-MM-DD');
  }
  const start = new Date(utc.getTime() - IST_MS);
  return { start, end: new Date(start.getTime() + DAY_MS) };
}

// { from, to } are IST days, both included; default today. Only `to` given = that one day.
function parseRange({ from, to } = {}, now = new Date()) {
  const last = to || istToday(now), first = from || last;
  const { start } = istDayBounds(String(first)), { end } = istDayBounds(String(last));
  const days = Math.round((end - start) / DAY_MS);
  if (days < 1) throw badRange('"from" must not be after "to"');
  if (days > MAX_RANGE_DAYS) throw badRange(`The range can be at most ${MAX_RANGE_DAYS} days`);
  return { from: String(first), to: String(last), start, end, days };
}

module.exports = { istDayBounds, parseRange, MAX_RANGE_DAYS };
