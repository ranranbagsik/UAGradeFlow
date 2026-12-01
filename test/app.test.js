const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function storageMock() {
  const values = new Map();
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
    clear() { values.clear(); }
  };
}

function loadAppContext() {
  const localStorage = storageMock();
  const sessionStorage = storageMock();
  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    localStorage,
    sessionStorage,
    document: {
      addEventListener() {},
      documentElement: { classList: { add() {}, remove() {} } },
      getElementById() { return null; },
      querySelector() { return null },
      createElement() {
        return { setAttribute() {}, appendChild() {}, remove() {}, click() {}, style: {} };
      },
      body: { appendChild() {} },
      fonts: null
    },
    window: {
      activePortal: null,
      addEventListener() {},
      matchMedia() { return { matches: false }; },
      jspdf: null
    },
    fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    URL,
    URLSearchParams,
    Blob,
    Uint8Array,
    TextEncoder,
    encodeURIComponent
  });
  vm.runInContext(fs.readFileSync('app.js', 'utf8'), context, { filename: 'app.js' });
  vm.runInContext(`
    appState = generateCleanStateData();
    globalThis.testGetAppState = () => appState;
    globalThis.testSetAppState = value => { appState = value; };
  `, context);
  return context;
}

test('existing term multipliers and equivalent grade remain unchanged', () => {
  const context = loadAppContext();
  const student = { id: '2026000101', name: 'Test Student', course: 'BSIT', section: 'BSIT-1A' };
  context.testGetAppState().settings.weights = { quiz: 30, activity: 30, exam: 30, attendance: 10 };
  context.testGetAppState().classwork = {
    'BSIT-1A|BSIT-IT101|p': {
      quizzes: [{ id: 'q1', total: 20 }],
      activities: [{ id: 'a1', total: 30 }],
      exam: { id: 'e1', total: 50 },
      dates: [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }, { id: 'd4' }, { id: 'd5' }]
    }
  };
  context.testGetAppState().grades = {
    '2026000101': {
      'BSIT-IT101': {
        items: { q1: 18, a1: 27, e1: 45 },
        att: { d1: 'P', d2: 'P', d3: 'L', d4: 'P', d5: 'A' }
      }
    }
  };

  const result = context.computeTermBreakdown(student, 'BSIT-IT101', 'p');
  assert.equal(result.quiz.pct, 90);
  assert.equal(result.act.pct, 90);
  assert.equal(result.exam.pct, 90);
  assert.equal(result.attendance.pct, 80);
  assert.equal(result.cs, 88.57142857142857);
  assert.ok(Math.abs(result.term - 89.04761904761905) < 1e-10);
  assert.equal(context.pctToEquiv(result.term), 1.75);

  assert.equal(context.pctToEquiv(97), 1.00);
  assert.equal(context.pctToEquiv(75), 3.00);
  assert.equal(context.pctToEquiv(74), 5.00);
});

test('missing or zero components do not produce a false term grade', () => {
  const context = loadAppContext();
  const student = { id: '2026000102', name: 'Missing Student', course: 'BSIT', section: 'BSIT-1A' };
  context.testGetAppState().classwork = {
    'BSIT-1A|BSIT-IT101|m': {
      quizzes: [{ id: 'q1', total: 20 }],
      activities: [{ id: 'a1', total: 30 }],
      exam: { id: 'e1', total: 50 },
      dates: [{ id: 'd1' }]
    }
  };
  context.testGetAppState().grades = {
    '2026000102': {
      'BSIT-IT101': { items: {}, att: {} }
    }
  };

  const result = context.computeTermBreakdown(student, 'BSIT-IT101', 'm');
  assert.equal(result.term, null);
  assert.equal(result.cs, null);
});

test('sensitive student and teacher credentials are removed from app state', () => {
  const context = loadAppContext();
  const state = {
    students: [{
    id: '2026000103',
    password: 'plaintext',
    pass: 'also-plaintext',
    parent: { name: 'Guardian', pin: '123456' }
    }],
    teachers: [{ username: 'faculty', password: 'plaintext' }]
  };
  context.sanitizeSensitiveState(state);
  assert.equal('password' in state.students[0], false);
  assert.equal('pass' in state.students[0], false);
  assert.equal('pin' in state.students[0].parent, false);
  assert.equal('password' in state.teachers[0], false);
});

test('curriculum subjects are limited to assigned subjects and the section year and current semester', () => {
  const context = loadAppContext();
  const state = context.testGetAppState();
  state.settings.term = '1st Semester, A.Y. 2026-2027';
  state.sections = [{ id: 'BSIT-1A', course: 'BSIT', year: '1st Year' }];
  state.subjects = [
    { id: 's1', course: 'BSIT', code: 'IT101', title: 'Current', yearLevel: '1st Year', semester: '1st Semester', status: 'active' },
    { id: 's2', course: 'BSIT', code: 'IT201', title: 'Other year', yearLevel: '2nd Year', semester: '1st Semester', status: 'active' },
    { id: 's3', course: 'BSIT', code: 'IT102', title: 'Other semester', yearLevel: '1st Year', semester: '2nd Semester', status: 'active' },
    { id: 's4', course: 'BSIT', code: 'IT103', title: 'Inactive', yearLevel: '1st Year', semester: '1st Semester', status: 'inactive' }
  ];
  const enrolledStudent = {
    id: '2026000101', course: 'BSIT', section: 'BSIT-1A',
    subjectEnrollments: [{ subjectId: 's1', status: 'Enrolled' }, { subjectId: 's3', status: 'Dropped' }]
  };

  assert.deepEqual(Array.from(context.getSubjectsForSection('BSIT', 'BSIT-1A'), subject => subject.id), ['s1']);
  assert.deepEqual(Array.from(context.getStudentSubjects(enrolledStudent), subject => subject.id), ['s1']);
});

test('courses and sections dashboard exposes the management filters and preserves supplied IDs', () => {
  const context = loadAppContext();
  const state = context.testGetAppState();
  state.courses = [{ code: 'BSIT', name: 'Information Technology', status: 'active', department: 'Computing', duration: 4 }];
  state.sections = [{ id: 'BSIT-1A', name: 'BSIT 1A', course: 'BSIT', year: '1st Year', academicYear: '2026-2027', semester: '1st Semester', capacity: 30, status: 'active' }];
  state.teachers = [{ username: 'teacher.one', name: 'Teacher One' }];
  state.students = [{ id: '2026000101', name: 'Student One', course: 'BSIT', section: 'BSIT-1A' }];
  state.subjects = [{ id: 'BSIT-IT101', code: 'IT101', title: 'Computing', course: 'BSIT' }];
  vm.runInContext('authUser = { role: "administrator" };', context);
  const html = context.renderCoursesSectionsPage();
  assert.match(html, /Academic Courses/);
  assert.match(html, /Academic year/);
  assert.match(html, /Semester/);
  assert.match(html, /Adviser/);
  assert.match(html, /30/);
  assert.equal(context.makeSectionId('BSIT', 'BSIT 1A'), 'BSIT-1A');
});

test('deleting a student invokes the permanent account endpoint before local state', async () => {
  const context = loadAppContext();
  const studentId = '2024000002';
  context.testSetAppState({
    ...context.generateCleanStateData(),
    students: [{ id: studentId, name: 'Test Student' }],
    grades: { [studentId]: { 'BSIT-IT101': { p: 80 } } }
  });
  vm.runInContext(`authUser = { role: 'administrator' };`, context);
  context.sessionStorage.setItem('ua_gradeflow_v6_session', JSON.stringify({ accessToken: 'test-token' }));
  context.confirm = () => true;
  context.showToast = () => {};
  context.renderApp = () => {};
  context.saveState = () => { throw new Error('bulk sync must not run after explicit deletes'); };
  const calls = [];
  context.fetch = async (url, options) => {
    calls.push({ url, method: options.method, body: options.body });
    return { ok: true, status: 200, async json() { return { success: true }; } };
  };

  await context.deleteStudent(studentId);

  assert.deepEqual(calls, [
    {
      url: '/api/auth/delete-student',
      method: 'POST',
      body: JSON.stringify({ studentId })
    }
  ]);
  assert.equal(context.testGetAppState().students.length, 0);
  assert.equal(studentId in context.testGetAppState().grades, false);
});
