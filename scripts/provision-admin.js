const baseUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const username = String(process.env.ADMIN_USERNAME || '').trim().toLowerCase();

if (!baseUrl || !serviceKey || !email || !username) {
  console.error('Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ADMIN_EMAIL, and ADMIN_USERNAME first.');
  process.exit(1);
}
if (new URL(baseUrl).protocol !== 'https:') throw new Error('SUPABASE_URL must use HTTPS.');

function readPassword() {
  if (!process.stdin.isTTY) throw new Error('Run this script in an interactive terminal to enter the administrator password securely.');
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let value = '';
    process.stdout.write('New administrator password (input hidden): ');
    stdin.setRawMode(true);
    stdin.resume();
    const cleanup = () => { stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', onData); process.stdout.write('\n'); };
    const onData = chunk => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\u0003') { cleanup(); reject(new Error('Cancelled.')); return; }
        if (char === '\r' || char === '\n') {
          cleanup();
          if (value.length < 12) reject(new Error('Use a password with at least 12 characters.'));
          else resolve(value);
          return;
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ') value += char;
      }
    };
    stdin.on('data', onData);
  });
}

async function request(path, options = {}) {
  const response = await fetch(new URL(path, `${baseUrl}/`), {
    ...options,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!response.ok) {
    const error = new Error(`Supabase provisioning request failed (HTTP ${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return body;
}

async function main() {
  const password = await readPassword();
  const existing = await request(`/rest/v1/profiles?select=id,email,username,role&or=(email.eq.${encodeURIComponent(email)},username.eq.${encodeURIComponent(username)})`);
  if (Array.isArray(existing) && existing.length) throw new Error('A profile already uses that email or username. Nothing was changed.');

  // The operator supplies this credential through hidden terminal input; it
  // is used only in the Auth API request and is never logged or persisted here.
  const auth = await request('/auth/v1/admin/users', {
    method: 'POST',
    body: JSON.stringify({
      email,
      password,
      email_confirm: true,
      app_metadata: { role: 'administrator', username },
      user_metadata: { username }
    })
  });
  const user = auth?.user || auth;
  if (!user?.id || String(user.email || '').toLowerCase() !== email || user.app_metadata?.role !== 'administrator') {
    throw new Error('Supabase Auth created a user, but its identity or trusted role did not verify. Do not retry; inspect Auth Users and public.profiles.');
  }

  try {
    await request('/rest/v1/profiles', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ id: user.id, email, username, role: 'administrator' })
    });
  } catch {
    throw new Error(`Auth user ${user.id} was created but the profile insert failed. No existing account was overwritten. Inspect Supabase Auth and public.profiles, then reconcile manually before retrying.`);
  }

  const profiles = await request(`/rest/v1/profiles?select=id,email,username,role&id=eq.${encodeURIComponent(user.id)}`);
  const profile = Array.isArray(profiles) ? profiles[0] : null;
  if (!profile || profile.id !== user.id || profile.role !== 'administrator') {
    throw new Error('Administrator profile verification failed. Inspect the Auth user and profile before proceeding.');
  }
  console.log(`Administrator Auth user and profile verified for ${email} (${user.id}). Sign in once to verify the credential, then store it in the institution password manager.`);
}

main().catch(error => {
  console.error(error.message || 'Administrator provisioning failed.');
  process.exitCode = 1;
});
