const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

// server.js reads its configuration once, so provide test-only values before
// loading it. No real Supabase request is made by these tests.
process.env.SUPABASE_URL = 'https://gradeflow-test.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
process.env.APP_BASE_URL = 'http://localhost:3000';
const { handleAuthRequest, handleApiRequest } = require('../server');

const profile = {
  id: 'user-uuid-1',
  email: 'jane@example.com',
  username: 'jane',
  role: 'teacher'
};

function responseRecorder() {
  return {
    statusCode: null,
    payload: null,
    writeHead(statusCode) { this.statusCode = statusCode; },
    end(payload) { this.payload = payload; }
  };
}

async function postLogin(body, options = {}) {
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async (url, requestOptions = {}) => {
    const parsedUrl = new URL(String(url));
    requests.push({ url: parsedUrl, options: requestOptions });

    if (parsedUrl.pathname === '/rest/v1/rpc/check_login_rate_limit') {
      return { ok: true, status: 200, async json() { return options.rateLimitAllowed === false ? false : true; } };
    }
    if (parsedUrl.pathname === '/rest/v1/rpc/clear_login_rate_limit') {
      return { ok: true, status: 204, async json() { return null; } };
    }

    if (parsedUrl.pathname === '/rest/v1/profiles') {
      const field = parsedUrl.searchParams.has('email') ? 'email' : 'username';
      const value = parsedUrl.searchParams.get(field)?.replace(/^eq\./, '');
      const match = options.profile === undefined
        ? profile
        : options.profile;
      const rows = match && match[field] === value ? [match] : [];
      return { ok: true, status: 200, async json() { return rows; } };
    }

    if (parsedUrl.pathname === '/auth/v1/admin/users/user-uuid-1') {
      return { ok: true, status: 200, async json() { return options.authUser || { id: profile.id, email: profile.email, app_metadata: { role: 'teacher', username: profile.username }, user_metadata: { name: 'Jane Doe' } }; } };
    }

    if (parsedUrl.pathname === '/rest/v1/teachers' && requestOptions.method === 'GET') {
      return { ok: true, status: 200, async json() { return [{ id: profile.username, data: { username: profile.username, name: 'Jane Doe', email: profile.email, status: 'active', assignments: [] } }]; } };
    }

    if (parsedUrl.pathname === '/auth/v1/token') {
      const credentials = JSON.parse(requestOptions.body);
      assert.equal(credentials.email, options.authEmail || profile.email);
      assert.equal(credentials.password, body.password);
      const authUser = options.authUser || {
        id: profile.id,
        email: profile.email,
        app_metadata: { role: profile.role },
        user_metadata: { name: 'Jane Doe' }
      };
      return {
        ok: options.authOk !== false,
        status: options.authStatus || (options.authOk === false ? 400 : 200),
        async json() {
          return options.authBody || {
            access_token: 'test-access-token',
            expires_at: 123456,
            user: authUser
          };
        }
      };
    }

    throw new Error(`Unexpected mocked request: ${parsedUrl}`);
  };

  const request = Readable.from([JSON.stringify(body)]);
  request.method = 'POST';
  const response = responseRecorder();
  try {
    await handleAuthRequest(
      request,
      response,
      new URL('http://localhost/api/auth/login')
    );
    return {
      statusCode: response.statusCode,
      body: response.payload ? JSON.parse(response.payload) : null,
      requests
    };
  } finally {
    global.fetch = originalFetch;
  }
}

test('username login resolves the profile email and authenticates with Supabase Auth', async () => {
  const result = await postLogin({ identifier: '  JANE ', password: 'correct-password' });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.user.role, 'teacher');
  assert.equal(result.body.user.username, 'jane');
  assert.equal(result.body.access_token, 'test-access-token');
  assert.equal(result.requests.length, 6);
  const profileLookup = result.requests.find(call => call.url.pathname === '/rest/v1/profiles');
  assert.equal(profileLookup.url.searchParams.get('username'), 'eq.jane');
});

test('email login looks up the profile by normalized email', async () => {
  const result = await postLogin({ identifier: ' JANE@EXAMPLE.COM ', password: 'correct-password' });
  assert.equal(result.statusCode, 200);
  const profileLookup = result.requests.find(call => call.url.pathname === '/rest/v1/profiles');
  assert.equal(profileLookup.url.searchParams.get('email'), 'eq.jane@example.com');
});

test('missing username or password is rejected before database access', async () => {
  const result = await postLogin({ identifier: 'jane', password: '' });
  assert.equal(result.statusCode, 400);
  assert.equal(result.requests.length, 0);
});

test('unknown profile is rejected without attempting password authentication', async () => {
  const result = await postLogin(
    { identifier: 'missing-user', password: 'some-password' },
    { profile: null }
  );
  assert.equal(result.statusCode, 401);
  assert.deepEqual(result.body, { error: 'Invalid username/email or password.' });
  assert.equal(result.requests.length, 2);
});

test('login rate limit rejects requests before profile lookup', async () => {
  const result = await postLogin(
    { identifier: 'jane', password: 'wrong-password' },
    { rateLimitAllowed: false }
  );
  assert.equal(result.statusCode, 429);
  assert.equal(result.body.error, 'Too many login attempts. Please try again later.');
  assert.equal(result.requests.length, 1);
  assert.equal(result.requests[0].url.pathname, '/rest/v1/rpc/check_login_rate_limit');
});

test('invalid Supabase password is rejected', async () => {
  const result = await postLogin(
    { identifier: 'jane', password: 'wrong-password' },
    { authOk: false, authStatus: 400, authBody: { error: 'invalid_grant' } }
  );
  assert.equal(result.statusCode, 401);
  assert.deepEqual(result.body, { error: 'Invalid username/email or password.' });
});

test('authenticated UUID must match the looked-up profile', async () => {
  const result = await postLogin({ identifier: 'jane', password: 'correct-password' }, {
    authUser: {
      id: 'different-user-uuid',
      email: profile.email,
      app_metadata: { role: 'teacher' },
      user_metadata: { name: 'Jane Doe' }
    }
  });
  assert.equal(result.statusCode, 401);
});

test('Auth role must match the profile role and be an allowed role', async () => {
  const mismatched = await postLogin({ identifier: 'jane', password: 'correct-password' }, {
    authUser: {
      id: profile.id,
      email: profile.email,
      app_metadata: { role: 'administrator' },
      user_metadata: { name: 'Jane Doe' }
    }
  });
  assert.equal(mismatched.statusCode, 403);

  const unassigned = await postLogin({ identifier: 'jane', password: 'correct-password' }, {
    authUser: {
      id: profile.id,
      email: profile.email,
      app_metadata: {},
      user_metadata: { role: 'administrator', name: 'Jane Doe' }
    }
  });
  assert.equal(unassigned.statusCode, 403);
});

test('teacher cannot write administrator-managed settings through the API', async () => {
  const originalFetch = global.fetch;
  global.fetch = async url => {
    if (new URL(String(url)).pathname === '/rest/v1/teachers') return { ok: true, status: 200, async json() { return [{ id: profile.username, data: { username: profile.username, status: 'active' } }]; } };
    assert.equal(String(url), 'https://gradeflow-test.supabase.co/auth/v1/user');
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          id: profile.id,
          email: profile.email,
          app_metadata: { role: 'teacher', username: profile.username },
          user_metadata: {}
        };
      }
    };
  };
  const request = Readable.from(['{}']);
  request.method = 'PUT';
  request.headers = { authorization: 'Bearer teacher-token' };
  const response = responseRecorder();
  try {
    await handleApiRequest(
      request,
      response,
      new URL('http://localhost/api/tables/settings/default')
    );
    assert.equal(response.statusCode, 403);
    assert.deepEqual(JSON.parse(response.payload), {
      error: 'This operation is reserved for administrators.'
    });
  } finally {
    global.fetch = originalFetch;
  }
});

test('teacher cannot modify course records and administrators cannot physically delete course history', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url));
    if (parsedUrl.pathname === '/rest/v1/teachers') return { ok: true, status: 200, async json() { return [{ id: profile.username, data: { username: profile.username, status: 'active' } }]; } };
    return ({
    ok: true,
    status: 200,
    async json() {
      return {
        id: profile.id,
        email: profile.email,
        app_metadata: { role: options.headers?.Authorization === 'Bearer teacher-token' ? 'teacher' : 'administrator', username: profile.username },
        user_metadata: {}
      };
    }
    });
  };
  try {
    const teacherRequest = Readable.from([JSON.stringify({ code: 'BSIT', name: 'Changed' })]);
    teacherRequest.method = 'PUT';
    teacherRequest.headers = { authorization: 'Bearer teacher-token' };
    const teacherResponse = responseRecorder();
    await handleApiRequest(teacherRequest, teacherResponse, new URL('http://localhost/api/tables/courses/BSIT'));
    assert.equal(teacherResponse.statusCode, 403);

    const deleteRequest = Readable.from([]);
    deleteRequest.method = 'DELETE';
    deleteRequest.headers = { authorization: 'Bearer administrator-token' };
    const deleteResponse = responseRecorder();
    await handleApiRequest(deleteRequest, deleteResponse, new URL('http://localhost/api/tables/courses/BSIT'));
    assert.equal(deleteResponse.statusCode, 409);
    assert.match(JSON.parse(deleteResponse.payload).error, /deactivate/i);
  } finally {
    global.fetch = originalFetch;
  }
});

test('course API rejects invalid duration and requires a matching immutable course ID', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url));
    if (parsedUrl.pathname === '/auth/v1/user') return { ok: true, status: 200, async json() { return { id: 'admin-uuid', email: 'admin@example.com', app_metadata: { role: 'administrator' }, user_metadata: {} }; } };
    if (parsedUrl.pathname === '/rest/v1/courses' && options.method === 'GET') return { ok: true, status: 200, async json() { return []; } };
    throw new Error(`Unexpected request: ${parsedUrl}`);
  };
  try {
    const request = Readable.from([JSON.stringify({ code: 'BSIT', name: 'Information Technology', duration: 0, status: 'active' })]);
    request.method = 'POST';
    request.headers = { authorization: 'Bearer administrator-token' };
    const response = responseRecorder();
    await assert.rejects(
      handleApiRequest(request, response, new URL('http://localhost/api/tables/courses/BSIT')),
      error => error.statusCode === 400 && /duration/i.test(error.message)
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('section edit can save academic year and semester with an optional capacity', async () => {
  const originalFetch = global.fetch;
  let savedSection;
  global.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url));
    if (parsedUrl.pathname === '/auth/v1/user') return { ok: true, status: 200, async json() { return { id: 'admin-uuid', email: 'admin@example.com', app_metadata: { role: 'administrator' }, user_metadata: {} }; } };
    if (parsedUrl.pathname === '/rest/v1/courses' && options.method === 'GET') return { ok: true, status: 200, async json() { return [{ id: 'BSIT', data: { code: 'BSIT', status: 'active' } }]; } };
    if (parsedUrl.pathname === '/rest/v1/sections' && options.method === 'GET') return { ok: true, status: 200, async json() { return [{ id: 'BSIT-1A', data: { name: 'BSIT-1A', course: 'BSIT', year: '1st Year', status: 'active' } }]; } };
    if (parsedUrl.pathname === '/rest/v1/teachers' && options.method === 'GET') return { ok: true, status: 200, async json() { return [{ id: 'jane', data: { username: 'jane', status: 'active' } }]; } };
    if (parsedUrl.pathname === '/rest/v1/students' && options.method === 'GET') return { ok: true, status: 200, async json() { return []; } };
    if (parsedUrl.pathname === '/rest/v1/sections' && options.method === 'POST') { savedSection = JSON.parse(options.body)[0].data; return { ok: true, status: 200, async json() { return [{ id: 'BSIT-1A', data: savedSection }]; } }; }
    throw new Error(`Unexpected section edit request: ${parsedUrl}`);
  };

  const request = Readable.from([JSON.stringify({ name: 'BSIT-1A', course: 'BSIT', year: '1st Year', academicYear: '2026-2027', semester: '1st Semester', capacity: null, adviserId: 'jane', status: 'active' })]);
  request.method = 'PUT';
  request.headers = { authorization: 'Bearer administrator-token' };
  const response = responseRecorder();
  try {
    await handleApiRequest(request, response, new URL('http://localhost/api/tables/sections/BSIT-1A'));
    assert.equal(response.statusCode, 204);
    assert.equal(savedSection.academicYear, '2026-2027');
    assert.equal(savedSection.semester, '1st Semester');
    assert.equal(savedSection.capacity, null);
  } finally {
    global.fetch = originalFetch;
  }
});

test('teacher cannot reassign a student to another section through the generic table API', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url));
    if (parsedUrl.pathname === '/auth/v1/user') return { ok: true, status: 200, async json() { return { id: profile.id, email: profile.email, app_metadata: { role: 'teacher', username: profile.username }, user_metadata: {} }; } };
    if (parsedUrl.pathname === '/rest/v1/teachers') return { ok: true, status: 200, async json() { return [{ id: profile.username, data: { username: profile.username, status: 'active' } }]; } };
    if (parsedUrl.pathname === '/rest/v1/students' && options.method === 'GET') return { ok: true, status: 200, async json() { return [{ id: '2024000001', data: { id: '2024000001', course: 'BSIT', section: 'BSIT-1A' } }]; } };
    throw new Error(`Unexpected transfer request: ${parsedUrl}`);
  };
  const request = Readable.from([JSON.stringify({ id: '2024000001', name: 'Student', course: 'BSIT', section: 'BSIT-1B' })]);
  request.method = 'PUT';
  request.headers = { authorization: 'Bearer teacher-token' };
  const response = responseRecorder();
  try {
    await assert.rejects(
      handleApiRequest(request, response, new URL('http://localhost/api/tables/students/2024000001')),
      error => error.statusCode === 403 && /administrators/i.test(error.message)
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('faculty assignment endpoint rejects subjects that do not match the section offering', async () => {
  const originalFetch = global.fetch;
  const writes = [];
  global.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url));
    if (parsedUrl.pathname === '/auth/v1/user') return { ok: true, status: 200, async json() { return { id: 'admin-uuid', email: 'admin@example.com', app_metadata: { role: 'administrator' }, user_metadata: {} }; } };
    if (parsedUrl.pathname === '/rest/v1/teachers' && options.method === 'GET') return { ok: true, status: 200, async json() { return [{ id: 'jane', data: { username: 'jane', status: 'active', assignments: [] } }]; } };
    if (parsedUrl.pathname === '/rest/v1/sections' && options.method === 'GET') return { ok: true, status: 200, async json() { return [{ id: 'BSIT-1A', data: { course: 'BSIT', year: '1', academicYear: '2026-2027', semester: '1st', status: 'active' } }]; } };
    if (parsedUrl.pathname === '/rest/v1/subjects' && options.method === 'GET') return { ok: true, status: 200, async json() { return [{ id: 'MATH-2', data: { course: 'BSIT', yearLevel: '2', semester: '1st', status: 'active' } }]; } };
    if (parsedUrl.pathname === '/rest/v1/teachers' && options.method === 'POST') writes.push(options);
    throw new Error(`Unexpected faculty assignment request: ${parsedUrl}`);
  };

  const request = Readable.from([JSON.stringify({ username: 'jane', assignments: [{ sectionId: 'BSIT-1A', subjectId: 'MATH-2', academicYear: '2026-2027', semester: '1st' }] })]);
  request.method = 'POST';
  request.headers = { authorization: 'Bearer administrator-token' };
  const response = responseRecorder();
  try {
    await handleAuthRequest(request, response, new URL('http://localhost/api/auth/save-teacher-assignments'));
    assert.equal(response.statusCode, 400);
    assert.match(JSON.parse(response.payload).error, /match the section/i);
    assert.equal(writes.length, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

async function saveDefaultSettings(existingRows, generatedId = 5) {
  const originalFetch = global.fetch;
  const writes = [];
  global.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url));
    if (parsedUrl.pathname === '/auth/v1/user') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: 'admin-uuid',
            email: 'admin@example.com',
            app_metadata: { role: 'administrator' },
            user_metadata: {}
          };
        }
      };
    }
    if (parsedUrl.pathname === '/rest/v1/settings' && options.method === 'GET') {
      return { ok: true, status: 200, async json() { return existingRows; } };
    }
    if (parsedUrl.pathname === '/rest/v1/settings' && options.method === 'POST') {
      const rows = JSON.parse(options.body);
      writes.push(rows);
      const saved = { ...rows[0], id: rows[0].id ?? generatedId };
      return {
        ok: true,
        status: 201,
        async text() { return JSON.stringify([saved]); }
      };
    }
    throw new Error(`Unexpected mocked request: ${parsedUrl}`);
  };

  const request = Readable.from([JSON.stringify({ school: 'Test University' })]);
  request.method = 'PUT';
  request.headers = { authorization: 'Bearer administrator-token' };
  const response = responseRecorder();
  try {
    await handleApiRequest(
      request,
      response,
      new URL('http://localhost/api/tables/settings/default')
    );
    return { response, writes };
  } finally {
    global.fetch = originalFetch;
  }
}

test('legacy default settings key updates the existing integer-ID row', async () => {
  const result = await saveDefaultSettings([{ id: 42, data: {} }]);
  assert.equal(result.response.statusCode, 200);
  assert.equal(result.writes.length, 1);
  assert.equal(result.writes[0][0].id, 42);
  assert.equal(JSON.parse(result.response.payload).id, 42);
});

test('audit log writes do not send the optional updated_at column', async () => {
  const originalFetch = global.fetch;
  let payload;
  global.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url));
    if (parsedUrl.pathname === '/auth/v1/user') return { ok: true, status: 200, async json() { return { id: 'admin-uuid', email: 'admin@example.com', app_metadata: { role: 'administrator' }, user_metadata: {} }; } };
    if (parsedUrl.pathname === '/rest/v1/log' && options.method === 'POST') { payload = JSON.parse(options.body); return { ok: true, status: 204, async json() { return null; } }; }
    throw new Error(`Unexpected audit log request: ${parsedUrl}`);
  };
  const request = Readable.from([JSON.stringify({ when: 'Today', sid: '2024000001', name: 'Student' })]);
  request.method = 'PUT';
  request.headers = { authorization: 'Bearer administrator-token' };
  const response = responseRecorder();
  try {
    await handleApiRequest(request, response, new URL('http://localhost/api/tables/log/0'));
    assert.equal(response.statusCode, 204);
    assert.deepEqual(payload, [{ id: '0', data: { when: 'Today', sid: '2024000001', name: 'Student' } }]);
  } finally {
    global.fetch = originalFetch;
  }
});

test('first settings save omits the ID and returns the generated integer ID', async () => {
  const result = await saveDefaultSettings([]);
  assert.equal(result.response.statusCode, 200);
  assert.equal('id' in result.writes[0][0], false);
  assert.equal(JSON.parse(result.response.payload).id, 5);
});

test('student enrollment rejects an existing profile before creating an Auth user', async () => {
  const originalFetch = global.fetch;
  const requestedUrls = [];
  global.fetch = async url => {
    const parsedUrl = new URL(String(url));
    requestedUrls.push(parsedUrl);
    if (parsedUrl.pathname === '/auth/v1/user') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: 'admin-uuid',
            email: 'admin@example.com',
            app_metadata: { role: 'administrator' },
            user_metadata: {}
          };
        }
      };
    }
    if (parsedUrl.pathname === '/rest/v1/profiles') {
      const existing = parsedUrl.searchParams.get('username') === 'eq.2024000002';
      return {
        ok: true,
        status: 200,
        async json() {
          return existing ? [{
            id: 'existing-student-uuid',
            email: 'existing@student.example',
            username: '2024000002',
            role: 'student'
          }] : [];
        }
      };
    }
    throw new Error(`Unexpected request; enrollment must stop at duplicate profile: ${parsedUrl}`);
  };

  const request = Readable.from([JSON.stringify({
    student: {
      id: '2024000002',
      name: 'Existing Student',
      email: 'new@student.example'
    }
  })]);
  request.method = 'POST';
  request.headers = { authorization: 'Bearer administrator-token' };
  const response = responseRecorder();
  try {
    await handleAuthRequest(
      request,
      response,
      new URL('http://localhost/api/auth/enroll-student')
    );
    assert.equal(response.statusCode, 409);
    assert.match(JSON.parse(response.payload).error, /already has an account/i);
    assert.equal(requestedUrls.length, 3);
  } finally {
    global.fetch = originalFetch;
  }
});

test('student enrollment restores a deleted student row through the matching existing account', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  const existingProfile = {
    id: 'existing-student-uuid',
    email: 'student@example.com',
    username: '2024000002',
    role: 'student'
  };
  global.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url));
    calls.push({ url: parsedUrl, options });

    if (parsedUrl.pathname === '/auth/v1/user') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: 'admin-uuid',
            email: 'admin@example.com',
            app_metadata: { role: 'administrator' },
            user_metadata: {}
          };
        }
      };
    }
    if (parsedUrl.pathname === '/rest/v1/profiles') {
      const byUsername = parsedUrl.searchParams.has('username');
      return {
        ok: true,
        status: 200,
        async json() {
          return byUsername || parsedUrl.searchParams.get('email') === 'eq.student@example.com'
            ? [existingProfile]
            : [];
        }
      };
    }
    if (parsedUrl.pathname === '/rest/v1/students' && options.method === 'GET') {
      return { ok: true, status: 200, async json() { return []; } };
    }
    if (parsedUrl.pathname === '/rest/v1/courses' && options.method === 'GET') {
      return { ok: true, status: 200, async json() { return [{ id: 'BSIT', data: { code: 'BSIT', name: 'Information Technology' } }]; } };
    }
    if (parsedUrl.pathname === '/rest/v1/sections' && options.method === 'GET') {
      return { ok: true, status: 200, async json() { return [{ id: 'BSIT-1A', data: { id: 'BSIT-1A', course: 'BSIT', year: '1st Year', academicYear: '2026-2027', semester: '1st Semester', status: 'active' } }]; } };
    }
    if (parsedUrl.pathname === '/rest/v1/subjects' && options.method === 'GET') {
      return { ok: true, status: 200, async json() { return [
        { id: 'BSIT-IT202', data: { id: 'BSIT-IT202', course: 'BSIT', code: 'IT202', title: 'Matching subject', yearLevel: '1st Year', semester: '1st Semester', status: 'active' } },
        { id: 'BSIT-IT299', data: { id: 'BSIT-IT299', course: 'BSIT', code: 'IT299', title: 'Inactive subject', yearLevel: '1st Year', semester: '1st Semester', status: 'inactive' } },
        { id: 'BSIT-IT301', data: { id: 'BSIT-IT301', course: 'BSIT', code: 'IT301', title: 'Different semester', yearLevel: '1st Year', semester: '2nd Semester', status: 'active' } }
      ]; } };
    }
    if (parsedUrl.pathname === '/rest/v1/settings' && options.method === 'GET') {
      return { ok: true, status: 200, async json() { return [{ id: 1, data: { term: '1st Semester, A.Y. 2026-2027' } }]; } };
    }
    if (parsedUrl.pathname === '/auth/v1/admin/users/existing-student-uuid') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: existingProfile.id,
            email: existingProfile.email,
            app_metadata: {
              role: 'student',
              username: existingProfile.username,
              student_number: existingProfile.username
            }
          };
        }
      };
    }
    if (parsedUrl.pathname === '/rest/v1/students' && options.method === 'POST') {
      return {
        ok: true,
        status: 201,
        async text() { return JSON.stringify([{ id: '2024000002' }]); }
      };
    }
    throw new Error(`Unexpected request during account restore: ${parsedUrl}`);
  };

  const request = Readable.from([JSON.stringify({
    student: {
      id: '2024000002',
      name: 'Restored Student',
      email: 'student@example.com',
      course: 'BSIT',
      section: 'BSIT-1A'
    }
  })]);
  request.method = 'POST';
  request.headers = { authorization: 'Bearer administrator-token' };
  const response = responseRecorder();
  try {
    await handleAuthRequest(
      request,
      response,
      new URL('http://localhost/api/auth/enroll-student')
    );
    assert.equal(response.statusCode, 200);
    assert.equal(JSON.parse(response.payload).existingAccount, true);
    assert.equal(JSON.parse(response.payload).assignedSubjectCount, 1);
    assert.equal(
      calls.some(call => call.url.pathname === '/auth/v1/admin/users' && call.options.method === 'POST'),
      false,
      'restoring the row must not create another Auth user'
    );
    const studentWrite = calls.find(call => call.url.pathname === '/rest/v1/students' && call.options.method === 'POST');
    assert.equal(JSON.parse(studentWrite.options.body)[0].id, '2024000002');
    assert.deepEqual(
      JSON.parse(studentWrite.options.body)[0].data.subjectEnrollments.map(item => item.subjectId),
      ['BSIT-IT202']
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('student enrollment rejects a full section before creating an Auth account', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url));
    calls.push({ url: parsedUrl, options });
    if (parsedUrl.pathname === '/auth/v1/user') return { ok: true, status: 200, async json() { return { id: 'admin-uuid', email: 'admin@example.com', app_metadata: { role: 'administrator' }, user_metadata: {} }; } };
    if (parsedUrl.pathname === '/rest/v1/profiles') return { ok: true, status: 200, async json() { return []; } };
    if (parsedUrl.pathname === '/rest/v1/students' && options.method === 'GET') return { ok: true, status: 200, async json() { return [{ id: '2024000001', data: { id: '2024000001', course: 'BSIT', section: 'BSIT-1A', enrollmentStatus: 'Enrolled' } }]; } };
    if (parsedUrl.pathname === '/rest/v1/courses') return { ok: true, status: 200, async json() { return [{ id: 'BSIT', data: { code: 'BSIT', name: 'Information Technology', status: 'active' } }]; } };
    if (parsedUrl.pathname === '/rest/v1/sections') return { ok: true, status: 200, async json() { return [{ id: 'BSIT-1A', data: { id: 'BSIT-1A', course: 'BSIT', year: '1st Year', academicYear: '2026-2027', semester: '1st Semester', capacity: 1, status: 'active' } }]; } };
    if (parsedUrl.pathname === '/rest/v1/subjects') return { ok: true, status: 200, async json() { return []; } };
    throw new Error(`Unexpected capacity-check request: ${parsedUrl}`);
  };
  const request = Readable.from([JSON.stringify({ student: { id: '2024000002', name: 'New Student', email: 'new@student.example', course: 'BSIT', section: 'BSIT-1A' } })]);
  request.method = 'POST';
  request.headers = { authorization: 'Bearer administrator-token' };
  const response = responseRecorder();
  try {
    await handleAuthRequest(request, response, new URL('http://localhost/api/auth/enroll-student'));
    assert.equal(response.statusCode, 409);
    assert.match(JSON.parse(response.payload).error, /capacity/i);
    assert.equal(calls.some(call => call.url.pathname === '/auth/v1/admin/users' && call.options.method === 'POST'), false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('permanent student deletion removes academic rows, profile, and linked Auth user', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  const studentProfile = {
    id: 'student-uuid',
    email: 'student@example.com',
    username: '2024000002',
    role: 'student'
  };
  global.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url));
    calls.push({ url: parsedUrl, options });

    if (parsedUrl.pathname === '/auth/v1/user') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: 'admin-uuid',
            email: 'admin@example.com',
            app_metadata: { role: 'administrator' },
            user_metadata: {}
          };
        }
      };
    }
    if (parsedUrl.pathname === '/rest/v1/profiles' && !options.method) {
      return { ok: true, status: 200, async json() { return [studentProfile]; } };
    }
    if (parsedUrl.pathname === '/auth/v1/admin/users/student-uuid' && !options.method) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            user: {
              id: 'student-uuid',
              email: 'student@example.com',
              app_metadata: {
                role: 'student',
                username: '2024000002',
                student_number: '2024000002'
              }
            }
          };
        }
      };
    }
    if (options.method === 'DELETE' && parsedUrl.pathname.startsWith('/rest/v1/')) {
      return { ok: true, status: 204, async text() { return ''; } };
    }
    if (options.method === 'DELETE' && parsedUrl.pathname === '/auth/v1/admin/users/student-uuid') {
      return { ok: true, status: 204, async text() { return ''; } };
    }
    throw new Error(`Unexpected request during permanent deletion: ${parsedUrl}`);
  };

  const request = Readable.from([JSON.stringify({ studentId: '2024000002' })]);
  request.method = 'POST';
  request.headers = { authorization: 'Bearer administrator-token' };
  const response = responseRecorder();
  try {
    await handleAuthRequest(
      request,
      response,
      new URL('http://localhost/api/auth/delete-student')
    );
    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(response.payload), {
      success: true,
      studentId: '2024000002',
      authAccountDeleted: true,
      profileDeleted: true
    });
    const deletedTables = calls
      .filter(call => call.options.method === 'DELETE' && call.url.pathname.startsWith('/rest/v1/'))
      .map(call => call.url.pathname.split('/').at(-1));
    assert.deepEqual(deletedTables, ['grades', 'students', 'profiles']);
    assert.equal(
      calls.some(call => call.options.method === 'DELETE' && call.url.pathname === '/auth/v1/admin/users/student-uuid'),
      true
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('administrator password reset sends Supabase recovery email to the verified student address', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url));
    calls.push({ url: parsedUrl, options });
    if (parsedUrl.pathname === '/auth/v1/user') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: 'admin-uuid',
            email: 'admin@example.com',
            app_metadata: { role: 'administrator' },
            user_metadata: {}
          };
        }
      };
    }
    if (parsedUrl.pathname === '/rest/v1/profiles') {
      return {
        ok: true,
        status: 200,
        async json() {
          return [{
            id: 'student-uuid',
            email: 'student@example.com',
            username: '2024000002',
            role: 'student'
          }];
        }
      };
    }
    if (parsedUrl.pathname === '/auth/v1/admin/users/student-uuid') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: 'student-uuid',
            email: 'student@example.com',
            app_metadata: {
              role: 'student',
              username: '2024000002',
              student_number: '2024000002'
            }
          };
        }
      };
    }
    if (parsedUrl.pathname === '/auth/v1/recover') {
      assert.equal(parsedUrl.searchParams.get('redirect_to'), 'http://localhost:3000/');
      assert.deepEqual(JSON.parse(options.body), { email: 'student@example.com' });
      return { ok: true, status: 200 };
    }
    throw new Error(`Unexpected password-reset request: ${parsedUrl}`);
  };

  const request = Readable.from([JSON.stringify({ studentId: '2024000002' })]);
  request.method = 'POST';
  request.headers = { authorization: 'Bearer administrator-token' };
  const response = responseRecorder();
  try {
    await handleAuthRequest(
      request,
      response,
      new URL('http://localhost/api/auth/request-password-reset')
    );
    assert.equal(response.statusCode, 200);
    assert.match(JSON.parse(response.payload).message, /reset email sent/i);
    assert.equal(calls.filter(call => call.url.pathname === '/auth/v1/recover').length, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('recovery token is verified before the new password is sent to Supabase Auth', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(String(url));
    calls.push({ url: parsedUrl, options });
    if (parsedUrl.pathname === '/auth/v1/user' && options.method !== 'PUT') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: 'student-uuid',
            email: 'student@example.com',
            app_metadata: { role: 'student', username: '2024000002' },
            user_metadata: { student_number: '2024000002' }
          };
        }
      };
    }
    if (parsedUrl.pathname === '/auth/v1/user' && options.method === 'PUT') {
      assert.equal(options.headers.Authorization, 'Bearer recovery-access-token');
      assert.deepEqual(JSON.parse(options.body), { password: 'a-new-strong-password' });
      return { ok: true, status: 200 };
    }
    throw new Error(`Unexpected password update request: ${parsedUrl}`);
  };

  const request = Readable.from([JSON.stringify({ password: 'a-new-strong-password' })]);
  request.method = 'POST';
  request.headers = { authorization: 'Bearer recovery-access-token' };
  const response = responseRecorder();
  try {
    await handleAuthRequest(
      request,
      response,
      new URL('http://localhost/api/auth/update-password')
    );
    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(response.payload), { success: true });
    assert.equal(calls.length, 2);
  } finally {
    global.fetch = originalFetch;
  }
});
