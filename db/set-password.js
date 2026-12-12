// Sets a new password for one account — the owner's emergency tool, for example when an exam
// officer is locked out. (Teachers are reset by the exam office from their page instead.)
// Staff accounts belong to a school, so the school code is part of the command.
// Usage:  node db/set-password.js exam_officers SCHOOLCODE officer@email.com "new password"
//         node db/set-password.js teachers SCHOOLCODE teacher@email.com "new password"
//         node db/set-password.js developer_admins you@email.com "new password"      (no school code)
require('dotenv').config();
const pool = require('./pool');
const { hashPassword, passwordProblem, LOGIN_TABLES } = require('../utils/passwords');
const { findSchoolByCode } = require('../utils/schools');

const args = process.argv.slice(2);
const table = args[0];
const needsSchool = table !== 'developer_admins';
const [schoolCode, email, newPassword] = needsSchool ? args.slice(1) : [null, args[1], args[2]];

(async () => {
  if (!LOGIN_TABLES.includes(table) || !email || !newPassword || (needsSchool && !schoolCode)) {
    console.error('Usage: node db/set-password.js <exam_officers|teachers> <SCHOOLCODE> <email> "<new password>"');
    console.error('   or: node db/set-password.js developer_admins <email> "<new password>"');
    process.exit(1);
  }
  const problem = passwordProblem(newPassword);
  if (problem) { console.error('ERROR: ' + problem); process.exit(1); }

  let schoolId = null;
  if (needsSchool) {
    const school = await findSchoolByCode(schoolCode);
    if (!school) { console.error(`ERROR: no school with the code ${schoolCode}`); await pool.end(); process.exit(1); }
    schoolId = school.id;
  }

  const { rows } = needsSchool
    ? await pool.query(`UPDATE ${table} SET password_hash = $1 WHERE school_id = $3 AND lower(email) = lower($2) RETURNING id`, [await hashPassword(newPassword), email.trim(), schoolId])
    : await pool.query(`UPDATE ${table} SET password_hash = $1 WHERE lower(email) = lower($2) RETURNING id /* school-scope-ok: the developer belongs to no school */`, [await hashPassword(newPassword), email.trim()]);

  // Anyone logged in with the old password is logged out everywhere.
  const ROLE_OF = { teachers: 'teacher', exam_officers: 'exam_officer', developer_admins: 'developer' };
  if (rows.length > 0) {
    await pool.query(
      'DELETE FROM auth_sessions WHERE role = $1 AND user_id = ANY($2::int[]) AND school_id IS NOT DISTINCT FROM $3',
      [ROLE_OF[table], rows.map((r) => r.id), schoolId]
    );
  }
  console.log(rows.length === 0 ? `ERROR: no account with the email ${email} in ${table}` : `DONE: password changed for ${email}`);
  await pool.end();
  if (rows.length === 0) process.exit(1);
})().catch(async (err) => { console.error('ERROR:', err.message); await pool.end(); process.exit(1); });
