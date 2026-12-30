import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.js';
import { base32, sealSecret, validEmail } from './security.js';

const [action, rawEmail] = process.argv.slice(2);
const email = rawEmail?.trim().toLowerCase();
if (!['promote', 'demote'].includes(action) || !validEmail(email)) {
  console.error('Usage: node --env-file-if-exists=.env manage-admin.js promote|demote email');
  process.exit(1);
}
const root = dirname(fileURLToPath(import.meta.url));
const store = await createStore(process.env.DATA_DIR || join(root, 'data'));
try {
  const user = await store.one('SELECT id, email_verified FROM users WHERE email = ?', [email]);
  if (!user) throw new Error('Create and verify the account identity before assigning a role.');
  if (action === 'promote') {
    if (!user.email_verified) throw new Error('The account must verify its email before promotion.');
    const secret = randomBytes(20);
    const sealed = sealSecret(secret);
    await store.run("UPDATE users SET role = 'admin', mfa_secret = ?, mfa_counter = -1 WHERE id = ?", [sealed, user.id]);
    await store.run('DELETE FROM sessions WHERE user_id = ?', [user.id]);
    console.log('Admin role assigned. Add this secret to the authenticator for ' + email + ':');
    console.log(base32(secret));
    console.log('Keep this secret private. Running promote again replaces it.');
  } else {
    await store.run("UPDATE users SET role = 'user', mfa_secret = NULL, mfa_counter = -1 WHERE id = ?", [user.id]);
    await store.run('DELETE FROM sessions WHERE user_id = ?', [user.id]);
    console.log('Admin role removed and sessions revoked.');
  }
  await store.run('INSERT INTO admin_audit (admin_id, action, created_at) VALUES (?, ?, ?)', [user.id, 'operator:' + action, Date.now()]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally { await store.close(); }
