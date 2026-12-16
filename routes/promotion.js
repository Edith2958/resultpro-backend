const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireRole } = require('../utils/auth');

// Only a school's exam officer can promote that school's students.
router.use(requireRole('exam_officer'));

/* ---------------------------- class names ---------------------------- */

// JSS1A -> { stage: 'JSS', year: 1, arm: 'A' }.  SS3C -> { stage: 'SS', year: 3, arm: 'C' }.
function parseClass(name) {
  const m = /^(JSS|SS)\s*([1-3])\s*([A-Za-z0-9]*)$/i.exec(String(name || '').trim());
  if (!m) return null;
  return { stage: m[1].toUpperCase(), year: Number(m[2]), arm: m[3].toUpperCase() };
}

// Where a class goes by default: JSS1 -> JSS2 -> JSS3 -> SS1 -> SS2 -> SS3 -> leaves school. The arm stays the same.
function suggestionFor(className) {
  const c = parseClass(className);
  if (!c) return { type: 'repeat' };                       // a class name we do not recognise: do not guess
  if (c.stage === 'SS' && c.year === 3) return { type: 'graduate' };
  if (c.stage === 'JSS' && c.year === 3) return { type: 'class', class: `SS1${c.arm}` };
  return { type: 'class', class: `${c.stage}${c.year + 1}${c.arm}` };
}

const nextSessionOf = (session) => {
  const [a] = String(session).split('/');
  return `${Number(a) + 1}/${Number(a) + 2}`;
};

/* ---------------------------- loading ---------------------------- */

async function loadSchool(db, schoolId) {
  return (await db.query('SELECT id, current_term, current_session FROM schools WHERE id = $1', [schoolId])).rows[0];
}

// Every active student, with the class they are in THIS session.
async function loadActiveStudents(db, schoolId, session) {
  const { rows } = await db.query(
    `SELECT s.id, s.name, s.admission_no, COALESCE(e.class, s.class) AS class
     FROM students s
     LEFT JOIN enrollments e ON e.student_id = s.id AND e.school_id = s.school_id AND e.session = $2
     WHERE s.school_id = $1 AND s.status = 'active'
     ORDER BY COALESCE(e.class, s.class) ASC, s.name ASC`,
    [schoolId, session]
  );
  return rows;
}

async function loadClassNames(db, schoolId) {
  return (await db.query('SELECT name FROM classes WHERE school_id = $1 ORDER BY name ASC', [schoolId])).rows.map((r) => r.name);
}

/* ------------------- can the last promotion be undone? ------------------- */

// Returns null if it can, or a plain sentence saying why not.
async function undoBlocker(db, schoolId, promo) {
  const school = await loadSchool(db, schoolId);
  if (school.current_session !== promo.to_session) return `The school is no longer in ${promo.to_session}.`;
  const used = await db.query(
    `SELECT (SELECT COUNT(*) FROM results WHERE school_id = $1 AND session = $2)
          + (SELECT COUNT(*) FROM mid_term_results WHERE school_id = $1 AND session = $2)
          + (SELECT COUNT(*) FROM term_records WHERE school_id = $1 AND session = $2)
          + (SELECT COUNT(*) FROM fee_status WHERE school_id = $1 AND session = $2) AS n`,
    [schoolId, promo.to_session]
  );
  if (Number(used.rows[0].n) > 0) return `Scores or records have already been entered in ${promo.to_session}, so it can no longer be undone safely.`;

  const stats = await db.query(
    `SELECT
       (SELECT COUNT(*) FROM promotion_moves WHERE promotion_id = $1 AND to_class IS NOT NULL) AS moved,
       (SELECT COUNT(*) FROM enrollments WHERE school_id = $2 AND session = $3) AS placed,
       (SELECT COUNT(*) FROM promotion_moves m JOIN students s ON s.id = m.student_id AND s.school_id = m.school_id
          WHERE m.promotion_id = $1 AND m.to_class IS NOT NULL AND s.class <> m.to_class) AS changed`,
    [promo.id, schoolId, promo.to_session]
  );
  const { moved, placed, changed } = stats.rows[0];
  if (Number(placed) !== Number(moved)) return 'Students have been added to the new session since the promotion.';
  if (Number(changed) > 0) return 'Some students have been moved to another class since the promotion.';
  return null;
}

async function lastPromotion(db, schoolId) {
  const { rows } = await db.query(
    `SELECT id, from_session, to_session, from_term, summary, created_at, undone_at
     FROM promotions WHERE school_id = $1 ORDER BY id DESC LIMIT 1`, [schoolId]);
  if (!rows[0]) return null;
  const p = rows[0];
  const blocker = p.undone_at ? 'Already undone.' : await undoBlocker(db, schoolId, p);
  return { ...p, can_undo: !p.undone_at && !blocker, undo_blocked_reason: p.undone_at ? null : blocker };
}

/* ---------------------------- the plan ---------------------------- */

/**
 * GET /api/promotion/plan
 * What the wizard shows first: every class with its students and where it would go by default.
 */
router.get('/plan', async (req, res) => {
  try {
    const school = await loadSchool(pool, req.auth.schoolId);
    const students = await loadActiveStudents(pool, req.auth.schoolId, school.current_session);
    const existing = await loadClassNames(pool, req.auth.schoolId);
    const existingLower = new Set(existing.map((n) => n.toLowerCase()));

    const byClass = new Map();
    for (const s of students) {
      if (!byClass.has(s.class)) byClass.set(s.class, []);
      byClass.get(s.class).push({ id: s.id, name: s.name, admission_no: s.admission_no });
    }
    const classes = [...byClass.entries()].map(([name, list]) => {
      const suggestion = suggestionFor(name);
      return {
        class: name, count: list.length, students: list,
        suggestion: suggestion.type === 'class'
          ? { ...suggestion, exists: existingLower.has(suggestion.class.toLowerCase()) }
          : suggestion,
      };
    });

    const warnings = [];
    if (school.current_term !== 'Third Term') warnings.push(`The school is in ${school.current_term}. Promotion is normally done after Third Term, once every result is final.`);
    if (!students.length) warnings.push('There are no active students to promote.');

    res.set('Cache-Control', 'no-store');
    res.json({
      current_session: school.current_session, current_term: school.current_term,
      next_session: nextSessionOf(school.current_session),
      classes, existing_classes: existing, warnings,
      last_promotion: await lastPromotion(pool, req.auth.schoolId),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to prepare the promotion' });
  }
});

/* ---------------------- turning choices into moves ---------------------- */

// body: { to_session, class_destinations: { JSS1A: 'JSS2A' | 'GRADUATE' | 'REPEAT' }, student_overrides: { "12": 'REPEAT' | 'GRADUATE' | 'JSS2C' } }
// Returns { error } or { moves, createClasses, summary }.
async function buildMoves(db, schoolId, body) {
  const school = await loadSchool(db, schoolId);
  const expected = nextSessionOf(school.current_session);
  const toSession = String(body.to_session || '').replace(/\s+/g, '').replace('-', '/');
  if (toSession !== expected) return { error: `The next session after ${school.current_session} is ${expected}.` };

  const students = await loadActiveStudents(db, schoolId, school.current_session);
  if (!students.length) return { error: 'There are no active students to promote.' };

  const classDest = body.class_destinations && typeof body.class_destinations === 'object' ? body.class_destinations : {};
  const overrides = body.student_overrides && typeof body.student_overrides === 'object' ? body.student_overrides : {};
  const known = new Set(students.map((s) => String(s.id)));
  for (const id of Object.keys(overrides)) if (!known.has(String(id))) return { error: 'One of the students you changed is not an active student of this school.' };

  const existing = await loadClassNames(db, schoolId);
  const existingByLower = new Map(existing.map((n) => [n.toLowerCase(), n]));

  // Resolves a choice ('GRADUATE', 'REPEAT' or a class name) to { graduate } or { to }.
  const resolve = (choice, fromClass) => {
    const c = String(choice || '').trim();
    if (!c) return { error: `Choose where ${fromClass} goes.` };
    if (c.toUpperCase() === 'GRADUATE') return { graduate: true };
    if (c.toUpperCase() === 'REPEAT') return { to: fromClass };
    if (!/^[A-Za-z0-9 ]{1,20}$/.test(c)) return { error: `"${c}" is not a valid class name.` };
    return { to: existingByLower.get(c.toLowerCase()) || c.replace(/\s+/g, '').toUpperCase() };
  };

  const moves = [];
  const toCreate = new Map();
  for (const s of students) {
    const classChoice = classDest[s.class];
    const own = overrides[String(s.id)];
    const choice = own !== undefined ? own : classChoice;
    const r = resolve(choice, s.class);
    if (r.error) return { error: r.error };

    if (r.graduate) { moves.push({ id: s.id, from: s.class, to: null, action: 'graduate' }); continue; }
    if (!existingByLower.has(r.to.toLowerCase()) && r.to.toLowerCase() !== s.class.toLowerCase()) {
      const parsed = parseClass(r.to);
      if (!parsed || !parsed.arm) return { error: `The class ${r.to} does not exist, and I cannot tell how to create it. Add it under Classes first.` };
      toCreate.set(r.to.toLowerCase(), { name: r.to, level: `${parsed.stage}${parsed.year}`, arm: parsed.arm });
    }
    const sameAsClass = own === undefined;
    const action = r.to.toLowerCase() === s.class.toLowerCase() ? 'repeat' : sameAsClass ? 'promote' : (resolve(classChoice, s.class).to === r.to ? 'promote' : 'move');
    moves.push({ id: s.id, from: s.class, to: r.to, action });
  }

  const count = (a) => moves.filter((m) => m.action === a).length;
  const perDestination = {};
  for (const m of moves) { const k = m.to || 'Graduating'; perDestination[k] = (perDestination[k] || 0) + 1; }
  return {
    moves, createClasses: [...toCreate.values()], toSession,
    summary: {
      students: moves.length, promoted: count('promote'), repeating: count('repeat'), moved: count('move'), graduating: count('graduate'),
      new_classes: [...toCreate.values()].map((c) => c.name), per_destination: perDestination,
    },
  };
}

/**
 * POST /api/promotion/preview
 * Checks the choices and says exactly what would happen. Changes nothing.
 */
router.post('/preview', async (req, res) => {
  try {
    const out = await buildMoves(pool, req.auth.schoolId, req.body || {});
    if (out.error) return res.status(400).json({ error: out.error });
    res.json({ summary: out.summary, to_session: out.toSession });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to check the promotion' });
  }
});

/**
 * POST /api/promotion/start
 * Starts the new session: moves every student, creates any missing classes, graduates the leavers,
 * and sets the school to the new session's First Term. All or nothing.
 */
router.post('/start', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [req.auth.schoolId]); // two clicks at once cannot both run

    const out = await buildMoves(client, req.auth.schoolId, req.body || {});
    if (out.error) { await client.query('ROLLBACK'); return res.status(400).json({ error: out.error }); }
    const school = await loadSchool(client, req.auth.schoolId);

    const live = await client.query('SELECT 1 FROM promotions WHERE school_id = $1 AND to_session = $2 AND undone_at IS NULL', [req.auth.schoolId, out.toSession]);
    if (live.rows.length) { await client.query('ROLLBACK'); return res.status(409).json({ error: `${out.toSession} has already been started.` }); }

    for (const c of out.createClasses) {
      await client.query('INSERT INTO classes (level, arm, name, school_id) VALUES ($1, $2, $3, $4)', [c.level, c.arm, c.name, req.auth.schoolId]);
    }
    const promo = (await client.query(
      `INSERT INTO promotions (school_id, from_session, to_session, from_term, summary, created_classes)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [req.auth.schoolId, school.current_session, out.toSession, school.current_term, JSON.stringify(out.summary), JSON.stringify(out.createClasses.map((c) => c.name))]
    )).rows[0].id;

    const staying = out.moves.filter((m) => m.to);
    const leaving = out.moves.filter((m) => !m.to);
    if (staying.length) {
      await client.query(
        `INSERT INTO enrollments (school_id, student_id, session, class, joined_term)
         SELECT $1, u.id, $2, u.dest, 'First Term' FROM unnest($3::int[], $4::text[]) AS u(id, dest)
         ON CONFLICT (student_id, session) DO UPDATE SET class = EXCLUDED.class`,
        [req.auth.schoolId, out.toSession, staying.map((m) => m.id), staying.map((m) => m.to)]
      );
      await client.query(
        `UPDATE students s SET class = u.dest FROM unnest($1::int[], $2::text[]) AS u(id, dest)
         WHERE s.id = u.id AND s.school_id = $3`,
        [staying.map((m) => m.id), staying.map((m) => m.to), req.auth.schoolId]
      );
    }
    if (leaving.length) {
      await client.query(
        `UPDATE students SET status = 'graduated', graduated_session = $1 WHERE school_id = $2 AND id = ANY($3::int[])`,
        [school.current_session, req.auth.schoolId, leaving.map((m) => m.id)]
      );
    }
    await client.query(
      `INSERT INTO promotion_moves (promotion_id, school_id, student_id, from_class, to_class, action)
       SELECT $1, $2, u.id, u.fc, u.tc, u.act FROM unnest($3::int[], $4::text[], $5::text[], $6::text[]) AS u(id, fc, tc, act)`,
      [promo, req.auth.schoolId, out.moves.map((m) => m.id), out.moves.map((m) => m.from), out.moves.map((m) => m.to), out.moves.map((m) => m.action)]
    );

    await client.query(`UPDATE schools SET current_session = $1, current_term = 'First Term' WHERE id = $2`, [out.toSession, req.auth.schoolId]);
    await client.query('INSERT INTO school_sessions (school_id, session) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.auth.schoolId, out.toSession]);
    await client.query('COMMIT');
    res.json({ success: true, to_session: out.toSession, summary: out.summary });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') return res.status(409).json({ error: 'This promotion has already been started.' });
    console.error(err);
    res.status(500).json({ error: 'The promotion could not be completed, and nothing was changed.' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/promotion/undo
 * Puts everything back — only while nothing has been entered in the new session yet.
 */
router.post('/undo', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [req.auth.schoolId]);
    const promo = (await client.query(
      `SELECT id, from_session, to_session, from_term, created_classes FROM promotions
       WHERE school_id = $1 AND undone_at IS NULL ORDER BY id DESC LIMIT 1`, [req.auth.schoolId])).rows[0];
    if (!promo) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'There is no promotion to undo.' }); }
    const blocker = await undoBlocker(client, req.auth.schoolId, promo);
    if (blocker) { await client.query('ROLLBACK'); return res.status(409).json({ error: blocker }); }

    await client.query(
      `UPDATE students s SET class = m.from_class FROM promotion_moves m
       WHERE m.promotion_id = $1 AND s.id = m.student_id AND s.school_id = $2`, [promo.id, req.auth.schoolId]);
    await client.query(
      `UPDATE students SET status = 'active', graduated_session = NULL
       WHERE school_id = $1 AND id IN (SELECT student_id FROM promotion_moves WHERE promotion_id = $2 AND action = 'graduate')`,
      [req.auth.schoolId, promo.id]);
    await client.query('DELETE FROM enrollments WHERE school_id = $1 AND session = $2', [req.auth.schoolId, promo.to_session]);
    for (const name of promo.created_classes || []) {   // remove a class the promotion made, if nobody uses it yet
      await client.query(
        `DELETE FROM classes WHERE school_id = $1 AND name = $2
           AND NOT EXISTS (SELECT 1 FROM students WHERE school_id = $1 AND class = $2)
           AND NOT EXISTS (SELECT 1 FROM teacher_subjects WHERE school_id = $1 AND class = $2)
           AND NOT EXISTS (SELECT 1 FROM form_teacher_classes WHERE school_id = $1 AND class = $2)`,
        [req.auth.schoolId, name]);
    }
    await client.query('DELETE FROM school_sessions WHERE school_id = $1 AND session = $2', [req.auth.schoolId, promo.to_session]);
    await client.query('UPDATE schools SET current_session = $1, current_term = $2 WHERE id = $3', [promo.from_session, promo.from_term, req.auth.schoolId]);
    await client.query('UPDATE promotions SET undone_at = NOW() WHERE id = $1 AND school_id = $2', [promo.id, req.auth.schoolId]);
    await client.query('COMMIT');
    res.json({ success: true, session: promo.from_session, term: promo.from_term });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Could not undo the promotion, and nothing was changed.' });
  } finally {
    client.release();
  }
});

module.exports = router;
