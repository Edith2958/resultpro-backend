// Slows down guessing. After too many wrong tries for the same thing (an email, an admission
// number, a PIN) it refuses further tries for a while — even with the right answer.
// Counts are kept in memory, so they reset when the server restarts. That is fine for now.

function createLimiter({ max, windowMs }) {
  const buckets = new Map(); // key -> { count, first }

  function live(key) {
    const entry = buckets.get(key);
    if (entry && Date.now() - entry.first > windowMs) { buckets.delete(key); return null; }
    return entry || null;
  }

  const limiter = {
    // Seconds left before they may try again, or 0 if they are free to try.
    blockedFor(key) {
      const entry = live(key);
      if (!entry || entry.count < max) return 0;
      return Math.max(1, Math.ceil((entry.first + windowMs - Date.now()) / 1000));
    },
    fail(key) {
      const entry = live(key);
      if (entry) entry.count++; else buckets.set(key, { count: 1, first: Date.now() });
    },
    clear(key) { buckets.delete(key); },
    reset() { buckets.clear(); },
  };

  // Forget old entries now and then, so memory never grows without end.
  setInterval(() => { for (const key of [...buckets.keys()]) live(key); }, 10 * 60 * 1000).unref();
  return limiter;
}

const FIFTEEN_MINUTES = 15 * 60 * 1000;

module.exports = {
  createLimiter,
  limits: {
    staffEmail: createLimiter({ max: 8, windowMs: FIFTEEN_MINUTES }),         // wrong passwords for one email
    staffIp: createLimiter({ max: 60, windowMs: FIFTEEN_MINUTES }),           // wrong passwords from one device/network
    studentAdmission: createLimiter({ max: 25, windowMs: FIFTEEN_MINUTES }),  // wrong surnames for one admission number
    studentIp: createLimiter({ max: 300, windowMs: FIFTEEN_MINUTES }),        // generous: a whole school can share one network
    pin: createLimiter({ max: 10, windowMs: FIFTEEN_MINUTES }),               // wrong PINs for one student
  },
};
