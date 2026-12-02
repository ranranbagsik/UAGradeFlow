
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
const SUPABASE_URL = process.env.SUPABASE_URL?.replace(/\/+$/, '');
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const configuredAppBaseUrl = (process.env.APP_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
let PASSWORD_RESET_REDIRECT;
const startupConfigurationErrors = [];

const DATA_TABLES = new Set([
  'settings',
  'subjects',
  'courses',
  'sections',
  'classwork',
  'teachers',
  'students',
  'grades',
  'log'
]);

const PUBLIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/assets/ua-logo.png', ['assets/ua-logo.png', 'image/png']],
  ['/assets/ua-campus-background.png', ['assets/ua-campus-background.png', 'image/png']]
]);

const MAX_BODY_BYTES = 1024 * 1024;
const projectDirectory = __dirname;
const ALLOWED_ROLES = ['administrator', 'teacher', 'student'];
const LOGIN_ACCOUNT_LIMIT = 10;
const LOGIN_IP_LIMIT = 100;
const LOGIN_WINDOW_SECONDS = 15 * 60;
const TRUST_PROXY_IP_HEADERS = process.env.TRUST_PROXY_IP_HEADERS === 'true';

function loginLimitHash(value) {
  return crypto.createHmac('sha256', SUPABASE_SERVICE_ROLE_KEY || 'unconfigured')
    .update(String(value))
    .digest('hex');
}

async function callLoginLimitRpc(name, body) {
  requireServiceRole();
  const response = await fetch(new URL(`/rest/v1/rpc/${name}`, SUPABASE_URL), {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    console.error(`Login protection RPC failed (HTTP ${response.status}).`);
    throw Object.assign(new Error('Login protection is temporarily unavailable.'), { statusCode: 503 });
  }
  return response.status === 204 ? null : response.json();
}

function requestClientIp(request) {
  const headers = request.headers || {};
  const forwarded = String(headers['x-forwarded-for'] || '').split(',')[0].trim();
  const proxyIp = String(headers['x-real-ip'] || '').trim() || forwarded;
  const candidate = (TRUST_PROXY_IP_HEADERS && proxyIp) || request.socket?.remoteAddress || 'unknown';
  return candidate.slice(0, 128);
}

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  startupConfigurationErrors.push('Missing Supabase configuration. Set SUPABASE_URL and SUPABASE_ANON_KEY.');
}

if (SUPABASE_URL) {
  try {
    if (new URL(SUPABASE_URL).protocol !== 'https:') {
      throw new Error('SUPABASE_URL must use HTTPS.');
    }
  } catch (error) {
    startupConfigurationErrors.push(`Invalid SUPABASE_URL: ${error.message}`);
  }
}

try {
  const appUrl = new URL(configuredAppBaseUrl);
  const localHttp = appUrl.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(appUrl.hostname);
  if (appUrl.protocol !== 'https:' && !localHttp) {
    throw new Error('APP_BASE_URL must use HTTPS except for localhost development.');
  }
  if (appUrl.username || appUrl.password || appUrl.search || appUrl.hash) {
    throw new Error('APP_BASE_URL must not contain credentials, a query string, or a fragment.');
  }
  PASSWORD_RESET_REDIRECT = `${appUrl.origin}/`;
} catch (error) {
  startupConfigurationErrors.push(`Invalid APP_BASE_URL: ${error.message}`);
}

if (startupConfigurationErrors.length && require.main === module) {
  console.error(startupConfigurationErrors.join(' '));
  process.exit(1);
}

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  response.end(JSON.stringify(payload));
}

function readJsonBody(request) {
  // Vercel's Node.js functions parse JSON bodies before invoking the handler.
  // The local HTTP server does not, so it continues through the stream path below.
  if (Object.prototype.hasOwnProperty.call(request, 'body')) {
    try {
      if (typeof request.body === 'string') return Promise.resolve(JSON.parse(request.body));
      if (request.body !== undefined) return Promise.resolve(request.body);
    } catch {
      return Promise.reject(Object.assign(new Error('Request body must be valid JSON.'), {
        statusCode: 400
      }));
    }
  }

  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    let exceededLimit = false;

    request.on('data', chunk => {
      if (exceededLimit) return;

      size += chunk.length;

      if (size > MAX_BODY_BYTES) {
        exceededLimit = true;
        reject(Object.assign(new Error('Request body is too large.'), {
          statusCode: 413
        }));
        return;
      }

      body += chunk;
    });

    request.on('end', () => {
      if (exceededLimit) return;

      try {
        resolve(JSON.parse(body));
      } catch {
        reject(Object.assign(new Error('Request body must be valid JSON.'), {
          statusCode: 400
        }));
      }
    });

    request.on('error', reject);
  });
}

function getBearerToken(request) {
  const authorization = request.headers.authorization || '';
  const match = authorization.match(/^Bearer ([^\s]+)$/i);
  return match ? match[1] : '';
}

function requireServiceRole() {
  if (!SUPABASE_SERVICE_ROLE_KEY) {
    throw Object.assign(
      new Error('Server authentication is not configured.'),
      {
        statusCode: 503,
        publicMessage: 'Supabase server access is not configured. Add SUPABASE_SERVICE_ROLE_KEY to Vercel Environment Variables and redeploy.'
      }
    );
  }
}

async function supabaseRequest(tableName, method, body, accessToken, query = {}) {
  const endpoint = new URL(
    `/rest/v1/${encodeURIComponent(tableName)}`,
    SUPABASE_URL
  );

  if (method === 'POST' || method === 'PUT') {
    endpoint.searchParams.set('on_conflict', 'id');
  }

  if (method === 'DELETE') {
    endpoint.searchParams.set('id', `eq.${body}`);
  }
  for (const [key, value] of Object.entries(query)) endpoint.searchParams.set(key, value);

  const response = await fetch(endpoint, {
    method,
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${accessToken || SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=representation'
    },
    ...(body === undefined || method === 'DELETE'
      ? {}
      : { body: JSON.stringify(body) })
  });

  if (!response.ok) {
    const details = typeof response.text === 'function'
      ? await response.text()
      : JSON.stringify(await response.json());
    let databaseCode = 'unknown';
    let databaseMessage = '';
    try {
      const errorBody = JSON.parse(details);
      databaseCode = errorBody.code || databaseCode;
      databaseMessage = errorBody.message || '';
    } catch {}
    console.error(
      `Supabase table request failed [${method} ${tableName}] (HTTP ${response.status}, code ${databaseCode}${databaseMessage ? `, ${databaseMessage}` : ''}).`
    );

    throw Object.assign(
      new Error(`Supabase ${tableName} request failed (${response.status}, ${databaseCode}).`),
      {
        statusCode:
          response.status >= 400 && response.status < 500
            ? response.status
            : 502
      }
    );
  }

  if (method === 'GET') {
    if (typeof response.text !== 'function') return response.json();
    const payload = await response.text();
    return payload ? JSON.parse(payload) : null;
  }
  if (response.status === 204) return null;

  const text = typeof response.text === 'function'
    ? await response.text()
    : JSON.stringify(await response.json());
  return text ? JSON.parse(text) : null;
}

async function adminRestRequest(tableName, method, body, query = {}) {
  requireServiceRole();

  const endpoint = new URL(
    `/rest/v1/${encodeURIComponent(tableName)}`,
    SUPABASE_URL
  );

  for (const [key, value] of Object.entries(query)) {
    endpoint.searchParams.set(key, value);
  }

  const response = await fetch(endpoint, {
    method,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation'
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });

  if (!response.ok) {
    const details = typeof response.text === 'function'
      ? await response.text()
      : JSON.stringify(await response.json());
    let databaseCode = 'unknown';
    try {
      databaseCode = JSON.parse(details).code || databaseCode;
    } catch {}
    console.error(
      `Supabase admin request failed [${method} ${tableName}] (HTTP ${response.status}, code ${databaseCode}).`
    );

    if (databaseCode === '23505') {
      throw Object.assign(
        new Error('An account with this username or email already exists.'),
        { statusCode: 409 }
      );
    }

    throw Object.assign(
      new Error('Could not complete the profile database operation.'),
      { statusCode: 502 }
    );
  }

  if (response.status === 204) return null;

  const text = typeof response.text === 'function'
    ? await response.text()
    : JSON.stringify(await response.json());
  return text ? JSON.parse(text) : null;
}

async function findProfile(identifier) {
  requireServiceRole();

  const normalized = identifier.trim().toLowerCase();
  const isEmail = normalized.includes('@');

  const endpoint = new URL('/rest/v1/profiles', SUPABASE_URL);

  endpoint.searchParams.set('select', 'id,email,username,role');
  endpoint.searchParams.set(
    isEmail ? 'email' : 'username',
    `eq.${normalized}`
  );
  endpoint.searchParams.set('limit', '2');

  const response = await fetch(endpoint, {
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
    }
  });

  if (!response.ok) {
    console.error('Profile lookup failed:', await response.text());

    throw Object.assign(
      new Error('Could not look up the account profile.'),
      { statusCode: 502 }
    );
  }

  const profiles = await response.json();

  return Array.isArray(profiles) && profiles.length === 1
    ? profiles[0]
    : null;
}

async function findProfileById(userId) {
  const rows = await adminRestRequest('profiles', 'GET', undefined, { id: `eq.${userId}` });
  return Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
}

async function findProfileByPendingTeacherEmail(email) {
  const rows = await adminRestRequest('teachers', 'GET', undefined, { 'data->>pendingEmail': `eq.${String(email).toLowerCase()}` });
  const teacher = Array.isArray(rows) ? rows[0] : null;
  return teacher ? findProfile(String(teacher.id)) : null;
}

async function syncVerifiedTeacherEmail(profile, authUser) {
  const email = String(authUser?.email || '').trim().toLowerCase();
  if (!profile || !email || String(profile.email || '').toLowerCase() === email) return profile;
  const teacher = await getTeacherRecord(profile.username);
  if (!teacher || String(teacher.pendingEmail || '').toLowerCase() !== email) {
    throw Object.assign(new Error('The authenticated email does not match this faculty profile.'), { statusCode: 403 });
  }
  await adminRestRequest('profiles', 'PATCH', { email }, { id: `eq.${profile.id}` });
  const updatedTeacher = { ...teacher, email };
  delete updatedTeacher.pendingEmail;
  await adminRestRequest('teachers', 'PATCH', { data: updatedTeacher, updated_at: new Date().toISOString() }, { id: `eq.${profile.username}` });
  return { ...profile, email };
}

async function verifySupabaseSession(accessToken) {
  if (!accessToken) {
    throw Object.assign(new Error('Authentication required.'), {
      statusCode: 401
    });
  }

  const response = await fetch(
    new URL('/auth/v1/user', SUPABASE_URL),
    {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${accessToken}`
      }
    }
  );

  if (!response.ok) {
    throw Object.assign(
      new Error('Your session is invalid or has expired.'),
      { statusCode: 401 }
    );
  }

  return response.json();
}

function getSessionProfile(user) {
  const appMetadata = user.app_metadata || {};
  const userMetadata = user.user_metadata || {};

  const role = String(appMetadata.role || '').toLowerCase();

  if (!ALLOWED_ROLES.includes(role)) {
    throw Object.assign(
      new Error('Account has no valid assigned role.'),
      { statusCode: 403 }
    );
  }

  return {
    role,
    username: String(appMetadata.username || userMetadata.username || '').trim().toLowerCase(),
    studentId: String(
      appMetadata.student_number ||
      userMetadata.student_number ||
      ''
    ).trim(),
    name: String(userMetadata.name || user.email || 'User')
  };
}

async function getTeacherRecord(username) {
  if (!username) return null;
  const rows = await adminRestRequest('teachers', 'GET', undefined, { id: `eq.${username}` });
  const row = Array.isArray(rows) ? rows[0] : null;
  return row ? { id: String(row.id), ...(row.data || row) } : null;
}

async function requireActiveTeacher(username) {
  const teacher = await getTeacherRecord(username);
  if (!teacher || String(teacher.status || 'active').toLowerCase() !== 'active') {
    throw Object.assign(new Error('This faculty account is inactive or not registered. Contact an administrator.'), { statusCode: 403 });
  }
  return teacher;
}

function activeTeacherAssignments(teacher) {
  return (Array.isArray(teacher?.assignments) ? teacher.assignments : [])
    .filter(assignment => String(assignment.status || 'active').toLowerCase() === 'active');
}

function authUserMetadata(user) {
  return user?.user_metadata && typeof user.user_metadata === 'object' ? user.user_metadata : {};
}

function teacherHasAssignment(teacher, sectionId, subjectId) {
  return activeTeacherAssignments(teacher).some(assignment =>
    String(assignment.sectionId) === String(sectionId) && String(assignment.subjectId) === String(subjectId)
  );
}

function teacherHasSectionAccess(teacher, section, { gradeAccess = false } = {}) {
  if (!section) return false;
  if (!gradeAccess && String(section.adviserId || '') === String(teacher.username || '')) return true;
  return activeTeacherAssignments(teacher).some(assignment => String(assignment.sectionId) === String(section.id));
}

async function getTeacherSectionRows(teacher) {
  const rows = await adminRestRequest('sections', 'GET');
  return (Array.isArray(rows) ? rows : []).filter(row => teacherHasSectionAccess(teacher, { id: String(row.id), ...(row.data || row) }));
}

function filterTeacherGradeRow(row, student, teacher) {
  const allowed = new Set(activeTeacherAssignments(teacher)
    .filter(assignment => String(assignment.sectionId) === String(student.section))
    .map(assignment => String(assignment.subjectId)));
  if (!allowed.size) return null;
  const data = { ...(row.data || {}) };
  for (const subjectId of Object.keys(data)) if (!allowed.has(subjectId)) delete data[subjectId];
  return { ...row, data };
}

async function updateAuthUserById(userId, attributes) {
  requireServiceRole();
  const response = await fetch(new URL(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, SUPABASE_URL), {
    method: 'PUT',
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(attributes)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error(`Supabase faculty account update failed (HTTP ${response.status}).`);
    throw Object.assign(new Error('The faculty sign-in account could not be updated.'), { statusCode: response.status === 422 ? 400 : 502 });
  }
  return payload.user || payload;
}

async function createAuthUser({
  email,
  password,
  role,
  username,
  name,
  studentNumber
}) {
  requireServiceRole();

  const appMetadata = { role, username };
  const userMetadata = { username, name };

  if (studentNumber) {
    appMetadata.student_number = studentNumber;
    userMetadata.student_number = studentNumber;
  }

  const response = await fetch(
    new URL('/auth/v1/admin/users', SUPABASE_URL),
    {
      method: 'POST',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        email,
        password,
        email_confirm: true,
        app_metadata: appMetadata,
        user_metadata: userMetadata
      })
    }
  );

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw Object.assign(
      new Error(
        response.status === 422
          ? 'An authentication account with this email already exists.'
          : 'Authentication account could not be created.'
      ),
      { statusCode: response.status === 422 ? 409 : 502 }
    );
  }

  return data.user || data;
}

async function deleteAuthUser(userId) {
  if (!userId) return;

  await fetch(
    new URL(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, SUPABASE_URL),
    {
      method: 'DELETE',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    }
  ).catch(() => {});
}

async function getAuthUserById(userId) {
  requireServiceRole();
  const response = await fetch(
    new URL(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, SUPABASE_URL),
    {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    }
  );

  if (response.status === 404) return null;
  if (!response.ok) {
    const details = await response.text();
    let databaseCode = 'unknown';
    try {
      databaseCode = JSON.parse(details).code || databaseCode;
    } catch {}
    console.error(`Supabase Auth user lookup failed (HTTP ${response.status}, code ${databaseCode}).`);
    throw Object.assign(new Error('Could not verify the existing sign-in account.'), {
      statusCode: 502
    });
  }

  const data = await response.json();
  return data.user || data;
}

async function permanentlyDeleteAuthUser(userId) {
  if (!userId) return;
  const response = await fetch(
    new URL(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, SUPABASE_URL),
    {
      method: 'DELETE',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    }
  );

  if (!response.ok && response.status !== 404) {
    const details = await response.text();
    let databaseCode = 'unknown';
    try {
      databaseCode = JSON.parse(details).code || databaseCode;
    } catch {}
    console.error(`Supabase Auth account deletion failed (HTTP ${response.status}, code ${databaseCode}).`);
    throw Object.assign(new Error('The linked sign-in account could not be deleted.'), {
      statusCode: 502
    });
  }
}

async function createProfileRecord(user, email, username, role) {
  await adminRestRequest(
    'profiles',
    'POST',
    [{
      id: user.id,
      email: email.toLowerCase(),
      username: username.toLowerCase(),
      role,
      created_at: new Date().toISOString()
    }],
    { on_conflict: 'id' }
  );
}

function rowPayload(row) {
  return row?.data ?? row ?? {};
}

function normalizedSemester(value) {
  const label = String(value || '').toLowerCase();
  if (label.includes('summer')) return 'Summer';
  if (label.includes('2nd') || label.includes('second')) return '2nd Semester';
  if (label.includes('1st') || label.includes('first')) return '1st Semester';
  return '';
}

function activeRecord(row) {
  return String(rowPayload(row).status || 'active').toLowerCase() !== 'inactive';
}

async function validateCourseSectionWrite(tableName, recordId, data, accessToken) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw Object.assign(new Error('Request body must be a JSON object.'), { statusCode: 400 });
  }
  const fail = message => { throw Object.assign(new Error(message), { statusCode: 400 }); };
  if (tableName === 'courses') {
    const courses = await supabaseRequest('courses', 'GET', undefined, accessToken);
    const code = String(data.code || '').trim().toUpperCase();
    const name = String(data.name || '').trim();
    const duration = data.duration === null || data.duration === '' || data.duration === undefined ? null : Number(data.duration);
    if (!/^[A-Z0-9][A-Z0-9-]{1,19}$/.test(code) || code !== recordId) fail('Course code must be valid and remain the same as its record ID.');
    if (!name || name.length > 120) fail('Course name is required and must be 120 characters or fewer.');
    if (data.description != null && String(data.description).length > 1000) fail('Course description must be 1000 characters or fewer.');
    if (data.department != null && String(data.department).length > 100) fail('Department must be 100 characters or fewer.');
    if (duration !== null && (!Number.isInteger(duration) || duration < 1 || duration > 10)) fail('Program duration must be a whole number from 1 to 10 years.');
    if (!['active', 'inactive'].includes(String(data.status || 'active'))) fail('Course status must be active or inactive.');
    const duplicate = (Array.isArray(courses) ? courses : []).find(row => String(row.id).toUpperCase() === code && String(row.id) !== recordId);
    if (duplicate) throw Object.assign(new Error('That course code already exists.'), { statusCode: 409 });
    data.code = code;
    data.name = name;
    data.description = String(data.description || '').trim();
    data.department = String(data.department || '').trim();
    data.duration = duration;
    data.status = String(data.status || 'active');
    return;
  }

  const [courses, sections, teachers, students] = await Promise.all([
    supabaseRequest('courses', 'GET', undefined, accessToken),
    supabaseRequest('sections', 'GET', undefined, accessToken),
    supabaseRequest('teachers', 'GET', undefined, accessToken),
    supabaseRequest('students', 'GET', undefined, accessToken, { 'data->>section': `eq.${recordId}` })
  ]);
  const sectionRows = Array.isArray(sections) ? sections : [];
  const prior = sectionRows.find(row => String(row.id) === recordId);
  const priorData = rowPayload(prior);
  const course = (Array.isArray(courses) ? courses : []).find(row => String(row.id) === String(data.course) || String(rowPayload(row).code || '') === String(data.course));
  const name = String(data.name || priorData.name || (prior ? recordId : '')).trim();
  const year = String(data.year || '').trim();
  const academicYear = String(data.academicYear || priorData.academicYear || '').trim().replace(/\s*[-–]\s*/, '-');
  if (!name || name.length > 80) fail('Section name is required and must be 80 characters or fewer.');
  if (!data.name) data.name = name;
  if (!course || (!activeRecord(course) && priorData.course !== data.course)) fail('Choose an existing active course for this section.');
  if (!year) fail('Section year level is required.');
  if (academicYear && (!/^\d{4}-\d{4}$/.test(academicYear) || Number(academicYear.slice(0, 4)) + 1 !== Number(academicYear.slice(-4)))) fail('Enter a valid academic year, such as 2026-2027.');
  if (!prior && !academicYear) fail('Academic year is required for a new section.');
  const semester = normalizedSemester(data.semester || priorData.semester);
  const capacity = data.capacity === null || data.capacity === '' || data.capacity === undefined ? null : Number(data.capacity);
  if (data.semester && !['1st Semester', '2nd Semester', 'Summer'].includes(semester)) fail('Choose a valid section semester.');
  if (!prior && !semester) fail('Semester is required for a new section.');
  if (academicYear) data.academicYear = academicYear;
  if (!data.semester && priorData.semester) data.semester = priorData.semester;
  data.name = name;
  data.year = year;
  data.status = String(data.status || 'active');
  if (semester) data.semester = semester;
  data.capacity = capacity;
  if (!['active', 'inactive'].includes(String(data.status || 'active'))) fail('Section status must be active or inactive.');
  if (String(data.status || 'active') === 'active' && !activeRecord(course)) fail('Activate the associated course before activating this section.');
  if (capacity !== null && (!Number.isInteger(capacity) || capacity < 1 || capacity > 1000)) fail('Capacity must be a whole number from 1 to 1000.');
  if (data.adviserId) {
    const adviser = (Array.isArray(teachers) ? teachers : []).find(row => String(row.id) === String(data.adviserId));
    if (!adviser) fail('Section adviser must be an existing teacher.');
    if (String(rowPayload(adviser).status || 'active').toLowerCase() !== 'active' && String(priorData.adviserId || '') !== String(data.adviserId)) {
      fail('Choose an active professor as the section adviser.');
    }
  }
  const adviserHistory = Array.isArray(priorData.adviserHistory) ? [...priorData.adviserHistory] : [];
  if (prior && String(priorData.adviserId || '') !== String(data.adviserId || '')) adviserHistory.push({ adviserId: priorData.adviserId || null, replacedBy: data.adviserId || null, changedAt: new Date().toISOString() });
  data.adviserHistory = adviserHistory;
  const duplicate = sectionRows.some(row => {
    const value = rowPayload(row);
    return String(row.id) !== recordId && String(value.course) === String(data.course) && String(value.year) === year && String(value.academicYear || '').replace(/\s*[-–]\s*/, '-') === academicYear && normalizedSemester(value.semester) === semester && String(value.name || row.id).trim().toLowerCase() === name.toLowerCase();
  });
  if (duplicate) throw Object.assign(new Error('A section with this name already exists for that course, year, academic year, and semester.'), { statusCode: 409 });
  const currentCount = (Array.isArray(students) ? students : []).length;
  if (prior && currentCount && (
    String(priorData.course || '') !== String(data.course || '') ||
    String(priorData.year || '') !== year ||
    (priorData.academicYear && String(priorData.academicYear).replace(/\s*[-–]\s*/, '-') !== academicYear) ||
    (priorData.semester && normalizedSemester(priorData.semester) !== semester)
  )) fail('This section has students. Its course and academic period cannot be changed while enrollment history is attached.');
  const configurationHistory = Array.isArray(priorData.configurationHistory) ? [...priorData.configurationHistory] : [];
  if (prior && (String(priorData.course || '') !== String(data.course || '') || String(priorData.year || '') !== year || String(priorData.academicYear || '').replace(/\s*[-–]\s*/, '-') !== academicYear || normalizedSemester(priorData.semester) !== semester)) {
    configurationHistory.push({ course: priorData.course || '', year: priorData.year || '', academicYear: priorData.academicYear || '', semester: priorData.semester || '', changedAt: new Date().toISOString() });
  }
  data.configurationHistory = configurationHistory;
  if (capacity !== null && capacity < currentCount) fail(`Capacity cannot be lower than the ${currentCount} students already assigned.`);
}

async function prepareStudentSectionUpdate(recordId, data, profile, accessToken) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw Object.assign(new Error('Request body must be a JSON object.'), { statusCode: 400 });
  }
  const rows = await supabaseRequest('students', 'GET', undefined, accessToken, { id: `eq.${recordId}` });
  const existingRow = (Array.isArray(rows) ? rows : []).find(row => String(row.id) === recordId);
  const existing = rowPayload(existingRow);
  const previousSection = String(existing.section || '');
  const nextSection = String(data.section || '');
  if (profile.role === 'teacher' && previousSection !== nextSection) {
    throw Object.assign(new Error('Only administrators may transfer a student to another section.'), { statusCode: 403 });
  }
  if (profile.role === 'teacher') {
    const teacher = await requireActiveTeacher(profile.username);
    const sections = await getTeacherSectionRows(teacher);
    if (!sections.some(section => String(section.id) === previousSection)) {
      throw Object.assign(new Error('You may only update student records in your assigned sections.'), { statusCode: 403 });
    }
  }
  if (!nextSection) throw Object.assign(new Error('Student section is required.'), { statusCode: 400 });
  if (previousSection === nextSection) {
    if (String(data.course || '') !== String(existing.course || '')) {
      throw Object.assign(new Error('Student course must match the current section. Transfer the student to a section in the new course instead.'), { statusCode: 400 });
    }
    return data;
  }

  const [sections, courses, targetStudents] = await Promise.all([
    supabaseRequest('sections', 'GET', undefined, accessToken),
    supabaseRequest('courses', 'GET', undefined, accessToken),
    supabaseRequest('students', 'GET', undefined, accessToken, { 'data->>section': `eq.${nextSection}` })
  ]);
  const sectionRow = (Array.isArray(sections) ? sections : []).find(row => String(row.id) === nextSection);
  const section = rowPayload(sectionRow);
  const oldSectionRow = (Array.isArray(sections) ? sections : []).find(row => String(row.id) === previousSection);
  const oldSection = rowPayload(oldSectionRow);
  const courseRow = (Array.isArray(courses) ? courses : []).find(row => String(row.id) === String(section.course) || String(rowPayload(row).code || '') === String(section.course));
  if (!sectionRow || !activeRecord(sectionRow) || !courseRow || !activeRecord(courseRow)) {
    throw Object.assign(new Error('Choose an existing active section in an active course.'), { statusCode: 400 });
  }
  if (!section.year || !/^\d{4}-\d{4}$/.test(String(section.academicYear || '')) || !['1st Semester', '2nd Semester', 'Summer'].includes(normalizedSemester(section.semester))) {
    throw Object.assign(new Error('Choose a section with a complete year, academic year, and semester.'), { statusCode: 400 });
  }
  if (oldSectionRow && (String(oldSection.course) !== String(section.course) || String(oldSection.year) !== String(section.year) || String(oldSection.academicYear) !== String(section.academicYear) || normalizedSemester(oldSection.semester) !== normalizedSemester(section.semester))) {
    throw Object.assign(new Error('Section transfers must stay within the same course, year, academic year, and semester to preserve grade history.'), { statusCode: 400 });
  }
  if (String(data.course || '') !== String(section.course || '')) {
    throw Object.assign(new Error('Student course must match the selected section.'), { statusCode: 400 });
  }
  const capacity = Number(section.capacity);
  const activeCount = (Array.isArray(targetStudents) ? targetStudents : []).filter(row => {
    if (String(row.id) === recordId) return false;
    const student = rowPayload(row);
    return String(student.section || '') === nextSection && !['withdrawn', 'transferred', 'completed', 'dropped'].includes(String(student.enrollmentStatus || 'Enrolled').toLowerCase());
  }).length;
  if (Number.isInteger(capacity) && capacity > 0 && activeCount >= capacity) {
    throw Object.assign(new Error('This section has reached its student capacity.'), { statusCode: 409 });
  }
  const now = new Date().toISOString();
  const history = Array.isArray(existing.enrollmentHistory) ? [...existing.enrollmentHistory] : [];
  if (previousSection) history.push({ course: existing.course || '', section: previousSection, yearLevel: existing.yearLevel || '', academicYear: existing.academicYear || '', semester: existing.semester || '', status: 'Transferred', transferredAt: now });
  return { ...data, course: section.course, section: nextSection, yearLevel: section.year || data.yearLevel || '', academicYear: section.academicYear || data.academicYear || '', semester: normalizedSemester(section.semester) || data.semester || '', enrollmentStatus: 'Enrolled', enrollmentHistory: history };
}

async function prepareTeacherGradeUpdate(studentId, incoming, teacher) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw Object.assign(new Error('Grade data must be a JSON object.'), { statusCode: 400 });
  }
  const [students, gradeRows] = await Promise.all([
    adminRestRequest('students', 'GET', undefined, { id: `eq.${studentId}` }),
    adminRestRequest('grades', 'GET', undefined, { id: `eq.${studentId}` })
  ]);
  const studentRow = Array.isArray(students) ? students[0] : null;
  const student = rowPayload(studentRow);
  if (!studentRow) throw Object.assign(new Error('Student record was not found.'), { statusCode: 404 });
  const sectionId = String(student.section || '');
  const allowed = new Set(activeTeacherAssignments(teacher)
    .filter(item => String(item.sectionId) === sectionId)
    .map(item => String(item.subjectId)));
  if (!allowed.size) throw Object.assign(new Error('You are not assigned to grade this student in this section.'), { statusCode: 403 });
  if (Object.keys(incoming).some(subjectId => !allowed.has(subjectId))) {
    throw Object.assign(new Error('Grade changes may only include your assigned subjects.'), { statusCode: 403 });
  }
  const existingRow = Array.isArray(gradeRows) ? gradeRows[0] : null;
  return { ...(existingRow?.data || {}), ...incoming };
}

function prepareStudentCurriculum(student, { courses, sections, subjects }) {
  const course = String(student.course || '').trim();
  const sectionId = String(student.section || '').trim();
  const sectionRow = sections.find(row => String(row.id) === sectionId || String(rowPayload(row).id) === sectionId);
  const section = rowPayload(sectionRow);
  const courseRow = courses.find(row => {
    const payload = rowPayload(row);
    return String(row.id) === course || String(payload.code || payload.id || '') === course;
  });
  if (!courseRow) {
    throw Object.assign(new Error('Choose an academic program that exists in Courses & Sections.'), { statusCode: 400 });
  }
  if (!activeRecord(courseRow)) {
    throw Object.assign(new Error('This program is inactive and cannot accept new enrollments.'), { statusCode: 400 });
  }
  if (!sectionRow || String(section.course || '') !== course) {
    throw Object.assign(new Error('Choose a section that belongs to the selected academic program.'), { statusCode: 400 });
  }
  if (!activeRecord(sectionRow)) {
    throw Object.assign(new Error('This section is inactive and cannot accept new enrollments.'), { statusCode: 400 });
  }

  const semester = normalizedSemester(section.semester);
  const yearLevel = String(section.year || '').trim();
  if (!yearLevel) {
    throw Object.assign(new Error('The selected section has no year level. Add its year level before enrolling students.'), { statusCode: 400 });
  }
  if (!['1st Semester', '2nd Semester', 'Summer'].includes(semester)) {
    throw Object.assign(new Error('The selected section needs a valid semester before enrolling students.'), { statusCode: 400 });
  }
  const academicYear = String(section.academicYear || '').trim().replace(/\s*[-–]\s*/, '-');
  if (!/^\d{4}-\d{4}$/.test(academicYear)) {
    throw Object.assign(new Error('The selected section has no valid academic year. Update the section before enrolling students.'), { statusCode: 400 });
  }
  const academicTerm = `${semester}, A.Y. ${academicYear}`;

  const applicableSubjects = subjects.map(rowPayload).filter(subject =>
    String(subject.course || '') === course &&
    String(subject.yearLevel || '') === yearLevel &&
    String(subject.semester || '') === semester &&
    String(subject.status || 'active').toLowerCase() !== 'inactive'
  );
  const createdAt = new Date().toISOString();
  return {
    ...student,
    course,
    section: sectionId,
    yearLevel,
    semester,
    academicYear,
    academicTerm,
    enrollmentStatus: 'Enrolled',
    subjectEnrollments: applicableSubjects.map(subject => ({
      subjectId: String(subject.id),
      status: 'Enrolled',
      source: 'Curriculum',
      yearLevel,
      semester,
      academicTerm,
      createdAt
    }))
  };
}

async function handleAuthRequest(request, response, url) {
  // LOGIN: email or username + password
  if (url.pathname === '/api/auth/login' && request.method === 'POST') {
    const body = await readJsonBody(request);

    const identifier = String(body.identifier || '').trim().toLowerCase();
    const password = String(body.password || '');

    if (!identifier || !password) {
      sendJson(response, 400, {
        error: 'Username/email and password are required.'
      });
      return;
    }

    // Shared Supabase-backed counters apply across Node and Vercel instances.
    // They are incremented before profile lookup to avoid identifier probing.
    const accountHash = loginLimitHash(`account:${identifier}`);
    const ipHash = loginLimitHash(`ip:${requestClientIp(request)}`);
    const permitted = await callLoginLimitRpc('check_login_rate_limit', {
      p_account_hash: accountHash,
      p_ip_hash: ipHash,
      p_account_max_attempts: LOGIN_ACCOUNT_LIMIT,
      p_ip_max_attempts: LOGIN_IP_LIMIT,
      p_window_seconds: LOGIN_WINDOW_SECONDS
    });
    if (permitted !== true && permitted !== 'true') {
      response.writeHead(429, { 'Retry-After': String(LOGIN_WINDOW_SECONDS), 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ error: 'Too many login attempts. Please try again later.' }));
      return;
    }

    let profile = await findProfile(identifier);
    if (!profile && identifier.includes('@')) profile = await findProfileByPendingTeacherEmail(identifier);

    if (!profile) {
      sendJson(response, 401, {
        error: 'Invalid username/email or password.'
      });
      return;
    }

    let authEmail = profile.email;
    if (String(profile.role || '').toLowerCase() === 'teacher') {
      const currentAuthUser = await getAuthUserById(profile.id);
      if (currentAuthUser?.email) authEmail = String(currentAuthUser.email).toLowerCase();
      if (identifier.includes('@') && identifier !== authEmail) {
        sendJson(response, 401, { error: 'Invalid username/email or password.' });
        return;
      }
    }

    const authResponse = await fetch(
      new URL('/auth/v1/token?grant_type=password', SUPABASE_URL),
      {
        method: 'POST',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          email: authEmail,
          password
        })
      }
    );

    const authData = await authResponse.json().catch(() => ({}));

    if (!authResponse.ok || !authData.user || !authData.access_token) {
      sendJson(response, 401, {
        error: 'Invalid username/email or password.'
      });
      return;
    }

    if (
      authData.user.id !== profile.id ||
      String(authData.user.email || '').toLowerCase() !== String(authEmail).toLowerCase()
    ) {
      sendJson(response, 401, {
        error: 'Invalid username/email or password.'
      });
      return;
    }

    const authRole = String(
      authData.user.app_metadata?.role || ''
    ).toLowerCase();

    const profileRole = String(profile.role || '').toLowerCase();

    if (!ALLOWED_ROLES.includes(authRole) || authRole !== profileRole) {
      sendJson(response, 403, {
        error: 'Your account profile or role is not properly configured.'
      });
      return;
    }

    if (profileRole === 'teacher') {
      profile = await syncVerifiedTeacherEmail(profile, authData.user);
      await requireActiveTeacher(profile.username);
    }

    // A successful authentication clears only the account counter. The shared
    // IP counter remains, limiting distributed username rotation from one IP.
    await callLoginLimitRpc('clear_login_rate_limit', { p_account_hash: accountHash });

    const sessionProfile = getSessionProfile(authData.user);

    sendJson(response, 200, {
      access_token: authData.access_token,
      expires_at: authData.expires_at,
      user: {
        role: sessionProfile.role,
        studentId: sessionProfile.studentId,
        name: sessionProfile.name,
        username: profile.username,
        email: authData.user.email || profile.email || ''
      }
    });

    return;
  }

  // CURRENT SESSION
  if (url.pathname === '/api/auth/me' && request.method === 'GET') {
    const user = await verifySupabaseSession(getBearerToken(request));
    let profile = await findProfile(user.email || '');
    if ((!profile || profile.id !== user.id) && user.id) profile = await findProfileById(user.id);

    if (!profile || profile.id !== user.id) {
      sendJson(response, 403, {
        error: 'No matching account profile was found.'
      });
      return;
    }

    const sessionProfile = getSessionProfile(user);

    if (sessionProfile.role !== String(profile.role).toLowerCase()) {
      sendJson(response, 403, {
        error: 'Your account role is not properly configured.'
      });
      return;
    }

    if (sessionProfile.role === 'teacher') {
      profile = await syncVerifiedTeacherEmail(profile, user);
      const teacher = await requireActiveTeacher(profile.username);
      sessionProfile.name = String(teacher.name || sessionProfile.name);
    }

    sendJson(response, 200, {
      user: {
        ...sessionProfile,
        username: profile.username,
        email: user.email || profile.email || ''
      }
    });
    return;
  }

  // LOGOUT
  if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
    const accessToken = getBearerToken(request);

    if (accessToken) {
      await fetch(
        new URL('/auth/v1/logout', SUPABASE_URL),
        {
          method: 'POST',
          headers: {
            apikey: SUPABASE_ANON_KEY,
            Authorization: `Bearer ${accessToken}`
          }
        }
      ).catch(() => {});
    }

    response.writeHead(204);
    response.end();
    return;
  }

  // Public student password recovery. The response is deliberately identical
  // for matching and non-matching accounts to avoid account enumeration.
  if (
    url.pathname === '/api/auth/forgot-student-password' &&
    request.method === 'POST'
  ) {
    requireServiceRole();
    const body = await readJsonBody(request);
    const studentId = String(body.studentId || '').trim();
    if (!/^\d{10}$/.test(studentId)) {
      sendJson(response, 400, { error: 'Enter a valid 10-digit student number.' });
      return;
    }

    const profile = await findProfile(studentId);
    if (profile && String(profile.role || '').toLowerCase() === 'student') {
      let authUser = null;
      try {
        authUser = await getAuthUserById(profile.id);
      } catch {
        // Keep this public endpoint's response the same for unknown accounts
        // and accounts that cannot be verified right now.
      }
      const metadata = authUser?.app_metadata || {};
      const matchesStudent =
        authUser &&
        String(authUser.email || '').toLowerCase() === String(profile.email || '').toLowerCase() &&
        String(metadata.role || '').toLowerCase() === 'student' &&
        String(metadata.username || '') === studentId &&
        String(metadata.student_number || '') === studentId;

      if (matchesStudent) {
        const recoveryUrl = new URL('/auth/v1/recover', SUPABASE_URL);
        recoveryUrl.searchParams.set('redirect_to', PASSWORD_RESET_REDIRECT);
        const recoveryResponse = await fetch(recoveryUrl, {
          method: 'POST',
          headers: {
            apikey: SUPABASE_ANON_KEY,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ email: profile.email })
        });

        if (!recoveryResponse.ok) {
          const details = await recoveryResponse.text();
          let code = 'unknown';
          try { code = JSON.parse(details).code || code; } catch {}
          console.error(`Supabase student password recovery request failed (HTTP ${recoveryResponse.status}, code ${code}).`);
          sendJson(response, recoveryResponse.status === 429 ? 429 : 502, {
            error: recoveryResponse.status === 429
              ? 'Too many reset requests. Please wait before trying again.'
              : 'The password reset email could not be sent. Please contact an administrator.'
          });
          return;
        }
      }
    }

    sendJson(response, 200, {
      success: true,
      message: 'If a matching student account exists, a reset link will be sent to the registered email.'
    });
    return;
  }

  // Administrator-triggered student password recovery. Supabase sends the
  // recovery email; the application never handles or stores the current password.
  if (
    url.pathname === '/api/auth/request-password-reset' &&
    request.method === 'POST'
  ) {
    const user = await verifySupabaseSession(getBearerToken(request));
    const currentProfile = getSessionProfile(user);
    if (currentProfile.role !== 'administrator') {
      sendJson(response, 403, {
        error: 'Only administrators may send student password reset emails.'
      });
      return;
    }

    requireServiceRole();
    const body = await readJsonBody(request);
    const studentId = String(body.studentId || '').trim();
    if (!/^\d{10}$/.test(studentId)) {
      sendJson(response, 400, { error: 'A valid 10-digit student ID is required.' });
      return;
    }

    const profile = await findProfile(studentId);
    if (!profile || String(profile.role || '').toLowerCase() !== 'student') {
      sendJson(response, 404, { error: 'No student account was found for that ID.' });
      return;
    }
    const authUser = await getAuthUserById(profile.id);
    const metadata = authUser?.app_metadata || {};
    const matchesStudent =
      authUser &&
      String(authUser.email || '').toLowerCase() === String(profile.email || '').toLowerCase() &&
      String(metadata.role || '').toLowerCase() === 'student' &&
      String(metadata.username || '') === studentId &&
      String(metadata.student_number || '') === studentId;
    if (!matchesStudent) {
      sendJson(response, 409, {
        error: 'The student profile does not match an active student sign-in account.'
      });
      return;
    }

    const recoveryUrl = new URL('/auth/v1/recover', SUPABASE_URL);
    recoveryUrl.searchParams.set('redirect_to', PASSWORD_RESET_REDIRECT);
    const recoveryResponse = await fetch(recoveryUrl, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ email: profile.email })
    });
    if (!recoveryResponse.ok) {
      const details = await recoveryResponse.text();
      let code = 'unknown';
      try { code = JSON.parse(details).code || code; } catch {}
      console.error(`Supabase password recovery request failed (HTTP ${recoveryResponse.status}, code ${code}).`);
      sendJson(response, recoveryResponse.status === 429 ? 429 : 502, {
        error: recoveryResponse.status === 429
          ? 'Too many reset requests. Please wait before trying again.'
          : 'Supabase could not send the reset email. Check the Auth email configuration.'
      });
      return;
    }

    sendJson(response, 200, {
      success: true,
      message: 'Password reset email sent to the student address on file.'
    });
    return;
  }

  // Complete recovery using the short-lived access token delivered by Supabase.
  if (
    url.pathname === '/api/auth/update-password' &&
    request.method === 'POST'
  ) {
    const body = await readJsonBody(request);
    const password = String(body.password || '');
    if (password.length < 8 || password.length > 256) {
      sendJson(response, 400, { error: 'Choose a password between 8 and 256 characters.' });
      return;
    }

    const accessToken = getBearerToken(request);
    await verifySupabaseSession(accessToken);
    const updateResponse = await fetch(new URL('/auth/v1/user', SUPABASE_URL), {
      method: 'PUT',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ password })
    });
    if (!updateResponse.ok) {
      const details = await updateResponse.text();
      let code = 'unknown';
      try { code = JSON.parse(details).code || code; } catch {}
      console.error(`Supabase password update failed (HTTP ${updateResponse.status}, code ${code}).`);
      sendJson(response, updateResponse.status >= 400 && updateResponse.status < 500 ? 400 : 502, {
        error: 'The password could not be updated. The recovery link may have expired, or the password may not meet your Supabase password rules.'
      });
      return;
    }

    sendJson(response, 200, { success: true });
    return;
  }

  // ENROLL TEACHER
  if (
    url.pathname === '/api/auth/enroll-teacher' &&
    request.method === 'POST'
  ) {
    const user = await verifySupabaseSession(getBearerToken(request));
    const currentProfile = getSessionProfile(user);

    if (currentProfile.role !== 'administrator') {
      sendJson(response, 403, {
        error: 'Only administrators may create faculty accounts.'
      });
      return;
    }

    requireServiceRole();

    const body = await readJsonBody(request);
    const teacher = body.teacher || {};

    const employeeId = String(teacher.employeeId || '').trim().toUpperCase();
    const firstName = String(teacher.firstName || '').trim();
    const middleName = String(teacher.middleName || '').trim();
    const lastName = String(teacher.lastName || '').trim();
    const username = String(teacher.username || '').trim().toLowerCase();
    const email = String(teacher.email || '').trim().toLowerCase();
    const department = String(teacher.department || '').trim();
    const name = [firstName, middleName, lastName].filter(Boolean).join(' ');

    if (!/^[A-Z0-9-]{3,30}$/.test(employeeId) || !firstName || !lastName || !department ||
      !/^[a-z0-9._-]{3,32}$/.test(username) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      firstName.length > 60 || middleName.length > 60 || lastName.length > 60 || department.length > 100) {
      sendJson(response, 400, {
        error: 'Enter a valid employee ID, first and last name, email, username, and department.'
      });
      return;
    }

    if (await findProfile(username) || await findProfile(email)) {
      sendJson(response, 409, {
        error: 'A profile already exists with this teacher username or email.'
      });
      return;
    }

    const duplicateEmployee = await adminRestRequest('teachers', 'GET', undefined, { 'data->>employeeId': `eq.${employeeId}` });
    if (Array.isArray(duplicateEmployee) && duplicateEmployee.length) {
      sendJson(response, 409, { error: 'A faculty record already uses this employee ID.' });
      return;
    }

    const temporaryPassword = crypto.randomBytes(18).toString('base64url');

    const authUser = await createAuthUser({
      email,
      password: temporaryPassword,
      role: 'teacher',
      username,
      name
    });

    try {
      await createProfileRecord(authUser, email, username, 'teacher');

      await supabaseRequest(
        'teachers',
        'POST',
        [{
          id: username,
          data: {
            username, employeeId, firstName, middleName, lastName, name, email, department,
            contactNumber: String(teacher.contactNumber || '').trim(),
            academicRank: String(teacher.academicRank || '').trim(),
            status: 'active', assignments: [], assignmentHistory: [], createdAt: new Date().toISOString()
          },
          updated_at: new Date().toISOString()
        }],
        getBearerToken(request)
      );
    } catch (error) {
      await adminRestRequest('profiles', 'DELETE', undefined, { id: `eq.${authUser.id}` }).catch(() => {});
      await deleteAuthUser(authUser.id);
      throw error;
    }

    sendJson(response, 201, {
      success: true,
      username,
      employeeId,
      temporaryPassword
    });
    return;
  }

  if (url.pathname === '/api/auth/update-teacher' && request.method === 'POST') {
    const admin = getSessionProfile(await verifySupabaseSession(getBearerToken(request)));
    if (admin.role !== 'administrator') return sendJson(response, 403, { error: 'Only administrators may edit faculty records.' });
    const body = await readJsonBody(request);
    const values = body.teacher || body;
    const username = String(values.username || '').trim().toLowerCase();
    const teacher = await getTeacherRecord(username);
    const profile = await findProfile(username);
    if (!teacher || !profile || profile.role !== 'teacher') return sendJson(response, 404, { error: 'Faculty record was not found.' });
    const employeeId = String(values.employeeId || '').trim().toUpperCase();
    const firstName = String(values.firstName || '').trim();
    const middleName = String(values.middleName || '').trim();
    const lastName = String(values.lastName || '').trim();
    const email = String(values.email || '').trim().toLowerCase();
    const department = String(values.department || '').trim();
    const name = [firstName, middleName, lastName].filter(Boolean).join(' ');
    if (!/^[A-Z0-9-]{3,30}$/.test(employeeId) || !firstName || !lastName || !department ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || firstName.length > 60 || middleName.length > 60 || lastName.length > 60 || department.length > 100) {
      return sendJson(response, 400, { error: 'Enter a valid employee ID, first and last name, email, and department.' });
    }
    const employees = await adminRestRequest('teachers', 'GET', undefined, { 'data->>employeeId': `eq.${employeeId}` });
    if ((employees || []).some(row => String(row.id) !== username)) return sendJson(response, 409, { error: 'A faculty record already uses this employee ID.' });
    let emailChange = null;
    if (email !== String(teacher.email || '').toLowerCase()) {
      const emailProfile = await findProfile(email);
      if (emailProfile && emailProfile.id !== profile.id) return sendJson(response, 409, { error: 'This email is already linked to another account.' });
      const authUser = await getAuthUserById(profile.id);
      if (!authUser || String(authUser.app_metadata?.role || '').toLowerCase() !== 'teacher') return sendJson(response, 409, { error: 'This faculty Auth account needs administrator review.' });
      const links = [];
      for (const type of ['email_change_current', 'email_change_new']) {
        const generated = await fetch(new URL('/auth/v1/admin/generate_link', SUPABASE_URL), {
          method: 'POST',
          headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ type, email: authUser.email, new_email: email, redirect_to: PASSWORD_RESET_REDIRECT })
        });
        const linkData = await generated.json().catch(() => ({}));
        const actionLink = linkData.action_link || linkData.properties?.action_link;
        if (!generated.ok || !actionLink) {
          console.error(`Supabase faculty email verification link generation failed (HTTP ${generated.status}).`);
          return sendJson(response, 502, { error: 'Supabase could not create the email verification link. The current email remains unchanged.' });
        }
        links.push({ recipient: type === 'email_change_current' ? authUser.email : email, actionLink });
      }
      emailChange = { email, verificationLinks: links };
    }
    const updated = {
      ...teacher, employeeId, firstName, middleName, lastName, name, department,
      contactNumber: String(values.contactNumber || '').trim(), academicRank: String(values.academicRank || '').trim(),
      ...(emailChange ? { pendingEmail: email } : {})
    };
    await updateAuthUserById(profile.id, { user_metadata: { ...(authUserMetadata(await getAuthUserById(profile.id))), username, name } });
    await adminRestRequest('teachers', 'PATCH', { data: updated, updated_at: new Date().toISOString() }, { id: `eq.${username}` });
    return sendJson(response, 200, { success: true, teacher: updated, ...(emailChange || {}) });
  }

  if (url.pathname === '/api/auth/save-teacher-assignments' && request.method === 'POST') {
    const admin = getSessionProfile(await verifySupabaseSession(getBearerToken(request)));
    if (admin.role !== 'administrator') return sendJson(response, 403, { error: 'Only administrators may manage teaching assignments.' });
    const body = await readJsonBody(request);
    const username = String(body.username || '').trim().toLowerCase();
    const teacher = await getTeacherRecord(username);
    if (!teacher || String(teacher.status || 'active').toLowerCase() !== 'active') return sendJson(response, 404, { error: 'An active faculty record is required.' });
    if (!Array.isArray(body.assignments)) return sendJson(response, 400, { error: 'Teaching assignments must be a list.' });
    const [sections, subjects] = await Promise.all([
      adminRestRequest('sections', 'GET'), adminRestRequest('subjects', 'GET')
    ]);
    const sectionMap = new Map((sections || []).map(row => [String(row.id), row.data || row]));
    const subjectMap = new Map((subjects || []).map(row => [String(row.id), row.data || row]));
    const requested = [];
    const keys = new Set();
    for (const item of body.assignments) {
      const sectionId = String(item.sectionId || '');
      const subjectId = String(item.subjectId || '');
      const section = sectionMap.get(sectionId);
      const subject = subjectMap.get(subjectId);
      if (!section || String(section.status || 'active').toLowerCase() !== 'active') return sendJson(response, 400, { error: 'Every teaching assignment must use an existing active section.' });
      if (!subject || String(subject.status || 'active').toLowerCase() !== 'active' || String(subject.course) !== String(section.course) || String(subject.yearLevel) !== String(section.year) || String(subject.semester) !== String(section.semester)) {
        return sendJson(response, 400, { error: 'The selected subject must be active and match the section course, year level, and semester.' });
      }
      const academicYear = String(item.academicYear || section.academicYear || '').trim().replace(/\s*[-–]\s*/, '-');
      const semester = String(item.semester || section.semester || '').trim();
      if (academicYear !== String(section.academicYear || '').replace(/\s*[-–]\s*/, '-') || semester !== section.semester) return sendJson(response, 400, { error: 'Assignment academic year and semester must match the section offering.' });
      const id = `${encodeURIComponent(sectionId)}::${encodeURIComponent(subjectId)}::${academicYear}::${semester}`;
      if (keys.has(id)) return sendJson(response, 409, { error: 'Duplicate teaching assignments are not allowed.' });
      keys.add(id);
      requested.push({ id, sectionId, subjectId, academicYear, semester, status: 'active', createdAt: new Date().toISOString() });
    }
    const previous = Array.isArray(teacher.assignments) ? teacher.assignments : [];
    const nextById = new Map(requested.map(item => [item.id, item]));
    const assignmentHistory = Array.isArray(teacher.assignmentHistory) ? [...teacher.assignmentHistory] : [];
    for (const old of previous) {
      if (String(old.status || 'active').toLowerCase() === 'active' && !nextById.has(old.id)) {
        assignmentHistory.push({ ...old, status: 'inactive', endedAt: new Date().toISOString() });
        nextById.set(old.id, { ...old, status: 'inactive', endedAt: new Date().toISOString() });
      } else if (old.status === 'inactive' && !nextById.has(old.id)) nextById.set(old.id, old);
    }
    const updated = { ...teacher, assignments: [...nextById.values()], assignmentHistory };
    await adminRestRequest('teachers', 'PATCH', { data: updated, updated_at: new Date().toISOString() }, { id: `eq.${username}` });
    return sendJson(response, 200, { success: true, assignments: activeTeacherAssignments(updated) });
  }

  if (url.pathname === '/api/auth/delete-teacher' && request.method === 'POST') {
    const admin = getSessionProfile(await verifySupabaseSession(getBearerToken(request)));
    if (admin.role !== 'administrator') return sendJson(response, 403, { error: 'Only administrators may delete faculty accounts.' });
    requireServiceRole();

    const body = await readJsonBody(request);
    const username = String(body.username || '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) return sendJson(response, 400, { error: 'A valid faculty username is required.' });

    const [teacherRows, profile] = await Promise.all([
      adminRestRequest('teachers', 'GET', undefined, { id: `eq.${username}` }),
      findProfile(username)
    ]);
    const teacherRow = Array.isArray(teacherRows) ? teacherRows[0] : null;
    if (!teacherRow || !profile || String(profile.role || '').toLowerCase() !== 'teacher') {
      return sendJson(response, 404, { error: 'Faculty record was not found.' });
    }

    const [profileRows, authUser, sectionRows] = await Promise.all([
      adminRestRequest('profiles', 'GET', undefined, { id: `eq.${profile.id}` }),
      getAuthUserById(profile.id),
      adminRestRequest('sections', 'GET')
    ]);
    const profileRow = Array.isArray(profileRows) ? profileRows[0] : null;
    const authMatches = authUser && authUser.id === profile.id && profileRow &&
      String(authUser.email || '').toLowerCase() === String(profile.email || '').toLowerCase() &&
      String(authUser.app_metadata?.role || '').toLowerCase() === 'teacher' &&
      String(authUser.app_metadata?.username || '').toLowerCase() === username;
    if (!authMatches) {
      return sendJson(response, 409, { error: 'The faculty profile and sign-in account do not match. No records were deleted.' });
    }

    const affectedSections = (Array.isArray(sectionRows) ? sectionRows : [])
      .filter(row => String((row.data || row).adviserId || '') === username);
    const changedSections = [];
    const clearedAdviserSections = [];
    let authBanned = false;
    let teacherDeleted = false;
    let profileDeleted = false;
    let authDeleted = false;

    try {
      await updateAuthUserById(profile.id, { ban_duration: '876000h' });
      authBanned = true;

      for (const row of affectedSections) {
        const priorData = row.data || row;
        const nextData = {
          ...priorData,
          adviserId: null,
          adviserHistory: [
            ...(Array.isArray(priorData.adviserHistory) ? priorData.adviserHistory : []),
            { adviserId: username, replacedBy: null, changedAt: new Date().toISOString() }
          ]
        };
        await adminRestRequest('sections', 'PATCH', {
          data: nextData,
          updated_at: new Date().toISOString()
        }, { id: `eq.${row.id}` });
        changedSections.push({ id: row.id, row });
        clearedAdviserSections.push({ id: row.id, ...nextData });
      }

      await adminRestRequest('teachers', 'DELETE', undefined, { id: `eq.${username}` });
      teacherDeleted = true;
      await adminRestRequest('profiles', 'DELETE', undefined, { id: `eq.${profile.id}` });
      profileDeleted = true;
      await permanentlyDeleteAuthUser(profile.id);
      authDeleted = true;
    } catch (error) {
      if (!authDeleted) {
        if (profileDeleted) await adminRestRequest('profiles', 'POST', [profileRow]).catch(rollbackError => console.error('Faculty profile rollback failed:', rollbackError.message));
        if (teacherDeleted) await adminRestRequest('teachers', 'POST', [teacherRow]).catch(rollbackError => console.error('Faculty record rollback failed:', rollbackError.message));
        for (const { id, row } of changedSections.reverse()) {
          await adminRestRequest('sections', 'PATCH', {
            data: row.data || row,
            updated_at: row.updated_at || new Date().toISOString()
          }, { id: `eq.${id}` }).catch(rollbackError => console.error('Section adviser rollback failed:', rollbackError.message));
        }
        if (authBanned) await updateAuthUserById(profile.id, { ban_duration: 'none' }).catch(rollbackError => console.error('Faculty sign-in rollback failed:', rollbackError.message));
      }
      throw error;
    }

    return sendJson(response, 200, {
      success: true,
      username,
      clearedAdviserSections
    });
  }

  if (url.pathname === '/api/auth/set-teacher-status' && request.method === 'POST') {
    const admin = getSessionProfile(await verifySupabaseSession(getBearerToken(request)));
    if (admin.role !== 'administrator') return sendJson(response, 403, { error: 'Only administrators may change faculty account status.' });
    const body = await readJsonBody(request);
    const username = String(body.username || '').trim().toLowerCase();
    const status = String(body.status || '').toLowerCase();
    if (!['active', 'inactive'].includes(status)) return sendJson(response, 400, { error: 'Status must be active or inactive.' });
    const teacher = await getTeacherRecord(username);
    const profile = await findProfile(username);
    if (!teacher || !profile || profile.role !== 'teacher') return sendJson(response, 404, { error: 'Faculty record was not found.' });
    if (teacher.status === status) return sendJson(response, 200, { success: true, status });
    const authUser = await getAuthUserById(profile.id);
    if (!authUser || String(authUser.app_metadata?.role || '').toLowerCase() !== 'teacher') return sendJson(response, 409, { error: 'The linked Auth account could not be verified.' });
    const updated = { ...teacher, status, statusChangedAt: new Date().toISOString() };
    await updateAuthUserById(profile.id, { ban_duration: status === 'inactive' ? '876000h' : 'none' });
    try {
      await adminRestRequest('teachers', 'PATCH', { data: updated, updated_at: new Date().toISOString() }, { id: `eq.${username}` });
    } catch (error) {
      await updateAuthUserById(profile.id, { ban_duration: status === 'inactive' ? 'none' : '876000h' }).catch(() => {});
      throw error;
    }
    return sendJson(response, 200, { success: true, status });
  }

  // ENROLL STUDENT
  if (
    url.pathname === '/api/auth/enroll-student' &&
    request.method === 'POST'
  ) {
    const accessToken = getBearerToken(request);
    const user = await verifySupabaseSession(accessToken);
    const currentProfile = getSessionProfile(user);

    if (!['teacher', 'administrator'].includes(currentProfile.role)) {
      sendJson(response, 403, {
        error: 'Only authorized faculty members may enroll students.'
      });
      return;
    }

    requireServiceRole();

    const body = await readJsonBody(request);
    const submittedStudent = body.student || {};

    const id = String(submittedStudent.id || '').trim();
    const name = String(submittedStudent.name || '').trim();
    const email = String(submittedStudent.email || '').trim().toLowerCase();

    if (
      !/^\d{10}$/.test(id) ||
      !name ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      sendJson(response, 400, {
        error: 'Valid student ID, name, and email are required.'
      });
      return;
    }

    const idProfile = await findProfile(id);
    const emailProfile = await findProfile(email);

    if (emailProfile && emailProfile.id !== idProfile?.id) {
      sendJson(response, 409, {
        error: 'This email is already linked to a different account.'
      });
      return;
    }

    if (idProfile && String(idProfile.email || '').toLowerCase() !== email) {
      sendJson(response, 409, {
        error: 'This student ID already has an account with a different email. Use the existing account email or have an administrator review the profile.'
      });
      return;
    }

    if (idProfile && String(idProfile.role || '').toLowerCase() !== 'student') {
      sendJson(response, 409, {
        error: 'This student ID is already linked to a non-student account. An administrator must review the profile.'
      });
      return;
    }

    const [existingStudents, courses, sections, subjects] = await Promise.all([
      supabaseRequest('students', 'GET', undefined, accessToken),
      supabaseRequest('courses', 'GET', undefined, accessToken),
      supabaseRequest('sections', 'GET', undefined, accessToken),
      supabaseRequest('subjects', 'GET', undefined, accessToken)
    ]);

    const student = prepareStudentCurriculum(
      { ...submittedStudent, id, name, email },
      { courses, sections, subjects }
    );

    if (currentProfile.role === 'teacher') {
      const faculty = await requireActiveTeacher(currentProfile.username);
      const section = rowPayload(sections.find(row => String(row.id) === student.section));
      if (!teacherHasSectionAccess(faculty, { id: student.section, ...section })) {
        sendJson(response, 403, { error: 'You may enroll students only in sections assigned to you.' });
        return;
      }
    }

    const duplicate = (
      Array.isArray(existingStudents) ? existingStudents : []
    ).find(row => {
      const data = row.data || row;

      return (
        String(data.id || '').trim() === id ||
        String(data.email || '').trim().toLowerCase() === email
      );
    });

    if (duplicate) {
      sendJson(response, 409, {
        error: 'A student account or email already exists for this student.'
      });
      return;
    }

    const sectionData = rowPayload(sections.find(row => String(row.id) === student.section));
    const capacity = Number(sectionData.capacity);
    const enrolledCount = (Array.isArray(existingStudents) ? existingStudents : []).filter(row => {
      const data = rowPayload(row);
      const status = String(data.enrollmentStatus || 'Enrolled').toLowerCase();
      return String(data.section || '') === student.section && !['withdrawn', 'transferred', 'completed', 'dropped'].includes(status);
    }).length;
    if (Number.isInteger(capacity) && capacity > 0 && enrolledCount >= capacity) {
      sendJson(response, 409, { error: 'This section has reached its student capacity.' });
      return;
    }

    if (idProfile) {
      const authUser = await getAuthUserById(idProfile.id);
      const authMetadata = authUser?.app_metadata || {};
      const isMatchingStudentAccount =
        authUser &&
        String(authUser.email || '').toLowerCase() === email &&
        String(authMetadata.role || '').toLowerCase() === 'student' &&
        String(authMetadata.username || '') === id &&
        String(authMetadata.student_number || '') === id;

      if (!isMatchingStudentAccount) {
        sendJson(response, 409, {
          error: 'The existing student profile does not match an active Supabase Auth student account. An administrator must review the account before restoring this record.'
        });
        return;
      }

      await supabaseRequest(
        'students',
        'POST',
        [{ id, data: student, updated_at: new Date().toISOString() }],
        accessToken
      );

      sendJson(response, 200, {
        success: true,
        studentId: id,
        existingAccount: true,
        assignedSubjectCount: student.subjectEnrollments.length,
        student
      });
      return;
    }

    const temporaryPassword = crypto.randomBytes(18).toString('base64url');

    const authUser = await createAuthUser({
      email,
      password: temporaryPassword,
      role: 'student',
      username: id,
      name,
      studentNumber: id
    });

    try {
      await createProfileRecord(authUser, email, id, 'student');

      await supabaseRequest(
        'students',
        'POST',
        [{
          id,
          data: student,
          updated_at: new Date().toISOString()
        }],
        accessToken
      );
    } catch (error) {
      await deleteAuthUser(authUser.id);
      throw error;
    }

    sendJson(response, 201, {
      success: true,
      studentId: id,
      temporaryPassword,
      assignedSubjectCount: student.subjectEnrollments.length,
      student
    });
    return;
  }

  // Permanently remove a student's app records and linked sign-in account.
  if (
    url.pathname === '/api/auth/delete-student' &&
    request.method === 'POST'
  ) {
    const accessToken = getBearerToken(request);
    const user = await verifySupabaseSession(accessToken);
    const currentProfile = getSessionProfile(user);

    if (currentProfile.role !== 'administrator') {
      sendJson(response, 403, {
        error: 'Only administrators may permanently delete student accounts.'
      });
      return;
    }

    requireServiceRole();
    const body = await readJsonBody(request);
    const studentId = String(body.studentId || '').trim();
    if (!/^\d{10}$/.test(studentId)) {
      sendJson(response, 400, { error: 'A valid 10-digit student ID is required.' });
      return;
    }

    const profile = await findProfile(studentId);
    if (profile && String(profile.role || '').toLowerCase() !== 'student') {
      sendJson(response, 409, {
        error: 'This student ID belongs to a non-student profile. No records were deleted.'
      });
      return;
    }

    let authUser = null;
    if (profile) {
      authUser = await getAuthUserById(profile.id);
      if (authUser) {
        const metadata = authUser.app_metadata || {};
        const matchesProfile =
          String(authUser.email || '').toLowerCase() === String(profile.email || '').toLowerCase() &&
          String(metadata.role || '').toLowerCase() === 'student' &&
          String(metadata.username || '') === studentId &&
          String(metadata.student_number || '') === studentId;
        if (!matchesProfile) {
          sendJson(response, 409, {
            error: 'The profile and Auth account do not match this student ID. No records were deleted; an administrator must review the account.'
          });
          return;
        }
      }
    }

    // Delete child academic data first, then the student row and profile.
    // All calls use the server-only key so a misleading RLS-filtered 204
    // cannot leave the rows behind.
    await adminRestRequest('grades', 'DELETE', undefined, { id: `eq.${studentId}` });
    await adminRestRequest('students', 'DELETE', undefined, { id: `eq.${studentId}` });
    if (profile) {
      await adminRestRequest('profiles', 'DELETE', undefined, { id: `eq.${profile.id}` });
    }
    if (authUser) await permanentlyDeleteAuthUser(authUser.id);

    sendJson(response, 200, {
      success: true,
      studentId,
      authAccountDeleted: Boolean(authUser),
      profileDeleted: Boolean(profile)
    });
    return;
  }

  sendJson(response, 404, { error: 'API route not found.' });
}

async function handleApiRequest(request, response, url) {
  if (url.pathname.startsWith('/api/auth/')) {
    await handleAuthRequest(request, response, url);
    return;
  }

  const match = url.pathname.match(
    /^\/api\/tables\/([a-z]+)(?:\/([^/]+))?$/
  );

  if (!match) {
    sendJson(response, 404, { error: 'API route not found.' });
    return;
  }

  const [, tableName, recordId] = match;

  if (!DATA_TABLES.has(tableName)) {
    sendJson(response, 404, { error: 'Unknown data table.' });
    return;
  }

  const accessToken = getBearerToken(request);
  const user = await verifySupabaseSession(accessToken);
  const profile = getSessionProfile(user);
  const teacherRecord = profile.role === 'teacher' ? await requireActiveTeacher(profile.username) : null;

  const isMutation = ['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method);
  const administratorManagedTables = new Set([
    'settings', 'subjects', 'courses', 'sections', 'teachers', 'log'
  ]);

  if (
    profile.role === 'teacher' &&
    ((isMutation && administratorManagedTables.has(tableName)) ||
      (request.method === 'GET' && tableName === 'log'))
  ) {
    sendJson(response, 403, {
      error: 'This operation is reserved for administrators.'
    });
    return;
  }

  // Student read restrictions
  if (request.method === 'GET' && profile.role === 'student') {
    if (['settings', 'teachers', 'log', 'classwork'].includes(tableName)) {
      sendJson(response, 403, {
        error: 'This data is not available to student accounts.'
      });
      return;
    }

    if (
      ['students', 'grades'].includes(tableName) &&
      !recordId
    ) {
      sendJson(response, 403, {
        error: 'Students may only request their own records.'
      });
      return;
    }

    if (
      recordId &&
      ['students', 'grades'].includes(tableName) &&
      decodeURIComponent(recordId) !== profile.studentId
    ) {
      sendJson(response, 403, {
        error: 'Students may only request their own records.'
      });
      return;
    }
  }

  if (
    ['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method) &&
    !['teacher', 'administrator'].includes(profile.role)
  ) {
    sendJson(response, 403, {
      error: 'Only authorized faculty members may change academic records.'
    });
    return;
  }

  if (request.method === 'DELETE' && ['courses', 'sections'].includes(tableName)) {
    sendJson(response, 409, { error: 'Course and section records are retained for academic history. Deactivate the record instead.' });
    return;
  }
  if (request.method === 'DELETE' && tableName === 'teachers') {
    sendJson(response, 409, { error: 'Faculty records are retained for academic history. Deactivate the account instead.' });
    return;
  }
  if (request.method === 'DELETE' && profile.role === 'teacher' && tableName === 'grades') {
    sendJson(response, 403, { error: 'Grade records cannot be deleted through a teacher account.' });
    return;
  }

  // Older frontend versions use the literal key "default" for settings.
  // In this database settings.id is an integer identity column, so resolve an
  // existing row or omit id on the first insert and let PostgreSQL generate it.
  if (
    ['POST', 'PUT'].includes(request.method) &&
    tableName === 'settings' &&
    recordId === 'default'
  ) {
    const data = await readJsonBody(request);
    const currentRows = await supabaseRequest(
      'settings',
      'GET',
      undefined,
      accessToken
    );
    const currentId = Array.isArray(currentRows) ? currentRows[0]?.id : undefined;
    const settingsRow = {
      ...(currentId === undefined ? {} : { id: currentId }),
      data,
      updated_at: new Date().toISOString()
    };
    const savedRows = await supabaseRequest(
      'settings',
      'POST',
      [settingsRow],
      accessToken
    );
    const savedRow = Array.isArray(savedRows) ? savedRows[0] : null;
    sendJson(response, 200, savedRow || settingsRow);
    return;
  }

  if (request.method === 'GET' && !recordId) {
    if (profile.role === 'teacher' && tableName === 'teachers') {
      sendJson(response, 200, [{ id: teacherRecord.username, data: teacherRecord }]);
      return;
    }
    if (profile.role === 'teacher' && tableName === 'sections') {
      const allowed = await getTeacherSectionRows(teacherRecord);
      sendJson(response, 200, allowed);
      return;
    }
    if (profile.role === 'teacher' && tableName === 'students') {
      const allowedSections = new Set((await getTeacherSectionRows(teacherRecord)).map(row => String(row.id)));
      const rows = await supabaseRequest('students', 'GET', undefined, accessToken);
      sendJson(response, 200, (rows || []).filter(row => allowedSections.has(String(row.data?.section || row.section || ''))));
      return;
    }
    if (profile.role === 'teacher' && tableName === 'classwork') {
      const rows = await supabaseRequest('classwork', 'GET', undefined, accessToken);
      sendJson(response, 200, (rows || []).filter(row => {
        const [sectionId, subjectId] = decodeURIComponent(String(row.id)).split('|');
        return teacherHasAssignment(teacherRecord, sectionId, subjectId);
      }));
      return;
    }
    if (profile.role === 'teacher' && tableName === 'grades') {
      const [gradeRows, students] = await Promise.all([
        adminRestRequest('grades', 'GET'), adminRestRequest('students', 'GET')
      ]);
      const studentMap = new Map((students || []).map(row => [String(row.id), row.data || row]));
      const result = (gradeRows || []).map(row => filterTeacherGradeRow(row, studentMap.get(String(row.id)) || {}, teacherRecord)).filter(Boolean);
      sendJson(response, 200, result);
      return;
    }
    const data = await supabaseRequest(
      tableName,
      'GET',
      undefined,
      accessToken
    );

    sendJson(response, 200, data);
    return;
  }

  if (request.method === 'GET' && recordId) {
    let decodedId;
    try { decodedId = decodeURIComponent(recordId); }
    catch { sendJson(response, 400, { error: 'Invalid record ID.' }); return; }

    if (profile.role === 'teacher' && tableName === 'teachers') {
      if (decodedId !== teacherRecord.username) return sendJson(response, 403, { error: 'You may only view your own faculty profile.' });
      return sendJson(response, 200, { id: teacherRecord.username, data: teacherRecord });
    }
    if (profile.role === 'teacher' && tableName === 'sections') {
      const allowed = await getTeacherSectionRows(teacherRecord);
      const row = allowed.find(item => String(item.id) === decodedId);
      return row ? sendJson(response, 200, row) : sendJson(response, 404, { error: 'Section is not assigned to this faculty account.' });
    }
    if (profile.role === 'teacher' && tableName === 'students') {
      const rows = await supabaseRequest('students', 'GET', undefined, accessToken);
      const studentRow = (rows || []).find(item => String(item.id) === decodedId);
      const allowedSections = new Set((await getTeacherSectionRows(teacherRecord)).map(row => String(row.id)));
      if (!studentRow || !allowedSections.has(String(studentRow.data?.section || studentRow.section || ''))) return sendJson(response, 404, { error: 'Student is outside your assigned classes.' });
      return sendJson(response, 200, studentRow);
    }
    if (profile.role === 'teacher' && tableName === 'grades') {
      const [gradeRows, students] = await Promise.all([
        adminRestRequest('grades', 'GET', undefined, { id: `eq.${decodedId}` }),
        adminRestRequest('students', 'GET', undefined, { id: `eq.${decodedId}` })
      ]);
      const row = Array.isArray(gradeRows) ? gradeRows[0] : null;
      const studentRow = Array.isArray(students) ? students[0] : null;
      const filtered = row && studentRow ? filterTeacherGradeRow(row, studentRow.data || studentRow, teacherRecord) : null;
      return filtered ? sendJson(response, 200, filtered) : sendJson(response, 404, { error: 'Grades are outside your assigned classes.' });
    }
    if (profile.role === 'teacher' && tableName === 'classwork') {
      const [sectionId, subjectId] = decodedId.split('|');
      if (!teacherHasAssignment(teacherRecord, sectionId, subjectId)) return sendJson(response, 404, { error: 'Class is outside your teaching assignments.' });
    }

    // A student's own row is authorized by the verified JWT student number
    // above. Read that single row with the server key so app behavior does not
    // depend on a student SELECT policy being present or correctly applied.
    if (profile.role === 'student' && ['students', 'grades'].includes(tableName)) {
      const rows = await adminRestRequest(
        tableName,
        'GET',
        undefined,
        { id: `eq.${decodedId}` }
      );
      const record = Array.isArray(rows)
        ? rows.find(row => String(row.id) === decodedId)
        : null;

      if (!record) {
        sendJson(response, 404, { error: 'Record not found.' });
        return;
      }

      sendJson(response, 200, record);
      return;
    }

    const data = await supabaseRequest(
      tableName,
      'GET',
      undefined,
      accessToken
    );

    const record = Array.isArray(data)
      ? data.find(row => String(row.id) === decodedId)
      : null;

    if (!record) {
      sendJson(response, 404, { error: 'Record not found.' });
      return;
    }

    sendJson(response, 200, record);
    return;
  }

  if (['PUT', 'POST'].includes(request.method) && recordId) {
    let data = await readJsonBody(request);

    let decodedId;

    try {
      decodedId = decodeURIComponent(recordId);
    } catch {
      sendJson(response, 400, { error: 'Invalid record ID.' });
      return;
    }

    if (!decodedId || decodedId.length > 200) {
      sendJson(response, 400, { error: 'Invalid record ID.' });
      return;
    }

    if (['courses', 'sections'].includes(tableName)) {
      await validateCourseSectionWrite(tableName, decodedId, data, accessToken);
    }

    if (tableName === 'students') {
      data = await prepareStudentSectionUpdate(decodedId, data, profile, accessToken);
    }

    if (profile.role === 'teacher' && tableName === 'classwork') {
      const [sectionId, subjectId] = decodedId.split('|');
      if (!teacherHasAssignment(teacherRecord, sectionId, subjectId)) return sendJson(response, 403, { error: 'You may only edit classwork for your assigned subject and section.' });
    }

    if (profile.role === 'teacher' && tableName === 'grades') {
      data = await prepareTeacherGradeUpdate(decodedId, data, teacherRecord);
      await adminRestRequest('grades', 'POST', [{ id: decodedId, data, updated_at: new Date().toISOString() }]);
      response.writeHead(204);
      response.end();
      return;
    }

    if (tableName === 'students' && profile.role === 'teacher') {
      const existingRows = await supabaseRequest('students', 'GET', undefined, accessToken);
      const existing = Array.isArray(existingRows)
        ? existingRows.find(row => String(row.id) === decodedId)
        : null;
      const existingData = existing?.data && typeof existing.data === 'object' ? existing.data : {};
      data = { ...data };
      if (Object.prototype.hasOwnProperty.call(existingData, 'subjectEnrollments')) {
        data.subjectEnrollments = existingData.subjectEnrollments;
      } else {
        delete data.subjectEnrollments;
      }
    }

    await supabaseRequest(
      tableName,
      'POST',
      [{
        id: decodedId,
        data,
        ...(tableName === 'log' ? {} : { updated_at: new Date().toISOString() })
      }],
      accessToken
    );

    response.writeHead(204);
    response.end();
    return;
  }

  if (request.method === 'DELETE' && recordId) {
    await supabaseRequest(
      tableName,
      'DELETE',
      decodeURIComponent(recordId),
      accessToken
    );

    response.writeHead(204);
    response.end();
    return;
  }

  sendJson(response, 405, { error: 'Method not allowed.' });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(
    request.url,
    `http://${request.headers.host || 'localhost'}`
  );

  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApiRequest(request, response, url);
      return;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendJson(response, 405, { error: 'Method not allowed.' });
      return;
    }

    const publicFile = PUBLIC_FILES.get(url.pathname);

    if (!publicFile) {
      sendJson(response, 404, { error: 'Not found.' });
      return;
    }

    const [fileName, contentType] = publicFile;
    const filePath = path.join(projectDirectory, fileName);
    const content = await fs.promises.readFile(filePath);

    response.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': content.length,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' https://*.supabase.co;"
    });

    response.end(request.method === 'HEAD' ? undefined : content);
  } catch (error) {
    if (response.headersSent || response.destroyed) return;

    const statusCode = error.statusCode || 500;

    if (statusCode >= 500) {
      console.error('Request failed:', error.message);
    }

    sendJson(response, statusCode, {
      error: statusCode >= 500
        ? 'The request could not be completed.'
        : (error.message || 'Request failed.')
    });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`GradeFlow server listening on http://localhost:${PORT}`);
  });
}

module.exports = {
  handleAuthRequest,
  handleApiRequest,
  handleRequest: async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    try {
      if (url.pathname.startsWith('/api/')) {
        if (startupConfigurationErrors.length) {
          throw Object.assign(
            new Error(startupConfigurationErrors.join(' ')),
            {
              statusCode: 503,
              publicMessage: 'Server configuration is incomplete or invalid. Check SUPABASE_URL, SUPABASE_ANON_KEY, and APP_BASE_URL in Vercel Environment Variables, then redeploy.'
            }
          );
        }
        await handleApiRequest(request, response, url);
        return;
      }
      response.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: 'API route not found.' }));
    } catch (error) {
      const statusCode = error.statusCode || 500;
      if (statusCode >= 500) console.error('Request failed:', error.message);
      response.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({
        error: error.publicMessage || (statusCode >= 500 ? 'The request could not be completed.' : (error.message || 'Request failed.'))
      }));
    }
  },
  getSessionProfile,
  findProfile
};
