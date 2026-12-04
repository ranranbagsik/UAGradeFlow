<<<<<<< HEAD
const SUPABASE_API = '/api/tables';
const AUTH_SESSION_KEY = 'ua_gradeflow_v6_session';
const STUDENT_PRIVACY_CONSENT_PREFIX = 'ua_gradeflow_student_privacy_v1:';
let settingsRecordId = null;
let recoveryMode = false;
let recoveryAccessToken = '';
let recoveryLinkError = '';

// Supabase returns recovery credentials in the URL fragment. Capture them only
// in memory and immediately remove them from the visible address bar.
{
  const hash = window.location?.hash || '';
  if (hash.startsWith('#')) {
    const recoveryParams = new URLSearchParams(hash.slice(1));
    if (recoveryParams.get('type') === 'recovery' || recoveryParams.has('error_code')) {
      recoveryMode = true;
      recoveryAccessToken = recoveryParams.get('access_token') || '';
      recoveryLinkError = recoveryParams.get('error_description') || '';
      try {
        window.history?.replaceState(null, '', `${window.location.pathname || '/'}${window.location.search || ''}`);
      } catch {}
    }
  }
}

/* ==========================================================================
   1. DATA MODELS & LOCAL STORAGE MANAGEMENT
   ========================================================================== */
const STORAGE_KEY = 'ua_gradeflow_v6_store';
const AUTH_KEY = 'ua_gradeflow_v6_auth';
const COURSES = [
  { code: 'BSIT', name: 'BS Information Technology' },
  { code: 'BSCS', name: 'BS Computer Science' },
  { code: 'BSN', name: 'BS in Nursing' }
];

const SECTIONS = [
  { id: 'BSIT-1A', course: 'BSIT', year: '1st Year' },
  { id: 'BSIT-1B', course: 'BSIT', year: '1st Year' },
  { id: 'BSCS-1A', course: 'BSCS', year: '1st Year' },
  { id: 'BSN-3A', course: 'BSN', year: '3rd Year' }
];

const DEFAULT_MINORS = [
  ['GE101', 'Understanding the Self', 3],
  ['GE102', 'Purposive Communication', 3],
  ['GE103', 'Ethics', 3],
  ['PE101', 'Physical Education 1', 2],
  ['NSTP1', 'National Service Training Program 1', 3]
];

// ==========================================
// SUPABASE SYNC HELPERS
// ==========================================

// Save a specific table's item or entire state
async function syncTableToSupabase(tableName, recordId, dataObject) {
    const session = getAuthSession();
    if (!session?.accessToken) throw new Error('Please sign in before saving database changes.');
    const response = await fetch(`${SUPABASE_API}/${encodeURIComponent(tableName)}/${encodeURIComponent(recordId)}`, {
        method: 'PUT',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.accessToken}`
        },
        body: JSON.stringify(dataObject)
    });
    if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        const error = new Error(result.error || `Unable to sync ${tableName} (${response.status}).`);
        error.statusCode = response.status;
        throw error;
    }
    if (response.status === 204) return null;
    return await response.json().catch(() => null);
}

//
async function saveStudentToSupabase(studentData, provisionAccount = false) {
  const studentId = String(studentData.id || studentData.studentNumber);
  if (provisionAccount) {
    const session = getAuthSession();
    if (!session?.accessToken) throw new Error('Please sign in before enrolling a student.');
    const response = await fetch('/api/auth/enroll-student', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.accessToken}`
      },
      body: JSON.stringify({ student: studentData })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Student account could not be enrolled.');
    return result;
  }
  await syncTableToSupabase('students', studentId, studentData);
}
// ==========================================
// APPSTATE SUPABASE INTEGRATION
// ==========================================

async function initializeAppFromSupabase() {
    try {
        const session = getAuthSession();
        if (!session?.accessToken) {
            return false;
        }
        const authCheck = await fetch('/api/auth/me', {
            headers: { Authorization: `Bearer ${session.accessToken}` }
        });
        if (!authCheck.ok) {
            setAuth(null);
            showToast('Your session has expired. Please sign in again.', 'error');
            return false;
        }
        const verifiedSession = await authCheck.json();
        if (!verifiedSession?.user) {
            setAuth(null);
            showToast('Your session could not be verified. Please sign in again.', 'error');
            return false;
        }
        // Treat the server-verified profile as authoritative; sessionStorage is
        // only a cache and can be edited by the browser user.
        authUser = verifiedSession.user;
        sessionStorage.setItem(AUTH_KEY, JSON.stringify(authUser));
        if (authUser.role === 'student' && !hasStudentPrivacyConsent(authUser)) {
            renderApp();
            return true;
        }
        const studentId = authUser?.studentId || '';
        const tables = authUser?.role === 'student'
            ? [
                ['subjects'], ['courses'], ['sections'],
                ['students', studentId], ['grades', studentId]
              ]
            : [
                ['settings'], ['subjects'], ['courses'], ['sections'], ['classwork'],
                ['teachers'], ['students'], ['grades'], ['log']
              ];
        const loaded = await Promise.all(tables.map(async ([tableName, recordId]) => {
            try {
                return [tableName, await loadTableFromSupabase(tableName, recordId)];
            } catch (err) {
                // Students may not have a grades row until their first grade is
                // entered. Treat that as an empty gradebook, not a missing
                // student account or an expired session.
                if (authUser?.role === 'student' && tableName === 'grades' && err.statusCode === 404) {
                    return [tableName, []];
                }
                err.tableName = tableName;
                throw err;
            }
        }));

        for (const [tableName, rows] of loaded) {
            if (!rows) continue;
            const values = rows.map(row => row.data ?? row);
            if (tableName === 'settings') {
                settingsRecordId = rows[0]?.id ?? null;
                appState.settings = values[0] || appState.settings;
            } else if (['subjects', 'courses', 'sections', 'teachers', 'students', 'log'].includes(tableName)) {
                appState[tableName] = values;
            } else {
                appState[tableName] = Object.fromEntries(rows.map(row => [row.id, row.data ?? row]));
            }
        }

        saveState(false);
        renderApp();
        return true;
    } catch (err) {
        console.error("Error loading app state from Supabase:", err);
        if (err.statusCode === 401) setAuth(null);
        if (authUser?.role === 'student' && err.tableName === 'students' && err.statusCode === 404) {
            setAuth(null);
            showToast(
                'Your sign-in is valid, but your student record was not found. Ask an administrator to restore your student record using the same student ID and email.',
                'error'
            );
            return false;
        }
        showToast(err.message || 'Unable to load the shared database.', 'error');
        return false;
    }
}

async function loadTableFromSupabase(tableName, recordId) {
    const allowed = new Set(['settings', 'subjects', 'courses', 'sections', 'classwork', 'teachers', 'students', 'grades', 'log']);
    if (!allowed.has(tableName)) throw new Error('Unknown data table.');
    const session = getAuthSession();
    if (!session?.accessToken) throw new Error('Please sign in to load shared data.');
    const url = recordId
        ? `${SUPABASE_API}/${encodeURIComponent(tableName)}/${encodeURIComponent(recordId)}`
        : `${SUPABASE_API}/${encodeURIComponent(tableName)}`;
    const response = await fetch(url, {
        headers: { Authorization: `Bearer ${session.accessToken}` }
    });
    if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        const error = new Error(result.error || `Unable to load ${tableName} (${response.status}).`);
        error.statusCode = response.status;
        throw error;
    }
    const rows = await response.json();
    if (recordId) return rows && typeof rows === 'object' ? [rows] : [];
    return Array.isArray(rows) ? rows : [];
}

const CURRICULUM_YEAR_LEVELS = ['1st Year', '2nd Year', '3rd Year', '4th Year'];
const CURRICULUM_SEMESTERS = ['1st Semester', '2nd Semester', 'Summer'];

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

function getYearLevelOptions() {
  return [...new Set([
    ...CURRICULUM_YEAR_LEVELS,
    ...(appState.sections || []).map(section => String(section.year || '').trim()).filter(Boolean)
  ])];
}

function normalizeSemesterLabel(value) {
  const text = String(value || '').toLowerCase();
  if (text.includes('summer')) return 'Summer';
  if (text.includes('2nd') || text.includes('second')) return '2nd Semester';
  if (text.includes('1st') || text.includes('first')) return '1st Semester';
  return '';
}

function getCurrentCurriculumSemester() {
  return normalizeSemesterLabel(appState.settings?.term);
}

function getStudentSubjects(student) {
  const courseSubjects = (appState.subjects || []).filter(subject => subject.course === student.course);
  if (authUser?.role === 'teacher') {
    const faculty = (appState.teachers || []).find(item => (item.username || item.id) === authUser.username);
    const assigned = new Set((faculty?.assignments || [])
      .filter(item => String(item.status || 'active').toLowerCase() === 'active' && String(item.sectionId) === String(student.section))
      .map(item => String(item.subjectId)));
    return courseSubjects.filter(subject => assigned.has(String(subject.id)));
  }
  const gradeRecords = appState.grades?.[student.id] || {};
  const historicIds = new Set(Object.entries(gradeRecords)
    .filter(([, record]) => record && Object.keys(record).length > 0)
    .map(([subjectId]) => String(subjectId)));
  if (!Array.isArray(student.subjectEnrollments)) {
    // Preserve the legacy behavior for old subjects, but do not make newly
    // organized curriculum subjects appear for students enrolled earlier.
    return courseSubjects.filter(subject =>
      (!subject.yearLevel || !subject.semester) || historicIds.has(String(subject.id))
    );
  }

  const enrolledIds = new Set(student.subjectEnrollments
    .filter(enrollment => ['enrolled', 'completed'].includes(String(enrollment.status || 'enrolled').toLowerCase()))
    .map(enrollment => String(enrollment.subjectId)));
  return courseSubjects.filter(subject => enrolledIds.has(String(subject.id)) || historicIds.has(String(subject.id)));
}

function getSubjectsForSection(courseCode, sectionId) {
  const section = appState.sections.find(item => item.id === sectionId);
  const sectionStudents = appState.students.filter(student => student.section === sectionId);
  const currentSemester = getCurrentCurriculumSemester();
  const subjects = appState.subjects.filter(subject => {
    if (subject.course !== courseCode) return false;
    const hasExistingGrade = sectionStudents.some(student => {
      const record = appState.grades?.[student.id]?.[subject.id];
      return record && Object.keys(record).length > 0;
    });
    const explicitlyAssigned = sectionStudents.some(student =>
      (student.subjectEnrollments || []).some(item => item.subjectId === subject.id && item.status !== 'Dropped')
    );
    const isLegacy = !subject.yearLevel || !subject.semester;
    const matchesOffering = section && subject.yearLevel === section.year && subject.semester === currentSemester && subject.status !== 'inactive';
    return isLegacy || matchesOffering || explicitlyAssigned || hasExistingGrade;
  });
  if (authUser?.role === 'teacher') {
    const faculty = (appState.teachers || []).find(item => (item.username || item.id) === authUser.username);
    const assignedIds = new Set((faculty?.assignments || [])
      .filter(item => String(item.status || 'active').toLowerCase() === 'active' && String(item.sectionId) === String(sectionId))
      .map(item => String(item.subjectId)));
    return subjects.filter(subject => assignedIds.has(String(subject.id)));
  }
  return subjects;
}

function hasPrerequisiteCycle(subjectId, prerequisiteIds) {
  const graph = new Map(appState.subjects.map(subject => [
    subject.id,
    subject.id === subjectId ? prerequisiteIds : (subject.prerequisites || [])
  ]));
  if (!graph.has(subjectId)) graph.set(subjectId, prerequisiteIds);
  const visiting = new Set();
  const visited = new Set();
  function visit(id) {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const next of graph.get(id) || []) if (visit(next)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  }
  return [...graph.keys()].some(visit);
}

function generateSubjectsSeed() {
  const subjects = [];
  const majors = {
    BSIT: [
      ['IT101', 'Introduction to Computing', 3],
      ['IT102', 'Computer Programming 1', 3],
      ['IT103', 'Data Structures and Algorithms', 3],
      ['IT104', 'Web System Development', 3]
    ],
    BSCS: [
      ['CS101', 'Introduction to Computing', 3],
      ['CS102', 'Computer Programming 1', 3],
      ['CS103', 'Data Structures and Algorithms', 3],
      ['CS104', 'Discrete Structures', 3],
      ['CS105', 'Web System Development', 3]
    ],
    BSN: [
      ['NUR101', 'Anatomy and Physiology', 5],
      ['NUR102', 'Fundamentals of Nursing', 4],
      ['NUR103', 'Health Assessment', 3]
    ]
  };

  COURSES.forEach(c => {
    const courseMajors = majors[c.code] || [['GEN101', 'Core Subject 1', 3]];
    courseMajors.forEach(m => {
      subjects.push({ id: `${c.code}-${m[0]}`, course: c.code, code: m[0], title: m[1], type: 'major', units: m[2] });
    });
    DEFAULT_MINORS.forEach(m => {
      subjects.push({ id: `${c.code}-${m[0]}`, course: c.code, code: m[0], title: m[1], type: 'minor', units: m[2] });
    });
  });
  return subjects;
}

function generateCleanStateData() {
  return {
    settings: {
      school: 'University of the Assumption',
      registrar: 'Prof. Mark Anthony Madalipay',
      term: '1st Semester, A.Y. 2026-2027',
      releasedTerm: 'p',
      weights: { quiz: 30, activity: 30, exam: 30, attendance: 10 }
    },
    subjects: generateSubjectsSeed(),
    courses: [...COURSES],
    sections: [...SECTIONS],
    classwork: {},
    teachers: [],
    students: [],
    grades: {},
    log: []
  };
}

let appState = loadState();
let authUser = loadAuth();

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.students && parsed.subjects && parsed.grades) {
        sanitizeSensitiveState(parsed);
        if (!parsed.courses) parsed.courses = [...COURSES];
        if (!parsed.sections) parsed.sections = [...SECTIONS];
        if (!parsed.settings) parsed.settings = generateCleanStateData().settings;
        if (!parsed.settings.releasedTerm) parsed.settings.releasedTerm = 'p';
        if (!parsed.settings.weights || parsed.settings.weights.exam === undefined) {
          parsed.settings.weights = { quiz: 30, activity: 30, exam: 30, attendance: 10 };
        }
        if (!parsed.classwork) parsed.classwork = {};
        if (!parsed.teachers || !parsed.teachers.length) parsed.teachers = [];
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(parsed)); } catch (e) {}
        return parsed;
      }
    }
  } catch (e) {
    console.warn('Storage read error, starting clean database.');
  }
  return generateCleanStateData();
}

function sanitizeSensitiveState(state) {
  if (Array.isArray(state?.students)) {
    state.students.forEach(student => {
      delete student.password;
      delete student.pass;
      if (student.parent && typeof student.parent === 'object') delete student.parent.pin;
    });
  }
  if (Array.isArray(state?.teachers)) {
    state.teachers.forEach(teacher => {
      delete teacher.password;
      delete teacher.pass;
    });
  }
}

function saveState(syncRemote = true) {
  sanitizeSensitiveState(appState);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(appState));
  } catch (e) {
    console.error('Storage write error:', e);
  }
  if (syncRemote) scheduleSupabaseSync();
}

let supabaseSyncTimer = null;
function scheduleSupabaseSync() {
  if (!getAuthSession()?.accessToken) return;
  if (supabaseSyncTimer) clearTimeout(supabaseSyncTimer);
  supabaseSyncTimer = setTimeout(syncAppStateToSupabase, 250);
}

async function syncAppStateToSupabase() {
  const session = getAuthSession();
  if (!session?.accessToken || !authUser || authUser.role === 'student') return;
  const tables = {
    // The live settings.id is an integer identity column. Use a sentinel only
    // until the server returns the generated/existing integer row ID.
    settings: [{ id: settingsRecordId ?? 'default', data: appState.settings }],
    subjects: (appState.subjects || []).map(row => ({ id: row.id, data: row })),
    courses: (appState.courses || []).map(row => ({ id: row.code || row.id, data: row })),
    sections: (appState.sections || []).map(row => ({ id: row.id, data: row })),
    classwork: Object.entries(appState.classwork || {}).map(([id, data]) => ({ id, data })),
    teachers: (appState.teachers || []).map(row => ({ id: row.username || row.id, data: row })),
    students: (appState.students || []).map(row => ({ id: row.id, data: row })),
    grades: Object.entries(appState.grades || {}).map(([id, data]) => ({ id, data })),
    log: (appState.log || []).map((row, index) => ({ id: row.id || String(index), data: row }))
  };
  if (authUser.role === 'teacher') {
    // Keep the client sync set aligned with the server's administrator-only
    // configuration and audit-log permissions.
    for (const tableName of ['settings', 'subjects', 'courses', 'sections', 'teachers', 'students', 'log']) {
      delete tables[tableName];
    }
  }
  try {
    for (const [tableName, rows] of Object.entries(tables)) {
      for (const row of rows) {
        const saved = await syncTableToSupabase(tableName, String(row.id), row.data);
        if (tableName === 'settings' && saved?.id !== undefined) {
          settingsRecordId = saved.id;
        }
      }
    }
  } catch (error) {
    showToast(error.message || 'Changes could not be saved to the database.', 'error');
  }
}

function loadAuth() {
  try {
    const raw = sessionStorage.getItem(AUTH_KEY);
    if (raw) return JSON.parse(raw);
  } catch(e) {}
  return null;
}

function getAuthSession() {
  try {
    const raw = sessionStorage.getItem(AUTH_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    return null;
  }
}

function studentPrivacyConsentKey(user = authUser) {
  const studentId = user?.studentId || user?.username || '';
  return `${STUDENT_PRIVACY_CONSENT_PREFIX}${encodeURIComponent(studentId)}`;
}

function hasStudentPrivacyConsent(user = authUser) {
  try {
    return Boolean(user?.studentId || user?.username) &&
      sessionStorage.getItem(studentPrivacyConsentKey(user)) === 'accepted';
  } catch {
    return false;
  }
}

function setAuth(user, session) {
  authUser = user;
  if (user) {
    sessionStorage.setItem(AUTH_KEY, JSON.stringify(user));
    if (user.studentId) {
      sessionStorage.setItem('studentId', user.studentId);
    }
    if (session?.accessToken) {
      sessionStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(session));
    }
  } else {
    sessionStorage.removeItem(AUTH_KEY);
    sessionStorage.removeItem(AUTH_SESSION_KEY);
    sessionStorage.removeItem('studentId');
    for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
      const key = sessionStorage.key(index);
      if (key?.startsWith(STUDENT_PRIVACY_CONSENT_PREFIX)) sessionStorage.removeItem(key);
    }
  }
  renderApp();
}
function resetStateToDefault() {
  const keepTeachers = appState.teachers;
  appState = generateCleanStateData();
  appState.teachers = keepTeachers;
  saveState();
  renderApp();
  showToast('Database reset to empty state.', 'info');
}

/* ==========================================================================
   2b. ITEMIZED CLASS RECORD
   Per section + subject + term the teacher records:
     - Quizzes     (name + total points)
     - Activities  (name + total points)
     - Exam        (total points)
     - Attendance  (class dates)
   Each student then gets a score per item and a status per date.
     Quizzes %    = total score / total points of recorded quizzes
     Activities % = total score / total points of recorded activities
     Exam %       = exam score / exam points
     Attendance % = (Present + Late) / (Present + Late + Absent)   [Excused is not counted]
     Term grade   = weighted sum using the weights in Portal Settings
   Storage:
     appState.classwork["SECTION|SUBJECT-ID|term"] = { quizzes, activities, exam, dates }
     appState.grades[studentId][subjectId] = { p, m, pf, items: {itemId: score}, att: {dateId: 'P'|'L'|'A'|'E'}, auto: {term:true} }
   ========================================================================== */
const TERMS = [
  { key: 'p', label: 'Prelim' },
  { key: 'm', label: 'Midterm' },
  { key: 'pf', label: 'Pre-Final' }
];
// Prelim & Midterm: Class Standing x2, Exam x1.  Pre-Final: Class Standing x1, Exam x2.
const TERM_MULT = { p: { cs: 2, ex: 1 }, m: { cs: 2, ex: 1 }, pf: { cs: 1, ex: 2 } };

/* ---------- Student grade release (controlled by teacher in Portal Settings) ---------- */
function releasedTerm() {
  return (appState.settings && appState.settings.releasedTerm) || 'p';
}
function finalsReleased() { return releasedTerm() === 'pf'; }
// Prelim -> only Prelim, Midterm -> only Midterm, Pre-Final -> all three
function visibleTerms() {
  const r = releasedTerm();
  return r === 'pf' ? ['p', 'm', 'pf'] : [r];
}

const ATT_STATUS = {
  P: { label: 'Present', tone: 'pass' },
  L: { label: 'Late', tone: 'warn' },
  A: { label: 'Absent', tone: 'fail' },
  E: { label: 'Excused', tone: 'muted' }
};

function isTeacherSession() {
  return !!(authUser && ['teacher', 'administrator'].includes(authUser.role));
}

function getWeights() {
  const w = (appState.settings && appState.settings.weights) || {};
  const n = (v, d) => (v === undefined || v === null || isNaN(parseFloat(v))) ? d : parseFloat(v);
  return { quiz: n(w.quiz, 30), activity: n(w.activity, 30), exam: n(w.exam, 30), attendance: n(w.attendance, 10) };
}

function hasVal(v) {
  return v !== undefined && v !== null && v !== '';
}

function pctOf(score, total) {
  const x = parseFloat(score), y = parseFloat(total);
  if (isNaN(x) || isNaN(y) || y <= 0) return null;
  return Math.max(0, Math.min(100, (x / y) * 100));
}

function newItemId(prefix) {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function fmtDate(d) {
  try {
    return new Date(d + 'T00:00:00').toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' });
  } catch (e) { return d; }
}

function getClassWork(section, subjectId, termKey, create) {
  if (!appState.classwork) appState.classwork = {};
  const k = `${section}|${subjectId}|${termKey}`;
  if (!appState.classwork[k]) {
    const empty = { quizzes: [], activities: [], exam: null, dates: [] };
    if (!create) return empty;
    appState.classwork[k] = empty;
  }
  return appState.classwork[k];
}

function computeTermBreakdown(student, subjectId, termKey) {
  const cw = getClassWork(student.section, subjectId, termKey, false);
  const rec = (appState.grades[student.id] || {})[subjectId] || {};
  const items = rec.items || {};
  const att = rec.att || {};

  const sumList = list => {
    let sc = 0, tt = 0, n = 0;
    list.forEach(it => {
      if (hasVal(items[it.id])) { sc += parseFloat(items[it.id]); tt += it.total; n++; }
    });
    return tt > 0 ? { pct: Math.max(0, Math.min(100, (sc / tt) * 100)), score: sc, total: tt, n } : null;
  };
  const quiz = sumList(cw.quizzes);
  const act = sumList(cw.activities);

  let exam = null;
  if (cw.exam && cw.exam.total > 0 && hasVal(items[cw.exam.id])) {
    exam = { pct: pctOf(items[cw.exam.id], cw.exam.total), score: parseFloat(items[cw.exam.id]), total: cw.exam.total };
  }

  let present = 0, late = 0, absent = 0, excused = 0;
  cw.dates.forEach(d => {
    const st = att[d.id];
    if (st === 'P') present++;
    else if (st === 'L') late++;
    else if (st === 'A') absent++;
    else if (st === 'E') excused++;
  });
  const counted = present + late + absent;
  const attPct = counted > 0 ? ((present + late) / counted) * 100 : null;

  // The term grade needs all four parts to have at least one recorded value
  let term = null, cs = null;
  if (quiz && act && exam && attPct !== null) {
    const w = getWeights(), m = TERM_MULT[termKey] || TERM_MULT.p;
    const cwTot = (w.quiz + w.activity + w.attendance) || 1;
    cs = (quiz.pct * w.quiz + act.pct * w.activity + attPct * w.attendance) / cwTot;   // Class Standing %
    term = (cs * m.cs + exam.pct * m.ex) / (m.cs + m.ex);
  }

  return { cw, quiz, act, exam, attendance: { pct: attPct, present, late, absent, excused, counted }, term, cs };
}

function syncTermGrade(student, subjectId, termKey) {
  const bd = computeTermBreakdown(student, subjectId, termKey);
  if (!appState.grades[student.id]) appState.grades[student.id] = {};
  let rec = appState.grades[student.id][subjectId];
  if (bd.term !== null) {
    if (!rec) rec = appState.grades[student.id][subjectId] = { p: null, m: null, pf: null };
    if (!rec.auto) rec.auto = {};
    rec[termKey] = bd.term;
    rec.auto[termKey] = true;
  } else if (rec && rec.auto && rec.auto[termKey]) {
    rec[termKey] = null;
    delete rec.auto[termKey];
  }
}

function syncClass(section, subjectId, termKey) {
  appState.students.filter(st => st.section === section).forEach(st => syncTermGrade(st, subjectId, termKey));
}

function recomputeAllTermGrades() {
  appState.students.forEach(st => {
    getStudentSubjects(st).forEach(sub => {
      TERMS.forEach(t => syncTermGrade(st, sub.id, t.key));
    });
  });
}

/* ==========================================================================
   2. ACADEMIC EVALUATION (PRELIM, MIDTERM, PRE-FINAL)
   ========================================================================== */
function pctToEquiv(pct) {
  if (pct === null || pct === undefined) return null;
  const r = Math.round(pct);
  if (r >= 97) return 1.00;
  if (r >= 94) return 1.25;
  if (r >= 91) return 1.50;
  if (r >= 88) return 1.75;
  if (r >= 85) return 2.00;
  if (r >= 82) return 2.25;
  if (r >= 79) return 2.50;
  if (r >= 76) return 2.75;
  if (r >= 75) return 3.00;
  return 5.00;
}

function calculateSubjectGrade(gradeRecord) {
  if (!gradeRecord) return { status: 'none', pct: null, eq: null };
  const { p, m, pf } = gradeRecord;
  const hasP = p !== null && p !== undefined && p !== '';
  const hasM = m !== null && m !== undefined && m !== '';
  const hasPF = pf !== null && pf !== undefined && pf !== '';

  if (!hasP && !hasM && !hasPF) return { status: 'none', pct: null, eq: null };
  if (!hasP || !hasM || !hasPF) return { status: 'inc', pct: null, eq: null };

  const pct = (parseFloat(p) + parseFloat(m) + parseFloat(pf)) / 3;
  const eq = pctToEquiv(pct);
  return { status: eq <= 3.00 ? 'passed' : 'failed', pct, eq };
}

function getStudentSummary(student) {
  const studentSubjects = getStudentSubjects(student);
  const rows = studentSubjects.map(sub => {
    const g = (appState.grades[student.id] || {})[sub.id] || null;
    return { sub, g, calc: calculateSubjectGrade(g) };
  });

  const completed = rows.filter(r => r.calc.status === 'passed' || r.calc.status === 'failed');
  const unitsEvaluated = completed.reduce((acc, r) => acc + r.sub.units, 0);
  const totalUnits = rows.reduce((acc, r) => acc + r.sub.units, 0);
  
  const gwa = unitsEvaluated > 0 
    ? completed.reduce((acc, r) => acc + (r.calc.eq * r.sub.units), 0) / unitsEvaluated
    : null;

  const failedCount = rows.filter(r => r.calc.status === 'failed').length;
  const incCount = rows.filter(r => r.calc.status === 'inc' || r.calc.status === 'none').length;
  const passedCount = rows.filter(r => r.calc.status === 'passed').length;

  const worstGrade = completed.length ? Math.max(...completed.map(r => r.calc.eq)) : null;
  const isDeansLister = gwa !== null && gwa <= 1.75 && failedCount === 0 && incCount === 0 && worstGrade <= 2.50;

  let standing = { label: 'Good Standing', color: 'emerald' };
  if (isDeansLister) standing = { label: "Dean's Lister", color: 'amber' };
  else if (failedCount > 0) standing = { label: 'Deficient / Has Failed Subj', color: 'rose' };
  else if (incCount > 0) standing = { label: 'Incomplete Grades', color: 'amber' };
  else if (gwa === null) standing = { label: 'Unevaluated', color: 'slate' };

  return {
    rows,
    completed,
    gwa,
    unitsEvaluated,
    totalUnits,
    failedCount,
    incCount,
    passedCount,
    isDeansLister,
    standing
  };
}

/* ==========================================================================
   3. CSV FILE IMPORT & EXPORT ENGINE
   ========================================================================== */
const BTN_GRAY = 'px-3 py-2 rounded-xl bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold transition-all';
const BTN_BLUE = 'px-3 py-2 rounded-xl bg-brand-500/10 text-brand-600 dark:text-brand-400 hover:bg-brand-500 hover:text-white text-xs font-bold transition-all';
const BTN_GOLD = 'px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold cursor-pointer shadow-md transition-all';
const TERM_NAME = { p: 'Prelim', m: 'Midterm', pf: 'PreFinal' };
const TERM_FILE = { p: 'Prelim', m: 'Midterm', pf: 'Final' };
const rndCode = () => String(100000 + Math.floor(Math.random() * 900000));
const sectionCourse = id => (appState.sections.find(s => s.id === id) || {}).course || String(id).split('-')[0];

function saveCSV(name, rows) {
  const text = rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\uFEFF' + text], { type: 'text/csv;charset=utf-8;' }));
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
}

// Proper CSV parser (quoted fields, commas and line breaks inside quotes)
function parseCSV(t) {
  t = t.replace(/^\uFEFF/, '');
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(cur); cur = ''; rows.push(row); row = []; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim() !== ''));
}

function readCSVFile(event, cb) {
  const f = event.target.files[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = e => { event.target.value = ''; const rows = parseCSV(String(e.target.result)); rows.length < 2 ? showToast('CSV needs a header row and at least one data row.', 'error') : cb(rows); };
  r.readAsText(f);
}

/* ---------- STUDENTS CSV (roster only: no grades) ---------- */
const ROSTER_HEAD = ['School ID', 'Student Name', 'Course', 'Section', 'Student Email', 'Guardian Name', 'Guardian Email'];

function downloadRosterTemplate(sectionId) {
  const c = sectionCourse(sectionId);
  saveCSV(`${sectionId}_Students_Template.csv`, [ROSTER_HEAD,
    ['2026000101', 'Maria Clarissa Santos', c, sectionId, 'maria.santos@student.ua.edu.ph', 'Juan Santos', 'parent.santos@example.com'],
    ['2026000102', 'Juan Miguel Dela Cruz', c, sectionId, 'juan.delacruz@student.ua.edu.ph', 'Maria Dela Cruz', 'parent.delacruz@example.com']]);
  showToast('Students template downloaded.', 'success');
}

function exportRosterCSV(sectionId) {
  const list = appState.students.filter(s => s.section === sectionId);
  if (!list.length) return showToast(`No students enrolled in ${sectionId} to export.`, 'error');
  saveCSV(`${sectionId}_Students.csv`, [ROSTER_HEAD, ...list.map(s => { const p = s.parent || {}; return [s.id, s.name, s.course, s.section, s.email, p.name, p.email]; })]);
  showToast(`Exported ${sectionId}_Students.csv`, 'success');
}

function importRosterCSV(event, sectionId) {
  readCSVFile(event, async rows => {
    const H = rows[0].map(h => h.trim().toLowerCase());
    let added = 0, updated = 0;
    const temporaryCredentials = [];
    for (const c of rows.slice(1)) {
      const get = n => { const i = H.indexOf(n); return i < 0 ? '' : (c[i] || '').trim(); };
      const id = get('school id'), name = get('student name');
      if (!/^\d{10}$/.test(id) || !name) continue;
      const email = get('student email');
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
      const sec = get('section') || sectionId, course = get('course') || sectionCourse(sec);
      let st = appState.students.find(s => s.id === id);
      if (!st) {
        st = { id, name, course, section: sec, email,
          parent: { name: get('guardian name') || 'Guardian', email: get('guardian email') } };
        try {
          const result = await saveStudentToSupabase(st, true);
          Object.assign(st, result?.student || {});
          appState.students.push(st);
          if (!appState.grades[id]) appState.grades[id] = {};
          added++;
          if (result?.temporaryPassword) temporaryCredentials.push(`${id}: ${result.temporaryPassword}`);
        } catch (error) {
          showToast(error.message || `Could not enroll student ${id}.`, 'error');
        }
      } else {
        const o = st.parent || {};
        const priorCourse = st.course, priorSection = st.section;
        const targetSection = appState.sections.find(section => section.id === sec);
        const targetCourse = appState.courses.find(item => item.code === course);
        if (!targetSection || targetSection.course !== course || targetSection.status === 'inactive' || targetCourse?.status === 'inactive' || !targetSection.year || !targetSection.academicYear || !targetSection.semester) {
          showToast(`Could not update student ${id}: choose an active section belonging to the selected course.`, 'error');
          continue;
        }
        const oldSection = appState.sections.find(section => section.id === priorSection);
        if (oldSection && (oldSection.course !== targetSection.course || oldSection.year !== targetSection.year || oldSection.academicYear !== targetSection.academicYear || oldSection.semester !== targetSection.semester)) {
          showToast(`Could not update student ${id}: section transfers must stay within the same course, year, academic year, and semester to preserve grade history.`, 'error');
          continue;
        }
        const transferHistory = Array.isArray(st.enrollmentHistory) ? [...st.enrollmentHistory] : [];
        if (priorSection !== sec || priorCourse !== course) {
          const currentCount = appState.students.filter(item => item.section === sec && item.id !== id).length;
          if (Number(targetSection.capacity) > 0 && currentCount >= Number(targetSection.capacity)) {
            showToast(`Could not update student ${id}: ${targetSection.name || sec} has reached capacity.`, 'error');
            continue;
          }
          transferHistory.push({ course: priorCourse, section: priorSection, yearLevel: st.yearLevel || '', academicYear: st.academicYear || '', semester: st.semester || '', status: 'Transferred', transferredAt: new Date().toISOString() });
        }
        const updatedStudent = { ...st, name, course, section: sec, email: email || st.email,
          parent: { name: get('guardian name') || o.name || 'Guardian', email: get('guardian email') || o.email || '' },
          enrollmentHistory: transferHistory,
          ...(targetSection.year ? { yearLevel: targetSection.year } : {}),
          ...(targetSection.academicYear ? { academicYear: targetSection.academicYear } : {}),
          ...(targetSection.semester ? { semester: targetSection.semester } : {}) };
        try {
          await saveStudentToSupabase(updatedStudent);
          Object.assign(st, updatedStudent);
          updated++;
        } catch (error) {
          showToast(error.message || `Could not update student ${id}.`, 'error');
        }
      }
      if (!appState.grades[id]) appState.grades[id] = {};
    }
    saveState(false); renderApp();
    if (temporaryCredentials.length) {
      window.prompt('Copy these one-time student passwords through an approved secure channel:', temporaryCredentials.join('\n'));
    }
    showToast(`Students imported: ${added} new, ${updated} updated.`, 'success');
  });
}

/* ---------- GRADES CSV (Prelim / Midterm / Final = all terms) ---------- */
function gradeColumns(course, term) {
  const keys = term === 'pf' ? ['p', 'm', 'pf'] : [term], cols = [];
  appState.subjects.filter(s => s.course === course).forEach(sub => {
    keys.forEach(k => cols.push({ sub, k, h: `${sub.code}_${TERM_NAME[k]}` }));
    if (term === 'pf') { cols.push({ sub, calc: 'pct', h: `${sub.code}_Average` }); cols.push({ sub, calc: 'eq', h: `${sub.code}_Grade` }); }
  });
  return cols;
}

function buildGradesRows(sectionId, term, blank) {
  const cols = gradeColumns(sectionCourse(sectionId), term);
  const studs = appState.students.filter(s => s.section === sectionId);
  const list = blank && !studs.length ? [{ id: '2026000101', name: 'Sample Student' }] : studs;
  return [['School ID', 'Student Name', ...cols.map(c => c.h)], ...list.map(st => [st.id, st.name, ...cols.map(c => {
    if (blank) return '';
    const rec = (appState.grades[st.id] || {})[c.sub.id] || null;
    if (c.calc) { const cc = calculateSubjectGrade(rec), v = c.calc === 'pct' ? cc.pct : cc.eq; return v == null ? '' : v.toFixed(2); }
    const v = rec ? rec[c.k] : null;
    return v == null ? '' : Number(v).toFixed(1);
  })])];
}

function downloadGradesTemplate(sectionId) {
  const t = uiState.csvTerm || 'p';
  saveCSV(`${sectionId}_${TERM_FILE[t]}_Grades_Template.csv`, buildGradesRows(sectionId, t, true));
  showToast(`${TERM_FILE[t]} grades template downloaded.`, 'success');
}

function exportGradesCSV(sectionId) {
  const t = uiState.csvTerm || 'p';
  if (!appState.students.some(s => s.section === sectionId)) return showToast(`No students enrolled in ${sectionId}.`, 'error');
  saveCSV(`${sectionId}_${TERM_FILE[t]}_Grades.csv`, buildGradesRows(sectionId, t, false));
  showToast(`Exported ${TERM_FILE[t]} grades.`, 'success');
}

// Updates only the columns present in the file (e.g. a Prelim file never touches Midterm). Blank cells are skipped.
function importGradesCSV(event, sectionId) {
  readCSVFile(event, rows => {
    const H = rows[0].map(h => h.trim());
    const idIdx = H.findIndex(h => h.toLowerCase() === 'school id');
    if (idIdx < 0) return showToast('Missing "School ID" column.', 'error');
    const map = [];
    H.forEach((h, i) => { const m = h.match(/^(.+)_(Prelim|Midterm|PreFinal)$/i); if (m) map.push({ i, code: m[1].toUpperCase(), k: { prelim: 'p', midterm: 'm', prefinal: 'pf' }[m[2].toLowerCase()] }); });
    if (!map.length) return showToast('No grade columns found (expected e.g. IT101_Prelim).', 'error');
    let upd = 0, skipped = 0, bad = 0;
    rows.slice(1).forEach(r => {
      const st = appState.students.find(s => String(s.id) === (r[idIdx] || '').trim());
      if (!st) { skipped++; return; }
      let hit = false;
      map.forEach(m => {
        const sub = appState.subjects.find(s => s.course === st.course && s.code.toUpperCase() === m.code);
        const v = (r[m.i] || '').trim();
        if (!sub || v === '') return;
        const n = parseFloat(v);
        if (isNaN(n) || n < 0 || n > 100) { bad++; return; }
        if (!appState.grades[st.id]) appState.grades[st.id] = {};
        const rec = appState.grades[st.id][sub.id] || (appState.grades[st.id][sub.id] = { p: null, m: null, pf: null });
        rec[m.k] = n; if (rec.auto) delete rec.auto[m.k];
        hit = true;
      });
      if (hit) upd++;
    });
    saveState(); renderApp();
    showToast(`Grades imported for ${upd} student(s)${skipped ? `, ${skipped} unknown ID(s) skipped` : ''}${bad ? `, ${bad} invalid value(s) ignored` : ''}.`, bad ? 'error' : 'success');
  });
}

/* ==========================================================================
   4. UI STATE & SYSTEM UTILITIES
   ========================================================================== */
const uiState = {
  activePage: 'dashboard',
  dashFilter: { course: 'all', section: 'all' },
  entryFilter: { course: 'BSIT', section: 'BSIT-1A', subject: 'BSIT-IT101', search: '', term: 'p', view: 'summary' },
  studentTerm: 'p',
  studentSubject: '',
  studentsSectionFilter: 'BSIT-1A',
  studentsSearch: '',
  studentRosterFilters: { course: 'all', year: 'all', academicYear: 'all', semester: 'all' },
  curriculumFilters: { course: 'all', yearLevel: 'all', semester: 'all', status: 'all', search: '' },
  courseFilters: { status: 'all', department: 'all', search: '' },
  sectionFilters: { course: 'all', year: 'all', academicYear: 'all', semester: 'all', status: 'all', search: '' },
  facultyFilters: { department: 'all', status: 'all', search: '' },
  teacherPasswordVisible: false,
  darkMode: localStorage.getItem('gradeflow_theme') === 'dark' || (!('gradeflow_theme' in localStorage) && window.matchMedia('(prefers-color-scheme: dark)').matches)
};

function applyTheme() {
  if (uiState.darkMode) {
    document.documentElement.classList.add('dark');
    localStorage.setItem('gradeflow_theme', 'dark');
  } else {
    document.documentElement.classList.remove('dark');
    localStorage.setItem('gradeflow_theme', 'light');
  }
}

function toggleTheme() {
  uiState.darkMode = !uiState.darkMode;
  applyTheme();
  renderApp();
}
applyTheme();

function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  const toast = document.createElement('div');
  const bg = type === 'error' ? 'bg-rose-600' : type === 'success' ? 'bg-emerald-600' : 'bg-slate-800 dark:bg-slate-100';
  const text = type === 'error' || type === 'success' ? 'text-white' : 'text-white dark:text-slate-900';
  toast.className = `pointer-events-auto flex items-center gap-2 px-4 py-3 rounded-xl shadow-lg ${bg} ${text} text-sm font-medium transition-all duration-300 transform translate-y-2 opacity-0`;
  toast.innerHTML = `<span>${message}</span>`;
  container.appendChild(toast);
  requestAnimationFrame(() => {
    toast.classList.remove('translate-y-2', 'opacity-0');
  });
  setTimeout(() => {
    toast.classList.add('opacity-0', 'translate-y-2');
    setTimeout(() => toast.remove(), 300);
  }, 3500);
}

function getUASealSVG(extraCls = "w-10 h-10") {
  return `<img src="/assets/ua-logo.png" alt="University of the Assumption seal" class="${extraCls} object-contain" />`;
}

function formatGradeEq(val) {
  return val === null || val === undefined ? '-' : val.toFixed(2);
}

function formatGwa(val) {
  return val === null || val === undefined ? 'N/A' : val.toFixed(2);
}

/* ==========================================================================
   5. AUTHENTICATION & LOGIN UI
   ========================================================================== */
function renderLoginPage() {
  return `
    <div class="login-page min-h-screen w-full flex flex-col justify-center items-center p-4 text-slate-100 relative overflow-hidden transition-colors duration-200">
      
      <button type="button" onclick="toggleTheme()" class="absolute top-5 right-5 z-20 p-2.5 rounded-full bg-slate-200/80 dark:bg-slate-800/80 text-slate-700 dark:text-amber-400 border border-slate-300 dark:border-slate-700 shadow-md hover:scale-105 transition-all">
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          ${uiState.darkMode 
            ? '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"/>'
            : '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"/>'}
        </svg>
      </button>

      <div class="login-page__content w-full max-w-md space-y-6 relative z-10">
        <div class="text-center space-y-3">
          <div class="inline-block p-3 rounded-2xl bg-white/80 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700/80 shadow-2xl">
            ${getUASealSVG("w-16 h-16")}
          </div>
          <div>
            <h1 class="text-2xl font-extrabold text-brand-500 dark:text-white tracking-tight">University of the Assumption</h1>
            <p class="text-xs text-amber-600 dark:text-amber-400 font-semibold uppercase tracking-widest mt-1">GradeFlow Academic Portal</p>
          </div>
        </div>

        <div class="glass-panel p-6 rounded-3xl shadow-2xl space-y-6 border border-slate-200 dark:border-slate-700/50">
          <div class="flex rounded-xl bg-slate-200/80 dark:bg-slate-800/80 p-1 border border-slate-300 dark:border-slate-700/60">
            <button type="button" onclick="switchLoginTab('teacher')" id="tabBtnTeacher" class="flex-1 py-2 text-xs font-bold rounded-lg transition-all bg-brand-500 text-white shadow-md">Teacher Portal</button>
            <button type="button" onclick="switchLoginTab('student')" id="tabBtnStudent" class="flex-1 py-2 text-xs font-bold rounded-lg transition-all text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white">Student Portal</button>
          </div>

          <form id="teacherLoginForm" onsubmit="handleTeacherLogin(event)" class="space-y-4">
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Faculty Username</label>
              <input type="text" id="tLoginUser" required autocomplete="username" placeholder="Enter your username" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900/90 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-sm focus:border-amber-400 focus:outline-none" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Password</label>
              <div class="relative">
                <input type="${uiState.teacherPasswordVisible ? 'text' : 'password'}" id="tLoginPass" required autocomplete="current-password" placeholder="Enter your password" class="w-full px-3.5 py-2.5 pr-10 rounded-xl bg-slate-100 dark:bg-slate-900/90 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-sm focus:border-amber-400 focus:outline-none" />
                <button type="button" onclick="togglePass('tLoginPass', this)" class="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-amber-500 transition-colors">
                  <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    ${uiState.teacherPasswordVisible 
                      ? '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.875 18.825A10.05 10.05 0 0112 19c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24M1 1l22 22"/>' 
                      : '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/>'}
                  </svg>
                </button>
              </div>
            </div>
            <button type="submit" class="w-full py-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-sm shadow-lg shadow-amber-500/20 transition-all">
              Sign In as Teacher
            </button>
          </form>

          <form id="studentLoginForm" onsubmit="handleStudentLogin(event)" class="space-y-4 hidden">
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Student Number</label>
              <input type="text" id="sLoginNumber" required inputmode="numeric" autocomplete="username" placeholder="e.g. 2026000101" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900/90 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-sm font-mono focus:border-amber-400 focus:outline-none" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Password</label>
              <div class="relative">
                <input type="password" id="sLoginPass" required autocomplete="current-password" placeholder="Enter your password" class="w-full px-3.5 py-2.5 pr-10 rounded-xl bg-slate-100 dark:bg-slate-900/90 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-sm focus:border-amber-400 focus:outline-none" />
                <button type="button" onclick="togglePass('sLoginPass', this)" class="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-amber-500 transition-colors">
                  <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/></svg>
                </button>
              </div>
              <p class="text-[10px] text-slate-500 dark:text-slate-400">Your password is provided by your teacher.</p>
              <div class="flex justify-end">
                <button type="button" onclick="requestStudentPasswordReset()" class="text-[11px] font-bold text-brand-600 hover:text-brand-500 dark:text-amber-400 dark:hover:text-amber-300">Forgot password?</button>
              </div>
            </div>
            <button type="submit" class="w-full py-3 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold text-sm shadow-lg shadow-brand-500/30 transition-all">
              Access Student Portal
            </button>
          </form>
        </div>

        <p class="text-center text-xs text-slate-500 font-medium">University of the Assumption &copy; 2026. All Rights Reserved.</p>
      </div>
    </div>
  `;
}

function switchLoginTab(role) {
  const tForm = document.getElementById('teacherLoginForm');
  const sForm = document.getElementById('studentLoginForm');
  const tBtn = document.getElementById('tabBtnTeacher');
  const sBtn = document.getElementById('tabBtnStudent');

  if (role === 'teacher') {
    tForm.classList.remove('hidden');
    sForm.classList.add('hidden');
    tBtn.className = "flex-1 py-2 text-xs font-bold rounded-lg transition-all bg-brand-500 text-white shadow-md";
    sBtn.className = "flex-1 py-2 text-xs font-bold rounded-lg transition-all text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white";
  } else {
    sForm.classList.remove('hidden');
    tForm.classList.add('hidden');
    sBtn.className = "flex-1 py-2 text-xs font-bold rounded-lg transition-all bg-brand-500 text-white shadow-md";
    tBtn.className = "flex-1 py-2 text-xs font-bold rounded-lg transition-all text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white";
  }
}

const EYE_ON = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/>';
const EYE_OFF = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.875 18.825A10.05 10.05 0 0112 19c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24M1 1l22 22"/>';
// Toggles the field in place (no re-render, so typed text is kept)
function togglePass(id, btn) {
  const i = document.getElementById(id);
  if (!i) return;
  const show = i.type === 'password';
  i.type = show ? 'text' : 'password';
  const svg = btn.querySelector('svg');
  if (svg) svg.innerHTML = show ? EYE_OFF : EYE_ON;
}

// Explicitly switch to Student Portal
function showStudentPortal() {
  window.activePortal = 'student';
  const teacherView = document.getElementById('teacherPortalContainer');
  const studentView = document.getElementById('studentPortalContainer');
  if (teacherView) teacherView.classList.add('hidden');
  if (studentView) studentView.classList.remove('hidden');
  
  // Update tab button styles if needed
  document.getElementById('studentTabBtn')?.classList.add('active');
  document.getElementById('teacherTabBtn')?.classList.remove('active');
}

// Explicitly switch to Teacher Portal
function showTeacherPortal() {
  window.activePortal = 'teacher';
  const teacherView = document.getElementById('teacherPortalContainer');
  const studentView = document.getElementById('studentPortalContainer');
  if (teacherView) teacherView.classList.remove('hidden');
  if (studentView) studentView.classList.add('hidden');
  
  document.getElementById('teacherTabBtn')?.classList.add('active');
  document.getElementById('studentTabBtn')?.classList.remove('active');
}


function handleTeacherLogin(e) {
  e.preventDefault();
  const username = document.getElementById('tLoginUser').value.trim().toLowerCase();
  const pass = document.getElementById('tLoginPass').value;
  loginWithBackend(username, pass);
}

function handleStudentLogin(e) {
  e.preventDefault();
  const number = document.getElementById('sLoginNumber').value.trim();
  const pass = document.getElementById('sLoginPass').value;
  loginWithBackend(number, pass);
}

async function requestStudentPasswordReset() {
  const studentId = document.getElementById('sLoginNumber')?.value.trim() || '';
  if (!/^\d{10}$/.test(studentId)) {
    showToast('Enter your 10-digit student number first.', 'error');
    return;
  }

  try {
    const response = await fetch('/api/auth/forgot-student-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'The password reset request could not be completed.');
    showToast(result.message || 'If a matching student account exists, a reset link will be sent to the registered email.', 'success');
  } catch (error) {
    showToast(error.message || 'The password reset request could not be completed.', 'error');
  }
}

async function loginWithBackend(identifier, password) {
  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password })
    });
    const contentType = response.headers.get('content-type') || '';
    const result = contentType.includes('application/json')
      ? await response.json().catch(() => ({}))
      : {};
    if (!response.ok) {
      const message = result.error || (contentType.includes('application/json')
        ? 'Invalid account credentials.'
        : `The sign-in service returned an unexpected response (HTTP ${response.status}). Check the Vercel API deployment and environment settings.`);
      throw new Error(message);
    }
    setAuth(result.user, {
      accessToken: result.access_token,
      expiresAt: result.expires_at
    });
    const initialized = await initializeAppFromSupabase();
    if (!initialized) return;
    if (result.user.role === 'student' && !hasStudentPrivacyConsent(result.user)) return;
    showToast(`Welcome back, ${result.user.name}!`, 'success');
  } catch (error) {
    showToast(error.message || 'Unable to sign in.', 'error');
  }
}

async function handleLogout() {
  const session = getAuthSession();
  if (session?.accessToken) {
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.accessToken}` }
    }).catch(() => {});
  }
  setAuth(null);
  showToast('You have been signed out.', 'success');
}
/* ==========================================================================
   6. MAIN NAVIGATION & LAYOUT (WITH ANIMATED MOBILE DRAWER)
   ========================================================================== */
function renderMainLayout() {
  const isTeacher = ['teacher', 'administrator'].includes(authUser.role);
  const student = !isTeacher ? appState.students.find(s => s.id === authUser.studentId) : null;

  const navItems = isTeacher ? [
    { id: 'dashboard', label: 'Teacher Dashboard', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2V6zM14 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2V6zM4 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2zM14 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2v-2z"/>' },
    { id: 'entry', label: 'Grade Entry (3-Term)', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/>' },
    { id: 'students', label: 'Student Records', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z"/>' },
    { id: 'subjects', label: 'Curriculum Subjects', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253"/>' },
    { id: 'courses', label: 'Courses & Sections', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"/>' },
    { id: 'faculty', label: 'Faculty Management', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 20h5v-2a4 4 0 00-5.2-3.82M17 20H7m10 0v-2c0-.7-.12-1.37-.34-2M7 20H2v-2a4 4 0 015.2-3.82M7 20v-2c0-.7.12-1.37.34-2m0 0a5 5 0 019.32 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 2a2 2 0 11-4 0 2 2 0 014 0zM7 9a2 2 0 11-4 0 2 2 0 014 0z"/>' },
    { id: 'log', label: 'Dispatch Log', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/>' },
    { id: 'settings', label: 'Portal Settings', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/>' }
  ] : [
    { id: 'dashboard', label: 'My Grades Dashboard', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z"/>' }
  ];

  return `
    <div class="flex flex-col md:flex-row h-screen overflow-hidden relative">
      <!-- Mobile Top Navigation Bar -->
      <div class="md:hidden flex items-center justify-between p-4 glass-sidebar border-b border-slate-800 flex-shrink-0 z-20">
        <div class="flex items-center gap-2">
          ${getUASealSVG("w-7 h-7")}
          <h2 class="font-black text-xs text-brand-500 dark:text-amber-400">UA GradeFlow</h2>
        </div>
        <button type="button" onclick="toggleMobileMenu()" class="p-2 rounded-xl bg-slate-800 text-slate-200">
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"/></svg>
        </button>
      </div>

      <!-- Animated Sidebar Drawer -->
      <aside id="appSidebar" class="mobile-closed md:flex md:w-64 glass-sidebar flex-col justify-between p-4 flex-shrink-0 shadow-2xl">
        <div class="space-y-6">
          <div class="flex items-center justify-between px-2">
            <div class="flex items-center gap-3">
              ${getUASealSVG("w-9 h-9")}
              <div>
                <h2 class="font-black text-sm text-brand-500 dark:text-amber-400 leading-tight">UA GradeFlow</h2>
                <p class="text-[10px] text-slate-500 dark:text-slate-400 font-semibold uppercase">Academic System</p>
              </div>
            </div>
            <button type="button" onclick="toggleMobileMenu()" class="md:hidden p-2 rounded-xl text-slate-400 hover:text-white bg-slate-800/80">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
            </button>
          </div>

          <nav class="space-y-1">
            ${navItems.filter(item => authUser.role === 'administrator' || !['subjects', 'courses', 'faculty', 'settings', 'log'].includes(item.id)).map(item => `
              <button type="button" onclick="switchPage('${item.id}'); if(window.innerWidth < 768) toggleMobileMenu();" 
                class="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl font-semibold text-xs transition-all ${uiState.activePage === item.id ? 'bg-brand-500 text-white shadow-md shadow-brand-500/20' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200/60 dark:hover:bg-slate-800'}">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">${item.icon}</svg>
                <span>${item.label}</span>
              </button>
            `).join('')}
          </nav>
        </div>

        <div class="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
          <button type="button" onclick="toggleTheme()" class="w-full flex items-center justify-between px-3 py-2 rounded-xl bg-slate-200/70 dark:bg-slate-800/75 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-xs font-bold transition-all">
            <span class="flex items-center gap-2">
              <svg class="w-4 h-4 text-amber-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                ${uiState.darkMode 
                  ? '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"/>'
                  : '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"/>'}
              </svg>
              <span>${uiState.darkMode ? 'Light Theme' : 'Dark Theme'}</span>
            </span>
            <span class="text-[10px] uppercase tracking-wider font-extrabold opacity-60">${uiState.darkMode ? 'ON' : 'OFF'}</span>
          </button>

          <div class="flex items-center gap-3 px-2">
            <div class="w-8 h-8 rounded-full bg-amber-500 text-slate-950 font-extrabold text-xs flex items-center justify-center">
              ${isTeacher ? authUser.name.replace(/^(Prof\.|Dr\.|Mr\.|Ms\.|Mrs\.)\s+/i,'').split(' ').map(n=>n[0]).slice(0,2).join('').toUpperCase() : (student ? student.name.split(' ').map(n=>n[0]).slice(0,2).join('') : 'ST')}
            </div>
            <div class="overflow-hidden">
              <p class="text-xs font-bold truncate text-slate-800 dark:text-slate-200">${isTeacher ? authUser.name : (student ? student.name : 'Student')}</p>
              <p class="text-[10px] text-slate-500 truncate capitalize">${authUser.role}</p>
            </div>
          </div>

          <button type="button" onclick="handleLogout()" class="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-rose-50 dark:hover:bg-rose-950 hover:text-rose-600 dark:hover:text-rose-400 text-xs font-bold transition-all">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1"/></svg>
            <span>Log Out</span>
          </button>
        </div>
      </aside>

      <main class="flex-1 overflow-y-auto p-4 sm:p-6 md:p-8 space-y-6">
        ${renderActivePage()}
      </main>
    </div>
  `;
}

function switchPage(pageId) {
  if (authUser?.role !== 'administrator' && ['subjects', 'courses', 'faculty', 'settings', 'log'].includes(pageId)) {
    showToast('This page is reserved for administrators.', 'error');
    return;
  }
  uiState.activePage = pageId;
  renderApp();
}

function toggleMobileMenu() {
  const sidebar = document.getElementById('appSidebar');
  if (sidebar) {
    if (sidebar.classList.contains('mobile-closed')) {
      sidebar.classList.remove('mobile-closed');
      sidebar.classList.add('mobile-open');
    } else {
      sidebar.classList.remove('mobile-open');
      sidebar.classList.add('mobile-closed');
    }
  }
}

function renderActivePage() {
  if (authUser.role === 'student') {
    return renderStudentDashboard();
  }
  if (authUser.role !== 'administrator' && ['subjects', 'courses', 'faculty', 'settings', 'log'].includes(uiState.activePage)) {
    uiState.activePage = 'dashboard';
  }

  switch (uiState.activePage) {
    case 'dashboard': return renderTeacherDashboard();
    case 'entry': return renderGradeEntryPage();
    case 'students': return renderStudentsPage();
    case 'subjects': return renderSubjectsPage();
    case 'courses': return renderCoursesSectionsPage();
    case 'faculty': return renderTeachersPage();
    case 'log': return renderLogPage();
    case 'settings': return renderSettingsPage();
    default: return renderTeacherDashboard();
  }
}

/* ==========================================================================
   7. TEACHER DASHBOARD VIEW
   ========================================================================== */
function renderTeacherDashboard() {
  const faculty = authUser?.role === 'teacher'
    ? (appState.teachers || []).find(item => (item.username || item.id) === authUser.username)
    : null;
  const activeAssignments = (faculty?.assignments || []).filter(item => String(item.status || 'active').toLowerCase() === 'active');
  const assignedSectionLabels = [...new Set(activeAssignments.map(item => {
    const section = appState.sections.find(value => value.id === item.sectionId);
    return section ? `${section.name || section.id} · ${section.academicYear || ''} · ${section.semester || ''}` : '';
  }).filter(Boolean))];
  const studs = appState.students.filter(s => 
    (uiState.dashFilter.course === 'all' || s.course === uiState.dashFilter.course) &&
    (uiState.dashFilter.section === 'all' || s.section === uiState.dashFilter.section)
  );

  const summaries = studs.map(st => ({ student: st, summary: getStudentSummary(st) }));
  
  let totalPassed = 0, totalFailed = 0, totalInc = 0;
  summaries.forEach(s => {
    totalPassed += s.summary.passedCount;
    totalFailed += s.summary.failedCount;
    totalInc += s.summary.incCount;
  });

  const totalGraded = totalPassed + totalFailed;
  const passRate = totalGraded > 0 ? Math.round((totalPassed / totalGraded) * 100) : 0;
  
  const validGwas = summaries.map(s => s.summary.gwa).filter(g => g !== null);
  const avgGwa = validGwas.length ? validGwas.reduce((a,b)=>a+b,0) / validGwas.length : null;
  const deansListCount = summaries.filter(s => s.summary.isDeansLister).length;

  return `
    <div class="space-y-6">
      <div class="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 glass-panel p-6 rounded-2xl">
        <div>
          <h1 class="text-xl font-black text-slate-800 dark:text-slate-100">${faculty ? `Welcome, ${escapeHtml(faculty.firstName || faculty.name || authUser.name)}` : 'Teacher Dashboard'}</h1>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${faculty ? `${escapeHtml(faculty.employeeId || 'Employee ID not set')} · ${escapeHtml(faculty.department || 'Department not set')} · ${activeAssignments.length} active teaching assignment${activeAssignments.length === 1 ? '' : 's'}` : 'Overview of class performance, pass rates, and student standings.'}</p>
          ${faculty ? `<p class="text-[10px] text-slate-500 mt-1">Assigned classes: ${assignedSectionLabels.length ? assignedSectionLabels.map(escapeHtml).join(' · ') : 'No active assignments yet. Contact an administrator.'}</p>` : ''}
        </div>
        <div class="flex items-center gap-3 w-full md:w-auto">
          <select id="dashFilterCourse" onchange="updateDashFilterCourse(this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200">
            <option value="all">All Courses</option>
            ${appState.courses.map(c => `<option value="${c.code}" ${uiState.dashFilter.course === c.code ? 'selected' : ''}>${c.code}</option>`).join('')}
          </select>
          <select id="dashFilterSection" onchange="updateDashFilterSection(this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200">
            <option value="all">All Sections</option>
            ${appState.sections.map(s => `<option value="${s.id}" ${uiState.dashFilter.section === s.id ? 'selected' : ''}>${s.id}</option>`).join('')}
          </select>
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="glass-panel p-5 rounded-2xl relative overflow-hidden">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-500 uppercase tracking-wider">Pass Rate</span>
            <span class="p-2 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
            </span>
          </div>
          <div class="mt-4">
            <div class="text-2xl font-black text-slate-900 dark:text-white">${passRate}%</div>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">${totalPassed} passed of ${totalGraded} graded subjects</p>
          </div>
        </div>

        <div class="glass-panel p-5 rounded-2xl relative overflow-hidden">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-500 uppercase tracking-wider">Average GWA</span>
            <span class="p-2 rounded-xl bg-blue-500/10 text-blue-600 dark:text-blue-400">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
            </span>
          </div>
          <div class="mt-4">
            <div class="text-2xl font-black text-slate-900 dark:text-white">${formatGwa(avgGwa)}</div>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Weighted average across enrolled students</p>
          </div>
        </div>

        <div class="glass-panel p-5 rounded-2xl relative overflow-hidden">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-500 uppercase tracking-wider">Dean's Listers</span>
            <span class="p-2 rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z"/></svg>
            </span>
          </div>
          <div class="mt-4">
            <div class="text-2xl font-black text-slate-900 dark:text-white">${deansListCount}</div>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Qualifiers for Academic Excellence</p>
          </div>
        </div>

        <div class="glass-panel p-5 rounded-2xl relative overflow-hidden">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-500 uppercase tracking-wider">Incomplete / Deficient</span>
            <span class="p-2 rounded-xl bg-rose-500/10 text-rose-600 dark:text-rose-400">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/></svg>
            </span>
          </div>
          <div class="mt-4">
            <div class="text-2xl font-black text-slate-900 dark:text-white">${totalInc}</div>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Subjects requiring pending grades</p>
          </div>
        </div>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Enrolled Roster Performance</h2>
        ${studs.length === 0 ? `
          <div class="text-center py-12 text-slate-500 text-xs">No students found matching current filters. Go to Student Records to add students.</div>
        ` : `
          <div class="overflow-x-auto">
            <table class="w-full text-left text-xs">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                  <th class="py-3 px-4">Student ID & Name</th>
                  <th class="py-3 px-4">Course / Section</th>
                  <th class="py-3 px-4 text-center">Units Taken</th>
                  <th class="py-3 px-4 text-center">GWA</th>
                  <th class="py-3 px-4">Standing</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
                ${studs.map(st => {
                  const sm = getStudentSummary(st);
                  return `
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                      <td class="py-3 px-4">
                        <div class="font-bold text-slate-800 dark:text-slate-200">${st.name}</div>
                        <div class="text-[10px] text-slate-400 font-mono">${st.id}</div>
                      </td>
                      <td class="py-3 px-4">
                        <span class="px-2 py-0.5 rounded-md bg-brand-500/10 text-brand-600 dark:text-brand-400 font-semibold">${st.section}</span>
                      </td>
                      <td class="py-3 px-4 text-center font-bold">${sm.unitsEvaluated} / ${sm.totalUnits}</td>
                      <td class="py-3 px-4 text-center font-mono font-black text-brand-600 dark:text-amber-400">${formatGwa(sm.gwa)}</td>
                      <td class="py-3 px-4">
                        <span class="px-2.5 py-1 rounded-full text-[10px] font-bold bg-${sm.standing.color}-500/10 text-${sm.standing.color}-600 dark:text-${sm.standing.color}-400">
                          ${sm.standing.label}
                        </span>
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    </div>
  `;
}

function updateDashFilterCourse(val) {
  uiState.dashFilter.course = val;
  uiState.dashFilter.section = 'all';
  renderApp();
}

function updateDashFilterSection(val) {
  uiState.dashFilter.section = val;
  renderApp();
}

/* ==========================================================================
   8. GRADE ENTRY PAGE (PRELIM, MIDTERM, PRE-FINAL)
   ========================================================================== */
function renderGradeEntryPage() {
  const courseSubjects = getSubjectsForSection(uiState.entryFilter.course, uiState.entryFilter.section);
  const activeSub = courseSubjects.find(s => s.id === uiState.entryFilter.subject) || courseSubjects[0];
  const term = uiState.entryFilter.term || 'p';
  const view = uiState.entryFilter.view || 'summary';
  const termLabel = (TERMS.find(t => t.key === term) || TERMS[0]).label;
  const w = getWeights();
  const studentSearch = String(uiState.entryFilter.search || '').trim().toLowerCase();
  const sectionStudents = appState.students.filter(s => {
    if (s.section !== uiState.entryFilter.section) return false;
    if (!studentSearch) return true;
    const name = String(s.name || '').toLowerCase();
    const id = String(s.id ?? s.studentId ?? '').toLowerCase();
    return name.includes(studentSearch) || id.includes(studentSearch);
  });
  const cw = activeSub ? getClassWork(uiState.entryFilter.section, activeSub.id, term, false) : null;

  const VIEWS = [
    { key: 'summary', label: 'Summary' },
    { key: 'quizzes', label: 'Quizzes' },
    { key: 'activities', label: 'Activities' },
    { key: 'exam', label: 'Exam' },
    { key: 'attendance', label: 'Attendance' }
  ];

  const field = 'px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400';
  const scoreCls = 'w-16 px-1.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 font-mono text-xs text-center focus:outline-none focus:border-amber-400';
  const pctTxt = v => (v === null || v === undefined ? '-' : v.toFixed(1) + '%');

  const emptyBox = msg => `<div class="text-center py-12 text-slate-500 text-xs">${msg}</div>`;

  // ---------- view bodies ----------
  const viewBody = () => {
    if (!activeSub) {
      return emptyBox(authUser?.role === 'teacher'
        ? `No active subjects are assigned to your account for section <b>${escapeHtml(uiState.entryFilter.section || 'selected section')}</b>. Ask an administrator to assign the correct subject and section in Faculty Management.`
        : 'No active subjects match this section. Check the section course, year level, and semester.');
    }
    if (sectionStudents.length === 0) {
      return emptyBox(`No students found in section <b>${uiState.entryFilter.section}</b> matching your search.`);
    }

    // ----- SUMMARY -----
    if (view === 'summary') {
      return `
        <div id="entryScroll" class="overflow-x-auto">
          <table class="w-full text-left text-xs">
            <thead>
              <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                <th class="py-3 px-3">Student Name</th>
                <th class="py-3 px-3 text-center">Quizzes</th>
                <th class="py-3 px-3 text-center">Activities</th>
                <th class="py-3 px-3 text-center">Exam</th>
                <th class="py-3 px-3 text-center">Attendance</th>
                <th class="py-3 px-3 text-center">${termLabel} Grade</th>
                <th class="py-3 px-3 text-center">Prelim</th>
                <th class="py-3 px-3 text-center">Midterm</th>
                <th class="py-3 px-3 text-center">Pre-Final</th>
                <th class="py-3 px-3 text-center">Avg %</th>
                <th class="py-3 px-3 text-center">Equiv</th>
                <th class="py-3 px-3 text-center">Status</th>
                <th class="py-3 px-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
              ${sectionStudents.map(st => {
                const rec = (appState.grades[st.id] || {})[activeSub.id] || { p: null, m: null, pf: null };
                const bd = computeTermBreakdown(st, activeSub.id, term);
                const calc = calculateSubjectGrade(rec);
                const statusColors = {
                  passed: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
                  failed: 'bg-rose-500/10 text-rose-600 dark:text-rose-400',
                  inc: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
                  none: 'bg-slate-500/10 text-slate-500'
                };
                const two = (main, sub) => `<div class="font-mono font-semibold">${main}</div><div class="text-[10px] font-mono text-slate-400">${sub}</div>`;
                const tv = k => (rec[k] !== null && rec[k] !== undefined ? Number(rec[k]).toFixed(1) : '-');
                const cell = k => `<td class="py-3 px-3 text-center font-mono ${k === term ? 'font-black text-brand-600 dark:text-amber-400' : ''}">${tv(k)}</td>`;
                const a = bd.attendance;
                return `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td class="py-3 px-3">
                      <div class="font-bold text-slate-800 dark:text-slate-200">${st.name}</div>
                      <div class="text-[10px] text-slate-400 font-mono">${st.id}</div>
                    </td>
                    <td class="py-3 px-3 text-center">${two(pctTxt(bd.quiz && bd.quiz.pct), bd.quiz ? `${bd.quiz.score}/${bd.quiz.total}` : '-')}</td>
                    <td class="py-3 px-3 text-center">${two(pctTxt(bd.act && bd.act.pct), bd.act ? `${bd.act.score}/${bd.act.total}` : '-')}</td>
                    <td class="py-3 px-3 text-center">${two(pctTxt(bd.exam && bd.exam.pct), bd.exam ? `${bd.exam.score}/${bd.exam.total}` : '-')}</td>
                    <td class="py-3 px-3 text-center">${two(pctTxt(a.pct), a.counted || a.excused ? `P${a.present} L${a.late} A${a.absent} E${a.excused}` : '-')}</td>
                    <td class="py-3 px-3 text-center font-mono font-black text-brand-600 dark:text-amber-400">${rec[term] !== null && rec[term] !== undefined ? Number(rec[term]).toFixed(1) + '%' : '-'}</td>
                    ${cell('p')}${cell('m')}${cell('pf')}
                    <td class="py-3 px-3 text-center font-mono font-semibold">${calc.pct !== null ? calc.pct.toFixed(1) + '%' : '-'}</td>
                    <td class="py-3 px-3 text-center font-mono font-black text-brand-600 dark:text-amber-400">${formatGradeEq(calc.eq)}</td>
                    <td class="py-3 px-3 text-center">
                      <span class="px-2.5 py-1 rounded-full text-[10px] font-bold uppercase ${statusColors[calc.status]}">${calc.status}</span>
                    </td>
                    <td class="py-3 px-3 text-right">
                      <button type="button" onclick="openTranscriptModal('${st.id}')" class="px-3 py-1.5 rounded-lg bg-brand-500/10 text-brand-600 dark:text-brand-400 hover:bg-brand-500 hover:text-white font-bold transition-all text-xs">PDF</button>
                    </td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
        <p class="text-[11px] text-slate-500 dark:text-slate-400">A term grade appears once the class has at least one quiz, one activity, the exam and one attendance date recorded for the student. Use the tabs above to enter them.</p>`;
    }

    // ----- QUIZZES / ACTIVITIES -----
    if (view === 'quizzes' || view === 'activities') {
      const list = cw[view];
      const noun = view === 'quizzes' ? 'Quiz' : 'Activity';
      return `
        <form onsubmit="addClassItem(event, '${view}')" class="flex flex-col sm:flex-row gap-3 sm:items-end">
          <div class="space-y-1 flex-1">
            <label class="text-xs font-bold text-slate-600 dark:text-slate-400">${noun} name</label>
            <input type="text" id="newItemName" required placeholder="${noun} ${list.length + 1}" class="w-full ${field}" />
          </div>
          <div class="space-y-1 w-full sm:w-32">
            <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Total points</label>
            <input type="number" id="newItemTotal" required min="1" step="0.5" placeholder="50" class="w-full ${field} font-mono" />
          </div>
          <button type="submit" class="px-5 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold text-xs shadow-md transition-all">+ Add ${noun}</button>
        </form>
        ${list.length === 0 ? emptyBox(`No ${view} yet for ${termLabel}. Add one above, then enter each student's score.`) : `
          <div id="entryScroll" class="overflow-x-auto">
            <table class="w-full text-left text-xs">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                  <th class="py-3 px-3">Student Name</th>
                  ${list.map(it => `
                    <th class="py-3 px-3 text-center">
                      <div class="normal-case text-slate-600 dark:text-slate-300 font-bold">${it.name}</div>
                      <div class="normal-case font-semibold opacity-70">/ ${it.total} pts</div>
                      <button type="button" onclick="removeClassItem('${view}', '${it.id}')" class="normal-case text-rose-500 hover:text-rose-700 font-bold">Remove</button>
                    </th>`).join('')}
                  <th class="py-3 px-3 text-center">${noun === 'Quiz' ? 'Quizzes' : 'Activities'} %</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
                ${sectionStudents.map(st => {
                  const rec = (appState.grades[st.id] || {})[activeSub.id] || {};
                  const items = rec.items || {};
                  const bd = computeTermBreakdown(st, activeSub.id, term);
                  const agg = view === 'quizzes' ? bd.quiz : bd.act;
                  return `
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                      <td class="py-3 px-3">
                        <div class="font-bold text-slate-800 dark:text-slate-200">${st.name}</div>
                        <div class="text-[10px] text-slate-400 font-mono">${st.id}</div>
                      </td>
                      ${list.map(it => `
                        <td class="py-3 px-3 text-center">
                          <input id="i_${st.id}_${it.id}" type="number" min="0" max="${it.total}" step="0.5" value="${hasVal(items[it.id]) ? items[it.id] : ''}" onchange="setItemScore('${st.id}', '${activeSub.id}', '${it.id}', this.value, ${it.total})" class="${scoreCls}" />
                        </td>`).join('')}
                      <td class="py-3 px-3 text-center font-mono font-black text-brand-600 dark:text-amber-400">${agg ? agg.pct.toFixed(1) + '%' : '-'}</td>
                    </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>`}`;
    }

    // ----- EXAM -----
    if (view === 'exam') {
      const ex = cw.exam;
      return `
        <form onsubmit="setExamTotal(event)" class="flex flex-col sm:flex-row gap-3 sm:items-end">
          <div class="space-y-1 w-full sm:w-48">
            <label class="text-xs font-bold text-slate-600 dark:text-slate-400">${termLabel} exam total points</label>
            <input type="number" id="examTotalInput" required min="1" step="0.5" value="${ex ? ex.total : ''}" placeholder="100" class="w-full ${field} font-mono" />
          </div>
          <button type="submit" class="px-5 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold text-xs shadow-md transition-all">${ex ? 'Update Total' : '+ Set Exam'}</button>
          ${ex ? `<button type="button" onclick="removeExam()" class="px-4 py-2.5 rounded-xl bg-rose-500/10 text-rose-600 hover:bg-rose-500 hover:text-white font-bold text-xs transition-all">Remove Exam</button>` : ''}
        </form>
        ${!ex ? emptyBox(`No exam set for ${termLabel}. Enter the total points above, then record each student's score.`) : `
          <div id="entryScroll" class="overflow-x-auto">
            <table class="w-full text-left text-xs">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                  <th class="py-3 px-3">Student Name</th>
                  <th class="py-3 px-3 text-center">Exam score<div class="normal-case font-semibold opacity-70">/ ${ex.total} pts</div></th>
                  <th class="py-3 px-3 text-center">Exam %</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
                ${sectionStudents.map(st => {
                  const rec = (appState.grades[st.id] || {})[activeSub.id] || {};
                  const items = rec.items || {};
                  const bd = computeTermBreakdown(st, activeSub.id, term);
                  return `
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                      <td class="py-3 px-3">
                        <div class="font-bold text-slate-800 dark:text-slate-200">${st.name}</div>
                        <div class="text-[10px] text-slate-400 font-mono">${st.id}</div>
                      </td>
                      <td class="py-3 px-3 text-center">
                        <input id="i_${st.id}_${ex.id}" type="number" min="0" max="${ex.total}" step="0.5" value="${hasVal(items[ex.id]) ? items[ex.id] : ''}" onchange="setItemScore('${st.id}', '${activeSub.id}', '${ex.id}', this.value, ${ex.total})" class="${scoreCls}" />
                      </td>
                      <td class="py-3 px-3 text-center font-mono font-black text-brand-600 dark:text-amber-400">${bd.exam ? bd.exam.pct.toFixed(1) + '%' : '-'}</td>
                    </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>`}`;
    }

    // ----- ATTENDANCE -----
    const dates = cw.dates;
    return `
      <form onsubmit="addAttendanceDate(event)" class="flex flex-col sm:flex-row gap-3 sm:items-end">
        <div class="space-y-1 w-full sm:w-52">
          <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Class date</label>
          <input type="date" id="newAttDate" required class="w-full ${field}" />
        </div>
        <button type="submit" class="px-5 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold text-xs shadow-md transition-all">+ Add Date</button>
        <p class="text-[11px] text-slate-500 dark:text-slate-400">☑ Checked = Present • Unchecked = Absent • L = Late (counts as present) • E = Excused (not counted). New dates start with everyone present.</p>
      </form>
      ${dates.length === 0 ? emptyBox(`No class dates yet for ${termLabel}. Add a date above, then mark each student.`) : `
        <div id="entryScroll" class="overflow-x-auto">
          <table class="w-full text-left text-xs">
            <thead>
              <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                <th class="py-3 px-3">Student Name</th>
                ${dates.map(d => `
                  <th class="py-3 px-3 text-center">
                    <div class="normal-case text-slate-600 dark:text-slate-300 font-bold">${fmtDate(d.date)}</div>
                    <button type="button" onclick="markAllPresent('${d.id}')" class="normal-case mt-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 text-emerald-600 hover:bg-emerald-500 hover:text-white font-bold transition-all">✓ All present</button>
                    <span class="opacity-40">•</span>
                    <button type="button" onclick="removeAttendanceDate('${d.id}')" class="normal-case text-rose-500 hover:text-rose-700 font-bold">Remove</button>
                  </th>`).join('')}
                <th class="py-3 px-3 text-center">Attendance %</th>
                <th class="py-3 px-3 text-center">P / L / A / E</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
              ${sectionStudents.map(st => {
                const rec = (appState.grades[st.id] || {})[activeSub.id] || {};
                const att = rec.att || {};
                const a = computeTermBreakdown(st, activeSub.id, term).attendance;
                return `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td class="py-3 px-3">
                      <div class="font-bold text-slate-800 dark:text-slate-200">${st.name}</div>
                      <div class="text-[10px] text-slate-400 font-mono">${st.id}</div>
                    </td>
                    ${dates.map(d => `
                      <td class="py-3 px-3 text-center">
                        <div class="inline-flex items-center gap-1.5">
                          <input id="a_${st.id}_${d.id}" type="checkbox" ${att[d.id] === 'P' || att[d.id] === 'L' ? 'checked' : ''} onchange="setAttendance('${st.id}', '${activeSub.id}', '${d.id}', this.checked ? 'P' : 'A')" class="w-5 h-5 accent-emerald-600 cursor-pointer" title="Checked = Present, unchecked = Absent" />
                          <button type="button" title="Late (counts as present)" onclick="setAttendance('${st.id}', '${activeSub.id}', '${d.id}', '${att[d.id] === 'L' ? 'P' : 'L'}')" class="w-5 h-5 rounded text-[10px] font-black ${att[d.id] === 'L' ? 'bg-amber-500 text-slate-950' : 'bg-slate-200 dark:bg-slate-800 text-slate-400'}">L</button>
                          <button type="button" title="Excused (not counted)" onclick="setAttendance('${st.id}', '${activeSub.id}', '${d.id}', '${att[d.id] === 'E' ? 'A' : 'E'}')" class="w-5 h-5 rounded text-[10px] font-black ${att[d.id] === 'E' ? 'bg-sky-500 text-white' : 'bg-slate-200 dark:bg-slate-800 text-slate-400'}">E</button>
                        </div>
                      </td>`).join('')}
                    <td class="py-3 px-3 text-center font-mono font-black text-brand-600 dark:text-amber-400">${a.pct !== null ? a.pct.toFixed(1) + '%' : '-'}</td>
                    <td class="py-3 px-3 text-center font-mono text-slate-500">${a.present} / ${a.late} / ${a.absent} / ${a.excused}</td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>`}`;
  };

  return `
    <div class="space-y-6">
      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <div>
          <h1 class="text-xl font-black text-slate-800 dark:text-slate-100">3–Term Class Record</h1>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Record quizzes, activities, exam scores and attendance by date. Students can see these (view only).</p>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Course</label>
            <select onchange="updateEntryCourse(this.value)" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-800 dark:text-slate-200">
              ${appState.courses.map(c => `<option value="${c.code}" ${uiState.entryFilter.course === c.code ? 'selected' : ''}>${c.code} - ${c.name}</option>`).join('')}
            </select>
          </div>

          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Section</label>
            <select onchange="updateEntrySection(this.value)" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-800 dark:text-slate-200">
              ${appState.sections.filter(s => s.course === uiState.entryFilter.course).map(s => `<option value="${s.id}" ${uiState.entryFilter.section === s.id ? 'selected' : ''}>${s.id}</option>`).join('')}
            </select>
          </div>

          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Subject</label>
            <select onchange="updateEntrySubject(this.value)" ${courseSubjects.length ? '' : 'disabled'} class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-800 dark:text-slate-200 disabled:opacity-60">
              ${courseSubjects.length
                ? courseSubjects.map(sub => `<option value="${sub.id}" ${uiState.entryFilter.subject === sub.id ? 'selected' : ''}>${sub.code} - ${sub.title} (${sub.type.toUpperCase()})</option>`).join('')
                : '<option value="" selected>No active subjects assigned</option>'}
            </select>
          </div>
        </div>

        ${activeSub ? `
          <div class="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pt-3 border-t border-slate-200 dark:border-slate-800">
            <div class="flex items-center gap-3">
              <span class="px-2.5 py-1 rounded-lg text-xs font-bold uppercase tracking-wider ${activeSub.type === 'major' ? 'bg-brand-500/10 text-brand-600 dark:text-brand-400' : 'bg-amber-500/10 text-amber-600 dark:text-amber-400'}">${activeSub.type}</span>
              <div>
                <div class="text-sm font-black text-slate-800 dark:text-slate-100">${activeSub.title}</div>
                <div class="text-xs text-slate-400 font-mono">${activeSub.code} • ${activeSub.units} Units</div>
              </div>
            </div>
            <div class="w-full sm:w-72">
              <input id="entryStudentSearch" type="text" placeholder="Search student by name or ID..." value="${escapeHtml(uiState.entryFilter.search)}" oninput="updateEntrySearch(this.value)" class="w-full px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
            </div>
          </div>

          <div class="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div class="flex rounded-xl bg-slate-200/80 dark:bg-slate-800/80 p-1 border border-slate-300 dark:border-slate-700/60 w-full md:w-auto">
              ${TERMS.map(t => `
                <button type="button" onclick="setEntryTerm('${t.key}')" class="flex-1 md:flex-none px-5 py-2 text-xs font-bold rounded-lg transition-all ${term === t.key ? 'bg-brand-500 text-white shadow-md' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'}">${t.label}</button>
              `).join('')}
            </div>
            <p class="text-[11px] text-slate-500 dark:text-slate-400 font-semibold">
              ${termLabel} grade = Class Standing <b>×${TERM_MULT[term].cs}</b> + Exam <b>×${TERM_MULT[term].ex}</b> <span class="opacity-70">(Class Standing = Quizzes ${w.quiz} : Activities ${w.activity} : Attendance ${w.attendance})</span>
              <span class="opacity-70">(change in Portal Settings)</span>
            </p>
          </div>

          <div class="flex flex-wrap gap-2">
            ${VIEWS.map(v => `
              <button type="button" onclick="setEntryView('${v.key}')" class="px-4 py-2 text-xs font-bold rounded-xl border transition-all ${view === v.key ? 'bg-amber-500 text-slate-950 border-amber-500 shadow-md' : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-800'}">${v.label}</button>
            `).join('')}
          </div>
        ` : ''}
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        ${viewBody()}
      </div>
    </div>
  `;
}

function setEntryTerm(key) {
  uiState.entryFilter.term = key;
  renderApp();
}

function setEntryView(key) {
  uiState.entryFilter.view = key;
  renderApp();
}

function updateEntryCourse(val) {
  uiState.entryFilter.course = val;
  const firstSec = appState.sections.find(s => s.course === val);
  uiState.entryFilter.section = firstSec ? firstSec.id : '';
  const firstSub = getSubjectsForSection(val, uiState.entryFilter.section)[0];
  uiState.entryFilter.subject = firstSub ? firstSub.id : '';
  renderApp();
}

function updateEntrySection(val) {
  uiState.entryFilter.section = val;
  renderApp();
}

function updateEntrySubject(val) {
  uiState.entryFilter.subject = val;
  renderApp();
}

function updateEntrySearch(val) {
  uiState.entryFilter.search = val;
  const input = document.getElementById('entryStudentSearch');
  const cursor = input?.selectionStart ?? val.length;
  renderApp();
  const updatedInput = document.getElementById('entryStudentSearch');
  if (updatedInput) {
    updatedInput.focus();
    updatedInput.setSelectionRange(cursor, cursor);
  }
}

function rerenderKeepPosition() {
  const activeId = document.activeElement && document.activeElement.id;
  const main = document.querySelector('main');
  const mainTop = main ? main.scrollTop : 0;
  const sc = document.getElementById('entryScroll');
  const left = sc ? sc.scrollLeft : 0;
  renderApp();
  const main2 = document.querySelector('main');
  if (main2) main2.scrollTop = mainTop;
  const sc2 = document.getElementById('entryScroll');
  if (sc2) sc2.scrollLeft = left;
  if (activeId) {
    const el = document.getElementById(activeId);
    if (el) { el.focus(); if (el.select) el.select(); }
  }
}

function entryCtx() {
  const courseSubjects = appState.subjects.filter(s => s.course === uiState.entryFilter.course);
  const sub = courseSubjects.find(s => s.id === uiState.entryFilter.subject) || courseSubjects[0];
  return { section: uiState.entryFilter.section, subjectId: sub ? sub.id : null, term: uiState.entryFilter.term || 'p' };
}

function requireTeacher() {
  if (!isTeacherSession()) {
    showToast('Only teachers can edit grades.', 'error');
    return false;
  }
  return true;
}

function addClassItem(e, kind) {
  e.preventDefault();
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  if (!subjectId) return;
  const name = document.getElementById('newItemName').value.trim();
  const total = parseFloat(document.getElementById('newItemTotal').value);
  if (!name || isNaN(total) || total <= 0) {
    showToast('Enter a name and total points greater than 0.', 'error');
    return;
  }
  const cw = getClassWork(section, subjectId, term, true);
  cw[kind].push({ id: newItemId(kind === 'quizzes' ? 'q' : 'a'), name, total });
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast(`${name} added.`, 'success');
}

function removeClassItem(kind, itemId) {
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  const cw = getClassWork(section, subjectId, term, true);
  const it = cw[kind].find(x => x.id === itemId);
  if (!it || !confirm(`Remove "${it.name}" and all student scores for it?`)) return;
  cw[kind] = cw[kind].filter(x => x.id !== itemId);
  appState.students.filter(st => st.section === section).forEach(st => {
    const rec = (appState.grades[st.id] || {})[subjectId];
    if (rec && rec.items) delete rec.items[itemId];
  });
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast('Removed.', 'success');
}

function setExamTotal(e) {
  e.preventDefault();
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  if (!subjectId) return;
  const total = parseFloat(document.getElementById('examTotalInput').value);
  if (isNaN(total) || total <= 0) {
    showToast('Enter total points greater than 0.', 'error');
    return;
  }
  const cw = getClassWork(section, subjectId, term, true);
  if (cw.exam) cw.exam.total = total;
  else cw.exam = { id: newItemId('x'), total };
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast('Exam saved.', 'success');
}

function removeExam() {
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  const cw = getClassWork(section, subjectId, term, true);
  if (!cw.exam || !confirm('Remove the exam and all student exam scores for this term?')) return;
  const exId = cw.exam.id;
  cw.exam = null;
  appState.students.filter(st => st.section === section).forEach(st => {
    const rec = (appState.grades[st.id] || {})[subjectId];
    if (rec && rec.items) delete rec.items[exId];
  });
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast('Exam removed.', 'success');
}

function setItemScore(studentId, subjectId, itemId, rawVal, total) {
  if (!requireTeacher()) return;
  const { section, term } = entryCtx();
  const num = rawVal === '' ? null : parseFloat(rawVal);
  if (rawVal !== '' && (isNaN(num) || num < 0 || num > total)) {
    showToast(`Score must be between 0 and ${total}.`, 'error');
    setTimeout(rerenderKeepPosition, 0);
    return;
  }
  if (!appState.grades[studentId]) appState.grades[studentId] = {};
  const rec = appState.grades[studentId][subjectId] || (appState.grades[studentId][subjectId] = { p: null, m: null, pf: null });
  if (!rec.items) rec.items = {};
  if (num === null) delete rec.items[itemId];
  else rec.items[itemId] = num;

  const st = appState.students.find(s => s.id === studentId);
  if (st) syncTermGrade(st, subjectId, term);
  saveState();
  setTimeout(rerenderKeepPosition, 0);
  showToast('Saved', 'success');
}

function addAttendanceDate(e) {
  e.preventDefault();
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  if (!subjectId) return;
  const date = document.getElementById('newAttDate').value;
  if (!date) return;
  const cw = getClassWork(section, subjectId, term, true);
  if (cw.dates.some(d => d.date === date)) {
    showToast('That date is already added.', 'error');
    return;
  }
  const nd = { id: newItemId('d'), date };
  cw.dates.push(nd);
  appState.students.filter(st => st.section === section).forEach(st => {
    if (!appState.grades[st.id]) appState.grades[st.id] = {};
    const r = appState.grades[st.id][subjectId] || (appState.grades[st.id][subjectId] = { p: null, m: null, pf: null });
    if (!r.att) r.att = {};
    r.att[nd.id] = 'P';
  });
  cw.dates.sort((a, b) => a.date.localeCompare(b.date));
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast(`${fmtDate(date)} added.`, 'success');
}

function removeAttendanceDate(dateId) {
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  const cw = getClassWork(section, subjectId, term, true);
  const d = cw.dates.find(x => x.id === dateId);
  if (!d || !confirm(`Remove ${fmtDate(d.date)} and every student's attendance mark for it?`)) return;
  cw.dates = cw.dates.filter(x => x.id !== dateId);
  appState.students.filter(st => st.section === section).forEach(st => {
    const rec = (appState.grades[st.id] || {})[subjectId];
    if (rec && rec.att) delete rec.att[dateId];
  });
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast('Date removed.', 'success');
}

function setAttendance(studentId, subjectId, dateId, status) {
  if (!requireTeacher()) return;
  const { term } = entryCtx();
  if (status && !ATT_STATUS[status]) return;
  if (!appState.grades[studentId]) appState.grades[studentId] = {};
  const rec = appState.grades[studentId][subjectId] || (appState.grades[studentId][subjectId] = { p: null, m: null, pf: null });
  if (!rec.att) rec.att = {};
  if (status) rec.att[dateId] = status;
  else delete rec.att[dateId];

  const st = appState.students.find(s => s.id === studentId);
  if (st) syncTermGrade(st, subjectId, term);
  saveState();
  setTimeout(rerenderKeepPosition, 0);
  showToast('Saved', 'success');
}

function markAllPresent(dateId) {
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  let n = 0;
  appState.students.filter(st => st.section === section).forEach(st => {
    if (!appState.grades[st.id]) appState.grades[st.id] = {};
    const rec = appState.grades[st.id][subjectId] || (appState.grades[st.id][subjectId] = { p: null, m: null, pf: null });
    if (!rec.att) rec.att = {};
    if (rec.att[dateId] !== 'P') { rec.att[dateId] = 'P'; n++; }
  });
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast(n ? `Marked ${n} student(s) present.` : 'Everyone is already present.', 'success');
}

/* ==========================================================================
   9. STUDENT RECORDS & CSV / MANUAL ENROLLMENT PAGE
   ========================================================================== */
function updateStudentRosterFilter(key, value) {
  uiState.studentRosterFilters[key] = value;
  const filters = uiState.studentRosterFilters;
  const choices = appState.sections.filter(section =>
    (filters.course === 'all' || section.course === filters.course) &&
    (filters.year === 'all' || section.year === filters.year) &&
    (filters.academicYear === 'all' || section.academicYear === filters.academicYear) &&
    (filters.semester === 'all' || section.semester === filters.semester)
  );
  uiState.studentsSectionFilter = choices[0]?.id || '';
  renderApp();
}

function renderStudentsPage() {
  const rosterFilters = uiState.studentRosterFilters;
  const rosterSections = appState.sections.filter(section =>
    (rosterFilters.course === 'all' || section.course === rosterFilters.course) &&
    (rosterFilters.year === 'all' || section.year === rosterFilters.year) &&
    (rosterFilters.academicYear === 'all' || section.academicYear === rosterFilters.academicYear) &&
    (rosterFilters.semester === 'all' || section.semester === rosterFilters.semester)
  );
  if (!rosterSections.some(section => section.id === uiState.studentsSectionFilter)) uiState.studentsSectionFilter = rosterSections[0]?.id || '';
  const selectedSection = uiState.studentsSectionFilter;
  const sectionStudents = appState.students.filter(s => s.section === selectedSection && (
    !uiState.studentsSearch || 
    s.name.toLowerCase().includes(uiState.studentsSearch.toLowerCase()) || 
    s.id.includes(uiState.studentsSearch)
  ));

  const currentSecObj = appState.sections.find(s => s.id === selectedSection);
  const courseCode = currentSecObj ? currentSecObj.course : 'BSIT';
  const selectedCourse = appState.courses.find(course => course.code === courseCode);
  const currentSectionCount = appState.students.filter(student => student.section === selectedSection).length;
  const sectionFull = Number(currentSecObj?.capacity) > 0 && currentSectionCount >= Number(currentSecObj.capacity);
  const hasEnrollmentPeriod = Boolean(currentSecObj?.year && currentSecObj?.academicYear && currentSecObj?.semester);
  const canEnrollHere = currentSecObj && currentSecObj.status !== 'inactive' && selectedCourse?.status !== 'inactive' && hasEnrollmentPeriod && !sectionFull;

  return `
    <div class="space-y-6">
      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <div class="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <div>
            <h1 class="text-xl font-black text-slate-800 dark:text-slate-100">Student Records & CSV Database</h1>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Manage student rosters or import/export section CSV databases.</p>
          </div>

          <div class="flex flex-col gap-2 w-full md:w-auto md:items-end">
            <div class="grid grid-cols-2 gap-2 w-full md:w-[32rem]">
              <select aria-label="Filter student sections by course" onchange="updateStudentRosterFilter('course',this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs"><option value="all">All courses</option>${appState.courses.map(course=>`<option value="${escapeHtml(course.code)}" ${rosterFilters.course===course.code?'selected':''}>${escapeHtml(course.code)} · ${escapeHtml(course.name)}</option>`).join('')}</select>
              <select aria-label="Filter student sections by year" onchange="updateStudentRosterFilter('year',this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs"><option value="all">All years</option>${[...new Set(appState.sections.map(section=>section.year).filter(Boolean))].map(year=>`<option value="${escapeHtml(year)}" ${rosterFilters.year===year?'selected':''}>${escapeHtml(year)}</option>`).join('')}</select>
              <select aria-label="Filter student sections by academic year" onchange="updateStudentRosterFilter('academicYear',this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs"><option value="all">All academic years</option>${[...new Set(appState.sections.map(section=>section.academicYear).filter(Boolean))].map(year=>`<option value="${escapeHtml(year)}" ${rosterFilters.academicYear===year?'selected':''}>${escapeHtml(year)}</option>`).join('')}</select>
              <select aria-label="Filter student sections by semester" onchange="updateStudentRosterFilter('semester',this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs"><option value="all">All semesters</option>${CURRICULUM_SEMESTERS.map(semester=>`<option value="${semester}" ${rosterFilters.semester===semester?'selected':''}>${semester}</option>`).join('')}</select>
            </div>
            <select aria-label="Choose section roster" onchange="uiState.studentsSectionFilter = this.value; renderApp();" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 w-full md:w-[32rem]">
              ${rosterSections.map(s => `<option value="${escapeHtml(s.id)}" ${selectedSection === s.id ? 'selected' : ''}>${escapeHtml(s.name || s.id)} — ${escapeHtml(s.course)} · ${escapeHtml(s.year || '')} · ${escapeHtml(s.academicYear || 'year not set')} · ${escapeHtml(s.semester || 'semester not set')}${s.status === 'inactive' ? ' · Inactive (history)' : ''}</option>`).join('') || '<option value="">No sections match</option>'}
            </select>
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 w-24">Students CSV</span>
              <button type="button" onclick="downloadRosterTemplate('${selectedSection}')" class="${BTN_GRAY}">Template</button>
              <button type="button" onclick="exportRosterCSV('${selectedSection}')" class="${BTN_BLUE}">Export</button>
              <label class="${BTN_GOLD}">Import<input type="file" accept=".csv" class="hidden" onchange="importRosterCSV(event, '${selectedSection}')" /></label>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 w-24">Grades CSV</span>
              <select onchange="uiState.csvTerm = this.value; renderApp();" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200">
                ${[['p', 'Prelim'], ['m', 'Midterm'], ['pf', 'Final (all terms)']].map(t => `<option value="${t[0]}" ${(uiState.csvTerm || 'p') === t[0] ? 'selected' : ''}>${t[1]}</option>`).join('')}
              </select>
              <button type="button" onclick="downloadGradesTemplate('${selectedSection}')" class="${BTN_GRAY}">Template</button>
              <button type="button" onclick="exportGradesCSV('${selectedSection}')" class="${BTN_BLUE}">Export</button>
              <label class="${BTN_GOLD}">Import<input type="file" accept=".csv" class="hidden" onchange="importGradesCSV(event, '${selectedSection}')" /></label>
            </div>
          </div>
        </div>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Enroll New Individual Student in ${escapeHtml(currentSecObj?.name || selectedSection)}</h2>
        ${!canEnrollHere ? `<p class="text-xs text-rose-600">${!currentSecObj ? 'Create a section before enrolling students.' : sectionFull ? 'This section is at capacity.' : !hasEnrollmentPeriod ? 'Complete the section year, academic year, and semester before enrolling students.' : 'This section or its course is inactive and cannot accept new enrollments.'}</p>` : `<p class="text-xs text-slate-500">${escapeHtml(courseCode)} · ${escapeHtml(currentSecObj.year)} · ${escapeHtml(currentSecObj.academicYear)} · ${escapeHtml(currentSecObj.semester)} · ${currentSectionCount}${Number(currentSecObj.capacity) > 0 ? ` of ${Number(currentSecObj.capacity)} seats` : ' students'}</p>`}
        <form onsubmit="handleManualStudentAdd(event, '${selectedSection}', '${courseCode}')" class="space-y-4">
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-600 dark:text-slate-400">School ID (10 digits)</label>
              <input type="text" id="mStudentId" required maxlength="10" placeholder="2026000101" class="w-full px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-mono text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Full Name</label>
              <input type="text" id="mStudentName" required placeholder="Juan Dela Cruz" class="w-full px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Student Email</label>
              <input type="email" id="mStudentEmail" required placeholder="juan.delacruz@student.ua.edu.ph" class="w-full px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Guardian Name & Email</label>
              <div class="flex gap-2">
                <input type="text" id="mGuardianName" required placeholder="Parent Name" class="w-1/2 px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
                <input type="email" id="mGuardianEmail" required placeholder="parent@example.com" class="w-1/2 px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
              </div>
            </div>
          </div>
          <div class="flex justify-end pt-2">
            <button type="submit" ${canEnrollHere ? '' : 'disabled'} class="px-5 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 disabled:opacity-50 text-white font-bold text-xs shadow-md transition-all">
              + Enroll Student
            </button>
          </div>
        </form>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Enrolled Students in ${selectedSection} (${sectionStudents.length})</h2>
          <div class="w-72">
            <input type="text" placeholder="Search student..." value="${uiState.studentsSearch}" oninput="uiState.studentsSearch = this.value; renderApp();" class="w-full px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
        </div>

        ${sectionStudents.length === 0 ? `
          <div class="text-center py-12 text-slate-500 text-xs">No students found in section <b>${selectedSection}</b>. Import a CSV roster or add a student above.</div>
        ` : `
          <div class="overflow-x-auto">
            <table class="w-full text-left text-xs">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                  <th class="py-3 px-4">Student ID & Name</th>
                  <th class="py-3 px-4">Course / Section</th>
                  <th class="py-3 px-4">Student Email</th>
                  <th class="py-3 px-4">Guardian / Parent</th>
                  <th class="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
                ${sectionStudents.map(st => `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td class="py-3 px-4">
                      <div class="font-bold text-slate-800 dark:text-slate-200">${st.name}</div>
                      <div class="text-[10px] text-slate-400 font-mono">${st.id}</div>
                    </td>
                    <td class="py-3 px-4">
                      <span class="px-2 py-0.5 rounded-md bg-brand-500/10 text-brand-600 dark:text-brand-400 font-semibold">${st.section}</span>
                    </td>
                    <td class="py-3 px-4 text-slate-600 dark:text-slate-300">${st.email}</td>
                    <td class="py-3 px-4">
                      <div class="font-semibold">${st.parent.name}</div>
                      <div class="text-[10px] text-slate-400">${st.parent.email}</div>
                    </td>
                    <td class="py-3 px-4 text-right space-x-2">
                      <button type="button" onclick="openTranscriptModal('${st.id}')" class="px-3 py-1.5 rounded-lg bg-brand-500/10 text-brand-600 dark:text-brand-400 hover:bg-brand-500 hover:text-white font-bold transition-all text-xs">
                        Transcript
                      </button>
                      ${authUser.role === 'administrator' ? `
                        <button type="button" onclick="openStudentTransfer('${encodeURIComponent(st.id)}')" class="px-3 py-1.5 rounded-lg bg-violet-500/10 text-violet-600 hover:bg-violet-500 hover:text-white font-bold transition-all text-xs">Transfer</button>
                        <button type="button" onclick="openStudentSubjectEditor('${encodeURIComponent(st.id)}')" class="px-3 py-1.5 rounded-lg bg-brand-500/10 text-brand-600 dark:text-amber-400 hover:bg-brand-500 hover:text-white font-bold transition-all text-xs">
                          Subjects
                        </button>
                        <button type="button" onclick="resetStudentPassword('${st.id}')" class="px-3 py-1.5 rounded-lg bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500 hover:text-white font-bold transition-all text-xs">
                          Password Reset
                        </button>
                      ` : ''}
                      ${authUser.role === 'administrator' ? `
                        <button type="button" onclick="deleteStudent('${st.id}')" class="px-2.5 py-1.5 rounded-lg bg-rose-500/10 text-rose-600 hover:bg-rose-500 hover:text-white font-bold transition-all text-xs">
                          Delete Account
                        </button>
                      ` : ''}
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    </div>
  `;
}

let subjectAssignmentStudentId = null;

function openStudentTransfer(encodedStudentId) {
  if (authUser?.role !== 'administrator') return showToast('Only administrators can transfer students between sections.', 'error');
  const student = appState.students.find(item => String(item.id) === decodeURIComponent(encodedStudentId));
  if (!student) return showToast('Student record not found.', 'error');
  const currentSection = appState.sections.find(section => section.id === student.section);
  const candidates = appState.sections.filter(section => {
    const course = appState.courses.find(item => item.code === section.course);
    const count = appState.students.filter(item => item.section === section.id && item.id !== student.id).length;
    const sameOffering = currentSection && section.course === currentSection.course && section.year === currentSection.year && section.academicYear === currentSection.academicYear && section.semester === currentSection.semester;
    return sameOffering && section.status !== 'inactive' && course?.status !== 'inactive' && section.year && section.academicYear && section.semester && (Number(section.capacity) <= 0 || count < Number(section.capacity));
  });
  if (!candidates.length) return showToast('There are no active sections with available capacity.', 'error');
  const root = document.getElementById('modalRoot');
  root.innerHTML = `<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70"><section class="glass-panel w-full max-w-lg rounded-2xl p-5"><h2 class="text-lg font-black">Transfer Student</h2><p class="text-xs text-slate-500 mt-1">${escapeHtml(student.name)} · current section ${escapeHtml(student.section)}. Grade records remain unchanged.</p><form onsubmit="saveStudentTransfer(event,'${encodeURIComponent(student.id)}')" class="mt-4 space-y-4"><label class="block text-xs font-bold">Destination section<select id="studentTransferTarget" required class="mt-1 w-full px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs">${candidates.map(section=>`<option value="${escapeHtml(section.id)}" ${section.id === student.section ? 'selected' : ''}>${escapeHtml(section.name || section.id)} · ${escapeHtml(section.course)} · ${escapeHtml(section.year)} · ${escapeHtml(section.academicYear || '')} · ${escapeHtml(section.semester || '')}</option>`).join('')}</select></label><div class="flex justify-end gap-2"><button type="button" onclick="closeStudentSubjectEditor()" class="px-4 py-2 rounded-xl border text-xs font-bold">Cancel</button><button class="px-4 py-2 rounded-xl bg-brand-500 text-white text-xs font-bold">Transfer</button></div></form></section></div>`;
}

async function saveStudentTransfer(event, encodedStudentId) {
  event.preventDefault();
  if (authUser?.role !== 'administrator') return;
  const studentId = decodeURIComponent(encodedStudentId);
  const student = appState.students.find(item => String(item.id) === studentId);
  const targetId = document.getElementById('studentTransferTarget').value;
  const target = appState.sections.find(item => item.id === targetId);
  if (!student || !target) return showToast('Student or destination section was not found.', 'error');
  if (student.section === target.id) return showToast('The student is already assigned to that section.', 'info');
  const course = appState.courses.find(item => item.code === target.course);
  if (target.status === 'inactive' || course?.status === 'inactive') return showToast('Choose an active section in an active course.', 'error');
  const count = appState.students.filter(item => item.section === target.id && String(item.id) !== studentId).length;
  if (Number(target.capacity) > 0 && count >= Number(target.capacity)) return showToast('The selected section has reached capacity.', 'error');
  const now = new Date().toISOString();
  const updated = { ...student, course: target.course, section: target.id, yearLevel: target.year, academicYear: target.academicYear || '', semester: target.semester || '', enrollmentStatus: 'Enrolled', enrollmentHistory: [...(student.enrollmentHistory || []), { course: student.course, section: student.section, yearLevel: student.yearLevel || '', academicYear: student.academicYear || '', semester: student.semester || '', status: 'Transferred', transferredAt: now }] };
  try {
    await syncTableToSupabase('students', studentId, updated);
    Object.assign(student, updated);
    saveState(false); closeCourseSectionModal(); renderApp();
    showToast(`Student transferred to ${target.name || target.id}. Grade history was preserved.`, 'success');
  } catch (error) { showToast(error.message || 'Student transfer could not be saved.', 'error'); }
}

function openStudentSubjectEditor(encodedStudentId) {
  if (authUser?.role !== 'administrator') return showToast('Only administrators can adjust student subjects.', 'error');
  const studentId = decodeURIComponent(encodedStudentId);
  const student = appState.students.find(item => String(item.id) === studentId);
  if (!student) return showToast('Student record not found.', 'error');
  subjectAssignmentStudentId = studentId;
  const subjects = appState.subjects.filter(subject => subject.course === student.course);
  const existingAssignments = Array.isArray(student.subjectEnrollments)
    ? student.subjectEnrollments
    : getStudentSubjects(student).map(subject => ({ subjectId: subject.id, status: 'Enrolled', source: 'Legacy' }));
  const enrolledIds = new Set(existingAssignments
    .filter(item => ['enrolled', 'completed'].includes(String(item.status || 'enrolled').toLowerCase()))
    .map(item => String(item.subjectId)));
  const root = document.getElementById('modalRoot');
  root.innerHTML = `
    <div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-sm overflow-y-auto">
      <section class="glass-panel w-full max-w-2xl rounded-3xl shadow-2xl overflow-hidden">
        <header class="flex items-center justify-between p-5 border-b border-slate-200 dark:border-slate-800"><div><h2 class="text-lg font-black text-slate-900 dark:text-white">Student Subject Enrollment</h2><p class="text-xs text-slate-500 mt-1">${escapeHtml(student.name)} • ${escapeHtml(student.course)} • ${escapeHtml(student.yearLevel || appState.sections.find(section => section.id === student.section)?.year || 'Year not set')}</p></div><button type="button" onclick="closeStudentSubjectEditor()" class="p-2 rounded-xl hover:bg-slate-200 dark:hover:bg-slate-800">✕</button></header>
        <form onsubmit="saveStudentSubjectAssignments(event)" class="p-5 space-y-4">
          <p class="text-xs text-slate-500">Adjust this student’s subject enrollments without changing the official curriculum. Removed subjects are marked dropped; existing grades are retained.</p>
          <div class="max-h-[55vh] overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800 border-y border-slate-200 dark:border-slate-800">
            ${subjects.length ? subjects.map(subject => `<label class="flex items-start gap-3 p-3 hover:bg-slate-50 dark:hover:bg-slate-900/50"><input type="checkbox" name="studentSubject" value="${escapeHtml(subject.id)}" ${enrolledIds.has(String(subject.id)) ? 'checked' : ''} class="mt-1 accent-amber-500" /><span class="flex-1"><span class="font-mono font-bold text-brand-600 dark:text-amber-400">${escapeHtml(subject.code)}</span><span class="ml-2 text-slate-700 dark:text-slate-200">${escapeHtml(subject.title)}</span><span class="block text-[10px] text-slate-500 mt-1">${escapeHtml(subject.yearLevel || 'Unassigned year')} · ${escapeHtml(subject.semester || 'Unassigned semester')} · ${escapeHtml(subject.units)} units${subject.status === 'inactive' ? ' · Inactive (historical/manual only)' : ''}</span></span></label>`).join('') : `<p class="p-6 text-center text-sm text-slate-500">No curriculum subjects exist for this program yet.</p>`}
          </div>
          <div class="flex justify-end gap-2"><button type="button" onclick="closeStudentSubjectEditor()" class="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold">Cancel</button><button type="submit" class="px-5 py-2 rounded-xl bg-brand-500 hover:bg-brand-600 text-white text-xs font-bold">Save Student Subjects</button></div>
        </form>
      </section>
    </div>`;
}

function closeStudentSubjectEditor() {
  subjectAssignmentStudentId = null;
  const root = document.getElementById('modalRoot');
  if (root) root.innerHTML = '';
}

async function saveStudentSubjectAssignments(event) {
  event.preventDefault();
  if (authUser?.role !== 'administrator' || !subjectAssignmentStudentId) return;
  const student = appState.students.find(item => String(item.id) === subjectAssignmentStudentId);
  if (!student) return showToast('Student record not found.', 'error');
  const selected = new Set([...document.querySelectorAll('input[name="studentSubject"]:checked')].map(input => input.value));
  const current = Array.isArray(student.subjectEnrollments)
    ? student.subjectEnrollments
    : getStudentSubjects(student).map(subject => ({ subjectId: subject.id, status: 'Enrolled', source: 'Legacy', createdAt: new Date().toISOString() }));
  const records = new Map(current.map(item => [String(item.subjectId), { ...item }]));
  for (const item of records.values()) {
    if (selected.has(String(item.subjectId))) {
      if (String(item.status).toLowerCase() !== 'completed') item.status = 'Enrolled';
    } else if (String(item.status).toLowerCase() !== 'completed') {
      item.status = 'Dropped';
    }
  }
  for (const subjectId of selected) {
    if (!records.has(subjectId)) records.set(subjectId, {
      subjectId,
      status: 'Enrolled',
      source: 'Manual',
      yearLevel: student.yearLevel || appState.sections.find(section => section.id === student.section)?.year || '',
      semester: getCurrentCurriculumSemester(),
      academicTerm: appState.settings?.term || '',
      createdAt: new Date().toISOString()
    });
  }
  const updated = { ...student, subjectEnrollments: [...records.values()] };
  try {
    await syncTableToSupabase('students', String(student.id), updated);
    Object.assign(student, updated);
    saveState(false);
    closeStudentSubjectEditor();
    renderApp();
    showToast('Student subject enrollments saved. Existing grade records were preserved.', 'success');
  } catch (error) {
    showToast(error.message || 'Student subjects could not be saved.', 'error');
  }
}

async function handleManualStudentAdd(e, sectionId, courseCode) {
  e.preventDefault();
  const id = document.getElementById('mStudentId').value.trim();
  const name = document.getElementById('mStudentName').value.trim();
  const email = document.getElementById('mStudentEmail').value.trim();
  const pName = document.getElementById('mGuardianName').value.trim();
  const pEmail = document.getElementById('mGuardianEmail').value.trim();

  if (!/^\d{10}$/.test(id)) {
    showToast('School ID must be exactly 10 digits.', 'error');
    return;
  }

  if (appState.students.some(s => s.id === id)) {
    showToast('Student ID already exists in database.', 'error');
    return;
  }
  if (email && appState.students.some(s => String(s.email || '').trim().toLowerCase() === email.toLowerCase())) {
    showToast('Student email already exists in the database.', 'error');
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    showToast('Enter a valid student email address.', 'error');
    return;
  }

  const newStudent = {
    id,
    name,
    course: courseCode,
    section: sectionId,
    email,
    parent: { name: pName, email: pEmail }
  };

  appState.students.push(newStudent);
  appState.grades[id] = {};
  try {
    const result = await saveStudentToSupabase(newStudent, true);
    Object.assign(newStudent, result?.student || {});
    saveState(false);
    renderApp();
    if (result?.temporaryPassword) {
      window.prompt(
        `Student account created. Copy this one-time password, then share it through an approved secure channel.\n${name} (${id})`,
        result.temporaryPassword
      );
    }
    showToast(`Successfully enrolled ${name} into ${sectionId}!`, 'success');
  } catch (error) {
    appState.students = appState.students.filter(s => s.id !== id);
    delete appState.grades[id];
    showToast(error.message || 'Enrollment failed. The unsaved student was not added.', 'error');
  }
}

async function resetStudentPassword(id) {
  const st = appState.students.find(s => s.id === id);
  if (!st) return;
  if (authUser?.role !== 'administrator') {
    showToast('Only administrators can send student password reset emails.', 'error');
    return;
  }
  if (!confirm(`Send a password reset email to ${st.name} at ${st.email}?`)) return;

  const session = getAuthSession();
  if (!session?.accessToken) {
    showToast('Please sign in again before requesting a password reset.', 'error');
    return;
  }

  try {
    const response = await fetch('/api/auth/request-password-reset', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.accessToken}`
      },
      body: JSON.stringify({ studentId: String(id) })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Could not send the password reset email.');
    showToast(`Password reset email sent to ${st.email}.`, 'success');
  } catch (error) {
    showToast(error.message || 'Could not send the password reset email.', 'error');
  }
}

async function deleteStudent(id) {
  if (!confirm(`Permanently delete ${id}, their grades, profile, and Supabase sign-in account? This cannot be undone.`)) return;

  try {
    const session = getAuthSession();
    if (!session?.accessToken) throw new Error('Please sign in again before deleting student accounts.');
    const response = await fetch('/api/auth/delete-student', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.accessToken}`
      },
      body: JSON.stringify({ studentId: id })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(result.error || `Student account deletion failed (${response.status}).`);
      error.statusCode = response.status;
      throw error;
    }
  } catch (error) {
    showToast(error.message || 'The student account could not be deleted.', 'error');
    return;
  }

  appState.students = appState.students.filter(s => s.id !== id);
  delete appState.grades[id];
  // The remote student and grade rows were already deleted explicitly above.
  // Persist the UI state locally without resyncing every table (which could
  // reinsert unrelated rows or surface unrelated schema errors, such as log).
  sanitizeSensitiveState(appState);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(appState));
  } catch (storageError) {
    console.error('Storage write error:', storageError);
  }
  renderApp();
  showToast('Student account, profile, student record, and grades deleted.', 'success');
}

/* ==========================================================================
   10. COURSES & SECTIONS MANAGEMENT PAGE
   ========================================================================== */
function renderCoursesSectionsPage() {
  if (authUser?.role !== 'administrator') return '<div class="glass-panel p-6 rounded-2xl">Only administrators can manage courses and sections.</div>';
  const cf = uiState.courseFilters, sf = uiState.sectionFilters;
  const activeCourses = appState.courses.filter(course => course.status !== 'inactive');
  const activeSections = appState.sections.filter(section => section.status !== 'inactive');
  const counts = { courses: appState.courses.length, activeCourses: activeCourses.length, sections: appState.sections.length, activeSections: activeSections.length };
  const field = 'px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100';
  const option = (value, label, selected) => `<option value="${escapeHtml(value)}" ${selected ? 'selected' : ''}>${escapeHtml(label)}</option>`;
  const filteredCourses = appState.courses.filter(course =>
    (cf.status === 'all' || (course.status === 'inactive' ? 'inactive' : 'active') === cf.status) &&
    (cf.department === 'all' || (course.department || 'Unassigned') === cf.department) &&
    `${course.code} ${course.name} ${course.department || ''}`.toLowerCase().includes(cf.search.toLowerCase())
  );
  const filteredSections = appState.sections.filter(section =>
    (sf.course === 'all' || section.course === sf.course) &&
    (sf.year === 'all' || section.year === sf.year) &&
    (sf.academicYear === 'all' || (section.academicYear || '') === sf.academicYear) &&
    (sf.semester === 'all' || (section.semester || '') === sf.semester) &&
    (sf.status === 'all' || (section.status === 'inactive' ? 'inactive' : 'active') === sf.status) &&
    `${section.name || section.id} ${section.course} ${section.year} ${section.academicYear || ''}`.toLowerCase().includes(sf.search.toLowerCase())
  );
  const departments = [...new Set(appState.courses.map(course => course.department || 'Unassigned'))];
  const years = [...new Set(appState.sections.map(section => section.year).filter(Boolean))];
  const academicYears = [...new Set(appState.sections.map(section => section.academicYear).filter(Boolean))];
  const courseRows = filteredCourses.map(course => {
    const subjectCount = appState.subjects.filter(subject => subject.course === course.code).length;
    const sectionCount = appState.sections.filter(section => section.course === course.code).length;
    const studentCount = appState.students.filter(student => student.course === course.code).length;
    const inactive = course.status === 'inactive';
    const key = encodeURIComponent(course.code);
    return `<tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40"><td class="p-3 font-mono font-bold text-brand-600 dark:text-amber-400">${escapeHtml(course.code)}</td><td class="p-3"><div class="font-semibold">${escapeHtml(course.name)}</div><div class="text-[10px] text-slate-500">${escapeHtml(course.department || 'Department not set')} · ${Number(course.duration) || '—'} years</div></td><td class="p-3 text-center">${subjectCount}</td><td class="p-3 text-center">${sectionCount}</td><td class="p-3 text-center">${studentCount}</td><td class="p-3"><span class="px-2 py-1 rounded-full text-[10px] font-bold ${inactive ? 'bg-slate-200 text-slate-600' : 'bg-emerald-500/10 text-emerald-700'}">${inactive ? 'Inactive' : 'Active'}</span></td><td class="p-3 text-right whitespace-nowrap"><button onclick="openCourseView('${key}')" class="font-bold text-slate-500 mr-2">View</button><button onclick="openCourseEditor('${key}')" class="font-bold text-brand-600 mr-2">Edit</button><button onclick="toggleCourseStatus('${key}')" class="font-bold ${inactive ? 'text-emerald-600' : 'text-rose-600'}">${inactive ? 'Activate' : 'Deactivate'}</button></td></tr>`;
  }).join('');
  const sectionRows = filteredSections.map(section => {
    const studentList = appState.students.filter(student => student.section === section.id);
    const adviser = appState.teachers.find(teacher => (teacher.username || teacher.id) === section.adviserId);
    const isFull = Number.isInteger(Number(section.capacity)) && Number(section.capacity) > 0 && studentList.length >= Number(section.capacity);
    const inactive = section.status === 'inactive';
    const key = encodeURIComponent(section.id);
    return `<tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40"><td class="p-3 font-semibold">${escapeHtml(section.name || section.id)}<div class="font-mono text-[10px] text-slate-500">${escapeHtml(section.id)}</div></td><td class="p-3">${escapeHtml(section.course)}</td><td class="p-3">${escapeHtml(section.year || '—')}</td><td class="p-3">${escapeHtml(section.academicYear || '—')}</td><td class="p-3">${escapeHtml(section.semester || '—')}</td><td class="p-3">${escapeHtml(adviser?.name || (section.adviserId ? 'Unavailable teacher' : 'Not assigned'))}</td><td class="p-3 text-center ${isFull ? 'text-rose-600 font-bold' : ''}">${studentList.length}${Number(section.capacity) > 0 ? ` / ${Number(section.capacity)}` : ' / ∞'}${isFull ? '<div class="text-[10px]">Full</div>' : ''}</td><td class="p-3"><span class="px-2 py-1 rounded-full text-[10px] font-bold ${inactive ? 'bg-slate-200 text-slate-600' : 'bg-emerald-500/10 text-emerald-700'}">${inactive ? 'Inactive' : 'Active'}</span></td><td class="p-3 text-right whitespace-nowrap"><button onclick="openSectionView('${key}')" class="font-bold text-slate-500 mr-2">Students</button><button onclick="openSectionEditor('${key}')" class="font-bold text-brand-600 mr-2">Edit</button><button onclick="toggleSectionStatus('${key}')" class="font-bold ${inactive ? 'text-emerald-600' : 'text-rose-600'}">${inactive ? 'Activate' : 'Deactivate'}</button></td></tr>`;
  }).join('');
  return `<div class="space-y-6">
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3"><div><h1 class="text-xl font-black text-slate-800 dark:text-slate-100">Courses & Sections</h1><p class="mt-1 text-xs text-slate-500">Manage academic programs and their section offerings. Existing relationships and grade history remain linked to stable IDs.</p></div></div>
    <div class="grid grid-cols-2 xl:grid-cols-4 gap-3">${[['Courses', counts.courses], ['Active courses', counts.activeCourses], ['Sections', counts.sections], ['Active sections', counts.activeSections]].map(([label, value]) => `<div class="glass-panel p-4 rounded-2xl"><p class="text-[10px] uppercase font-extrabold tracking-wider text-slate-500">${label}</p><p class="text-2xl font-black text-brand-600 dark:text-amber-400 mt-2">${value}</p></div>`).join('')}</div>
    <section class="glass-panel p-5 sm:p-6 rounded-2xl space-y-4"><div class="flex flex-col sm:flex-row justify-between gap-3"><div><h2 class="text-base font-black">Academic Courses</h2><p class="text-xs text-slate-500 mt-1">Programs remain available for historical records after deactivation.</p></div><button onclick="openCourseEditor()" class="px-4 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 text-white text-xs font-bold">+ Add Course</button></div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3"><input aria-label="Search courses" placeholder="Search code, name, department" value="${escapeHtml(cf.search)}" oninput="updateCourseFilter('search',this.value)" class="${field}"/><select aria-label="Filter course status" onchange="updateCourseFilter('status',this.value)" class="${field}">${option('all','All statuses',cf.status==='all')}${option('active','Active',cf.status==='active')}${option('inactive','Inactive',cf.status==='inactive')}</select><select aria-label="Filter course department" onchange="updateCourseFilter('department',this.value)" class="${field}">${option('all','All departments',cf.department==='all')}${departments.map(item=>option(item,item,cf.department===item)).join('')}</select></div>
      <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800"><table class="w-full min-w-[900px] text-left text-xs"><thead class="bg-slate-50 dark:bg-slate-900 text-slate-500 uppercase text-[10px]"><tr><th class="p-3">Code</th><th class="p-3">Program</th><th class="p-3 text-center">Subjects</th><th class="p-3 text-center">Sections</th><th class="p-3 text-center">Students</th><th class="p-3">Status</th><th class="p-3 text-right">Actions</th></tr></thead><tbody class="divide-y divide-slate-100 dark:divide-slate-800">${courseRows || '<tr><td colspan="7" class="p-8 text-center text-slate-500">No courses match these filters.</td></tr>'}</tbody></table></div>
    </section>
    <section class="glass-panel p-5 sm:p-6 rounded-2xl space-y-4"><div class="flex flex-col sm:flex-row justify-between gap-3"><div><h2 class="text-base font-black">Sections</h2><p class="text-xs text-slate-500 mt-1">A section connects one program, year, academic year, and semester to its roster.</p></div><button onclick="openSectionEditor()" class="px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold" ${activeCourses.length ? '' : 'disabled title="Create an active course first"'}>+ Add Section</button></div>
      <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-6 gap-3"><input aria-label="Search sections" placeholder="Search sections" value="${escapeHtml(sf.search)}" oninput="updateSectionFilter('search',this.value)" class="${field}"/><select aria-label="Filter section course" onchange="updateSectionFilter('course',this.value)" class="${field}">${option('all','All courses',sf.course==='all')}${appState.courses.map(course=>option(course.code,`${course.code} — ${course.name}`,sf.course===course.code)).join('')}</select><select aria-label="Filter section year" onchange="updateSectionFilter('year',this.value)" class="${field}">${option('all','All years',sf.year==='all')}${years.map(year=>option(year,year,sf.year===year)).join('')}</select><select aria-label="Filter section academic year" onchange="updateSectionFilter('academicYear',this.value)" class="${field}">${option('all','All academic years',sf.academicYear==='all')}${academicYears.map(value=>option(value,value,sf.academicYear===value)).join('')}</select><select aria-label="Filter section semester" onchange="updateSectionFilter('semester',this.value)" class="${field}">${option('all','All semesters',sf.semester==='all')}${CURRICULUM_SEMESTERS.map(value=>option(value,value,sf.semester===value)).join('')}</select><select aria-label="Filter section status" onchange="updateSectionFilter('status',this.value)" class="${field}">${option('all','All statuses',sf.status==='all')}${option('active','Active',sf.status==='active')}${option('inactive','Inactive',sf.status==='inactive')}</select></div>
      <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800"><table class="w-full min-w-[1150px] text-left text-xs"><thead class="bg-slate-50 dark:bg-slate-900 text-slate-500 uppercase text-[10px]"><tr><th class="p-3">Section</th><th class="p-3">Course</th><th class="p-3">Year</th><th class="p-3">Academic year</th><th class="p-3">Semester</th><th class="p-3">Adviser</th><th class="p-3 text-center">Roster / capacity</th><th class="p-3">Status</th><th class="p-3 text-right">Actions</th></tr></thead><tbody class="divide-y divide-slate-100 dark:divide-slate-800">${sectionRows || '<tr><td colspan="9" class="p-8 text-center text-slate-500">No sections match these filters.</td></tr>'}</tbody></table></div>
    </section>
  </div>`;
}

function updateCourseFilter(key, value) { uiState.courseFilters[key] = value; renderApp(); }
function updateSectionFilter(key, value) { uiState.sectionFilters[key] = value; renderApp(); }

function makeSectionId(course, name) {
  let suffix = String(name).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '');
  const prefix = `${String(course).toUpperCase()}-`;
  if (suffix.startsWith(prefix)) suffix = suffix.slice(prefix.length);
  if (!suffix) suffix = 'SECTION';
  return `${course}-${suffix}`;
}

function openCourseEditor(encodedCode = '') {
  if (authUser?.role !== 'administrator') return showToast('Only administrators can manage courses.', 'error');
  const course = encodedCode ? appState.courses.find(item => item.code === decodeURIComponent(encodedCode)) : null;
  if (encodedCode && !course) return showToast('Course not found.', 'error');
  const root = document.getElementById('modalRoot');
  const input = 'w-full px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs';
  root.innerHTML = `<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70"><section class="glass-panel w-full max-w-xl rounded-2xl p-5 sm:p-6"><h2 class="text-lg font-black">${course ? 'Edit Course' : 'Add Course'}</h2><form onsubmit="saveCourse(event,'${encodeURIComponent(course?.code || '')}')" class="mt-5 grid sm:grid-cols-2 gap-4"><label class="space-y-1 text-xs font-bold">Course Code<input id="courseCode" required maxlength="20" value="${escapeHtml(course?.code || '')}" ${course ? 'readonly' : ''} class="${input} ${course ? 'opacity-70' : ''}"/></label><label class="space-y-1 text-xs font-bold">Course Name<input id="courseName" required maxlength="120" value="${escapeHtml(course?.name || '')}" class="${input}"/></label><label class="space-y-1 text-xs font-bold">Department (optional)<input id="courseDepartment" maxlength="100" value="${escapeHtml(course?.department || '')}" class="${input}"/></label><label class="space-y-1 text-xs font-bold">Program duration (years)<input id="courseDuration" type="number" min="1" max="10" step="1" value="${escapeHtml(course?.duration || '')}" class="${input}"/></label><label class="space-y-1 text-xs font-bold sm:col-span-2">Description<textarea id="courseDescription" maxlength="1000" rows="3" class="${input}">${escapeHtml(course?.description || '')}</textarea></label><label class="space-y-1 text-xs font-bold">Status<select id="courseStatus" class="${input}"><option value="active" ${course?.status !== 'inactive' ? 'selected' : ''}>Active</option><option value="inactive" ${course?.status === 'inactive' ? 'selected' : ''}>Inactive</option></select></label><div class="sm:col-span-2 flex justify-end gap-2"><button type="button" onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Cancel</button><button class="px-5 py-2 rounded-xl bg-brand-500 text-white text-xs font-bold">Save Course</button></div></form></section></div>`;
}

function closeCourseSectionModal() { const root = document.getElementById('modalRoot'); if (root) root.innerHTML = ''; }

async function saveCourse(event, encodedExistingCode = '') {
  event.preventDefault();
  if (authUser?.role !== 'administrator') return;
  const existingCode = encodedExistingCode ? decodeURIComponent(encodedExistingCode) : '';
  const code = document.getElementById('courseCode').value.trim().toUpperCase();
  const name = document.getElementById('courseName').value.trim();
  const department = document.getElementById('courseDepartment').value.trim();
  const durationText = document.getElementById('courseDuration').value.trim();
  const duration = durationText ? Number(durationText) : null;
  if (!/^[A-Z0-9][A-Z0-9-]{1,19}$/.test(code)) return showToast('Course code must be 2–20 letters, numbers, or hyphens.', 'error');
  if (!name) return showToast('Course name is required.', 'error');
  if (durationText && (!Number.isInteger(duration) || duration < 1 || duration > 10)) return showToast('Program duration must be a whole number from 1 to 10 years.', 'error');
  if (appState.courses.some(item => item.code.toLowerCase() === code.toLowerCase() && item.code !== existingCode)) return showToast('That course code already exists.', 'error');
  const prior = appState.courses.find(item => item.code === existingCode);
  const saved = { ...(prior || {}), code: existingCode || code, name, description: document.getElementById('courseDescription').value.trim(), department, duration, status: document.getElementById('courseStatus').value, ...(!prior ? { createdAt: new Date().toISOString() } : {}) };
  try {
    await syncTableToSupabase('courses', saved.code, saved);
    if (prior) Object.assign(prior, saved); else appState.courses.push(saved);
    saveState(false); closeCourseSectionModal(); renderApp(); showToast(prior ? 'Course updated.' : 'Course added.', 'success');
  } catch (error) { showToast(error.message || 'Course could not be saved. Your entries remain open.', 'error'); }
}

function openCourseView(encodedCode) {
  const course = appState.courses.find(item => item.code === decodeURIComponent(encodedCode));
  if (!course) return showToast('Course not found.', 'error');
  const subjects = appState.subjects.filter(subject => subject.course === course.code);
  const sections = appState.sections.filter(section => section.course === course.code);
  const students = appState.students.filter(student => student.course === course.code);
  const list = (title, entries) => `<div><h3 class="text-xs font-black uppercase text-slate-500">${title} (${entries.length})</h3><div class="mt-2 text-xs space-y-1 max-h-32 overflow-auto">${entries.map(item => `<div>${escapeHtml(item.title || item.name || item.id)}</div>`).join('') || '<div class="text-slate-400">None</div>'}</div></div>`;
  document.getElementById('modalRoot').innerHTML = `<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70"><section class="glass-panel w-full max-w-xl rounded-2xl p-5 sm:p-6 space-y-4"><div><h2 class="text-lg font-black">${escapeHtml(course.code)} — ${escapeHtml(course.name)}</h2><p class="text-xs text-slate-500">${escapeHtml(course.description || 'No description')} · ${escapeHtml(course.department || 'Department not set')} · ${course.status === 'inactive' ? 'Inactive' : 'Active'}</p></div><div class="grid sm:grid-cols-3 gap-4">${list('Curriculum subjects',subjects)}${list('Sections',sections)}${list('Students',students)}</div><div class="flex justify-end"><button onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Close</button></div></section></div>`;
}

async function toggleCourseStatus(encodedCode) {
  if (authUser?.role !== 'administrator') return;
  const course = appState.courses.find(item => item.code === decodeURIComponent(encodedCode));
  if (!course) return;
  const status = course.status === 'inactive' ? 'active' : 'inactive';
  if (status === 'inactive' && !confirm(`Deactivate ${course.code}? Existing sections, students, subjects, and grades will be preserved.`)) return;
  const updated = { ...course, status };
  try { await syncTableToSupabase('courses', course.code, updated); Object.assign(course, updated); saveState(false); renderApp(); showToast(`Course ${status}. Existing academic records remain intact.`, 'success'); }
  catch (error) { showToast(error.message || 'Course status could not be saved.', 'error'); }
}

function openSectionEditor(encodedId = '') {
  if (authUser?.role !== 'administrator') return showToast('Only administrators can manage sections.', 'error');
  const section = encodedId ? appState.sections.find(item => item.id === decodeURIComponent(encodedId)) : null;
  if (encodedId && !section) return showToast('Section not found.', 'error');
  const activeCourses = appState.courses.filter(course => course.status !== 'inactive' || course.code === section?.course);
  const input = 'w-full px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs';
  const years = [...new Set([...CURRICULUM_YEAR_LEVELS, ...(appState.sections || []).map(item => item.year).filter(Boolean)])];
  document.getElementById('modalRoot').innerHTML = `<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 overflow-y-auto"><section class="glass-panel w-full max-w-2xl rounded-2xl p-5 sm:p-6 my-5"><h2 class="text-lg font-black">${section ? 'Edit Section' : 'Add Section'}</h2><form onsubmit="saveSection(event,'${encodeURIComponent(section?.id || '')}')" class="mt-5 grid sm:grid-cols-2 gap-4"><label class="space-y-1 text-xs font-bold">Section Name<input id="sectionName" required maxlength="80" value="${escapeHtml(section?.name || section?.id || '')}" class="${input}" placeholder="BSIT 1A"/></label><label class="space-y-1 text-xs font-bold">Course<select id="sectionCourse" required class="${input}">${activeCourses.map(course=>`<option value="${escapeHtml(course.code)}" ${course.code === (section?.course || activeCourses[0]?.code) ? 'selected' : ''}>${escapeHtml(course.code)} — ${escapeHtml(course.name)}</option>`).join('')}</select></label><label class="space-y-1 text-xs font-bold">Year level<select id="sectionYear" required class="${input}">${years.map(year=>`<option value="${escapeHtml(year)}" ${year === section?.year ? 'selected' : ''}>${escapeHtml(year)}</option>`).join('')}</select></label><label class="space-y-1 text-xs font-bold">Academic year<input id="sectionAcademicYear" required maxlength="20" value="${escapeHtml(section?.academicYear || '')}" placeholder="2026-2027" class="${input}"/></label><label class="space-y-1 text-xs font-bold">Semester<select id="sectionSemester" required class="${input}">${CURRICULUM_SEMESTERS.map(value=>`<option value="${value}" ${value === section?.semester ? 'selected' : ''}>${value}</option>`).join('')}</select></label><label class="space-y-1 text-xs font-bold">Section adviser<select id="sectionAdviser" class="${input}"><option value="">Not assigned</option>${appState.teachers.map(teacher=>{const id=teacher.username||teacher.id;return `<option value="${escapeHtml(id)}" ${id === section?.adviserId ? 'selected' : ''}>${escapeHtml(teacher.name || id)} (${escapeHtml(id)})</option>`}).join('')}</select></label><label class="space-y-1 text-xs font-bold">Maximum capacity<input id="sectionCapacity" type="number" min="1" max="1000" step="1" value="${escapeHtml(section?.capacity ?? '')}" placeholder="Optional" class="${input}"/><span class="block text-[10px] text-slate-500">Leave blank for no capacity limit.</span></label><label class="space-y-1 text-xs font-bold">Status<select id="sectionStatus" class="${input}"><option value="active" ${section?.status !== 'inactive' ? 'selected' : ''}>Active</option><option value="inactive" ${section?.status === 'inactive' ? 'selected' : ''}>Inactive</option></select></label><div class="sm:col-span-2 flex justify-end gap-2"><button type="button" onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Cancel</button><button class="px-5 py-2 rounded-xl bg-brand-500 text-white text-xs font-bold" ${activeCourses.length ? '' : 'disabled'}>Save Section</button></div></form></section></div>`;
}

async function saveSection(event, encodedExistingId = '') {
  event.preventDefault();
  if (authUser?.role !== 'administrator') return;
  const existingId = encodedExistingId ? decodeURIComponent(encodedExistingId) : '';
  const prior = appState.sections.find(item => item.id === existingId);
  const name = document.getElementById('sectionName').value.trim();
  const course = document.getElementById('sectionCourse').value;
  const year = document.getElementById('sectionYear').value;
  const academicYear = document.getElementById('sectionAcademicYear').value.trim().replace(/\s*[-–]\s*/, '-');
  const semester = document.getElementById('sectionSemester').value;
  const capacityText = document.getElementById('sectionCapacity').value.trim();
  const capacity = capacityText ? Number(capacityText) : null;
  const adviserId = document.getElementById('sectionAdviser').value || null;
  const status = document.getElementById('sectionStatus').value;
  const courseRecord = appState.courses.find(item => item.code === course);
  if (!name) return showToast('Section name is required.', 'error');
  if (!courseRecord || (courseRecord.status === 'inactive' && courseRecord.code !== prior?.course)) return showToast('Choose an active course.', 'error');
  if (!year) return showToast('Year level is required.', 'error');
  if (!/^\d{4}\s*[-–]\s*\d{4}$/.test(academicYear) || Number(academicYear.slice(0, 4)) + 1 !== Number(academicYear.slice(-4))) return showToast('Enter an academic year such as 2026-2027.', 'error');
  if (!CURRICULUM_SEMESTERS.includes(semester)) return showToast('Choose a valid semester.', 'error');
  if (capacityText && (!Number.isInteger(capacity) || capacity < 1 || capacity > 1000)) return showToast('Capacity must be a whole number from 1 to 1000.', 'error');
  if (adviserId && !appState.teachers.some(teacher => (teacher.username || teacher.id) === adviserId)) return showToast('Choose an existing teacher as adviser.', 'error');
  if (status === 'active' && courseRecord?.status === 'inactive') return showToast('Activate the associated course before activating this section.', 'error');
  const sectionId = prior?.id || makeSectionId(course, name);
  const currentCount = appState.students.filter(student => student.section === sectionId).length;
  if (prior && currentCount && (prior.course !== course || prior.year !== year || (prior.academicYear && prior.academicYear !== academicYear) || (prior.semester && prior.semester !== semester))) {
    return showToast('This section has students. Its course and academic period are locked to preserve enrollment history.', 'error');
  }
  const duplicate = appState.sections.some(item => item.id !== prior?.id && item.course === course && item.year === year && item.academicYear === academicYear && item.semester === semester && String(item.name || item.id).toLowerCase() === name.toLowerCase());
  if (duplicate || appState.sections.some(item => item.id !== prior?.id && item.id === sectionId)) return showToast('A section with this name already exists for the same course, year, academic year, and semester.', 'error');
  if (capacity && capacity < currentCount) return showToast(`Capacity cannot be lower than the ${currentCount} students already assigned.`, 'error');
  const adviserHistory = Array.isArray(prior?.adviserHistory) ? [...prior.adviserHistory] : [];
  if (prior && (prior.adviserId || null) !== adviserId) adviserHistory.push({ adviserId: prior.adviserId || null, replacedBy: adviserId, changedAt: new Date().toISOString() });
  const configurationHistory = Array.isArray(prior?.configurationHistory) ? [...prior.configurationHistory] : [];
  if (prior && (prior.course !== course || prior.year !== year || prior.academicYear !== academicYear || prior.semester !== semester)) configurationHistory.push({ course: prior.course, year: prior.year, academicYear: prior.academicYear || '', semester: prior.semester || '', changedAt: new Date().toISOString() });
  const saved = { ...(prior || {}), id: sectionId, name, course, year, academicYear, semester, adviserId, adviserHistory, configurationHistory, capacity, status, ...(!prior ? { createdAt: new Date().toISOString() } : {}) };
  try { await syncTableToSupabase('sections', sectionId, saved); if (prior) Object.assign(prior, saved); else appState.sections.push(saved); saveState(false); closeCourseSectionModal(); renderApp(); showToast(prior ? 'Section updated.' : 'Section created.', 'success'); }
  catch (error) { showToast(error.message || 'Section could not be saved. Your entries remain open.', 'error'); }
}

function openSectionView(encodedId) {
  const section = appState.sections.find(item => item.id === decodeURIComponent(encodedId));
  if (!section) return showToast('Section not found.', 'error');
  const adviser = appState.teachers.find(item => (item.username || item.id) === section.adviserId);
  const students = appState.students.filter(item => item.section === section.id);
  document.getElementById('modalRoot').innerHTML = `<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70"><section class="glass-panel w-full max-w-2xl rounded-2xl p-5 sm:p-6"><h2 class="text-lg font-black">${escapeHtml(section.name || section.id)} — Student Roster</h2><p class="text-xs text-slate-500 mt-1">${escapeHtml(section.course)} · ${escapeHtml(section.year)} · ${escapeHtml(section.academicYear || 'Academic year not set')} · ${escapeHtml(section.semester || 'Semester not set')} · Adviser: ${escapeHtml(adviser?.name || 'Not assigned')}</p><div class="max-h-[55vh] overflow-auto mt-4 divide-y">${students.map(student=>`<div class="py-2 text-xs"><b>${escapeHtml(student.id)}</b> — ${escapeHtml(student.name)}</div>`).join('') || '<p class="py-8 text-center text-xs text-slate-500">No students in this section.</p>'}</div><div class="flex justify-end mt-4"><button onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Close</button></div></section></div>`;
}

async function toggleSectionStatus(encodedId) {
  if (authUser?.role !== 'administrator') return;
  const section = appState.sections.find(item => item.id === decodeURIComponent(encodedId));
  if (!section) return;
  const status = section.status === 'inactive' ? 'active' : 'inactive';
  if (status === 'inactive' && !confirm(`Deactivate ${section.name || section.id}? Existing students and grade history will be preserved.`)) return;
  const course = appState.courses.find(item => item.code === section.course);
  if (status === 'active' && course?.status === 'inactive') return showToast('Activate the associated course before reactivating this section.', 'error');
  const updated = { ...section, status };
  try { await syncTableToSupabase('sections', section.id, updated); Object.assign(section, updated); saveState(false); renderApp(); showToast(`Section ${status}. Existing student and grade records were preserved.`, 'success'); }
  catch (error) { showToast(error.message || 'Section status could not be saved.', 'error'); }
}

function handleAddCourse(event) { openCourseEditor(); if (event?.preventDefault) event.preventDefault(); }
function handleAddSection(event) { openSectionEditor(); if (event?.preventDefault) event.preventDefault(); }
function handleRemoveSection(id) { toggleSectionStatus(encodeURIComponent(id)); }

/* ==========================================================================
   11. CURRICULUM SUBJECTS PAGE
   ========================================================================== */
function renderSubjectsPage() {
  if (!appState.courses.length) {
    return `<div class="glass-panel p-8 rounded-2xl text-center text-sm text-slate-500">Add an academic program in Courses &amp; Sections before creating its curriculum.</div>`;
  }
  const filters = uiState.curriculumFilters;
  const allSubjects = appState.subjects || [];
  const activeCount = allSubjects.filter(subject => subject.status !== 'inactive').length;
  const inactiveCount = allSubjects.length - activeCount;
  const programsWithSubjects = new Set(allSubjects.map(subject => subject.course)).size;
  const years = getYearLevelOptions();
  const matching = allSubjects.filter(subject => {
    if (filters.course !== 'all' && subject.course !== filters.course) return false;
    if (filters.yearLevel !== 'all' && (filters.yearLevel === 'unassigned' ? !!subject.yearLevel : subject.yearLevel !== filters.yearLevel)) return false;
    if (filters.semester !== 'all' && (filters.semester === 'unassigned' ? !!subject.semester : subject.semester !== filters.semester)) return false;
    const status = subject.status === 'inactive' ? 'inactive' : 'active';
    if (filters.status !== 'all' && status !== filters.status) return false;
    const needle = String(filters.search || '').trim().toLowerCase();
    return !needle || `${subject.code} ${subject.title}`.toLowerCase().includes(needle);
  });
  const field = 'px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100';
  const option = (value, label, selected) => `<option value="${escapeHtml(value)}" ${selected ? 'selected' : ''}>${escapeHtml(label)}</option>`;

  return `
    <div class="space-y-6">
      <div class="grid grid-cols-2 xl:grid-cols-4 gap-3">
        ${[
          ['Programs with curricula', programsWithSubjects],
          ['Curriculum subjects', allSubjects.length],
          ['Active subjects', activeCount],
          ['Inactive subjects', inactiveCount]
        ].map(([label, value]) => `<div class="glass-panel p-5 rounded-2xl"><p class="text-[10px] uppercase font-extrabold tracking-wider text-slate-500">${label}</p><p class="text-2xl font-black text-brand-600 dark:text-amber-400 mt-2">${value}</p></div>`).join('')}
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-5">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h1 class="text-xl font-black text-slate-800 dark:text-slate-100">Curriculum Subjects</h1>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Organize each program’s subjects by year and semester. Existing grades remain linked to their subject IDs.</p>
          </div>
          <button type="button" onclick="openSubjectEditor()" class="px-4 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold text-xs shadow-md">+ Add Curriculum Subject</button>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3" aria-label="Choose an academic program">
          ${appState.courses.map(course => {
            const selected = filters.course === course.code;
            const courseSubjects = allSubjects.filter(subject => subject.course === course.code);
            const encodedCourse = encodeURIComponent(course.code);
            return `<button type="button" aria-pressed="${selected}" onclick="updateCurriculumFilter('course','${encodedCourse}')" class="text-left rounded-2xl border p-4 transition ${selected ? 'border-amber-400 bg-amber-500/10 ring-2 ring-amber-400/30' : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/60 hover:border-brand-400 dark:hover:border-amber-400'}">
              <span class="flex items-start justify-between gap-3"><span><span class="block text-sm font-black text-slate-900 dark:text-white">${escapeHtml(course.code)}</span><span class="block text-xs text-slate-500 dark:text-slate-400 mt-1">${escapeHtml(course.name)}</span></span><span class="shrink-0 rounded-full px-2.5 py-1 text-[10px] font-extrabold ${selected ? 'bg-amber-500 text-slate-950' : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300'}">${courseSubjects.length} subject${courseSubjects.length === 1 ? '' : 's'}</span></span>
              <span class="block mt-3 text-[11px] font-bold ${selected ? 'text-amber-700 dark:text-amber-300' : 'text-brand-600 dark:text-slate-400'}">${selected ? 'Currently viewing subjects' : 'Click to view subjects'} →</span>
            </button>`;
          }).join('')}
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3">
          <select aria-label="Filter by program" onchange="updateCurriculumFilter('course', this.value)" class="${field}">
            ${option('all', 'All Programs', filters.course === 'all')}
            ${appState.courses.map(course => option(course.code, `${course.code} — ${course.name}`, filters.course === course.code)).join('')}
          </select>
          <select aria-label="Filter by year" onchange="updateCurriculumFilter('yearLevel', this.value)" class="${field}">
            ${option('all', 'All Year Levels', filters.yearLevel === 'all')}
            ${years.map(year => option(year, year, filters.yearLevel === year)).join('')}
            ${option('unassigned', 'Needs curriculum details', filters.yearLevel === 'unassigned')}
          </select>
          <select aria-label="Filter by semester" onchange="updateCurriculumFilter('semester', this.value)" class="${field}">
            ${option('all', 'All Semesters', filters.semester === 'all')}
            ${CURRICULUM_SEMESTERS.map(semester => option(semester, semester, filters.semester === semester)).join('')}
            ${option('unassigned', 'Needs curriculum details', filters.semester === 'unassigned')}
          </select>
          <select aria-label="Filter by status" onchange="updateCurriculumFilter('status', this.value)" class="${field}">
            ${option('all', 'All Statuses', filters.status === 'all')}
            ${option('active', 'Active', filters.status === 'active')}
            ${option('inactive', 'Inactive', filters.status === 'inactive')}
          </select>
          <input type="search" aria-label="Search subjects" placeholder="Search code or title…" value="${escapeHtml(filters.search)}" oninput="updateCurriculumFilter('search', this.value)" class="${field}" />
        </div>

        <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
          <table class="w-full min-w-[1050px] text-left text-xs">
            <thead><tr class="bg-slate-50 dark:bg-slate-900/70 text-slate-500 uppercase font-extrabold text-[10px]">
              <th class="p-3">Subject Code</th><th class="p-3">Subject Title</th><th class="p-3">Program</th><th class="p-3">Year</th><th class="p-3">Semester</th><th class="p-3 text-center">Units</th><th class="p-3">Status</th><th class="p-3 text-right">Actions</th>
            </tr></thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
              ${matching.length ? matching.map(subject => {
                const encodedId = encodeURIComponent(subject.id);
                const inactive = subject.status === 'inactive';
                const prereqCount = (subject.prerequisites || []).length;
                return `<tr class="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                  <td class="p-3 font-mono font-bold text-brand-600 dark:text-amber-400">${escapeHtml(subject.code)}</td>
                  <td class="p-3 font-semibold text-slate-800 dark:text-slate-200">${escapeHtml(subject.title)}${prereqCount ? `<div class="text-[10px] text-slate-400 mt-1">${prereqCount} prerequisite${prereqCount > 1 ? 's' : ''}</div>` : ''}</td>
                  <td class="p-3">${escapeHtml(subject.course)}</td><td class="p-3">${escapeHtml(subject.yearLevel || 'Unassigned')}</td><td class="p-3">${escapeHtml(subject.semester || 'Unassigned')}</td>
                  <td class="p-3 text-center font-mono">${escapeHtml(subject.units)}</td>
                  <td class="p-3"><span class="px-2 py-1 rounded-full text-[10px] font-bold ${inactive ? 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-300' : 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'}">${inactive ? 'Inactive' : 'Active'}</span></td>
                  <td class="p-3 text-right whitespace-nowrap"><button type="button" onclick="openSubjectView('${encodedId}')" class="text-slate-500 hover:text-brand-600 font-bold mr-3">View</button><button type="button" onclick="openSubjectEditor('${encodedId}')" class="text-brand-600 dark:text-amber-400 font-bold mr-3">Edit</button><button type="button" onclick="handleRemoveSubject('${encodedId}')" class="${inactive ? 'text-emerald-600' : 'text-rose-600'} font-bold">${inactive ? 'Activate' : 'Deactivate'}</button></td>
                </tr>`;
              }).join('') : `<tr><td colspan="8" class="p-10 text-center text-slate-500">No subjects match these filters. Add a curriculum subject or adjust the filters.</td></tr>`}
            </tbody>
          </table>
        </div>
        <p class="text-[11px] text-slate-500">${matching.length} of ${allSubjects.length} subject${allSubjects.length === 1 ? '' : 's'} shown. Existing subject records without year/semester are retained and marked “Unassigned” until an administrator completes their curriculum details.</p>
      </div>
    </div>`;
}

function updateCurriculumFilter(key, value) {
  if (key === 'course') {
    try { value = decodeURIComponent(value); } catch {}
  }
  uiState.curriculumFilters[key] = value;
  renderApp();
}

let subjectEditorId = null;
let subjectEditorReadOnly = false;

function openSubjectView(encodedId) {
  openSubjectEditor(encodedId, true);
}

function openSubjectEditor(encodedId = '', readOnly = false) {
  if (authUser?.role !== 'administrator') return showToast('Only administrators can manage curricula.', 'error');
  const id = encodedId ? decodeURIComponent(encodedId) : '';
  const subject = id ? appState.subjects.find(item => item.id === id) : null;
  if (id && !subject) return showToast('Curriculum subject not found.', 'error');
  subjectEditorId = id || null;
  subjectEditorReadOnly = readOnly;
  const root = document.getElementById('modalRoot');
  const value = key => escapeHtml(subject?.[key] ?? '');
  const disabled = readOnly ? 'disabled' : '';
  const selectedCourse = subject?.course || uiState.curriculumFilters.course !== 'all' && uiState.curriculumFilters.course || appState.courses[0]?.code || '';
  const prereqs = subject?.prerequisites || [];
  const inputClass = 'w-full px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100';
  root.innerHTML = `
    <div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-sm overflow-y-auto">
      <section class="glass-panel w-full max-w-3xl rounded-3xl shadow-2xl overflow-hidden">
        <header class="flex items-center justify-between p-5 sm:p-6 border-b border-slate-200 dark:border-slate-800"><div><h2 class="text-lg font-black text-slate-900 dark:text-white">${readOnly ? 'Curriculum Subject Details' : subject ? 'Edit Curriculum Subject' : 'Add Curriculum Subject'}</h2><p class="text-xs text-slate-500 mt-1">Subject identifiers remain stable so historical grades stay attached.</p></div><button type="button" onclick="closeSubjectEditor()" class="p-2 rounded-xl hover:bg-slate-200 dark:hover:bg-slate-800">✕</button></header>
        <form onsubmit="saveCurriculumSubject(event)" class="p-5 sm:p-6 space-y-4">
          <input type="hidden" id="currSubjectId" value="${value('id')}" />
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label class="space-y-1 text-xs font-bold">Subject code<input id="currSubjectCode" required maxlength="24" value="${value('code')}" ${disabled} class="${inputClass} font-mono uppercase" placeholder="e.g. IT101" /></label>
            <label class="space-y-1 text-xs font-bold">Subject title<input id="currSubjectTitle" required maxlength="160" value="${value('title')}" ${disabled} class="${inputClass}" placeholder="Subject title" /></label>
            <label class="space-y-1 text-xs font-bold">Academic program<select id="currSubjectCourse" required ${disabled} onchange="refreshPrerequisiteOptions()" class="${inputClass}">${appState.courses.map(course => `<option value="${escapeHtml(course.code)}" ${selectedCourse === course.code ? 'selected' : ''}>${escapeHtml(course.code)} — ${escapeHtml(course.name)}</option>`).join('')}</select></label>
            <label class="space-y-1 text-xs font-bold">Year level<select id="currSubjectYear" required ${disabled} class="${inputClass}"><option value="">Select year</option>${getYearLevelOptions().map(year => `<option value="${escapeHtml(year)}" ${subject?.yearLevel === year ? 'selected' : ''}>${escapeHtml(year)}</option>`).join('')}</select></label>
            <label class="space-y-1 text-xs font-bold">Semester<select id="currSubjectSemester" required ${disabled} class="${inputClass}"><option value="">Select semester</option>${CURRICULUM_SEMESTERS.map(semester => `<option value="${semester}" ${subject?.semester === semester ? 'selected' : ''}>${semester}</option>`).join('')}</select></label>
            <label class="space-y-1 text-xs font-bold">Units<input id="currSubjectUnits" type="number" required min="0.01" max="30" step="0.01" value="${value('units') || '3'}" ${disabled} class="${inputClass}" /></label>
            <label class="space-y-1 text-xs font-bold">Status<select id="currSubjectStatus" ${disabled} class="${inputClass}"><option value="active" ${(subject?.status || 'active') !== 'inactive' ? 'selected' : ''}>Active</option><option value="inactive" ${subject?.status === 'inactive' ? 'selected' : ''}>Inactive</option></select></label>
            <label class="space-y-1 text-xs font-bold sm:col-span-2">Prerequisites <select id="currSubjectPrerequisites" multiple ${disabled} class="${inputClass} min-h-28">${appState.subjects.filter(item => item.course === selectedCourse && item.id !== id).map(item => `<option value="${escapeHtml(item.id)}" ${prereqs.includes(item.id) ? 'selected' : ''}>${escapeHtml(item.code)} — ${escapeHtml(item.title)}</option>`).join('')}</select><span class="block font-normal text-slate-500">Optional. Use Ctrl (Windows) or Command (Mac) to select multiple.</span></label>
            <label class="space-y-1 text-xs font-bold sm:col-span-2">Description (optional)<textarea id="currSubjectDescription" maxlength="1500" rows="3" ${disabled} class="${inputClass}" placeholder="Brief subject description">${value('description')}</textarea></label>
          </div>
          <div class="flex justify-end gap-2 pt-2"><button type="button" onclick="closeSubjectEditor()" class="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold">${readOnly ? 'Close' : 'Cancel'}</button>${readOnly ? '' : `<button type="submit" class="px-5 py-2 rounded-xl bg-brand-500 hover:bg-brand-600 text-white text-xs font-bold">${subject ? 'Save Changes' : 'Create Subject'}</button>`}</div>
        </form>
      </section>
    </div>`;
}

function refreshPrerequisiteOptions() {
  const select = document.getElementById('currSubjectPrerequisites');
  const courseInput = document.getElementById('currSubjectCourse');
  const id = document.getElementById('currSubjectId')?.value || '';
  if (!select || !courseInput) return;
  const selected = [...select.selectedOptions].map(option => option.value);
  select.innerHTML = appState.subjects
    .filter(item => item.course === courseInput.value && item.id !== id)
    .map(item => `<option value="${escapeHtml(item.id)}" ${selected.includes(item.id) ? 'selected' : ''}>${escapeHtml(item.code)} — ${escapeHtml(item.title)}</option>`)
    .join('');
}

function closeSubjectEditor() {
  subjectEditorId = null;
  subjectEditorReadOnly = false;
  const root = document.getElementById('modalRoot');
  if (root) root.innerHTML = '';
}

async function saveCurriculumSubject(event) {
  event.preventDefault();
  if (authUser?.role !== 'administrator' || subjectEditorReadOnly) return;
  const existing = subjectEditorId && appState.subjects.find(item => item.id === subjectEditorId);
  const code = document.getElementById('currSubjectCode').value.trim().toUpperCase();
  const title = document.getElementById('currSubjectTitle').value.trim();
  const course = document.getElementById('currSubjectCourse').value;
  const yearLevel = document.getElementById('currSubjectYear').value;
  const semester = document.getElementById('currSubjectSemester').value;
  const units = Number(document.getElementById('currSubjectUnits').value);
  const status = document.getElementById('currSubjectStatus').value === 'inactive' ? 'inactive' : 'active';
  const description = document.getElementById('currSubjectDescription').value.trim();
  const prerequisites = [...document.getElementById('currSubjectPrerequisites').selectedOptions].map(option => option.value);
  if (!appState.courses.some(item => item.code === course)) return showToast('Choose a program that exists in Courses & Sections.', 'error');
  if (!/^[A-Z0-9][A-Z0-9-]{1,23}$/.test(code)) return showToast('Subject code must use 2–24 letters, numbers, or hyphens.', 'error');
  if (!title) return showToast('Subject title is required.', 'error');
  if (!getYearLevelOptions().includes(yearLevel)) return showToast('Choose a valid year level.', 'error');
  if (!CURRICULUM_SEMESTERS.includes(semester)) return showToast('Choose a valid semester.', 'error');
  if (!Number.isFinite(units) || units <= 0 || units > 30) return showToast('Units must be a number greater than zero and no more than 30.', 'error');
  if (appState.subjects.some(item => item.id !== existing?.id && item.course === course && item.code.toLowerCase() === code.toLowerCase())) {
    return showToast('That subject code already exists in this program.', 'error');
  }
  if (prerequisites.some(prerequisiteId => prerequisiteId === existing?.id)) return showToast('A subject cannot be its own prerequisite.', 'error');
  if (prerequisites.some(prerequisiteId => !appState.subjects.some(item => item.id === prerequisiteId && item.course === course))) {
    return showToast('Prerequisites must be existing subjects in the same program.', 'error');
  }
  if (hasPrerequisiteCycle(existing?.id || `${course}-${code}`, prerequisites)) return showToast('These prerequisites would create a circular prerequisite chain.', 'error');

  const subject = {
    ...(existing || {}),
    id: existing?.id || `${course}-${code}`,
    course, code, title, units, yearLevel, semester, prerequisites, description, status,
    type: existing?.type || 'major'
  };
  try {
    await syncTableToSupabase('subjects', subject.id, subject);
    const index = appState.subjects.findIndex(item => item.id === subject.id);
    if (index < 0) appState.subjects.push(subject);
    else appState.subjects[index] = subject;
    saveState(false);
    closeSubjectEditor();
    renderApp();
    showToast(existing ? `${code} updated.` : `${code} added to ${course}.`, 'success');
  } catch (error) {
    showToast(error.message || 'The subject could not be saved. Your form entries are still open.', 'error');
  }
}

async function handleRemoveSubject(encodedId) {
  if (authUser?.role !== 'administrator') return showToast('Only administrators can manage curricula.', 'error');
  const id = decodeURIComponent(encodedId);
  const subject = appState.subjects.find(item => item.id === id);
  if (!subject) return;
  const nextStatus = subject.status === 'inactive' ? 'active' : 'inactive';
  const prompt = nextStatus === 'inactive'
    ? `Deactivate ${subject.code}? Existing student assignments and grades will be preserved.`
    : `Reactivate ${subject.code} for future curriculum assignments?`;
  if (!confirm(prompt)) return;
  const updated = { ...subject, status: nextStatus };
  try {
    await syncTableToSupabase('subjects', updated.id, updated);
    appState.subjects = appState.subjects.map(item => item.id === id ? updated : item);
    saveState(false);
    renderApp();
    showToast(nextStatus === 'inactive' ? `${subject.code} deactivated; history was preserved.` : `${subject.code} reactivated.`, 'success');
  } catch (error) {
    showToast(error.message || 'The subject status could not be saved.', 'error');
  }
}

/* ==========================================================================
   12. DISPATCH LOG PAGE
   ========================================================================== */
function renderLogPage() {
  return `
    <div class="glass-panel p-6 rounded-2xl space-y-4">
      <h1 class="text-xl font-black text-slate-800 dark:text-slate-100">Transcript Dispatch Log</h1>
      <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">History of password-protected transcripts dispatched to students and guardians.</p>

      ${appState.log.length === 0 ? `
        <div class="text-center py-16 text-slate-500 text-xs">No transcripts dispatched yet. Click "Transcript" on any student record to send.</div>
      ` : `
        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs">
            <thead>
              <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                <th class="py-3 px-4">Timestamp</th>
                <th class="py-3 px-4">Student</th>
                <th class="py-3 px-4">Recipient</th>
                <th class="py-3 px-4">Password Protection</th>
                <th class="py-3 px-4">File Name</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
              ${appState.log.map(l => `
                <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                  <td class="py-3 px-4 text-slate-500">${l.when}</td>
                  <td class="py-3 px-4 font-bold text-slate-800 dark:text-slate-200">${l.name} <span class="text-[10px] text-slate-400 font-mono">(${l.sid})</span></td>
                  <td class="py-3 px-4">${l.to}</td>
                  <td class="py-3 px-4"><span class="px-2 py-0.5 rounded bg-brand-500/10 text-brand-600 font-mono font-semibold">${l.pwLabel}</span></td>
                  <td class="py-3 px-4 font-mono text-slate-500">${l.file}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `}
    </div>
  `;
}

/* ==========================================================================
   13. SETTINGS PAGE
   ========================================================================== */
function renderTeachersPage() {
  if (authUser?.role !== 'administrator') return '<div class="glass-panel p-6 rounded-2xl">Only administrators can manage faculty.</div>';
  const filters = uiState.facultyFilters;
  const faculty = appState.teachers || [];
  const active = faculty.filter(item => item.status !== 'inactive');
  const assigned = teacher => (teacher.assignments || []).some(item => String(item.status || 'active').toLowerCase() === 'active');
  const departments = [...new Set(faculty.map(item => item.department).filter(Boolean))];
  const shown = faculty.filter(item => {
    const status = item.status === 'inactive' ? 'inactive' : 'active';
    const haystack = `${item.employeeId || ''} ${item.name || ''} ${item.email || ''} ${item.username || ''}`.toLowerCase();
    return (filters.status === 'all' || filters.status === status) &&
      (filters.department === 'all' || item.department === filters.department) &&
      haystack.includes(String(filters.search || '').toLowerCase());
  });
  const field = 'px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100';
  return `<div class="space-y-6">
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3"><div><h1 class="text-xl font-black">Faculty Management</h1><p class="text-xs text-slate-500 mt-1">Register professor accounts and assign teaching responsibilities independently from section adviser roles.</p></div><button onclick="openTeacherEditor()" class="px-4 py-2.5 rounded-xl bg-brand-500 text-white text-xs font-bold">+ Add Professor</button></div>
    <div class="grid grid-cols-2 xl:grid-cols-4 gap-3">${[['Total professors',faculty.length],['Active',active.length],['Inactive',faculty.length-active.length],['With teaching assignments',faculty.filter(assigned).length]].map(([label,value])=>`<div class="glass-panel p-4 rounded-2xl"><p class="text-[10px] uppercase font-extrabold text-slate-500">${label}</p><p class="mt-2 text-2xl font-black text-brand-600 dark:text-amber-400">${value}</p></div>`).join('')}</div>
    <section class="glass-panel p-5 sm:p-6 rounded-2xl space-y-4"><div class="grid grid-cols-1 sm:grid-cols-3 gap-3"><input aria-label="Search faculty" class="${field}" placeholder="Search employee ID, name, email, username" value="${escapeHtml(filters.search)}" oninput="updateFacultyFilter('search',this.value)"/><select aria-label="Filter faculty department" class="${field}" onchange="updateFacultyFilter('department',this.value)"><option value="all">All departments</option>${departments.map(department=>`<option value="${escapeHtml(department)}" ${department===filters.department?'selected':''}>${escapeHtml(department)}</option>`).join('')}</select><select aria-label="Filter faculty status" class="${field}" onchange="updateFacultyFilter('status',this.value)"><option value="all">All statuses</option><option value="active" ${filters.status==='active'?'selected':''}>Active</option><option value="inactive" ${filters.status==='inactive'?'selected':''}>Inactive</option></select></div>
      <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800"><table class="w-full min-w-[1000px] text-left text-xs"><thead class="bg-slate-50 dark:bg-slate-900 uppercase text-[10px] text-slate-500"><tr><th class="p-3">Employee ID</th><th class="p-3">Professor</th><th class="p-3">Email</th><th class="p-3">Department</th><th class="p-3 text-center">Assignments</th><th class="p-3">Status</th><th class="p-3 text-right">Actions</th></tr></thead><tbody class="divide-y divide-slate-100 dark:divide-slate-800">${shown.map(item=>{const key=encodeURIComponent(item.username||item.id);const count=(item.assignments||[]).filter(a=>String(a.status||'active').toLowerCase()==='active').length;const inactive=item.status==='inactive';return `<tr><td class="p-3 font-mono font-bold">${escapeHtml(item.employeeId||'—')}</td><td class="p-3"><div class="font-bold">${escapeHtml(item.name||'')}</div><div class="text-[10px] text-slate-500">${escapeHtml(item.username||item.id)}${item.academicRank?` · ${escapeHtml(item.academicRank)}`:''}</div></td><td class="p-3">${escapeHtml(item.email||'')}${item.pendingEmail?`<div class="text-[10px] text-amber-600">Email change awaiting confirmation: ${escapeHtml(item.pendingEmail)}</div>`:''}</td><td class="p-3">${escapeHtml(item.department||'—')}</td><td class="p-3 text-center">${count}</td><td class="p-3"><span class="px-2 py-1 rounded-full text-[10px] font-bold ${inactive?'bg-slate-200 text-slate-600':'bg-emerald-500/10 text-emerald-700'}">${inactive?'Inactive':'Active'}</span></td><td class="p-3 text-right whitespace-nowrap"><button onclick="openTeacherView('${key}')" class="font-bold text-slate-500 mr-2">View</button><button onclick="openTeacherEditor('${key}')" class="font-bold text-brand-600 mr-2">Edit</button><button onclick="openTeacherAssignments('${key}')" class="font-bold text-violet-600 mr-2">Assignments</button><button onclick="deleteTeacher('${key}')" class="font-bold text-rose-600">Delete</button></td></tr>`}).join('')||'<tr><td colspan="7" class="p-10 text-center text-slate-500">No faculty records match these filters.</td></tr>'}</tbody></table></div>
    </section></div>`;
}

function updateFacultyFilter(key,value){uiState.facultyFilters[key]=value;renderApp();}

function openTeacherEditor(encodedUsername='') {
  if(authUser?.role!=='administrator')return showToast('Only administrators can manage faculty.','error');
  const username=encodedUsername?decodeURIComponent(encodedUsername):'';
  const teacher= username ? appState.teachers.find(item=>(item.username||item.id)===username):null;
  if(username&&!teacher)return showToast('Faculty record not found.','error');
  const cls='w-full px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs';
  document.getElementById('modalRoot').innerHTML=`<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 overflow-y-auto"><section class="glass-panel w-full max-w-2xl rounded-2xl p-5 sm:p-6 my-5"><h2 class="text-lg font-black">${teacher?'Edit Professor':'Enroll Professor'}</h2><p class="text-xs text-slate-500 mt-1">A secure one-time password is generated for new accounts. Passwords are never stored in the faculty record.</p><form onsubmit="saveTeacherProfile(event,'${encodeURIComponent(username)}')" class="mt-5 grid sm:grid-cols-2 gap-4"><label class="space-y-1 text-xs font-bold">Employee ID<input id="facultyEmployeeId" required maxlength="30" value="${escapeHtml(teacher?.employeeId||'')}" class="${cls}" ${teacher?'readonly':''}/></label><label class="space-y-1 text-xs font-bold">Username<input id="facultyUsername" required maxlength="32" pattern="[a-zA-Z0-9._-]{3,32}" value="${escapeHtml(teacher?.username||'')}" class="${cls}" ${teacher?'readonly':''}/></label><label class="space-y-1 text-xs font-bold">First name<input id="facultyFirstName" required maxlength="60" value="${escapeHtml(teacher?.firstName||'')}" class="${cls}"/></label><label class="space-y-1 text-xs font-bold">Middle name<input id="facultyMiddleName" maxlength="60" value="${escapeHtml(teacher?.middleName||'')}" class="${cls}"/></label><label class="space-y-1 text-xs font-bold">Last name<input id="facultyLastName" required maxlength="60" value="${escapeHtml(teacher?.lastName||'')}" class="${cls}"/></label><label class="space-y-1 text-xs font-bold">Email<input id="facultyEmail" type="email" required value="${escapeHtml(teacher?.email||'')}" class="${cls}"/></label><label class="space-y-1 text-xs font-bold">Department<input id="facultyDepartment" required maxlength="100" value="${escapeHtml(teacher?.department||'')}" class="${cls}" placeholder="Academic department"/></label><label class="space-y-1 text-xs font-bold">Contact number (optional)<input id="facultyContact" type="tel" maxlength="30" value="${escapeHtml(teacher?.contactNumber||'')}" class="${cls}"/></label><label class="space-y-1 text-xs font-bold">Academic rank (optional)<input id="facultyRank" maxlength="80" value="${escapeHtml(teacher?.academicRank||'')}" class="${cls}" placeholder="Instructor, Assistant Professor…"/></label>${teacher?`<p class="sm:col-span-2 text-[11px] text-slate-500">Email changes require confirmation at the current and new addresses. Confirmation links will be provided after saving.</p>`:''}<div class="sm:col-span-2 flex justify-end gap-2"><button type="button" onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Cancel</button><button class="px-5 py-2 rounded-xl bg-brand-500 text-white text-xs font-bold">${teacher?'Save Changes':'Create Faculty Account'}</button></div></form></section></div>`;
}

async function saveTeacherProfile(event,encodedUsername='') {
  event.preventDefault();if(authUser?.role!=='administrator')return;
  const username=encodedUsername?decodeURIComponent(encodedUsername):document.getElementById('facultyUsername').value.trim().toLowerCase();
  const teacher={username,employeeId:document.getElementById('facultyEmployeeId').value.trim(),firstName:document.getElementById('facultyFirstName').value.trim(),middleName:document.getElementById('facultyMiddleName').value.trim(),lastName:document.getElementById('facultyLastName').value.trim(),email:document.getElementById('facultyEmail').value.trim().toLowerCase(),department:document.getElementById('facultyDepartment').value.trim(),contactNumber:document.getElementById('facultyContact').value.trim(),academicRank:document.getElementById('facultyRank').value.trim()};
  if(!/^[A-Z0-9-]{3,30}$/i.test(teacher.employeeId)||!teacher.firstName||!teacher.lastName||!teacher.department||!/^[-a-z0-9._]{3,32}$/i.test(username)||!/^\S+@\S+\.\S+$/.test(teacher.email))return showToast('Complete the required faculty fields with valid values.','error');
  const session=getAuthSession();if(!session?.accessToken)return showToast('Please sign in again before saving faculty.','error');
  const prior=appState.teachers.find(item=>(item.username||item.id)===username);
  try{
    const response=await fetch(`/api/auth/${prior?'update-teacher':'enroll-teacher'}`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.accessToken}`},body:JSON.stringify({teacher})});
    const result=await response.json().catch(()=>({}));if(!response.ok)throw new Error(result.error||'Faculty record could not be saved.');
    const saved=result.teacher||{...teacher,name:[teacher.firstName,teacher.middleName,teacher.lastName].filter(Boolean).join(' '),status:'active',assignments:[],assignmentHistory:[],createdAt:new Date().toISOString()};
    const index=appState.teachers.findIndex(item=>(item.username||item.id)===username);if(index<0)appState.teachers.push(saved);else appState.teachers[index]={...appState.teachers[index],...saved};
    saveState(false);closeCourseSectionModal();renderApp();
    if(result.temporaryPassword)window.prompt(`Share this one-time sign-in password securely with ${saved.name}. They should change it after signing in.`,result.temporaryPassword);
    if(result.verificationLinks?.length)for(const item of result.verificationLinks)window.prompt(`Send this one-time email confirmation link to ${item.recipient} through a secure channel.`,item.actionLink);
    showToast(prior?'Professor details updated.':'Professor account created.','success');
  }catch(error){showToast(error.message||'Faculty details could not be saved.','error');}
}

function openTeacherView(encodedUsername) {
  const username=decodeURIComponent(encodedUsername);const teacher=appState.teachers.find(item=>(item.username||item.id)===username);if(!teacher)return showToast('Faculty record not found.','error');
  const assignments=(teacher.assignments||[]).filter(item=>String(item.status||'active').toLowerCase()==='active');
  const details=assignments.map(item=>{const section=appState.sections.find(value=>value.id===item.sectionId);const subject=appState.subjects.find(value=>value.id===item.subjectId);return `<div class="py-2 border-b border-slate-100 dark:border-slate-800 text-xs">${escapeHtml(subject?.code||item.subjectId)} — ${escapeHtml(subject?.title||'Subject')} · ${escapeHtml(section?.name||section?.id||item.sectionId)} · ${escapeHtml(item.academicYear)} · ${escapeHtml(item.semester)}</div>`}).join('')||'<p class="text-xs text-slate-500">No active teaching assignments.</p>';
  document.getElementById('modalRoot').innerHTML=`<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70"><section class="glass-panel w-full max-w-xl rounded-2xl p-5 sm:p-6"><h2 class="text-lg font-black">${escapeHtml(teacher.name||username)}</h2><div class="mt-3 grid grid-cols-2 gap-2 text-xs"><div>Employee ID: <b>${escapeHtml(teacher.employeeId||'—')}</b></div><div>Username: <b>${escapeHtml(username)}</b></div><div>Email: <b>${escapeHtml(teacher.email||'—')}</b></div><div>Department: <b>${escapeHtml(teacher.department||'—')}</b></div><div>Rank: <b>${escapeHtml(teacher.academicRank||'—')}</b></div><div>Contact: <b>${escapeHtml(teacher.contactNumber||'—')}</b></div><div>Account: <b>${teacher.status==='inactive'?'Inactive':'Active'}</b></div><div>Assignments: <b>${assignments.length}</b></div></div><h3 class="mt-5 mb-1 text-xs uppercase font-black text-slate-500">Assigned classes</h3><div class="max-h-56 overflow-auto">${details}</div><div class="mt-4 flex justify-end"><button onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Close</button></div></section></div>`;
}

function openTeacherAssignments(encodedUsername) {
  if(authUser?.role!=='administrator')return showToast('Only administrators can assign teaching responsibilities.','error');
  const username=decodeURIComponent(encodedUsername);const teacher=appState.teachers.find(item=>(item.username||item.id)===username);if(!teacher)return showToast('Faculty record not found.','error');if(teacher.status==='inactive')return showToast('Activate this professor before assigning classes.','error');
  const choices=[];
  for(const section of appState.sections){const course=appState.courses.find(item=>item.code===section.course);if(section.status==='inactive'||course?.status==='inactive'||!section.academicYear||!section.semester||!section.year)continue;
    for(const subject of appState.subjects){if(subject.course!==section.course||subject.yearLevel!==section.year||subject.semester!==section.semester||subject.status==='inactive')continue;const id=`${section.id}|||${subject.id}`;choices.push({id,sectionId:section.id,subjectId:subject.id,academicYear:section.academicYear,semester:section.semester,label:`${subject.code} — ${subject.title} · ${section.name||section.id} · ${section.academicYear} · ${section.semester}`});}}
  const current=new Set((teacher.assignments||[]).filter(item=>String(item.status||'active').toLowerCase()==='active').map(item=>`${item.sectionId}|||${item.subjectId}`));
  const root=document.getElementById('modalRoot');root.innerHTML=`<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70"><section class="glass-panel w-full max-w-3xl rounded-2xl p-5 sm:p-6"><h2 class="text-lg font-black">Teaching Assignments</h2><p class="text-xs text-slate-500 mt-1">${escapeHtml(teacher.name)} · Select exact subject and section offerings. Adviser roles do not grant subject-teaching access.</p><form onsubmit="saveTeacherAssignments(event,'${encodeURIComponent(username)}')" class="mt-4"><div class="max-h-[55vh] overflow-auto divide-y divide-slate-100 dark:divide-slate-800">${choices.map(item=>`<label class="flex gap-3 p-3 items-start"><input type="checkbox" name="facultyAssignment" value="${escapeHtml(encodeURIComponent(item.id))}" ${current.has(item.id)?'checked':''} class="mt-1 accent-amber-500"/><span class="text-xs"><b>${escapeHtml(item.label)}</b><span class="block text-[10px] text-slate-500">Course ${escapeHtml(appState.sections.find(section=>section.id===item.sectionId)?.course||'')}</span></span></label>`).join('')||'<p class="p-8 text-center text-xs text-slate-500">No active section and curriculum subject combinations are available.</p>'}</div><div class="mt-4 flex justify-end gap-2"><button type="button" onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Cancel</button><button class="px-4 py-2 rounded-xl bg-brand-500 text-white text-xs font-bold">Save Assignments</button></div></form></section></div>`;
}

async function saveTeacherAssignments(event,encodedUsername){
  event.preventDefault();if(authUser?.role!=='administrator')return;const username=decodeURIComponent(encodedUsername);const teacher=appState.teachers.find(item=>(item.username||item.id)===username);if(!teacher)return;
  const choices=new Map();for(const section of appState.sections)for(const subject of appState.subjects)if(section.course===subject.course&&section.year===subject.yearLevel&&section.semester===subject.semester)choices.set(`${section.id}|||${subject.id}`,{sectionId:section.id,subjectId:subject.id,academicYear:section.academicYear,semester:section.semester});
  const selected=[...document.querySelectorAll('input[name="facultyAssignment"]:checked')].map(input=>choices.get(decodeURIComponent(input.value))).filter(Boolean);const session=getAuthSession();
  try{const response=await fetch('/api/auth/save-teacher-assignments',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.accessToken}`},body:JSON.stringify({username,assignments:selected})});const result=await response.json().catch(()=>({}));if(!response.ok)throw new Error(result.error||'Assignments could not be saved.');const activeIds=new Set((result.assignments||[]).map(item=>item.id));const old=teacher.assignments||[];const inactive=old.filter(item=>String(item.status||'active').toLowerCase()!=='active'||!activeIds.has(item.id)).map(item=>activeIds.has(item.id)?item:{...item,status:'inactive'});teacher.assignments=[...(result.assignments||[]),...inactive];saveState(false);closeCourseSectionModal();renderApp();showToast('Teaching assignments saved.','success');}catch(error){showToast(error.message||'Teaching assignments could not be saved.','error');}
}

async function deleteTeacher(encodedUsername){
  if(authUser?.role!=='administrator')return;
  const username=decodeURIComponent(encodedUsername);
  const teacher=appState.teachers.find(item=>(item.username||item.id)===username);
  if(!teacher)return;
  const confirmMessage=`Permanently delete ${teacher.name||username}? Their faculty record and sign-in account will be removed. Any sections where they are adviser will be left without an adviser. Student records, grades, and classwork will remain. This cannot be undone.`;
  if(!confirm(confirmMessage))return;
  try{
    const session=getAuthSession();
    if(!session?.accessToken)throw new Error('Please sign in again before deleting faculty accounts.');
    const response=await fetch('/api/auth/delete-teacher',{
      method:'POST',
      headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.accessToken}`},
      body:JSON.stringify({username})
    });
    const result=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(result.error||'The faculty account could not be deleted.');
    appState.teachers=appState.teachers.filter(item=>(item.username||item.id)!==username);
    const updatedSections=new Map((result.clearedAdviserSections||[]).map(section=>[String(section.id),section]));
    appState.sections=appState.sections.map(section=>updatedSections.get(String(section.id))||section);
    saveState(false);
    renderApp();
    showToast('Faculty account deleted. Student records and grades were preserved.','success');
  }catch(error){showToast(error.message||'The faculty account could not be deleted.','error');}
}

function renderSettingsPage() {
  const s = appState.settings;
  return `
    <div class="space-y-6 max-w-2xl">
      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <h1 class="text-xl font-black text-slate-800 dark:text-slate-100">Portal Settings</h1>
        <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Customize institutional details shown on official PDF transcripts.</p>

        <form onsubmit="handleSaveSettings(event)" class="space-y-4 pt-2">
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-700 dark:text-slate-300">School Name</label>
            <input type="text" id="setSchool" required value="${s.school}" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Registrar / Professor Name</label>
            <input type="text" id="setRegistrar" required value="${s.registrar}" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Active Term</label>
            <input type="text" id="setTerm" required value="${s.term}" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
          <button type="submit" class="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shadow-md transition-all">
            Save Settings
          </button>
        </form>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-3">
        <div>
          <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Student Grade Release</h2>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Prelim shows only Prelim grades, Midterm shows only Midterm grades, and Pre-Final shows all grades with GWA, standing and the PDF transcript.</p>
        </div>
        <select onchange="handleReleasedTerm(this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200">
          ${[['p', 'Prelim period'], ['m', 'Midterm period'], ['pf', 'Finals (show all grades)']].map(o =>
            `<option value="${o[0]}" ${releasedTerm() === o[0] ? 'selected' : ''}>${o[1]}</option>`).join('')}
        </select>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <div>
          <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Grade Computation Weights</h2>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">These set how Quizzes, Activities and Attendance are split inside Class Standing (relative weights). Prelim & Midterm = Class Standing ×2 + Exam ×1; Pre-Final = Class Standing ×1 + Exam ×2. Saving recomputes all term grades.</p>
        </div>
        <form onsubmit="handleSaveWeights(event)" class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Quizzes %</label>
            <input type="number" id="wQuiz" min="0" max="100" step="1" required value="${s.weights.quiz}" class="w-full px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-mono text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Activities %</label>
            <input type="number" id="wActivity" min="0" max="100" step="1" required value="${s.weights.activity}" class="w-full px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-mono text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Attendance %</label>
            <input type="number" id="wAttendance" min="0" max="100" step="1" required value="${s.weights.attendance}" class="w-full px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-mono text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
          <div class="col-span-1 sm:col-span-3 flex justify-end">
            <button type="submit" class="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shadow-md transition-all">Save Weights</button>
          </div>
        </form>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Faculty Management</h2>
        <p class="text-xs text-slate-500 dark:text-slate-400">Faculty accounts and teaching assignments are managed on the dedicated Faculty Management page.</p>
        <button type="button" onclick="switchPage('faculty')" class="px-4 py-2 rounded-xl bg-brand-500 text-white text-xs font-bold">Open Faculty Management</button>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-3">
        <h2 class="text-sm font-black text-rose-600 uppercase tracking-wider">Danger Zone</h2>
        <p class="text-xs text-slate-500 dark:text-slate-400">Resetting the database clears all students, sections, and grade records back to a clean state.</p>
        <button type="button" onclick="if(confirm('Reset all data?')) resetStateToDefault();" class="px-4 py-2 rounded-xl bg-rose-500/10 text-rose-600 hover:bg-rose-500 hover:text-white font-bold text-xs transition-all">
          Reset Database
        </button>
      </div>
    </div>
  `;
}

function handleReleasedTerm(val) {
  if (!isTeacherSession()) return;
  appState.settings.releasedTerm = val;
  saveState();
  renderApp();
  showToast('Student view updated.', 'success');
}

async function handleAddTeacher(e) {
  e?.preventDefault?.();
  if(authUser?.role!=='administrator')return showToast('Only administrators can enroll professors.','error');
  uiState.activePage='faculty';renderApp();openTeacherEditor();
}

function handleRemoveTeacher(username) { return deleteTeacher(encodeURIComponent(username)); }

function handleSaveWeights(e) {
  e.preventDefault();
  if (!isTeacherSession()) return;
  const quiz = parseFloat(document.getElementById('wQuiz').value);
  const activity = parseFloat(document.getElementById('wActivity').value);
  const exam = (appState.settings.weights || {}).exam || 0;
  const attendance = parseFloat(document.getElementById('wAttendance').value);
  const all = [quiz, activity, exam, attendance];
  if (all.some(v => isNaN(v) || v < 0)) {
    showToast('Enter valid percentages.', 'error');
    return;
  }
  if (quiz + activity + attendance <= 0) {
    showToast('Enter at least one weight above 0.', 'error');
    return;
  }
  appState.settings.weights = { quiz, activity, exam, attendance };
  recomputeAllTermGrades();
  saveState();
  renderApp();
  showToast('Weights saved. All term grades recomputed.', 'success');
}

function handleSaveSettings(e) {
  e.preventDefault();
  appState.settings = {
    ...appState.settings,
    school: document.getElementById('setSchool').value.trim(),
    registrar: document.getElementById('setRegistrar').value.trim(),
    term: document.getElementById('setTerm').value.trim()
  };
  saveState();
  renderApp();
  showToast('Settings saved successfully!', 'success');
}

/* ==========================================================================
   14. STUDENT DASHBOARD VIEW
   ========================================================================== */
function renderStudentDashboard() {
  const currentStudentId = authUser?.studentId || 
                           authUser?.id || 
                           JSON.parse(sessionStorage.getItem(AUTH_KEY) || '{}').studentId || 
                           sessionStorage.getItem('studentId');


  let student = null;
  if (appState?.students) {
    if (appState.students[currentStudentId]) {
      const raw = appState.students[currentStudentId];
      student = raw.data || raw;
    } else {
      const list = Array.isArray(appState.students) ? appState.students : Object.values(appState.students);
      const found = list.find(s => {
        const sObj = s.data || s;
        const sId = String(sObj.id || sObj.studentNumber || s.id || '').trim();
        return sId === String(currentStudentId).trim();
      });
      if (found) {
        student = found.data || found;
      }
    }
  }


  if (!student) return `<div class="p-8 text-center text-xs text-slate-500">Student account not found in database.</div>`;

  // Released-term gating: Prelim/Midterm show only that term; Finals show everything
  const fin = finalsReleased();
  if (!visibleTerms().includes(uiState.studentTerm)) uiState.studentTerm = releasedTerm();
  const lockTxt = '<div class="text-sm font-bold text-slate-400 mt-2">Available after Finals</div>';

  const sm = getStudentSummary(student);
  const classData = getStudentClassData(student);

  return `
    <div class="space-y-6 max-w-5xl mx-auto">
      <div class="glass-panel p-6 rounded-3xl flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
        <div class="flex items-center gap-4">
          <div class="w-14 h-14 rounded-2xl bg-amber-500 text-slate-950 font-black text-lg flex items-center justify-center shadow-lg">
            ${student.name.split(' ').map(n=>n[0]).slice(0,2).join('')}
          </div>
          <div>
            <h1 class="text-xl font-black text-slate-900 dark:text-white">${student.name}</h1>
            <p class="text-xs text-slate-500 dark:text-slate-400 font-mono mt-0.5">${student.id} • ${student.section} • ${student.email}</p>
          </div>
        </div>

        ${fin ? `<button type="button" onclick="openTranscriptModal('${student.id}')" class="px-5 py-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shadow-lg shadow-amber-500/20 transition-all flex items-center gap-2">
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
          <span>Download PDF Transcript</span>
        </button>` : `<span class="text-xs font-bold text-slate-400">PDF transcript available after Finals</span>`}
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="glass-panel p-5 rounded-2xl">
          <span class="text-xs font-bold text-slate-500 uppercase">General Weighted Average</span>
          ${fin ? `<div class="text-3xl font-black text-brand-600 dark:text-amber-400 mt-2 font-mono">${formatGwa(sm.gwa)}</div>
          <p class="text-xs text-slate-400 mt-1">1.00 Highest • 3.00 Passing</p>` : lockTxt}
        </div>

        <div class="glass-panel p-5 rounded-2xl">
          <span class="text-xs font-bold text-slate-500 uppercase">Academic Standing</span>
          ${fin ? `<div class="mt-2"><span class="px-3 py-1 rounded-full text-xs font-bold bg-${sm.standing.color}-500/10 text-${sm.standing.color}-600 dark:text-${sm.standing.color}-400">${sm.standing.label}</span></div>
          <p class="text-xs text-slate-400 mt-2">Current term evaluation</p>` : lockTxt}
        </div>

        <div class="glass-panel p-5 rounded-2xl">
          <span class="text-xs font-bold text-slate-500 uppercase">Subjects Passed</span>
          ${fin ? `<div class="text-3xl font-black text-slate-900 dark:text-white mt-2 font-mono">${sm.passedCount} / ${sm.rows.length}</div>
          <p class="text-xs text-slate-400 mt-1">${sm.failedCount} failed, ${sm.incCount} incomplete</p>` : lockTxt}
        </div>

        <div class="glass-panel p-5 rounded-2xl">
          <span class="text-xs font-bold text-slate-500 uppercase">Credited Units</span>
          ${fin ? `<div class="text-3xl font-black text-slate-900 dark:text-white mt-2 font-mono">${sm.unitsEvaluated} / ${sm.totalUnits}</div>
          <p class="text-xs text-slate-400 mt-1">Successfully earned units</p>` : lockTxt}
        </div>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">${fin ? 'Official 3–Term Grade Breakdown' : (TERMS.find(t => t.key === releasedTerm()).label + ' Grades')}</h2>
        <div id="gradeCanvasWrap" class="overflow-x-auto protected-grades" oncontextmenu="return false" ondragstart="return false">
          <canvas id="gradeCanvas" role="img" aria-label="Official grade breakdown (image)" oncontextmenu="return false"></canvas>
        </div>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-5">
        <div class="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Class Record</h2>
            <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Class Standing (quizzes, activities, attendance) ×${TERM_MULT[uiState.studentTerm || 'p'].cs} + Exam ×${TERM_MULT[uiState.studentTerm || 'p'].ex} • View only</p>
          </div>
          <div class="flex rounded-xl bg-slate-200/80 dark:bg-slate-800/80 p-1 border border-slate-300 dark:border-slate-700/60 w-full md:w-auto">
            ${TERMS.filter(t => visibleTerms().includes(t.key)).map(t => `
              <button type="button" onclick="setStudentTerm('${t.key}')" class="flex-1 md:flex-none px-5 py-2 text-xs font-bold rounded-lg transition-all ${uiState.studentTerm === t.key ? 'bg-brand-500 text-white shadow-md' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'}">${t.label}</button>
            `).join('')}
          </div>
        </div>

        <div class="space-y-2">
          <h3 class="text-xs font-black text-slate-700 dark:text-slate-200 uppercase tracking-wider">All Subjects — ${(TERMS.find(t => t.key === uiState.studentTerm) || TERMS[0]).label}</h3>
          <div id="stSummaryWrap" class="overflow-x-auto protected-grades" oncontextmenu="return false" ondragstart="return false">
            <canvas id="stSummaryCanvas" role="img" aria-label="Term summary per subject (image)" oncontextmenu="return false"></canvas>
          </div>
        </div>

        <div class="space-y-4 pt-4 border-t border-slate-200 dark:border-slate-800">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <h3 class="text-xs font-black text-slate-700 dark:text-slate-200 uppercase tracking-wider">Details per Subject</h3>
            <select onchange="setStudentSubject(this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200">
              ${classData.subjects.map(sub => `<option value="${sub.id}" ${classData.subjectId === sub.id ? 'selected' : ''}>${sub.code} - ${sub.title}</option>`).join('')}
            </select>
          </div>

          ${[
            { id: 'Quiz', title: 'Quizzes', n: classData.detail.quizzes.length, none: 'No quizzes recorded yet.' },
            { id: 'Act', title: 'Activities', n: classData.detail.activities.length, none: 'No activities recorded yet.' },
            { id: 'Exam', title: 'Exam', n: classData.detail.exam.length, none: 'No exam recorded yet.' },
            { id: 'Att', title: 'Attendance', n: classData.detail.attendance.length, none: 'No attendance recorded yet.' }
          ].map(b => `
            <div class="space-y-2">
              <h4 class="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">${b.title}</h4>
              ${b.n === 0
                ? `<p class="text-xs text-slate-500 dark:text-slate-400 px-1">${b.none}</p>`
                : `<div id="st${b.id}Wrap" class="overflow-x-auto protected-grades" oncontextmenu="return false" ondragstart="return false">
                     <canvas id="st${b.id}Canvas" role="img" aria-label="${b.title} (image)" oncontextmenu="return false"></canvas>
                   </div>`}
            </div>
          `).join('')}
        </div>
      </div>
    </div>
  `;
}
/* ==========================================================================
   15. TRANSCRIPT MODAL & PDF + GUARDIAN EMAIL DISPATCHER
   ========================================================================== */
let activeTranscriptState = null;

function openTranscriptModal(studentId) {
  // Students can only open their transcript once Finals are released
  if (authUser && authUser.role === 'student' && !finalsReleased()) {
    showToast('Your transcript is available after Finals are released.', 'error');
    return;
  }

  const student = appState.students.find(s => String(s.id) === String(studentId));
  
  if (!student) {
    showToast('Student record not found for ID: ' + studentId, 'error');
    return;
  }

  activeTranscriptState = {
    studentId: student.id,
    to: authUser?.role === 'teacher'
      ? String(authUser.email || appState.teachers.find(item => (item.username || item.id) === authUser.username)?.email || '').trim()
      : '',
    passwordMode: 'id',
    note: ''
  };

  renderTranscriptModal();
}

function transcriptEmail(st) {
  const T = activeTranscriptState;
  const pass = st.id, label = 'School ID';
  return { pass, label, subject: `Official Report of Grades - ${st.name}`,
    body: `Good day,\n\nAttached is the password-protected report of grades for ${st.name} (${st.section}). To open the PDF document, please use your secure ${label}: ${pass}.\n\n${T.note ? 'Teacher Note: ' + T.note + '\n\n' : ''}*** This is an auto-generated email. DO NOT REPLY TO THIS MESSAGE ***` };
}

function refreshEmailPreview() {
  const st = activeTranscriptState && appState.students.find(s => s.id === activeTranscriptState.studentId);
  if (!st) return;
  const a = document.getElementById('emailPreviewTo'), b = document.getElementById('emailPreviewBody');
  if (a) a.textContent = activeTranscriptState.to || '(type the recipient email)';
  if (b) b.textContent = transcriptEmail(st).body;
}

function renderTranscriptModal() {
  const root = document.getElementById('modalRoot');
  const T = activeTranscriptState;
  const st = T && appState.students.find(s => s.id === T.studentId);
  if (!st) { root.innerHTML = ''; return; }
  const sm = getStudentSummary(st);
  const on = 'bg-amber-500 text-slate-950 border-amber-500 shadow-md', off = 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300';
  const inp = 'w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400';
  root.innerHTML = `
    <div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-sm overflow-y-auto">
      <div class="glass-panel w-full max-w-4xl rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div class="flex items-center justify-between p-6 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h2 class="text-lg font-black text-slate-900 dark:text-white">Official Transcript & Email Dispatch</h2>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${st.name} (${st.id}) • ${st.section}</p>
          </div>
          <button type="button" onclick="closeTranscriptModal()" class="p-2 rounded-xl text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800 transition-all">✕</button>
        </div>
        <div class="p-6 overflow-y-auto space-y-6 flex-1">
          <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div class="space-y-4">
              <div class="space-y-1">
                <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Recipient email${authUser?.role === 'teacher' ? ' (defaults to your faculty email)' : ''}</label>
                <input type="email" id="modalTo" value="${(T.to || '').replace(/"/g, '&quot;')}" oninput="activeTranscriptState.to = this.value.trim(); refreshEmailPreview()" placeholder="Enter recipient email" class="${inp}" />
              </div>
              <div class="space-y-2">
                <label class="text-xs font-bold text-slate-700 dark:text-slate-300">PDF Password Protection</label>
                <div class="grid grid-cols-2 gap-2">
                  <button type="button" onclick="activeTranscriptState.passwordMode='id'; renderTranscriptModal();" class="py-2.5 rounded-xl font-bold text-xs border transition-all ${T.passwordMode === 'id' ? on : off}">School ID (${st.id})</button>
                </div>
              </div>
              <div class="space-y-1">
                <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Additional Message / Note</label>
                <textarea id="modalNote" oninput="activeTranscriptState.note = this.value; refreshEmailPreview()" placeholder="Optional notes from teacher..." class="${inp}" rows="3">${T.note}</textarea>
              </div>
            </div>
            <div class="bg-slate-900 text-slate-100 p-5 rounded-2xl space-y-3 font-mono text-xs flex flex-col justify-between border border-slate-800">
              <div class="space-y-2">
                <div class="text-[10px] text-amber-400 font-bold uppercase tracking-wider">Email Preview</div>
                <div class="text-slate-400">To: <span id="emailPreviewTo" class="text-white"></span></div>
                <div class="text-slate-400 pt-1 border-t border-slate-800">Subject: Official Report of Grades - ${st.name}</div>
                <div id="emailPreviewBody" class="bg-slate-950 p-3 rounded-xl text-slate-300 whitespace-pre-line mt-2 text-[11px] leading-relaxed border border-slate-800/80"></div>
              </div>
              <button type="button" onclick="copyEmailDraftText()" class="w-full py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold transition-all">Copy Email Draft</button>
            </div>
          </div>
          <div class="bg-slate-50 dark:bg-slate-900/60 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-3 text-xs">
            <h3 class="font-bold text-slate-800 dark:text-slate-100">Transcript Summary Preview</h3>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-4 font-mono">
              <div>GWA: <b class="text-brand-600 dark:text-amber-400">${formatGwa(sm.gwa)}</b></div>
              <div>Standing: <b>${sm.standing.label}</b></div>
              <div>Passed: <b>${sm.passedCount} / ${sm.rows.length}</b></div>
              <div>Units: <b>${sm.unitsEvaluated}</b></div>
            </div>
          </div>
        </div>
        <div class="flex flex-wrap items-center justify-end gap-3 p-6 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/40">
          <button type="button" onclick="closeTranscriptModal()" class="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 font-bold text-xs">Cancel</button>
          <button type="button" onclick="dispatchTranscriptAndPDF(false)" class="px-4 py-2.5 rounded-xl bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-bold text-xs transition-all">📥 Download PDF</button>
          <button type="button" onclick="dispatchTranscriptAndPDF(true)" class="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shadow-lg shadow-amber-500/20 transition-all">✉️ Download PDF & Open Gmail</button>
        </div>
      </div>
    </div>`;
  refreshEmailPreview();
}

function closeTranscriptModal() {
  activeTranscriptState = null;
  renderTranscriptModal();
}

function copyEmailDraftText() {
  const T = activeTranscriptState, st = appState.students.find(s => s.id === T.studentId), em = transcriptEmail(st);
  navigator.clipboard.writeText(`To: ${T.to}\nSubject: ${em.subject}\n\n${em.body}`).then(() => showToast('Email draft copied!', 'success'));
}

function dispatchTranscriptAndPDF(openMail) {
  const T = activeTranscriptState;
  if (!T) return;
  const st = appState.students.find(s => s.id === T.studentId);
  if (!st) return;
  const to = (T.to || '').trim();
  if (openMail && !/^\S+@\S+\.\S+$/.test(to)) return showToast('Type a valid recipient email first.', 'error');
  if (!window.jspdf) return showToast('jsPDF library failed to load. Check internet connection.', 'error');

  const sm = getStudentSummary(st), em = transcriptEmail(st), S = appState.settings;
  const doc = new window.jspdf.jsPDF({ unit: 'mm', format: 'a4', encryption: { userPassword: em.pass, ownerPassword: em.pass, userPermissions: ['print'] } });
  const BLUE = [0, 43, 102], GOLD = [245, 166, 35], GRAY = [100, 116, 139], INK = [30, 41, 59];
  const g = v => (v === null || v === undefined || v === '' || isNaN(Number(v))) ? '-' : Number(v).toFixed(1);

  // Header band
  doc.setFillColor(...BLUE); doc.rect(0, 0, 210, 30, 'F');
  doc.setFillColor(...GOLD); doc.rect(0, 30, 210, 1.5, 'F');
  doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(16);
  doc.text(S.school, 105, 13, { align: 'center' });
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
  doc.text('OFFICIAL REPORT OF GRADES', 105, 20, { align: 'center' });
  doc.text(S.term, 105, 25.5, { align: 'center' });

  // Student info card
  doc.setDrawColor(203, 213, 225); doc.setFillColor(248, 250, 252); doc.roundedRect(14, 37, 182, 22, 2, 2, 'FD');
  const kv = (l, v, x, y) => { doc.setFontSize(9); doc.setFont('helvetica', 'bold'); doc.setTextColor(...GRAY); doc.text(l, x, y); doc.setFont('helvetica', 'normal'); doc.setTextColor(...INK); doc.text(String(v), x + 30, y); };
  kv('Student Name', st.name, 18, 44); kv('School ID', st.id, 18, 50); kv('Course', st.course, 18, 56);
  kv('Section', st.section, 112, 44); kv('Date Issued', new Date().toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric' }), 112, 50); kv('Units Credited', `${sm.unitsEvaluated} / ${sm.totalUnits}`, 112, 56);

  // Grades table
  const cols = [['CODE', 16, 'left'], ['SUBJECT TITLE', 36, 'left'], ['UNITS', 99, 'center'], ['PRELIM', 113, 'center'], ['MIDTERM', 129, 'center'], ['PRE-FINAL', 146, 'center'], ['AVG %', 162, 'center'], ['GRADE', 176, 'center'], ['STATUS', 188, 'center']];
  const head = y => {
    doc.setFillColor(...BLUE); doc.rect(14, y, 182, 8, 'F');
    doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5);
    cols.forEach(c => doc.text(c[0], c[1], y + 5.3, { align: c[2] }));
  };
  let y = 65; head(y); y += 8;
  sm.rows.forEach((r, i) => {
    if (y > 262) { doc.addPage(); y = 20; head(y); y += 8; }
    if (i % 2 === 0) { doc.setFillColor(241, 245, 249); doc.rect(14, y, 182, 7.5, 'F'); }
    const gr = r.g || {}, st2 = r.calc.status, ty = y + 5;
    doc.setFontSize(8.5); doc.setTextColor(...INK);
    doc.setFont('helvetica', 'bold'); doc.text(r.sub.code, 16, ty);
    doc.setFont('helvetica', 'normal'); doc.text(doc.splitTextToSize(r.sub.title, 56)[0], 36, ty);
    [[String(r.sub.units), 99], [g(gr.p), 113], [g(gr.m), 129], [g(gr.pf), 146], [r.calc.pct !== null ? r.calc.pct.toFixed(1) : '-', 162]].forEach(v => doc.text(v[0], v[1], ty, { align: 'center' }));
    doc.setFont('helvetica', 'bold'); doc.text(formatGradeEq(r.calc.eq), 176, ty, { align: 'center' });
    doc.setTextColor(...(st2 === 'passed' ? [5, 150, 105] : st2 === 'failed' ? [225, 29, 72] : [217, 119, 6]));
    doc.setFontSize(7.5); doc.text(st2 === 'passed' ? 'PASSED' : st2 === 'failed' ? 'FAILED' : 'INC', 188, ty, { align: 'center' });
    y += 7.5;
  });
  doc.setDrawColor(...BLUE); doc.setLineWidth(0.4); doc.line(14, y, 196, y);

  // Summary card
  if (y > 225) { doc.addPage(); y = 20; }
  y += 8;
  doc.setFillColor(238, 242, 255); doc.setDrawColor(203, 213, 225); doc.roundedRect(14, y, 182, 24, 2, 2, 'FD');
  doc.setTextColor(...GRAY); doc.setFont('helvetica', 'bold'); doc.setFontSize(8); doc.text('GENERAL WEIGHTED AVERAGE', 20, y + 7);
  doc.setTextColor(...BLUE); doc.setFontSize(20); doc.text(formatGwa(sm.gwa), 20, y + 18);
  doc.setFontSize(9); doc.setTextColor(...INK);
  doc.text(`Standing: ${sm.standing.label}`, 80, y + 9);
  doc.setFont('helvetica', 'normal'); doc.text(`Passed: ${sm.passedCount}   Failed: ${sm.failedCount}   Incomplete: ${sm.incCount}   Total subjects: ${sm.rows.length}`, 80, y + 16);
  y += 31;

  if (T.note) {
    doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(...INK); doc.text('Teacher Note:', 14, y);
    doc.setFont('helvetica', 'normal'); const lines = doc.splitTextToSize(T.note, 180); doc.text(lines, 14, y + 5); y += 5 + lines.length * 4.5 + 4;
  }
  if (y > 245) { doc.addPage(); y = 20; }
  doc.setFont('helvetica', 'normal'); doc.setFontSize(7); doc.setTextColor(...GRAY);
  doc.text(doc.splitTextToSize('Grading scale: 97-100 = 1.00 | 94-96 = 1.25 | 91-93 = 1.50 | 88-90 = 1.75 | 85-87 = 2.00 | 82-84 = 2.25 | 79-81 = 2.50 | 76-78 = 2.75 | 75 = 3.00 (lowest passing) | below 75 = 5.00 (failed). Term grades: Prelim & Midterm = Class Standing x2 + Exam x1; Pre-Final = Class Standing x1 + Exam x2.', 182), 14, y);
  y += 22;
  doc.setDrawColor(...INK); doc.setLineWidth(0.3); doc.line(130, y, 192, y);
  doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(...INK); doc.text(S.registrar, 161, y + 5, { align: 'center' });
  doc.setFont('helvetica', 'normal'); doc.setFontSize(7.5); doc.setTextColor(...GRAY); doc.text('Registrar / Professor', 161, y + 9.5, { align: 'center' });

  // Footer on every page
  const n = doc.getNumberOfPages();
  for (let p = 1; p <= n; p++) {
    doc.setPage(p); doc.setDrawColor(203, 213, 225); doc.setLineWidth(0.2); doc.line(14, 285, 196, 285);
    doc.setFontSize(7); doc.setTextColor(...GRAY);
    doc.text(`${S.school} • ${st.name} (${st.id}) • Confidential`, 14, 290);
    doc.text(`Page ${p} of ${n}`, 196, 290, { align: 'right' });
  }

  const filename = `UA_Grades_${st.id}_${st.section}.pdf`;
  doc.save(filename);
  appState.log.unshift({ when: new Date().toLocaleString(), sid: st.id, name: st.name, to: to || '(download only)', pwLabel: em.label, file: filename });
  saveState();
  if (openMail) window.open(`https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(to)}&su=${encodeURIComponent(em.subject)}&body=${encodeURIComponent(em.body)}`, '_blank');
  showToast(openMail ? 'PDF downloaded. Attach it in the Gmail window.' : 'PDF downloaded successfully!', 'success');
}

/* ==========================================================================
   16. APPLICATION BOOTSTRAP & INITIALIZATION
   ========================================================================== */
/* ==========================================================================
   Student grade table drawn as an image (canvas) so the numbers are not
   present as text in the page's HTML.
   ========================================================================== */
function drawGradeCanvas() {
  const canvas = document.getElementById('gradeCanvas');
  const wrap = document.getElementById('gradeCanvasWrap');
  if (!canvas || !wrap || !authUser || authUser.role !== 'student') return;
  const student = appState.students.find(s => s.id === authUser.studentId);
  if (!student) return;
  const sm = getStudentSummary(student);

  const dark = uiState.darkMode;
  const C = dark ? {
    text: '#e2e8f0', muted: '#94a3b8', line: 'rgba(148,163,184,0.18)', code: '#fbbf24', grade: '#fbbf24',
    passedBg: 'rgba(16,185,129,0.15)', passedFg: '#34d399', failedBg: 'rgba(244,63,94,0.15)', failedFg: '#fb7185',
    otherBg: 'rgba(245,158,11,0.15)', otherFg: '#fbbf24'
  } : {
    text: '#1e293b', muted: '#94a3b8', line: 'rgba(148,163,184,0.35)', code: '#002B66', grade: '#002B66',
    passedBg: 'rgba(16,185,129,0.12)', passedFg: '#059669', failedBg: 'rgba(244,63,94,0.12)', failedFg: '#e11d48',
    otherBg: 'rgba(245,158,11,0.15)', otherFg: '#d97706'
  };

  // Only the released term(s) are shown; average/grade/status appear after Finals
  const vis = visibleTerms(), fin = finalsReleased();
  const cols = [
    { key: 'code', w: 96, align: 'left', label: 'CODE' },
    { key: 'title', w: 0, align: 'left', label: 'SUBJECT TITLE' },
    { key: 'units', w: 64, align: 'center', label: 'UNITS' },
    ...(vis.includes('p') ? [{ key: 'p', w: 80, align: 'center', label: 'PRELIM' }] : []),
    ...(vis.includes('m') ? [{ key: 'm', w: 84, align: 'center', label: 'MIDTERM' }] : []),
    ...(vis.includes('pf') ? [{ key: 'pf', w: 90, align: 'center', label: 'PRE-FINAL' }] : []),
    ...(fin ? [
      { key: 'pct', w: 100, align: 'center', label: 'AVERAGE %' },
      { key: 'eq', w: 80, align: 'center', label: 'GRADE' },
      { key: 'status', w: 120, align: 'center', label: 'STATUS' }
    ] : [])
  ];
  const fixed = cols.reduce((a, c) => a + c.w, 0);
  const W = Math.max(wrap.clientWidth || 0, fixed + 280);
  cols.find(c => c.key === 'title').w = W - fixed;

  const headerH = 44, rowH = 52, H = headerH + rowH * sm.rows.length + 4;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  canvas.style.width = W + 'px';
  canvas.style.height = H + 'px';
  canvas.style.display = 'block';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const SANS = '"Plus Jakarta Sans", sans-serif';
  const MONO = '"JetBrains Mono", monospace';
  const fmt = v => (v === null || v === undefined || v === '' || isNaN(Number(v))) ? '-' : Number(v).toFixed(1);

  const fit = (text, maxW) => {
    if (ctx.measureText(text).width <= maxW) return text;
    while (text.length > 1 && ctx.measureText(text + '…').width > maxW) text = text.slice(0, -1);
    return text + '…';
  };

  const colX = [];
  let x = 0;
  cols.forEach(c => { colX.push(x); x += c.w; });
  const place = (c, i, pad = 16) => c.align === 'left' ? colX[i] + pad : colX[i] + c.w / 2;

  // header
  ctx.textBaseline = 'middle';
  ctx.font = `700 10px ${SANS}`;
  cols.forEach((c, i) => {
    ctx.fillStyle = C.muted;
    ctx.textAlign = c.align === 'left' ? 'left' : 'center';
    ctx.fillText(c.label, place(c, i), headerH / 2);
  });
  ctx.strokeStyle = C.line; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, headerH + 0.5); ctx.lineTo(W, headerH + 0.5); ctx.stroke();

  // rows
  sm.rows.forEach((r, ri) => {
    const cy = headerH + ri * rowH + rowH / 2;
    const g = r.g || {};
    const status = r.calc.status;
    const vals = {
      code: r.sub.code, title: r.sub.title, units: r.sub.units,
      p: fmt(g.p), m: fmt(g.m), pf: fmt(g.pf),
      pct: r.calc.pct !== null ? r.calc.pct.toFixed(1) + '%' : '-',
      eq: formatGradeEq(r.calc.eq)
    };

    cols.forEach((c, i) => {
      if (c.key === 'status') return;
      ctx.textAlign = c.align === 'left' ? 'left' : 'center';
      if (c.key === 'code') { ctx.font = `700 12px ${MONO}`; ctx.fillStyle = C.code; }
      else if (c.key === 'title') { ctx.font = `600 12px ${SANS}`; ctx.fillStyle = C.text; }
      else if (c.key === 'eq') { ctx.font = `800 13px ${MONO}`; ctx.fillStyle = C.grade; }
      else if (c.key === 'pct') { ctx.font = `600 12px ${MONO}`; ctx.fillStyle = C.text; }
      else { ctx.font = `400 12px ${MONO}`; ctx.fillStyle = C.text; }
      const t = c.key === 'title' ? fit(String(vals.title), c.w - 24) : String(vals[c.key]);
      ctx.fillText(t, place(c, i), cy);
    });

    // status pill (only when Finals are released)
    const si = cols.findIndex(c => c.key === 'status');
    if (si >= 0) {
      const sc = cols[si];
      const label = status.toUpperCase();
      ctx.font = `700 10px ${SANS}`;
      const pw = ctx.measureText(label).width + 22, ph = 22;
      const px = colX[si] + sc.w / 2 - pw / 2, py = cy - ph / 2;
      ctx.fillStyle = status === 'passed' ? C.passedBg : status === 'failed' ? C.failedBg : C.otherBg;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(px, py, pw, ph, 11); else ctx.rect(px, py, pw, ph);
      ctx.fill();
      ctx.fillStyle = status === 'passed' ? C.passedFg : status === 'failed' ? C.failedFg : C.otherFg;
      ctx.textAlign = 'center';
      ctx.fillText(label, colX[si] + sc.w / 2, cy + 0.5);
    }

    if (ri < sm.rows.length - 1) {
      ctx.strokeStyle = C.line;
      ctx.beginPath(); ctx.moveTo(0, headerH + (ri + 1) * rowH + 0.5); ctx.lineTo(W, headerH + (ri + 1) * rowH + 0.5); ctx.stroke();
    }
  });
}

function setStudentTerm(key) {
  uiState.studentTerm = key;
  renderApp();
}

function setStudentSubject(id) {
  uiState.studentSubject = id;
  renderApp();
}

function getStudentClassData(student) {
  const term = uiState.studentTerm || 'p';
  const subjects = getStudentSubjects(student);
  const picked = subjects.find(s => s.id === uiState.studentSubject) || subjects[0];
  const subjectId = picked ? picked.id : null;

  const summary = subjects.map(sub => {
    const bd = computeTermBreakdown(student, sub.id, term);
    const rec = (appState.grades[student.id] || {})[sub.id] || {};
    return { sub, bd, grade: rec[term] };
  });

  const detail = { quizzes: [], activities: [], exam: [], attendance: [] };
  if (subjectId) {
    const cw = getClassWork(student.section, subjectId, term, false);
    const rec = (appState.grades[student.id] || {})[subjectId] || {};
    const items = rec.items || {};
    const att = rec.att || {};
    const pct = (sc, tt) => hasVal(sc) ? pctOf(sc, tt).toFixed(1) + '%' : '-';
    const row = it => [it.name, hasVal(items[it.id]) ? String(items[it.id]) : '-', String(it.total), pct(items[it.id], it.total)];
    detail.quizzes = cw.quizzes.map(row);
    detail.activities = cw.activities.map(row);
    if (cw.exam) detail.exam = [row({ id: cw.exam.id, name: 'Exam', total: cw.exam.total })];
    detail.attendance = cw.dates.map(d => {
      const st = att[d.id];
      return [fmtDate(d.date), st ? { t: ATT_STATUS[st].label, pill: true, tone: ATT_STATUS[st].tone } : { t: 'Not marked', tone: 'muted' }];
    });
  }
  return { term, subjects, subjectId, summary, detail };
}

/* Generic image-table renderer: draws text onto a canvas so it is not present in the page HTML */
function drawGenericTable(canvasId, wrapId, cols, rows, minFlex) {
  const canvas = document.getElementById(canvasId);
  const wrap = document.getElementById(wrapId);
  if (!canvas || !wrap) return;

  const dark = uiState.darkMode;
  const C = dark
    ? { text: '#e2e8f0', muted: '#94a3b8', line: 'rgba(148,163,184,0.18)', code: '#fbbf24', accent: '#fbbf24',
        pass: ['rgba(16,185,129,0.15)', '#34d399'], fail: ['rgba(244,63,94,0.15)', '#fb7185'],
        warn: ['rgba(245,158,11,0.15)', '#fbbf24'], muted2: ['rgba(148,163,184,0.15)', '#94a3b8'] }
    : { text: '#1e293b', muted: '#94a3b8', line: 'rgba(148,163,184,0.35)', code: '#002B66', accent: '#002B66',
        pass: ['rgba(16,185,129,0.12)', '#059669'], fail: ['rgba(244,63,94,0.12)', '#e11d48'],
        warn: ['rgba(245,158,11,0.15)', '#d97706'], muted2: ['rgba(100,116,139,0.12)', '#64748b'] };

  const flexIdx = cols.findIndex(c => c.w === 0);
  const fixed = cols.reduce((a, c) => a + c.w, 0);
  const W = Math.max(wrap.clientWidth || 0, fixed + (minFlex || 200));
  if (flexIdx >= 0) cols[flexIdx].w = W - fixed;

  const headerH = 42, rowH = 44, H = headerH + rowH * rows.length + 4;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  canvas.style.width = W + 'px';
  canvas.style.height = H + 'px';
  canvas.style.display = 'block';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const SANS = '"Plus Jakarta Sans", sans-serif';
  const MONO = '"JetBrains Mono", monospace';
  const colX = [];
  let x = 0;
  cols.forEach(c => { colX.push(x); x += c.w; });
  const place = (c, i) => c.align === 'left' ? colX[i] + 16 : colX[i] + c.w / 2;
  const fit = (text, maxW) => {
    if (ctx.measureText(text).width <= maxW) return text;
    while (text.length > 1 && ctx.measureText(text + '…').width > maxW) text = text.slice(0, -1);
    return text + '…';
  };

  ctx.textBaseline = 'middle';
  ctx.font = `700 10px ${SANS}`;
  cols.forEach((c, i) => {
    ctx.fillStyle = C.muted;
    ctx.textAlign = c.align === 'left' ? 'left' : 'center';
    ctx.fillText(c.label, place(c, i), headerH / 2);
  });
  ctx.strokeStyle = C.line; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, headerH + 0.5); ctx.lineTo(W, headerH + 0.5); ctx.stroke();

  rows.forEach((r, ri) => {
    const cy = headerH + ri * rowH + rowH / 2;
    cols.forEach((c, i) => {
      const cell = (r[i] !== null && typeof r[i] === 'object') ? r[i] : { t: String(r[i]) };
      ctx.textAlign = c.align === 'left' ? 'left' : 'center';
      if (cell.pill) {
        ctx.font = `700 10px ${SANS}`;
        const label = cell.t.toUpperCase();
        const pw = ctx.measureText(label).width + 22, ph = 22;
        const px = colX[i] + c.w / 2 - pw / 2, py = cy - ph / 2;
        const pal = cell.tone === 'pass' ? C.pass : cell.tone === 'fail' ? C.fail : cell.tone === 'warn' ? C.warn : C.muted2;
        ctx.fillStyle = pal[0];
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(px, py, pw, ph, 11); else ctx.rect(px, py, pw, ph);
        ctx.fill();
        ctx.fillStyle = pal[1];
        ctx.textAlign = 'center';
        ctx.fillText(label, colX[i] + c.w / 2, cy + 0.5);
        return;
      }
      if (c.font === 'code') { ctx.font = `700 12px ${MONO}`; ctx.fillStyle = C.code; }
      else if (c.font === 'title') { ctx.font = `600 12px ${SANS}`; ctx.fillStyle = C.text; }
      else if (c.font === 'grade') { ctx.font = `800 13px ${MONO}`; ctx.fillStyle = C.accent; }
      else { ctx.font = `400 12px ${MONO}`; ctx.fillStyle = C.text; }
      if (cell.tone === 'muted') ctx.fillStyle = C.muted;
      const t = c.align === 'left' ? fit(cell.t, c.w - 24) : cell.t;
      ctx.fillText(t, place(c, i), cy);
    });
    if (ri < rows.length - 1) {
      ctx.strokeStyle = C.line;
      ctx.beginPath(); ctx.moveTo(0, headerH + (ri + 1) * rowH + 0.5); ctx.lineTo(W, headerH + (ri + 1) * rowH + 0.5); ctx.stroke();
    }
  });
}

function drawCompCanvas() {
  if (!authUser || authUser.role !== 'student') return;
  const student = appState.students.find(s => s.id === authUser.studentId);
  if (!student) return;
  const d = getStudentClassData(student);
  const pct = v => (v === null || v === undefined) ? '-' : v.toFixed(1) + '%';

  drawGenericTable('stSummaryCanvas', 'stSummaryWrap', [
    { w: 90, align: 'left', label: 'CODE', font: 'code' },
    { w: 0, align: 'left', label: 'SUBJECT TITLE', font: 'title' },
    { w: 100, align: 'center', label: 'QUIZZES', font: 'mono' },
    { w: 100, align: 'center', label: 'ACTIVITIES', font: 'mono' },
    { w: 90, align: 'center', label: 'EXAM', font: 'mono' },
    { w: 110, align: 'center', label: 'ATTENDANCE', font: 'mono' },
    { w: 110, align: 'center', label: 'TERM GRADE', font: 'grade' }
  ], d.summary.map(r => [
    r.sub.code, r.sub.title,
    pct(r.bd.quiz && r.bd.quiz.pct), pct(r.bd.act && r.bd.act.pct), pct(r.bd.exam && r.bd.exam.pct), pct(r.bd.attendance.pct),
    (r.grade === null || r.grade === undefined) ? '-' : Number(r.grade).toFixed(1) + '%'
  ]), 240);

  const scoreCols = label => [
    { w: 0, align: 'left', label, font: 'title' },
    { w: 100, align: 'center', label: 'SCORE', font: 'mono' },
    { w: 100, align: 'center', label: 'TOTAL', font: 'mono' },
    { w: 110, align: 'center', label: 'PERCENT', font: 'grade' }
  ];
  drawGenericTable('stQuizCanvas', 'stQuizWrap', scoreCols('QUIZ'), d.detail.quizzes, 200);
  drawGenericTable('stActCanvas', 'stActWrap', scoreCols('ACTIVITY'), d.detail.activities, 200);
  drawGenericTable('stExamCanvas', 'stExamWrap', scoreCols('EXAM'), d.detail.exam, 200);
  drawGenericTable('stAttCanvas', 'stAttWrap', [
    { w: 0, align: 'left', label: 'DATE', font: 'title' },
    { w: 160, align: 'center', label: 'STATUS', font: 'mono' }
  ], d.detail.attendance, 200);
}

let gradeCanvasResizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(gradeCanvasResizeTimer);
  gradeCanvasResizeTimer = setTimeout(() => { drawGradeCanvas(); drawCompCanvas(); }, 150);
});

function renderPasswordRecoveryPage() {
  if (recoveryLinkError || !recoveryAccessToken) {
    return `
      <main class="min-h-screen flex items-center justify-center p-6">
        <section class="glass-panel w-full max-w-md p-8 rounded-3xl space-y-4 text-center">
          <h1 class="text-2xl font-black text-slate-800 dark:text-slate-100">Reset link unavailable</h1>
          <p class="text-sm text-slate-600 dark:text-slate-300">This password reset link is invalid or has expired. Ask your administrator to send a new one.</p>
          <button type="button" onclick="returnFromPasswordRecovery()" class="w-full py-3 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold">Return to sign in</button>
        </section>
      </main>`;
  }

  return `
    <main class="min-h-screen flex items-center justify-center p-6">
      <section class="glass-panel w-full max-w-md p-8 rounded-3xl space-y-5">
        <div class="text-center space-y-2">
          <h1 class="text-2xl font-black text-slate-800 dark:text-slate-100">Choose a new password</h1>
          <p class="text-sm text-slate-600 dark:text-slate-300">Enter a new password for your student account. Use at least 8 characters.</p>
        </div>
        <form class="space-y-4" onsubmit="handlePasswordRecoverySubmit(event)">
          <label class="block space-y-1 text-sm font-bold text-slate-700 dark:text-slate-200">
            New password
            <input id="recoveryPassword" type="password" minlength="8" maxlength="256" autocomplete="new-password" required class="w-full px-4 py-3 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white" />
          </label>
          <label class="block space-y-1 text-sm font-bold text-slate-700 dark:text-slate-200">
            Confirm new password
            <input id="recoveryPasswordConfirm" type="password" minlength="8" maxlength="256" autocomplete="new-password" required class="w-full px-4 py-3 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white" />
          </label>
          <button type="submit" class="w-full py-3 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold">Update password</button>
        </form>
      </section>
    </main>`;
}

async function handlePasswordRecoverySubmit(event) {
  event.preventDefault();
  const password = document.getElementById('recoveryPassword')?.value || '';
  const confirmation = document.getElementById('recoveryPasswordConfirm')?.value || '';
  if (password.length < 8 || password.length > 256) {
    showToast('Choose a password between 8 and 256 characters.', 'error');
    return;
  }
  if (password !== confirmation) {
    showToast('The passwords do not match.', 'error');
    return;
  }
  if (!recoveryAccessToken) {
    recoveryMode = true;
    recoveryLinkError = 'missing recovery token';
    renderApp();
    return;
  }

  try {
    const response = await fetch('/api/auth/update-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${recoveryAccessToken}`
      },
      body: JSON.stringify({ password })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'The password could not be updated.');
    recoveryMode = false;
    recoveryAccessToken = '';
    recoveryLinkError = '';
    setAuth(null);
    renderApp();
    showToast('Password updated. You can now sign in with your new password.', 'success');
  } catch (error) {
    showToast(error.message || 'The password could not be updated.', 'error');
  }
}

function returnFromPasswordRecovery() {
  recoveryMode = false;
  recoveryAccessToken = '';
  recoveryLinkError = '';
  renderApp();
}

function renderStudentPrivacyAcknowledgment() {
  return `
    <main class="min-h-screen flex items-center justify-center p-4 sm:p-6 bg-slate-950 text-slate-100">
      <section role="dialog" aria-modal="true" aria-labelledby="studentPrivacyTitle" class="glass-panel w-full max-w-xl p-6 sm:p-8 rounded-3xl space-y-5 border border-white/10">
        <div>
          <p class="text-xs font-bold uppercase tracking-widest text-amber-400">GradeFlow Student Portal</p>
          <h1 id="studentPrivacyTitle" class="mt-2 text-2xl font-black">Student Privacy &amp; Responsible Use</h1>
          <p class="mt-3 text-sm text-slate-300">Your account can display your academic information and grades. Please use it carefully:</p>
        </div>
        <ul class="space-y-2 text-sm text-slate-300 list-disc pl-5">
          <li>Access only your own student account and academic records.</li>
          <li>Keep your password private, and sign out when using a shared device.</li>
          <li>Do not copy, share, or attempt to access another student’s records.</li>
          <li>Contact your teacher or school administrator if you notice incorrect or exposed information.</li>
        </ul>
        <label class="flex items-start gap-3 rounded-xl border border-slate-700 bg-slate-900/70 p-4 text-sm text-slate-200">
          <input id="studentPrivacyConsent" type="checkbox" onchange="document.getElementById('studentPrivacyContinue').disabled = !this.checked" class="mt-1 h-4 w-4 shrink-0 accent-amber-500" />
          <span>I have read and agree to use the GradeFlow student portal responsibly and access only my own academic information.</span>
        </label>
        <div class="flex flex-col-reverse sm:flex-row sm:justify-end gap-3">
          <button type="button" onclick="handleLogout()" class="px-5 py-3 rounded-xl border border-slate-600 text-slate-200 text-sm font-bold hover:bg-slate-800">Log Out</button>
          <button id="studentPrivacyContinue" type="button" disabled onclick="acceptStudentPrivacyAcknowledgment()" class="px-5 py-3 rounded-xl bg-amber-500 text-slate-950 text-sm font-bold hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-40">Agree and Continue</button>
        </div>
        <p class="text-center text-[11px] text-slate-500">You may be asked to acknowledge this notice again after signing out.</p>
      </section>
    </main>`;
}

async function acceptStudentPrivacyAcknowledgment() {
  const checkbox = document.getElementById('studentPrivacyConsent');
  if (!authUser || authUser.role !== 'student' || !checkbox?.checked) return;

  try {
    sessionStorage.setItem(studentPrivacyConsentKey(), 'accepted');
  } catch {
    showToast('Your browser could not save the acknowledgment. Enable session storage and try again.', 'error');
    return;
  }

  const loaded = await initializeAppFromSupabase();
  if (!loaded) {
    try { sessionStorage.removeItem(studentPrivacyConsentKey()); } catch {}
    renderApp();
    return;
  }
  showToast('Thank you. Your student portal is ready.', 'success');
}

function renderApp() {
  const root = document.getElementById('app');
  if (!root) return;

  if (recoveryMode) {
    root.innerHTML = renderPasswordRecoveryPage();
  } else if (!authUser) {
    root.innerHTML = renderLoginPage();
  } else if (authUser.role === 'student' && !hasStudentPrivacyConsent()) {
    root.innerHTML = renderStudentPrivacyAcknowledgment();
  } else {
    root.innerHTML = renderMainLayout();
    drawGradeCanvas();
    drawCompCanvas();
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { drawGradeCanvas(); drawCompCanvas(); });
  }
}

/* Deterrents for student view: block right-click, copy and common dev-tool shortcuts */
function isStudentSession() {
  return authUser && authUser.role === 'student';
}
document.addEventListener('contextmenu', e => { if (isStudentSession()) e.preventDefault(); });
document.addEventListener('copy', e => { if (isStudentSession()) e.preventDefault(); });
document.addEventListener('selectstart', e => { if (isStudentSession()) e.preventDefault(); });
document.addEventListener('keydown', e => {
  if (!isStudentSession()) return;
  const k = e.key.toLowerCase();
  const blocked = e.key === 'F12' ||
    (e.ctrlKey && e.shiftKey && ['i', 'j', 'c'].includes(k)) ||
    (e.ctrlKey && ['u', 's', 'c', 'a'].includes(k));
  if (blocked) e.preventDefault();
});

document.addEventListener('DOMContentLoaded', () => {
  (async () => {
    if (recoveryMode) {
      renderApp();
      return;
    }
    await initializeAppFromSupabase();
    recomputeAllTermGrades();
    saveState(false);
    renderApp();
  })();
});
=======
const SUPABASE_API = '/api/tables';
const AUTH_SESSION_KEY = 'ua_gradeflow_v6_session';
const STUDENT_PRIVACY_CONSENT_PREFIX = 'ua_gradeflow_student_privacy_v1:';
let settingsRecordId = null;
let recoveryMode = false;
let recoveryAccessToken = '';
let recoveryLinkError = '';

// Supabase returns recovery credentials in the URL fragment. Capture them only
// in memory and immediately remove them from the visible address bar.
{
  const hash = window.location?.hash || '';
  if (hash.startsWith('#')) {
    const recoveryParams = new URLSearchParams(hash.slice(1));
    if (recoveryParams.get('type') === 'recovery' || recoveryParams.has('error_code')) {
      recoveryMode = true;
      recoveryAccessToken = recoveryParams.get('access_token') || '';
      recoveryLinkError = recoveryParams.get('error_description') || '';
      try {
        window.history?.replaceState(null, '', `${window.location.pathname || '/'}${window.location.search || ''}`);
      } catch {}
    }
  }
}

/* ==========================================================================
   1. DATA MODELS & LOCAL STORAGE MANAGEMENT
   ========================================================================== */
const STORAGE_KEY = 'ua_gradeflow_v6_store';
const AUTH_KEY = 'ua_gradeflow_v6_auth';
const COURSES = [
  { code: 'BSIT', name: 'BS Information Technology' },
  { code: 'BSCS', name: 'BS Computer Science' },
  { code: 'BSN', name: 'BS in Nursing' }
];

const SECTIONS = [
  { id: 'BSIT-1A', course: 'BSIT', year: '1st Year' },
  { id: 'BSIT-1B', course: 'BSIT', year: '1st Year' },
  { id: 'BSCS-1A', course: 'BSCS', year: '1st Year' },
  { id: 'BSN-3A', course: 'BSN', year: '3rd Year' }
];

const DEFAULT_MINORS = [
  ['GE101', 'Understanding the Self', 3],
  ['GE102', 'Purposive Communication', 3],
  ['GE103', 'Ethics', 3],
  ['PE101', 'Physical Education 1', 2],
  ['NSTP1', 'National Service Training Program 1', 3]
];

// ==========================================
// SUPABASE SYNC HELPERS
// ==========================================

// Save a specific table's item or entire state
async function syncTableToSupabase(tableName, recordId, dataObject) {
    const session = getAuthSession();
    if (!session?.accessToken) throw new Error('Please sign in before saving database changes.');
    const response = await fetch(`${SUPABASE_API}/${encodeURIComponent(tableName)}/${encodeURIComponent(recordId)}`, {
        method: 'PUT',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.accessToken}`
        },
        body: JSON.stringify(dataObject)
    });
    if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        const error = new Error(result.error || `Unable to sync ${tableName} (${response.status}).`);
        error.statusCode = response.status;
        throw error;
    }
    if (response.status === 204) return null;
    return await response.json().catch(() => null);
}

//
async function saveStudentToSupabase(studentData, provisionAccount = false) {
  const studentId = String(studentData.id || studentData.studentNumber);
  if (provisionAccount) {
    const session = getAuthSession();
    if (!session?.accessToken) throw new Error('Please sign in before enrolling a student.');
    const response = await fetch('/api/auth/enroll-student', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.accessToken}`
      },
      body: JSON.stringify({ student: studentData })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Student account could not be enrolled.');
    return result;
  }
  await syncTableToSupabase('students', studentId, studentData);
}
// ==========================================
// APPSTATE SUPABASE INTEGRATION
// ==========================================

async function initializeAppFromSupabase() {
    try {
        const session = getAuthSession();
        if (!session?.accessToken) {
            return false;
        }
        const authCheck = await fetch('/api/auth/me', {
            headers: { Authorization: `Bearer ${session.accessToken}` }
        });
        if (!authCheck.ok) {
            setAuth(null);
            showToast('Your session has expired. Please sign in again.', 'error');
            return false;
        }
        const verifiedSession = await authCheck.json();
        if (!verifiedSession?.user) {
            setAuth(null);
            showToast('Your session could not be verified. Please sign in again.', 'error');
            return false;
        }
        // Treat the server-verified profile as authoritative; sessionStorage is
        // only a cache and can be edited by the browser user.
        authUser = verifiedSession.user;
        sessionStorage.setItem(AUTH_KEY, JSON.stringify(authUser));
        if (authUser.role === 'student' && !hasStudentPrivacyConsent(authUser)) {
            renderApp();
            return true;
        }
        const studentId = authUser?.studentId || '';
        const tables = authUser?.role === 'student'
            ? [
                ['subjects'], ['courses'], ['sections'],
                ['students', studentId], ['grades', studentId]
              ]
            : [
                ['settings'], ['subjects'], ['courses'], ['sections'], ['classwork'],
                ['teachers'], ['students'], ['grades'], ['log']
              ];
        const loaded = await Promise.all(tables.map(async ([tableName, recordId]) => {
            try {
                return [tableName, await loadTableFromSupabase(tableName, recordId)];
            } catch (err) {
                // Students may not have a grades row until their first grade is
                // entered. Treat that as an empty gradebook, not a missing
                // student account or an expired session.
                if (authUser?.role === 'student' && tableName === 'grades' && err.statusCode === 404) {
                    return [tableName, []];
                }
                err.tableName = tableName;
                throw err;
            }
        }));

        for (const [tableName, rows] of loaded) {
            if (!rows) continue;
            const values = rows.map(row => row.data ?? row);
            if (tableName === 'settings') {
                settingsRecordId = rows[0]?.id ?? null;
                appState.settings = values[0] || appState.settings;
            } else if (['subjects', 'courses', 'sections', 'teachers', 'students', 'log'].includes(tableName)) {
                appState[tableName] = values;
            } else {
                appState[tableName] = Object.fromEntries(rows.map(row => [row.id, row.data ?? row]));
            }
        }

        saveState(false);
        renderApp();
        return true;
    } catch (err) {
        console.error("Error loading app state from Supabase:", err);
        if (err.statusCode === 401) setAuth(null);
        if (authUser?.role === 'student' && err.tableName === 'students' && err.statusCode === 404) {
            setAuth(null);
            showToast(
                'Your sign-in is valid, but your student record was not found. Ask an administrator to restore your student record using the same student ID and email.',
                'error'
            );
            return false;
        }
        showToast(err.message || 'Unable to load the shared database.', 'error');
        return false;
    }
}

async function loadTableFromSupabase(tableName, recordId) {
    const allowed = new Set(['settings', 'subjects', 'courses', 'sections', 'classwork', 'teachers', 'students', 'grades', 'log']);
    if (!allowed.has(tableName)) throw new Error('Unknown data table.');
    const session = getAuthSession();
    if (!session?.accessToken) throw new Error('Please sign in to load shared data.');
    const url = recordId
        ? `${SUPABASE_API}/${encodeURIComponent(tableName)}/${encodeURIComponent(recordId)}`
        : `${SUPABASE_API}/${encodeURIComponent(tableName)}`;
    const response = await fetch(url, {
        headers: { Authorization: `Bearer ${session.accessToken}` }
    });
    if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        const error = new Error(result.error || `Unable to load ${tableName} (${response.status}).`);
        error.statusCode = response.status;
        throw error;
    }
    const rows = await response.json();
    if (recordId) return rows && typeof rows === 'object' ? [rows] : [];
    return Array.isArray(rows) ? rows : [];
}

const CURRICULUM_YEAR_LEVELS = ['1st Year', '2nd Year', '3rd Year', '4th Year'];
const CURRICULUM_SEMESTERS = ['1st Semester', '2nd Semester', 'Summer'];

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

function getYearLevelOptions() {
  return [...new Set([
    ...CURRICULUM_YEAR_LEVELS,
    ...(appState.sections || []).map(section => String(section.year || '').trim()).filter(Boolean)
  ])];
}

function normalizeSemesterLabel(value) {
  const text = String(value || '').toLowerCase();
  if (text.includes('summer')) return 'Summer';
  if (text.includes('2nd') || text.includes('second')) return '2nd Semester';
  if (text.includes('1st') || text.includes('first')) return '1st Semester';
  return '';
}

function getCurrentCurriculumSemester() {
  return normalizeSemesterLabel(appState.settings?.term);
}

function getStudentSubjects(student) {
  const courseSubjects = (appState.subjects || []).filter(subject => subject.course === student.course);
  if (authUser?.role === 'teacher') {
    const faculty = (appState.teachers || []).find(item => (item.username || item.id) === authUser.username);
    const assigned = new Set((faculty?.assignments || [])
      .filter(item => String(item.status || 'active').toLowerCase() === 'active' && String(item.sectionId) === String(student.section))
      .map(item => String(item.subjectId)));
    return courseSubjects.filter(subject => assigned.has(String(subject.id)));
  }
  const gradeRecords = appState.grades?.[student.id] || {};
  const historicIds = new Set(Object.entries(gradeRecords)
    .filter(([, record]) => record && Object.keys(record).length > 0)
    .map(([subjectId]) => String(subjectId)));
  if (!Array.isArray(student.subjectEnrollments)) {
    // Preserve the legacy behavior for old subjects, but do not make newly
    // organized curriculum subjects appear for students enrolled earlier.
    return courseSubjects.filter(subject =>
      (!subject.yearLevel || !subject.semester) || historicIds.has(String(subject.id))
    );
  }

  const enrolledIds = new Set(student.subjectEnrollments
    .filter(enrollment => ['enrolled', 'completed'].includes(String(enrollment.status || 'enrolled').toLowerCase()))
    .map(enrollment => String(enrollment.subjectId)));
  return courseSubjects.filter(subject => enrolledIds.has(String(subject.id)) || historicIds.has(String(subject.id)));
}

function getSubjectsForSection(courseCode, sectionId) {
  const section = appState.sections.find(item => item.id === sectionId);
  const sectionStudents = appState.students.filter(student => student.section === sectionId);
  const currentSemester = getCurrentCurriculumSemester();
  const subjects = appState.subjects.filter(subject => {
    if (subject.course !== courseCode) return false;
    const hasExistingGrade = sectionStudents.some(student => {
      const record = appState.grades?.[student.id]?.[subject.id];
      return record && Object.keys(record).length > 0;
    });
    const explicitlyAssigned = sectionStudents.some(student =>
      (student.subjectEnrollments || []).some(item => item.subjectId === subject.id && item.status !== 'Dropped')
    );
    const isLegacy = !subject.yearLevel || !subject.semester;
    const matchesOffering = section && subject.yearLevel === section.year && subject.semester === currentSemester && subject.status !== 'inactive';
    return isLegacy || matchesOffering || explicitlyAssigned || hasExistingGrade;
  });
  if (authUser?.role === 'teacher') {
    const faculty = (appState.teachers || []).find(item => (item.username || item.id) === authUser.username);
    const assignedIds = new Set((faculty?.assignments || [])
      .filter(item => String(item.status || 'active').toLowerCase() === 'active' && String(item.sectionId) === String(sectionId))
      .map(item => String(item.subjectId)));
    return subjects.filter(subject => assignedIds.has(String(subject.id)));
  }
  return subjects;
}

function hasPrerequisiteCycle(subjectId, prerequisiteIds) {
  const graph = new Map(appState.subjects.map(subject => [
    subject.id,
    subject.id === subjectId ? prerequisiteIds : (subject.prerequisites || [])
  ]));
  if (!graph.has(subjectId)) graph.set(subjectId, prerequisiteIds);
  const visiting = new Set();
  const visited = new Set();
  function visit(id) {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const next of graph.get(id) || []) if (visit(next)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  }
  return [...graph.keys()].some(visit);
}

function generateSubjectsSeed() {
  const subjects = [];
  const majors = {
    BSIT: [
      ['IT101', 'Introduction to Computing', 3],
      ['IT102', 'Computer Programming 1', 3],
      ['IT103', 'Data Structures and Algorithms', 3],
      ['IT104', 'Web System Development', 3]
    ],
    BSCS: [
      ['CS101', 'Introduction to Computing', 3],
      ['CS102', 'Computer Programming 1', 3],
      ['CS103', 'Data Structures and Algorithms', 3],
      ['CS104', 'Discrete Structures', 3],
      ['CS105', 'Web System Development', 3]
    ],
    BSN: [
      ['NUR101', 'Anatomy and Physiology', 5],
      ['NUR102', 'Fundamentals of Nursing', 4],
      ['NUR103', 'Health Assessment', 3]
    ]
  };

  COURSES.forEach(c => {
    const courseMajors = majors[c.code] || [['GEN101', 'Core Subject 1', 3]];
    courseMajors.forEach(m => {
      subjects.push({ id: `${c.code}-${m[0]}`, course: c.code, code: m[0], title: m[1], type: 'major', units: m[2] });
    });
    DEFAULT_MINORS.forEach(m => {
      subjects.push({ id: `${c.code}-${m[0]}`, course: c.code, code: m[0], title: m[1], type: 'minor', units: m[2] });
    });
  });
  return subjects;
}

function generateCleanStateData() {
  return {
    settings: {
      school: 'University of the Assumption',
      registrar: 'Prof. Mark Anthony Madalipay',
      term: '1st Semester, A.Y. 2026-2027',
      releasedTerm: 'p',
      weights: { quiz: 30, activity: 30, exam: 30, attendance: 10 }
    },
    subjects: generateSubjectsSeed(),
    courses: [...COURSES],
    sections: [...SECTIONS],
    classwork: {},
    teachers: [],
    students: [],
    grades: {},
    log: []
  };
}

let appState = loadState();
let authUser = loadAuth();

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.students && parsed.subjects && parsed.grades) {
        sanitizeSensitiveState(parsed);
        if (!parsed.courses) parsed.courses = [...COURSES];
        if (!parsed.sections) parsed.sections = [...SECTIONS];
        if (!parsed.settings) parsed.settings = generateCleanStateData().settings;
        if (!parsed.settings.releasedTerm) parsed.settings.releasedTerm = 'p';
        if (!parsed.settings.weights || parsed.settings.weights.exam === undefined) {
          parsed.settings.weights = { quiz: 30, activity: 30, exam: 30, attendance: 10 };
        }
        if (!parsed.classwork) parsed.classwork = {};
        if (!parsed.teachers || !parsed.teachers.length) parsed.teachers = [];
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(parsed)); } catch (e) {}
        return parsed;
      }
    }
  } catch (e) {
    console.warn('Storage read error, starting clean database.');
  }
  return generateCleanStateData();
}

function sanitizeSensitiveState(state) {
  if (Array.isArray(state?.students)) {
    state.students.forEach(student => {
      delete student.password;
      delete student.pass;
      if (student.parent && typeof student.parent === 'object') delete student.parent.pin;
    });
  }
  if (Array.isArray(state?.teachers)) {
    state.teachers.forEach(teacher => {
      delete teacher.password;
      delete teacher.pass;
    });
  }
}

function saveState(syncRemote = true) {
  sanitizeSensitiveState(appState);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(appState));
  } catch (e) {
    console.error('Storage write error:', e);
  }
  if (syncRemote) scheduleSupabaseSync();
}

let supabaseSyncTimer = null;
function scheduleSupabaseSync() {
  if (!getAuthSession()?.accessToken) return;
  if (supabaseSyncTimer) clearTimeout(supabaseSyncTimer);
  supabaseSyncTimer = setTimeout(syncAppStateToSupabase, 250);
}

async function syncAppStateToSupabase() {
  const session = getAuthSession();
  if (!session?.accessToken || !authUser || authUser.role === 'student') return;
  const tables = {
    // The live settings.id is an integer identity column. Use a sentinel only
    // until the server returns the generated/existing integer row ID.
    settings: [{ id: settingsRecordId ?? 'default', data: appState.settings }],
    subjects: (appState.subjects || []).map(row => ({ id: row.id, data: row })),
    courses: (appState.courses || []).map(row => ({ id: row.code || row.id, data: row })),
    sections: (appState.sections || []).map(row => ({ id: row.id, data: row })),
    classwork: Object.entries(appState.classwork || {}).map(([id, data]) => ({ id, data })),
    teachers: (appState.teachers || []).map(row => ({ id: row.username || row.id, data: row })),
    students: (appState.students || []).map(row => ({ id: row.id, data: row })),
    grades: Object.entries(appState.grades || {}).map(([id, data]) => ({ id, data })),
    log: (appState.log || []).map((row, index) => ({ id: row.id || String(index), data: row }))
  };
  if (authUser.role === 'teacher') {
    // Keep the client sync set aligned with the server's administrator-only
    // configuration and audit-log permissions.
    for (const tableName of ['settings', 'subjects', 'courses', 'sections', 'teachers', 'students', 'log']) {
      delete tables[tableName];
    }
  }
  try {
    for (const [tableName, rows] of Object.entries(tables)) {
      for (const row of rows) {
        const saved = await syncTableToSupabase(tableName, String(row.id), row.data);
        if (tableName === 'settings' && saved?.id !== undefined) {
          settingsRecordId = saved.id;
        }
      }
    }
  } catch (error) {
    showToast(error.message || 'Changes could not be saved to the database.', 'error');
  }
}

function loadAuth() {
  try {
    const raw = sessionStorage.getItem(AUTH_KEY);
    if (raw) return JSON.parse(raw);
  } catch(e) {}
  return null;
}

function getAuthSession() {
  try {
    const raw = sessionStorage.getItem(AUTH_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    return null;
  }
}

function studentPrivacyConsentKey(user = authUser) {
  const studentId = user?.studentId || user?.username || '';
  return `${STUDENT_PRIVACY_CONSENT_PREFIX}${encodeURIComponent(studentId)}`;
}

function hasStudentPrivacyConsent(user = authUser) {
  try {
    return Boolean(user?.studentId || user?.username) &&
      sessionStorage.getItem(studentPrivacyConsentKey(user)) === 'accepted';
  } catch {
    return false;
  }
}

function setAuth(user, session) {
  authUser = user;
  if (user) {
    sessionStorage.setItem(AUTH_KEY, JSON.stringify(user));
    if (user.studentId) {
      sessionStorage.setItem('studentId', user.studentId);
    }
    if (session?.accessToken) {
      sessionStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(session));
    }
  } else {
    sessionStorage.removeItem(AUTH_KEY);
    sessionStorage.removeItem(AUTH_SESSION_KEY);
    sessionStorage.removeItem('studentId');
    for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
      const key = sessionStorage.key(index);
      if (key?.startsWith(STUDENT_PRIVACY_CONSENT_PREFIX)) sessionStorage.removeItem(key);
    }
  }
  renderApp();
}
function resetStateToDefault() {
  const keepTeachers = appState.teachers;
  appState = generateCleanStateData();
  appState.teachers = keepTeachers;
  saveState();
  renderApp();
  showToast('Database reset to empty state.', 'info');
}

/* ==========================================================================
   2b. ITEMIZED CLASS RECORD
   Per section + subject + term the teacher records:
     - Quizzes     (name + total points)
     - Activities  (name + total points)
     - Exam        (total points)
     - Attendance  (class dates)
   Each student then gets a score per item and a status per date.
     Quizzes %    = total score / total points of recorded quizzes
     Activities % = total score / total points of recorded activities
     Exam %       = exam score / exam points
     Attendance % = (Present + Late) / (Present + Late + Absent)   [Excused is not counted]
     Term grade   = weighted sum using the weights in Portal Settings
   Storage:
     appState.classwork["SECTION|SUBJECT-ID|term"] = { quizzes, activities, exam, dates }
     appState.grades[studentId][subjectId] = { p, m, pf, items: {itemId: score}, att: {dateId: 'P'|'L'|'A'|'E'}, auto: {term:true} }
   ========================================================================== */
const TERMS = [
  { key: 'p', label: 'Prelim' },
  { key: 'm', label: 'Midterm' },
  { key: 'pf', label: 'Pre-Final' }
];
// Prelim & Midterm: Class Standing x2, Exam x1.  Pre-Final: Class Standing x1, Exam x2.
const TERM_MULT = { p: { cs: 2, ex: 1 }, m: { cs: 2, ex: 1 }, pf: { cs: 1, ex: 2 } };

/* ---------- Student grade release (controlled by teacher in Portal Settings) ---------- */
function releasedTerm() {
  return (appState.settings && appState.settings.releasedTerm) || 'p';
}
function finalsReleased() { return releasedTerm() === 'pf'; }
// Prelim -> only Prelim, Midterm -> only Midterm, Pre-Final -> all three
function visibleTerms() {
  const r = releasedTerm();
  return r === 'pf' ? ['p', 'm', 'pf'] : [r];
}

const ATT_STATUS = {
  P: { label: 'Present', tone: 'pass' },
  L: { label: 'Late', tone: 'warn' },
  A: { label: 'Absent', tone: 'fail' },
  E: { label: 'Excused', tone: 'muted' }
};

function isTeacherSession() {
  return !!(authUser && ['teacher', 'administrator'].includes(authUser.role));
}

function getWeights() {
  const w = (appState.settings && appState.settings.weights) || {};
  const n = (v, d) => (v === undefined || v === null || isNaN(parseFloat(v))) ? d : parseFloat(v);
  return { quiz: n(w.quiz, 30), activity: n(w.activity, 30), exam: n(w.exam, 30), attendance: n(w.attendance, 10) };
}

function hasVal(v) {
  return v !== undefined && v !== null && v !== '';
}

function pctOf(score, total) {
  const x = parseFloat(score), y = parseFloat(total);
  if (isNaN(x) || isNaN(y) || y <= 0) return null;
  return Math.max(0, Math.min(100, (x / y) * 100));
}

function newItemId(prefix) {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function fmtDate(d) {
  try {
    return new Date(d + 'T00:00:00').toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' });
  } catch (e) { return d; }
}

function getClassWork(section, subjectId, termKey, create) {
  if (!appState.classwork) appState.classwork = {};
  const k = `${section}|${subjectId}|${termKey}`;
  if (!appState.classwork[k]) {
    const empty = { quizzes: [], activities: [], exam: null, dates: [] };
    if (!create) return empty;
    appState.classwork[k] = empty;
  }
  return appState.classwork[k];
}

function computeTermBreakdown(student, subjectId, termKey) {
  const cw = getClassWork(student.section, subjectId, termKey, false);
  const rec = (appState.grades[student.id] || {})[subjectId] || {};
  const items = rec.items || {};
  const att = rec.att || {};

  const sumList = list => {
    let sc = 0, tt = 0, n = 0;
    list.forEach(it => {
      if (hasVal(items[it.id])) { sc += parseFloat(items[it.id]); tt += it.total; n++; }
    });
    return tt > 0 ? { pct: Math.max(0, Math.min(100, (sc / tt) * 100)), score: sc, total: tt, n } : null;
  };
  const quiz = sumList(cw.quizzes);
  const act = sumList(cw.activities);

  let exam = null;
  if (cw.exam && cw.exam.total > 0 && hasVal(items[cw.exam.id])) {
    exam = { pct: pctOf(items[cw.exam.id], cw.exam.total), score: parseFloat(items[cw.exam.id]), total: cw.exam.total };
  }

  let present = 0, late = 0, absent = 0, excused = 0;
  cw.dates.forEach(d => {
    const st = att[d.id];
    if (st === 'P') present++;
    else if (st === 'L') late++;
    else if (st === 'A') absent++;
    else if (st === 'E') excused++;
  });
  const counted = present + late + absent;
  const attPct = counted > 0 ? ((present + late) / counted) * 100 : null;

  // The term grade needs all four parts to have at least one recorded value
  let term = null, cs = null;
  if (quiz && act && exam && attPct !== null) {
    const w = getWeights(), m = TERM_MULT[termKey] || TERM_MULT.p;
    const cwTot = (w.quiz + w.activity + w.attendance) || 1;
    cs = (quiz.pct * w.quiz + act.pct * w.activity + attPct * w.attendance) / cwTot;   // Class Standing %
    term = (cs * m.cs + exam.pct * m.ex) / (m.cs + m.ex);
  }

  return { cw, quiz, act, exam, attendance: { pct: attPct, present, late, absent, excused, counted }, term, cs };
}

function syncTermGrade(student, subjectId, termKey) {
  const bd = computeTermBreakdown(student, subjectId, termKey);
  if (!appState.grades[student.id]) appState.grades[student.id] = {};
  let rec = appState.grades[student.id][subjectId];
  if (bd.term !== null) {
    if (!rec) rec = appState.grades[student.id][subjectId] = { p: null, m: null, pf: null };
    if (!rec.auto) rec.auto = {};
    rec[termKey] = bd.term;
    rec.auto[termKey] = true;
  } else if (rec && rec.auto && rec.auto[termKey]) {
    rec[termKey] = null;
    delete rec.auto[termKey];
  }
}

function syncClass(section, subjectId, termKey) {
  appState.students.filter(st => st.section === section).forEach(st => syncTermGrade(st, subjectId, termKey));
}

function recomputeAllTermGrades() {
  appState.students.forEach(st => {
    getStudentSubjects(st).forEach(sub => {
      TERMS.forEach(t => syncTermGrade(st, sub.id, t.key));
    });
  });
}

/* ==========================================================================
   2. ACADEMIC EVALUATION (PRELIM, MIDTERM, PRE-FINAL)
   ========================================================================== */
function pctToEquiv(pct) {
  if (pct === null || pct === undefined) return null;
  const r = Math.round(pct);
  if (r >= 97) return 1.00;
  if (r >= 94) return 1.25;
  if (r >= 91) return 1.50;
  if (r >= 88) return 1.75;
  if (r >= 85) return 2.00;
  if (r >= 82) return 2.25;
  if (r >= 79) return 2.50;
  if (r >= 76) return 2.75;
  if (r >= 75) return 3.00;
  return 5.00;
}

function calculateSubjectGrade(gradeRecord) {
  if (!gradeRecord) return { status: 'none', pct: null, eq: null };
  const { p, m, pf } = gradeRecord;
  const hasP = p !== null && p !== undefined && p !== '';
  const hasM = m !== null && m !== undefined && m !== '';
  const hasPF = pf !== null && pf !== undefined && pf !== '';

  if (!hasP && !hasM && !hasPF) return { status: 'none', pct: null, eq: null };
  if (!hasP || !hasM || !hasPF) return { status: 'inc', pct: null, eq: null };

  const pct = (parseFloat(p) + parseFloat(m) + parseFloat(pf)) / 3;
  const eq = pctToEquiv(pct);
  return { status: eq <= 3.00 ? 'passed' : 'failed', pct, eq };
}

function getStudentSummary(student) {
  const studentSubjects = getStudentSubjects(student);
  const rows = studentSubjects.map(sub => {
    const g = (appState.grades[student.id] || {})[sub.id] || null;
    return { sub, g, calc: calculateSubjectGrade(g) };
  });

  const completed = rows.filter(r => r.calc.status === 'passed' || r.calc.status === 'failed');
  const unitsEvaluated = completed.reduce((acc, r) => acc + r.sub.units, 0);
  const totalUnits = rows.reduce((acc, r) => acc + r.sub.units, 0);
  
  const gwa = unitsEvaluated > 0 
    ? completed.reduce((acc, r) => acc + (r.calc.eq * r.sub.units), 0) / unitsEvaluated
    : null;

  const failedCount = rows.filter(r => r.calc.status === 'failed').length;
  const incCount = rows.filter(r => r.calc.status === 'inc' || r.calc.status === 'none').length;
  const passedCount = rows.filter(r => r.calc.status === 'passed').length;

  const worstGrade = completed.length ? Math.max(...completed.map(r => r.calc.eq)) : null;
  const isDeansLister = gwa !== null && gwa <= 1.75 && failedCount === 0 && incCount === 0 && worstGrade <= 2.50;

  let standing = { label: 'Good Standing', color: 'emerald' };
  if (isDeansLister) standing = { label: "Dean's Lister", color: 'amber' };
  else if (failedCount > 0) standing = { label: 'Deficient / Has Failed Subj', color: 'rose' };
  else if (incCount > 0) standing = { label: 'Incomplete Grades', color: 'amber' };
  else if (gwa === null) standing = { label: 'Unevaluated', color: 'slate' };

  return {
    rows,
    completed,
    gwa,
    unitsEvaluated,
    totalUnits,
    failedCount,
    incCount,
    passedCount,
    isDeansLister,
    standing
  };
}

/* ==========================================================================
   3. CSV FILE IMPORT & EXPORT ENGINE
   ========================================================================== */
const BTN_GRAY = 'px-3 py-2 rounded-xl bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold transition-all';
const BTN_BLUE = 'px-3 py-2 rounded-xl bg-brand-500/10 text-brand-600 dark:text-brand-400 hover:bg-brand-500 hover:text-white text-xs font-bold transition-all';
const BTN_GOLD = 'px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold cursor-pointer shadow-md transition-all';
const TERM_NAME = { p: 'Prelim', m: 'Midterm', pf: 'PreFinal' };
const TERM_FILE = { p: 'Prelim', m: 'Midterm', pf: 'Final' };
const rndCode = () => String(100000 + Math.floor(Math.random() * 900000));
const sectionCourse = id => (appState.sections.find(s => s.id === id) || {}).course || String(id).split('-')[0];

function saveCSV(name, rows) {
  const text = rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\uFEFF' + text], { type: 'text/csv;charset=utf-8;' }));
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
}

// Proper CSV parser (quoted fields, commas and line breaks inside quotes)
function parseCSV(t) {
  t = t.replace(/^\uFEFF/, '');
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(cur); cur = ''; rows.push(row); row = []; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim() !== ''));
}

function readCSVFile(event, cb) {
  const f = event.target.files[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = e => { event.target.value = ''; const rows = parseCSV(String(e.target.result)); rows.length < 2 ? showToast('CSV needs a header row and at least one data row.', 'error') : cb(rows); };
  r.readAsText(f);
}

/* ---------- STUDENTS CSV (roster only: no grades) ---------- */
const ROSTER_HEAD = ['School ID', 'Student Name', 'Course', 'Section', 'Student Email', 'Guardian Name', 'Guardian Email'];

function downloadRosterTemplate(sectionId) {
  const c = sectionCourse(sectionId);
  saveCSV(`${sectionId}_Students_Template.csv`, [ROSTER_HEAD,
    ['2026000101', 'Maria Clarissa Santos', c, sectionId, 'maria.santos@student.ua.edu.ph', 'Juan Santos', 'parent.santos@example.com'],
    ['2026000102', 'Juan Miguel Dela Cruz', c, sectionId, 'juan.delacruz@student.ua.edu.ph', 'Maria Dela Cruz', 'parent.delacruz@example.com']]);
  showToast('Students template downloaded.', 'success');
}

function exportRosterCSV(sectionId) {
  const list = appState.students.filter(s => s.section === sectionId);
  if (!list.length) return showToast(`No students enrolled in ${sectionId} to export.`, 'error');
  saveCSV(`${sectionId}_Students.csv`, [ROSTER_HEAD, ...list.map(s => { const p = s.parent || {}; return [s.id, s.name, s.course, s.section, s.email, p.name, p.email]; })]);
  showToast(`Exported ${sectionId}_Students.csv`, 'success');
}

function importRosterCSV(event, sectionId) {
  readCSVFile(event, async rows => {
    const H = rows[0].map(h => h.trim().toLowerCase());
    let added = 0, updated = 0;
    const temporaryCredentials = [];
    for (const c of rows.slice(1)) {
      const get = n => { const i = H.indexOf(n); return i < 0 ? '' : (c[i] || '').trim(); };
      const id = get('school id'), name = get('student name');
      if (!/^\d{10}$/.test(id) || !name) continue;
      const email = get('student email');
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
      const sec = get('section') || sectionId, course = get('course') || sectionCourse(sec);
      let st = appState.students.find(s => s.id === id);
      if (!st) {
        st = { id, name, course, section: sec, email,
          parent: { name: get('guardian name') || 'Guardian', email: get('guardian email') } };
        try {
          const result = await saveStudentToSupabase(st, true);
          Object.assign(st, result?.student || {});
          appState.students.push(st);
          if (!appState.grades[id]) appState.grades[id] = {};
          added++;
          if (result?.temporaryPassword) temporaryCredentials.push(`${id}: ${result.temporaryPassword}`);
        } catch (error) {
          showToast(error.message || `Could not enroll student ${id}.`, 'error');
        }
      } else {
        const o = st.parent || {};
        const priorCourse = st.course, priorSection = st.section;
        const targetSection = appState.sections.find(section => section.id === sec);
        const targetCourse = appState.courses.find(item => item.code === course);
        if (!targetSection || targetSection.course !== course || targetSection.status === 'inactive' || targetCourse?.status === 'inactive' || !targetSection.year || !targetSection.academicYear || !targetSection.semester) {
          showToast(`Could not update student ${id}: choose an active section belonging to the selected course.`, 'error');
          continue;
        }
        const oldSection = appState.sections.find(section => section.id === priorSection);
        if (oldSection && (oldSection.course !== targetSection.course || oldSection.year !== targetSection.year || oldSection.academicYear !== targetSection.academicYear || oldSection.semester !== targetSection.semester)) {
          showToast(`Could not update student ${id}: section transfers must stay within the same course, year, academic year, and semester to preserve grade history.`, 'error');
          continue;
        }
        const transferHistory = Array.isArray(st.enrollmentHistory) ? [...st.enrollmentHistory] : [];
        if (priorSection !== sec || priorCourse !== course) {
          const currentCount = appState.students.filter(item => item.section === sec && item.id !== id).length;
          if (Number(targetSection.capacity) > 0 && currentCount >= Number(targetSection.capacity)) {
            showToast(`Could not update student ${id}: ${targetSection.name || sec} has reached capacity.`, 'error');
            continue;
          }
          transferHistory.push({ course: priorCourse, section: priorSection, yearLevel: st.yearLevel || '', academicYear: st.academicYear || '', semester: st.semester || '', status: 'Transferred', transferredAt: new Date().toISOString() });
        }
        const updatedStudent = { ...st, name, course, section: sec, email: email || st.email,
          parent: { name: get('guardian name') || o.name || 'Guardian', email: get('guardian email') || o.email || '' },
          enrollmentHistory: transferHistory,
          ...(targetSection.year ? { yearLevel: targetSection.year } : {}),
          ...(targetSection.academicYear ? { academicYear: targetSection.academicYear } : {}),
          ...(targetSection.semester ? { semester: targetSection.semester } : {}) };
        try {
          await saveStudentToSupabase(updatedStudent);
          Object.assign(st, updatedStudent);
          updated++;
        } catch (error) {
          showToast(error.message || `Could not update student ${id}.`, 'error');
        }
      }
      if (!appState.grades[id]) appState.grades[id] = {};
    }
    saveState(false); renderApp();
    if (temporaryCredentials.length) {
      window.prompt('Copy these one-time student passwords through an approved secure channel:', temporaryCredentials.join('\n'));
    }
    showToast(`Students imported: ${added} new, ${updated} updated.`, 'success');
  });
}

/* ---------- GRADES CSV (Prelim / Midterm / Final = all terms) ---------- */
function gradeColumns(course, term) {
  const keys = term === 'pf' ? ['p', 'm', 'pf'] : [term], cols = [];
  appState.subjects.filter(s => s.course === course).forEach(sub => {
    keys.forEach(k => cols.push({ sub, k, h: `${sub.code}_${TERM_NAME[k]}` }));
    if (term === 'pf') { cols.push({ sub, calc: 'pct', h: `${sub.code}_Average` }); cols.push({ sub, calc: 'eq', h: `${sub.code}_Grade` }); }
  });
  return cols;
}

function buildGradesRows(sectionId, term, blank) {
  const cols = gradeColumns(sectionCourse(sectionId), term);
  const studs = appState.students.filter(s => s.section === sectionId);
  const list = blank && !studs.length ? [{ id: '2026000101', name: 'Sample Student' }] : studs;
  return [['School ID', 'Student Name', ...cols.map(c => c.h)], ...list.map(st => [st.id, st.name, ...cols.map(c => {
    if (blank) return '';
    const rec = (appState.grades[st.id] || {})[c.sub.id] || null;
    if (c.calc) { const cc = calculateSubjectGrade(rec), v = c.calc === 'pct' ? cc.pct : cc.eq; return v == null ? '' : v.toFixed(2); }
    const v = rec ? rec[c.k] : null;
    return v == null ? '' : Number(v).toFixed(1);
  })])];
}

function downloadGradesTemplate(sectionId) {
  const t = uiState.csvTerm || 'p';
  saveCSV(`${sectionId}_${TERM_FILE[t]}_Grades_Template.csv`, buildGradesRows(sectionId, t, true));
  showToast(`${TERM_FILE[t]} grades template downloaded.`, 'success');
}

function exportGradesCSV(sectionId) {
  const t = uiState.csvTerm || 'p';
  if (!appState.students.some(s => s.section === sectionId)) return showToast(`No students enrolled in ${sectionId}.`, 'error');
  saveCSV(`${sectionId}_${TERM_FILE[t]}_Grades.csv`, buildGradesRows(sectionId, t, false));
  showToast(`Exported ${TERM_FILE[t]} grades.`, 'success');
}

// Updates only the columns present in the file (e.g. a Prelim file never touches Midterm). Blank cells are skipped.
function importGradesCSV(event, sectionId) {
  readCSVFile(event, rows => {
    const H = rows[0].map(h => h.trim());
    const idIdx = H.findIndex(h => h.toLowerCase() === 'school id');
    if (idIdx < 0) return showToast('Missing "School ID" column.', 'error');
    const map = [];
    H.forEach((h, i) => { const m = h.match(/^(.+)_(Prelim|Midterm|PreFinal)$/i); if (m) map.push({ i, code: m[1].toUpperCase(), k: { prelim: 'p', midterm: 'm', prefinal: 'pf' }[m[2].toLowerCase()] }); });
    if (!map.length) return showToast('No grade columns found (expected e.g. IT101_Prelim).', 'error');
    let upd = 0, skipped = 0, bad = 0;
    rows.slice(1).forEach(r => {
      const st = appState.students.find(s => String(s.id) === (r[idIdx] || '').trim());
      if (!st) { skipped++; return; }
      let hit = false;
      map.forEach(m => {
        const sub = appState.subjects.find(s => s.course === st.course && s.code.toUpperCase() === m.code);
        const v = (r[m.i] || '').trim();
        if (!sub || v === '') return;
        const n = parseFloat(v);
        if (isNaN(n) || n < 0 || n > 100) { bad++; return; }
        if (!appState.grades[st.id]) appState.grades[st.id] = {};
        const rec = appState.grades[st.id][sub.id] || (appState.grades[st.id][sub.id] = { p: null, m: null, pf: null });
        rec[m.k] = n; if (rec.auto) delete rec.auto[m.k];
        hit = true;
      });
      if (hit) upd++;
    });
    saveState(); renderApp();
    showToast(`Grades imported for ${upd} student(s)${skipped ? `, ${skipped} unknown ID(s) skipped` : ''}${bad ? `, ${bad} invalid value(s) ignored` : ''}.`, bad ? 'error' : 'success');
  });
}

/* ==========================================================================
   4. UI STATE & SYSTEM UTILITIES
   ========================================================================== */
const uiState = {
  activePage: 'dashboard',
  dashFilter: { course: 'all', section: 'all' },
  entryFilter: { course: 'BSIT', section: 'BSIT-1A', subject: 'BSIT-IT101', search: '', term: 'p', view: 'summary' },
  studentTerm: 'p',
  studentSubject: '',
  studentsSectionFilter: 'BSIT-1A',
  studentsSearch: '',
  studentRosterFilters: { course: 'all', year: 'all', academicYear: 'all', semester: 'all' },
  curriculumFilters: { course: 'all', yearLevel: 'all', semester: 'all', status: 'all', search: '' },
  courseFilters: { status: 'all', department: 'all', search: '' },
  sectionFilters: { course: 'all', year: 'all', academicYear: 'all', semester: 'all', status: 'all', search: '' },
  facultyFilters: { department: 'all', status: 'all', search: '' },
  teacherPasswordVisible: false,
  darkMode: localStorage.getItem('gradeflow_theme') === 'dark' || (!('gradeflow_theme' in localStorage) && window.matchMedia('(prefers-color-scheme: dark)').matches)
};

function applyTheme() {
  if (uiState.darkMode) {
    document.documentElement.classList.add('dark');
    localStorage.setItem('gradeflow_theme', 'dark');
  } else {
    document.documentElement.classList.remove('dark');
    localStorage.setItem('gradeflow_theme', 'light');
  }
}

function toggleTheme() {
  uiState.darkMode = !uiState.darkMode;
  applyTheme();
  renderApp();
}
applyTheme();

function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  const toast = document.createElement('div');
  const bg = type === 'error' ? 'bg-rose-600' : type === 'success' ? 'bg-emerald-600' : 'bg-slate-800 dark:bg-slate-100';
  const text = type === 'error' || type === 'success' ? 'text-white' : 'text-white dark:text-slate-900';
  toast.className = `pointer-events-auto flex items-center gap-2 px-4 py-3 rounded-xl shadow-lg ${bg} ${text} text-sm font-medium transition-all duration-300 transform translate-y-2 opacity-0`;
  toast.innerHTML = `<span>${message}</span>`;
  container.appendChild(toast);
  requestAnimationFrame(() => {
    toast.classList.remove('translate-y-2', 'opacity-0');
  });
  setTimeout(() => {
    toast.classList.add('opacity-0', 'translate-y-2');
    setTimeout(() => toast.remove(), 300);
  }, 3500);
}

function getUASealSVG(extraCls = "w-10 h-10") {
  return `<img src="/assets/ua-logo.png" alt="University of the Assumption seal" class="${extraCls} object-contain" />`;
}

function formatGradeEq(val) {
  return val === null || val === undefined ? '-' : val.toFixed(2);
}

function formatGwa(val) {
  return val === null || val === undefined ? 'N/A' : val.toFixed(2);
}

/* ==========================================================================
   5. AUTHENTICATION & LOGIN UI
   ========================================================================== */
function renderLoginPage() {
  return `
    <div class="login-page min-h-screen w-full flex flex-col justify-center items-center p-4 text-slate-100 relative overflow-hidden transition-colors duration-200">
      
      <button type="button" onclick="toggleTheme()" class="absolute top-5 right-5 z-20 p-2.5 rounded-full bg-slate-200/80 dark:bg-slate-800/80 text-slate-700 dark:text-amber-400 border border-slate-300 dark:border-slate-700 shadow-md hover:scale-105 transition-all">
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          ${uiState.darkMode 
            ? '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"/>'
            : '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"/>'}
        </svg>
      </button>

      <div class="login-page__content w-full max-w-md space-y-6 relative z-10">
        <div class="text-center space-y-3">
          <div class="inline-block p-3 rounded-2xl bg-white/80 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700/80 shadow-2xl">
            ${getUASealSVG("w-16 h-16")}
          </div>
          <div>
            <h1 class="text-2xl font-extrabold text-brand-500 dark:text-white tracking-tight">University of the Assumption</h1>
            <p class="text-xs text-amber-600 dark:text-amber-400 font-semibold uppercase tracking-widest mt-1">GradeFlow Academic Portal</p>
          </div>
        </div>

        <div class="glass-panel p-6 rounded-3xl shadow-2xl space-y-6 border border-slate-200 dark:border-slate-700/50">
          <div class="flex rounded-xl bg-slate-200/80 dark:bg-slate-800/80 p-1 border border-slate-300 dark:border-slate-700/60">
            <button type="button" onclick="switchLoginTab('teacher')" id="tabBtnTeacher" class="flex-1 py-2 text-xs font-bold rounded-lg transition-all bg-brand-500 text-white shadow-md">Teacher Portal</button>
            <button type="button" onclick="switchLoginTab('student')" id="tabBtnStudent" class="flex-1 py-2 text-xs font-bold rounded-lg transition-all text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white">Student Portal</button>
          </div>

          <form id="teacherLoginForm" onsubmit="handleTeacherLogin(event)" class="space-y-4">
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Faculty Username</label>
              <input type="text" id="tLoginUser" required autocomplete="username" placeholder="Enter your username" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900/90 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-sm focus:border-amber-400 focus:outline-none" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Password</label>
              <div class="relative">
                <input type="${uiState.teacherPasswordVisible ? 'text' : 'password'}" id="tLoginPass" required autocomplete="current-password" placeholder="Enter your password" class="w-full px-3.5 py-2.5 pr-10 rounded-xl bg-slate-100 dark:bg-slate-900/90 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-sm focus:border-amber-400 focus:outline-none" />
                <button type="button" onclick="togglePass('tLoginPass', this)" class="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-amber-500 transition-colors">
                  <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    ${uiState.teacherPasswordVisible 
                      ? '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.875 18.825A10.05 10.05 0 0112 19c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24M1 1l22 22"/>' 
                      : '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/>'}
                  </svg>
                </button>
              </div>
            </div>
            <button type="submit" class="w-full py-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-sm shadow-lg shadow-amber-500/20 transition-all">
              Sign In as Teacher
            </button>
          </form>

          <form id="studentLoginForm" onsubmit="handleStudentLogin(event)" class="space-y-4 hidden">
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Student Number</label>
              <input type="text" id="sLoginNumber" required inputmode="numeric" autocomplete="username" placeholder="e.g. 2026000101" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900/90 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-sm font-mono focus:border-amber-400 focus:outline-none" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Password</label>
              <div class="relative">
                <input type="password" id="sLoginPass" required autocomplete="current-password" placeholder="Enter your password" class="w-full px-3.5 py-2.5 pr-10 rounded-xl bg-slate-100 dark:bg-slate-900/90 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-sm focus:border-amber-400 focus:outline-none" />
                <button type="button" onclick="togglePass('sLoginPass', this)" class="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-amber-500 transition-colors">
                  <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/></svg>
                </button>
              </div>
              <p class="text-[10px] text-slate-500 dark:text-slate-400">Your password is provided by your teacher.</p>
              <div class="flex justify-end">
                <button type="button" onclick="requestStudentPasswordReset()" class="text-[11px] font-bold text-brand-600 hover:text-brand-500 dark:text-amber-400 dark:hover:text-amber-300">Forgot password?</button>
              </div>
            </div>
            <button type="submit" class="w-full py-3 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold text-sm shadow-lg shadow-brand-500/30 transition-all">
              Access Student Portal
            </button>
          </form>
        </div>

        <p class="text-center text-xs text-slate-500 font-medium">University of the Assumption &copy; 2026. All Rights Reserved.</p>
      </div>
    </div>
  `;
}

function switchLoginTab(role) {
  const tForm = document.getElementById('teacherLoginForm');
  const sForm = document.getElementById('studentLoginForm');
  const tBtn = document.getElementById('tabBtnTeacher');
  const sBtn = document.getElementById('tabBtnStudent');

  if (role === 'teacher') {
    tForm.classList.remove('hidden');
    sForm.classList.add('hidden');
    tBtn.className = "flex-1 py-2 text-xs font-bold rounded-lg transition-all bg-brand-500 text-white shadow-md";
    sBtn.className = "flex-1 py-2 text-xs font-bold rounded-lg transition-all text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white";
  } else {
    sForm.classList.remove('hidden');
    tForm.classList.add('hidden');
    sBtn.className = "flex-1 py-2 text-xs font-bold rounded-lg transition-all bg-brand-500 text-white shadow-md";
    tBtn.className = "flex-1 py-2 text-xs font-bold rounded-lg transition-all text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white";
  }
}

const EYE_ON = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/>';
const EYE_OFF = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.875 18.825A10.05 10.05 0 0112 19c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24M1 1l22 22"/>';
// Toggles the field in place (no re-render, so typed text is kept)
function togglePass(id, btn) {
  const i = document.getElementById(id);
  if (!i) return;
  const show = i.type === 'password';
  i.type = show ? 'text' : 'password';
  const svg = btn.querySelector('svg');
  if (svg) svg.innerHTML = show ? EYE_OFF : EYE_ON;
}

// Explicitly switch to Student Portal
function showStudentPortal() {
  window.activePortal = 'student';
  const teacherView = document.getElementById('teacherPortalContainer');
  const studentView = document.getElementById('studentPortalContainer');
  if (teacherView) teacherView.classList.add('hidden');
  if (studentView) studentView.classList.remove('hidden');
  
  // Update tab button styles if needed
  document.getElementById('studentTabBtn')?.classList.add('active');
  document.getElementById('teacherTabBtn')?.classList.remove('active');
}

// Explicitly switch to Teacher Portal
function showTeacherPortal() {
  window.activePortal = 'teacher';
  const teacherView = document.getElementById('teacherPortalContainer');
  const studentView = document.getElementById('studentPortalContainer');
  if (teacherView) teacherView.classList.remove('hidden');
  if (studentView) studentView.classList.add('hidden');
  
  document.getElementById('teacherTabBtn')?.classList.add('active');
  document.getElementById('studentTabBtn')?.classList.remove('active');
}


function handleTeacherLogin(e) {
  e.preventDefault();
  const username = document.getElementById('tLoginUser').value.trim().toLowerCase();
  const pass = document.getElementById('tLoginPass').value;
  loginWithBackend(username, pass);
}

function handleStudentLogin(e) {
  e.preventDefault();
  const number = document.getElementById('sLoginNumber').value.trim();
  const pass = document.getElementById('sLoginPass').value;
  loginWithBackend(number, pass);
}

async function requestStudentPasswordReset() {
  const studentId = document.getElementById('sLoginNumber')?.value.trim() || '';
  if (!/^\d{10}$/.test(studentId)) {
    showToast('Enter your 10-digit student number first.', 'error');
    return;
  }

  try {
    const response = await fetch('/api/auth/forgot-student-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'The password reset request could not be completed.');
    showToast(result.message || 'If a matching student account exists, a reset link will be sent to the registered email.', 'success');
  } catch (error) {
    showToast(error.message || 'The password reset request could not be completed.', 'error');
  }
}

async function loginWithBackend(identifier, password) {
  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password })
    });
    const contentType = response.headers.get('content-type') || '';
    const result = contentType.includes('application/json')
      ? await response.json().catch(() => ({}))
      : {};
    if (!response.ok) {
      const message = result.error || (contentType.includes('application/json')
        ? 'Invalid account credentials.'
        : `The sign-in service returned an unexpected response (HTTP ${response.status}). Check the Vercel API deployment and environment settings.`);
      throw new Error(message);
    }
    setAuth(result.user, {
      accessToken: result.access_token,
      expiresAt: result.expires_at
    });
    const initialized = await initializeAppFromSupabase();
    if (!initialized) return;
    if (result.user.role === 'student' && !hasStudentPrivacyConsent(result.user)) return;
    showToast(`Welcome back, ${result.user.name}!`, 'success');
  } catch (error) {
    showToast(error.message || 'Unable to sign in.', 'error');
  }
}

async function handleLogout() {
  const session = getAuthSession();
  if (session?.accessToken) {
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.accessToken}` }
    }).catch(() => {});
  }
  setAuth(null);
  showToast('You have been signed out.', 'success');
}
/* ==========================================================================
   6. MAIN NAVIGATION & LAYOUT (WITH ANIMATED MOBILE DRAWER)
   ========================================================================== */
function renderMainLayout() {
  const isTeacher = ['teacher', 'administrator'].includes(authUser.role);
  const student = !isTeacher ? appState.students.find(s => s.id === authUser.studentId) : null;

  const navItems = isTeacher ? [
    { id: 'dashboard', label: 'Teacher Dashboard', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2V6zM14 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2V6zM4 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2zM14 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2v-2z"/>' },
    { id: 'entry', label: 'Grade Entry (3-Term)', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/>' },
    { id: 'students', label: 'Student Records', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z"/>' },
    { id: 'subjects', label: 'Curriculum Subjects', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253"/>' },
    { id: 'courses', label: 'Courses & Sections', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"/>' },
    { id: 'faculty', label: 'Faculty Management', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 20h5v-2a4 4 0 00-5.2-3.82M17 20H7m10 0v-2c0-.7-.12-1.37-.34-2M7 20H2v-2a4 4 0 015.2-3.82M7 20v-2c0-.7.12-1.37.34-2m0 0a5 5 0 019.32 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 2a2 2 0 11-4 0 2 2 0 014 0zM7 9a2 2 0 11-4 0 2 2 0 014 0z"/>' },
    { id: 'log', label: 'Dispatch Log', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/>' },
    { id: 'settings', label: 'Portal Settings', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/>' }
  ] : [
    { id: 'dashboard', label: 'My Grades Dashboard', icon: '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z"/>' }
  ];

  return `
    <div class="flex flex-col md:flex-row h-screen overflow-hidden relative">
      <!-- Mobile Top Navigation Bar -->
      <div class="md:hidden flex items-center justify-between p-4 glass-sidebar border-b border-slate-800 flex-shrink-0 z-20">
        <div class="flex items-center gap-2">
          ${getUASealSVG("w-7 h-7")}
          <h2 class="font-black text-xs text-brand-500 dark:text-amber-400">UA GradeFlow</h2>
        </div>
        <button type="button" onclick="toggleMobileMenu()" class="p-2 rounded-xl bg-slate-800 text-slate-200">
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"/></svg>
        </button>
      </div>

      <!-- Animated Sidebar Drawer -->
      <aside id="appSidebar" class="mobile-closed md:flex md:w-64 glass-sidebar flex-col justify-between p-4 flex-shrink-0 shadow-2xl">
        <div class="space-y-6">
          <div class="flex items-center justify-between px-2">
            <div class="flex items-center gap-3">
              ${getUASealSVG("w-9 h-9")}
              <div>
                <h2 class="font-black text-sm text-brand-500 dark:text-amber-400 leading-tight">UA GradeFlow</h2>
                <p class="text-[10px] text-slate-500 dark:text-slate-400 font-semibold uppercase">Academic System</p>
              </div>
            </div>
            <button type="button" onclick="toggleMobileMenu()" class="md:hidden p-2 rounded-xl text-slate-400 hover:text-white bg-slate-800/80">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
            </button>
          </div>

          <nav class="space-y-1">
            ${navItems.filter(item => authUser.role === 'administrator' || !['subjects', 'courses', 'faculty', 'settings', 'log'].includes(item.id)).map(item => `
              <button type="button" onclick="switchPage('${item.id}'); if(window.innerWidth < 768) toggleMobileMenu();" 
                class="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl font-semibold text-xs transition-all ${uiState.activePage === item.id ? 'bg-brand-500 text-white shadow-md shadow-brand-500/20' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200/60 dark:hover:bg-slate-800'}">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">${item.icon}</svg>
                <span>${item.label}</span>
              </button>
            `).join('')}
          </nav>
        </div>

        <div class="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
          <button type="button" onclick="toggleTheme()" class="w-full flex items-center justify-between px-3 py-2 rounded-xl bg-slate-200/70 dark:bg-slate-800/75 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-xs font-bold transition-all">
            <span class="flex items-center gap-2">
              <svg class="w-4 h-4 text-amber-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                ${uiState.darkMode 
                  ? '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"/>'
                  : '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"/>'}
              </svg>
              <span>${uiState.darkMode ? 'Light Theme' : 'Dark Theme'}</span>
            </span>
            <span class="text-[10px] uppercase tracking-wider font-extrabold opacity-60">${uiState.darkMode ? 'ON' : 'OFF'}</span>
          </button>

          <div class="flex items-center gap-3 px-2">
            <div class="w-8 h-8 rounded-full bg-amber-500 text-slate-950 font-extrabold text-xs flex items-center justify-center">
              ${isTeacher ? authUser.name.replace(/^(Prof\.|Dr\.|Mr\.|Ms\.|Mrs\.)\s+/i,'').split(' ').map(n=>n[0]).slice(0,2).join('').toUpperCase() : (student ? student.name.split(' ').map(n=>n[0]).slice(0,2).join('') : 'ST')}
            </div>
            <div class="overflow-hidden">
              <p class="text-xs font-bold truncate text-slate-800 dark:text-slate-200">${isTeacher ? authUser.name : (student ? student.name : 'Student')}</p>
              <p class="text-[10px] text-slate-500 truncate capitalize">${authUser.role}</p>
            </div>
          </div>

          <button type="button" onclick="handleLogout()" class="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-rose-50 dark:hover:bg-rose-950 hover:text-rose-600 dark:hover:text-rose-400 text-xs font-bold transition-all">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1"/></svg>
            <span>Log Out</span>
          </button>
        </div>
      </aside>

      <main class="flex-1 overflow-y-auto p-4 sm:p-6 md:p-8 space-y-6">
        ${renderActivePage()}
      </main>
    </div>
  `;
}

function switchPage(pageId) {
  if (authUser?.role !== 'administrator' && ['subjects', 'courses', 'faculty', 'settings', 'log'].includes(pageId)) {
    showToast('This page is reserved for administrators.', 'error');
    return;
  }
  uiState.activePage = pageId;
  renderApp();
}

function toggleMobileMenu() {
  const sidebar = document.getElementById('appSidebar');
  if (sidebar) {
    if (sidebar.classList.contains('mobile-closed')) {
      sidebar.classList.remove('mobile-closed');
      sidebar.classList.add('mobile-open');
    } else {
      sidebar.classList.remove('mobile-open');
      sidebar.classList.add('mobile-closed');
    }
  }
}

function renderActivePage() {
  if (authUser.role === 'student') {
    return renderStudentDashboard();
  }
  if (authUser.role !== 'administrator' && ['subjects', 'courses', 'faculty', 'settings', 'log'].includes(uiState.activePage)) {
    uiState.activePage = 'dashboard';
  }

  switch (uiState.activePage) {
    case 'dashboard': return renderTeacherDashboard();
    case 'entry': return renderGradeEntryPage();
    case 'students': return renderStudentsPage();
    case 'subjects': return renderSubjectsPage();
    case 'courses': return renderCoursesSectionsPage();
    case 'faculty': return renderTeachersPage();
    case 'log': return renderLogPage();
    case 'settings': return renderSettingsPage();
    default: return renderTeacherDashboard();
  }
}

/* ==========================================================================
   7. TEACHER DASHBOARD VIEW
   ========================================================================== */
function renderTeacherDashboard() {
  const faculty = authUser?.role === 'teacher'
    ? (appState.teachers || []).find(item => (item.username || item.id) === authUser.username)
    : null;
  const activeAssignments = (faculty?.assignments || []).filter(item => String(item.status || 'active').toLowerCase() === 'active');
  const assignedSectionLabels = [...new Set(activeAssignments.map(item => {
    const section = appState.sections.find(value => value.id === item.sectionId);
    return section ? `${section.name || section.id} · ${section.academicYear || ''} · ${section.semester || ''}` : '';
  }).filter(Boolean))];
  const studs = appState.students.filter(s => 
    (uiState.dashFilter.course === 'all' || s.course === uiState.dashFilter.course) &&
    (uiState.dashFilter.section === 'all' || s.section === uiState.dashFilter.section)
  );

  const summaries = studs.map(st => ({ student: st, summary: getStudentSummary(st) }));
  
  let totalPassed = 0, totalFailed = 0, totalInc = 0;
  summaries.forEach(s => {
    totalPassed += s.summary.passedCount;
    totalFailed += s.summary.failedCount;
    totalInc += s.summary.incCount;
  });

  const totalGraded = totalPassed + totalFailed;
  const passRate = totalGraded > 0 ? Math.round((totalPassed / totalGraded) * 100) : 0;
  
  const validGwas = summaries.map(s => s.summary.gwa).filter(g => g !== null);
  const avgGwa = validGwas.length ? validGwas.reduce((a,b)=>a+b,0) / validGwas.length : null;
  const deansListCount = summaries.filter(s => s.summary.isDeansLister).length;

  return `
    <div class="space-y-6">
      <div class="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 glass-panel p-6 rounded-2xl">
        <div>
          <h1 class="text-xl font-black text-slate-800 dark:text-slate-100">${faculty ? `Welcome, ${escapeHtml(faculty.firstName || faculty.name || authUser.name)}` : 'Teacher Dashboard'}</h1>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${faculty ? `${escapeHtml(faculty.employeeId || 'Employee ID not set')} · ${escapeHtml(faculty.department || 'Department not set')} · ${activeAssignments.length} active teaching assignment${activeAssignments.length === 1 ? '' : 's'}` : 'Overview of class performance, pass rates, and student standings.'}</p>
          ${faculty ? `<p class="text-[10px] text-slate-500 mt-1">Assigned classes: ${assignedSectionLabels.length ? assignedSectionLabels.map(escapeHtml).join(' · ') : 'No active assignments yet. Contact an administrator.'}</p>` : ''}
        </div>
        <div class="flex items-center gap-3 w-full md:w-auto">
          <select id="dashFilterCourse" onchange="updateDashFilterCourse(this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200">
            <option value="all">All Courses</option>
            ${appState.courses.map(c => `<option value="${c.code}" ${uiState.dashFilter.course === c.code ? 'selected' : ''}>${c.code}</option>`).join('')}
          </select>
          <select id="dashFilterSection" onchange="updateDashFilterSection(this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200">
            <option value="all">All Sections</option>
            ${appState.sections.map(s => `<option value="${s.id}" ${uiState.dashFilter.section === s.id ? 'selected' : ''}>${s.id}</option>`).join('')}
          </select>
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="glass-panel p-5 rounded-2xl relative overflow-hidden">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-500 uppercase tracking-wider">Pass Rate</span>
            <span class="p-2 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
            </span>
          </div>
          <div class="mt-4">
            <div class="text-2xl font-black text-slate-900 dark:text-white">${passRate}%</div>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">${totalPassed} passed of ${totalGraded} graded subjects</p>
          </div>
        </div>

        <div class="glass-panel p-5 rounded-2xl relative overflow-hidden">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-500 uppercase tracking-wider">Average GWA</span>
            <span class="p-2 rounded-xl bg-blue-500/10 text-blue-600 dark:text-blue-400">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
            </span>
          </div>
          <div class="mt-4">
            <div class="text-2xl font-black text-slate-900 dark:text-white">${formatGwa(avgGwa)}</div>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Weighted average across enrolled students</p>
          </div>
        </div>

        <div class="glass-panel p-5 rounded-2xl relative overflow-hidden">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-500 uppercase tracking-wider">Dean's Listers</span>
            <span class="p-2 rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z"/></svg>
            </span>
          </div>
          <div class="mt-4">
            <div class="text-2xl font-black text-slate-900 dark:text-white">${deansListCount}</div>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Qualifiers for Academic Excellence</p>
          </div>
        </div>

        <div class="glass-panel p-5 rounded-2xl relative overflow-hidden">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-500 uppercase tracking-wider">Incomplete / Deficient</span>
            <span class="p-2 rounded-xl bg-rose-500/10 text-rose-600 dark:text-rose-400">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/></svg>
            </span>
          </div>
          <div class="mt-4">
            <div class="text-2xl font-black text-slate-900 dark:text-white">${totalInc}</div>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Subjects requiring pending grades</p>
          </div>
        </div>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Enrolled Roster Performance</h2>
        ${studs.length === 0 ? `
          <div class="text-center py-12 text-slate-500 text-xs">No students found matching current filters. Go to Student Records to add students.</div>
        ` : `
          <div class="overflow-x-auto">
            <table class="w-full text-left text-xs">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                  <th class="py-3 px-4">Student ID & Name</th>
                  <th class="py-3 px-4">Course / Section</th>
                  <th class="py-3 px-4 text-center">Units Taken</th>
                  <th class="py-3 px-4 text-center">GWA</th>
                  <th class="py-3 px-4">Standing</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
                ${studs.map(st => {
                  const sm = getStudentSummary(st);
                  return `
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                      <td class="py-3 px-4">
                        <div class="font-bold text-slate-800 dark:text-slate-200">${st.name}</div>
                        <div class="text-[10px] text-slate-400 font-mono">${st.id}</div>
                      </td>
                      <td class="py-3 px-4">
                        <span class="px-2 py-0.5 rounded-md bg-brand-500/10 text-brand-600 dark:text-brand-400 font-semibold">${st.section}</span>
                      </td>
                      <td class="py-3 px-4 text-center font-bold">${sm.unitsEvaluated} / ${sm.totalUnits}</td>
                      <td class="py-3 px-4 text-center font-mono font-black text-brand-600 dark:text-amber-400">${formatGwa(sm.gwa)}</td>
                      <td class="py-3 px-4">
                        <span class="px-2.5 py-1 rounded-full text-[10px] font-bold bg-${sm.standing.color}-500/10 text-${sm.standing.color}-600 dark:text-${sm.standing.color}-400">
                          ${sm.standing.label}
                        </span>
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    </div>
  `;
}

function updateDashFilterCourse(val) {
  uiState.dashFilter.course = val;
  uiState.dashFilter.section = 'all';
  renderApp();
}

function updateDashFilterSection(val) {
  uiState.dashFilter.section = val;
  renderApp();
}

/* ==========================================================================
   8. GRADE ENTRY PAGE (PRELIM, MIDTERM, PRE-FINAL)
   ========================================================================== */
function renderGradeEntryPage() {
  const courseSubjects = getSubjectsForSection(uiState.entryFilter.course, uiState.entryFilter.section);
  const activeSub = courseSubjects.find(s => s.id === uiState.entryFilter.subject) || courseSubjects[0];
  const term = uiState.entryFilter.term || 'p';
  const view = uiState.entryFilter.view || 'summary';
  const termLabel = (TERMS.find(t => t.key === term) || TERMS[0]).label;
  const w = getWeights();
  const studentSearch = String(uiState.entryFilter.search || '').trim().toLowerCase();
  const sectionStudents = appState.students.filter(s => {
    if (s.section !== uiState.entryFilter.section) return false;
    if (!studentSearch) return true;
    const name = String(s.name || '').toLowerCase();
    const id = String(s.id ?? s.studentId ?? '').toLowerCase();
    return name.includes(studentSearch) || id.includes(studentSearch);
  });
  const cw = activeSub ? getClassWork(uiState.entryFilter.section, activeSub.id, term, false) : null;

  const VIEWS = [
    { key: 'summary', label: 'Summary' },
    { key: 'quizzes', label: 'Quizzes' },
    { key: 'activities', label: 'Activities' },
    { key: 'exam', label: 'Exam' },
    { key: 'attendance', label: 'Attendance' }
  ];

  const field = 'px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400';
  const scoreCls = 'w-16 px-1.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 font-mono text-xs text-center focus:outline-none focus:border-amber-400';
  const pctTxt = v => (v === null || v === undefined ? '-' : v.toFixed(1) + '%');

  const emptyBox = msg => `<div class="text-center py-12 text-slate-500 text-xs">${msg}</div>`;

  // ---------- view bodies ----------
  const viewBody = () => {
    if (!activeSub) {
      return emptyBox(authUser?.role === 'teacher'
        ? `No active subjects are assigned to your account for section <b>${escapeHtml(uiState.entryFilter.section || 'selected section')}</b>. Ask an administrator to assign the correct subject and section in Faculty Management.`
        : 'No active subjects match this section. Check the section course, year level, and semester.');
    }
    if (sectionStudents.length === 0) {
      return emptyBox(`No students found in section <b>${uiState.entryFilter.section}</b> matching your search.`);
    }

    // ----- SUMMARY -----
    if (view === 'summary') {
      return `
        <div id="entryScroll" class="overflow-x-auto">
          <table class="w-full text-left text-xs">
            <thead>
              <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                <th class="py-3 px-3">Student Name</th>
                <th class="py-3 px-3 text-center">Quizzes</th>
                <th class="py-3 px-3 text-center">Activities</th>
                <th class="py-3 px-3 text-center">Exam</th>
                <th class="py-3 px-3 text-center">Attendance</th>
                <th class="py-3 px-3 text-center">${termLabel} Grade</th>
                <th class="py-3 px-3 text-center">Prelim</th>
                <th class="py-3 px-3 text-center">Midterm</th>
                <th class="py-3 px-3 text-center">Pre-Final</th>
                <th class="py-3 px-3 text-center">Avg %</th>
                <th class="py-3 px-3 text-center">Equiv</th>
                <th class="py-3 px-3 text-center">Status</th>
                <th class="py-3 px-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
              ${sectionStudents.map(st => {
                const rec = (appState.grades[st.id] || {})[activeSub.id] || { p: null, m: null, pf: null };
                const bd = computeTermBreakdown(st, activeSub.id, term);
                const calc = calculateSubjectGrade(rec);
                const statusColors = {
                  passed: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
                  failed: 'bg-rose-500/10 text-rose-600 dark:text-rose-400',
                  inc: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
                  none: 'bg-slate-500/10 text-slate-500'
                };
                const two = (main, sub) => `<div class="font-mono font-semibold">${main}</div><div class="text-[10px] font-mono text-slate-400">${sub}</div>`;
                const tv = k => (rec[k] !== null && rec[k] !== undefined ? Number(rec[k]).toFixed(1) : '-');
                const cell = k => `<td class="py-3 px-3 text-center font-mono ${k === term ? 'font-black text-brand-600 dark:text-amber-400' : ''}">${tv(k)}</td>`;
                const a = bd.attendance;
                return `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td class="py-3 px-3">
                      <div class="font-bold text-slate-800 dark:text-slate-200">${st.name}</div>
                      <div class="text-[10px] text-slate-400 font-mono">${st.id}</div>
                    </td>
                    <td class="py-3 px-3 text-center">${two(pctTxt(bd.quiz && bd.quiz.pct), bd.quiz ? `${bd.quiz.score}/${bd.quiz.total}` : '-')}</td>
                    <td class="py-3 px-3 text-center">${two(pctTxt(bd.act && bd.act.pct), bd.act ? `${bd.act.score}/${bd.act.total}` : '-')}</td>
                    <td class="py-3 px-3 text-center">${two(pctTxt(bd.exam && bd.exam.pct), bd.exam ? `${bd.exam.score}/${bd.exam.total}` : '-')}</td>
                    <td class="py-3 px-3 text-center">${two(pctTxt(a.pct), a.counted || a.excused ? `P${a.present} L${a.late} A${a.absent} E${a.excused}` : '-')}</td>
                    <td class="py-3 px-3 text-center font-mono font-black text-brand-600 dark:text-amber-400">${rec[term] !== null && rec[term] !== undefined ? Number(rec[term]).toFixed(1) + '%' : '-'}</td>
                    ${cell('p')}${cell('m')}${cell('pf')}
                    <td class="py-3 px-3 text-center font-mono font-semibold">${calc.pct !== null ? calc.pct.toFixed(1) + '%' : '-'}</td>
                    <td class="py-3 px-3 text-center font-mono font-black text-brand-600 dark:text-amber-400">${formatGradeEq(calc.eq)}</td>
                    <td class="py-3 px-3 text-center">
                      <span class="px-2.5 py-1 rounded-full text-[10px] font-bold uppercase ${statusColors[calc.status]}">${calc.status}</span>
                    </td>
                    <td class="py-3 px-3 text-right">
                      <button type="button" onclick="openTranscriptModal('${st.id}')" class="px-3 py-1.5 rounded-lg bg-brand-500/10 text-brand-600 dark:text-brand-400 hover:bg-brand-500 hover:text-white font-bold transition-all text-xs">PDF</button>
                    </td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
        <p class="text-[11px] text-slate-500 dark:text-slate-400">A term grade appears once the class has at least one quiz, one activity, the exam and one attendance date recorded for the student. Use the tabs above to enter them.</p>`;
    }

    // ----- QUIZZES / ACTIVITIES -----
    if (view === 'quizzes' || view === 'activities') {
      const list = cw[view];
      const noun = view === 'quizzes' ? 'Quiz' : 'Activity';
      return `
        <form onsubmit="addClassItem(event, '${view}')" class="flex flex-col sm:flex-row gap-3 sm:items-end">
          <div class="space-y-1 flex-1">
            <label class="text-xs font-bold text-slate-600 dark:text-slate-400">${noun} name</label>
            <input type="text" id="newItemName" required placeholder="${noun} ${list.length + 1}" class="w-full ${field}" />
          </div>
          <div class="space-y-1 w-full sm:w-32">
            <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Total points</label>
            <input type="number" id="newItemTotal" required min="1" step="0.5" placeholder="50" class="w-full ${field} font-mono" />
          </div>
          <button type="submit" class="px-5 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold text-xs shadow-md transition-all">+ Add ${noun}</button>
        </form>
        ${list.length === 0 ? emptyBox(`No ${view} yet for ${termLabel}. Add one above, then enter each student's score.`) : `
          <div id="entryScroll" class="overflow-x-auto">
            <table class="w-full text-left text-xs">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                  <th class="py-3 px-3">Student Name</th>
                  ${list.map(it => `
                    <th class="py-3 px-3 text-center">
                      <div class="normal-case text-slate-600 dark:text-slate-300 font-bold">${it.name}</div>
                      <div class="normal-case font-semibold opacity-70">/ ${it.total} pts</div>
                      <button type="button" onclick="removeClassItem('${view}', '${it.id}')" class="normal-case text-rose-500 hover:text-rose-700 font-bold">Remove</button>
                    </th>`).join('')}
                  <th class="py-3 px-3 text-center">${noun === 'Quiz' ? 'Quizzes' : 'Activities'} %</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
                ${sectionStudents.map(st => {
                  const rec = (appState.grades[st.id] || {})[activeSub.id] || {};
                  const items = rec.items || {};
                  const bd = computeTermBreakdown(st, activeSub.id, term);
                  const agg = view === 'quizzes' ? bd.quiz : bd.act;
                  return `
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                      <td class="py-3 px-3">
                        <div class="font-bold text-slate-800 dark:text-slate-200">${st.name}</div>
                        <div class="text-[10px] text-slate-400 font-mono">${st.id}</div>
                      </td>
                      ${list.map(it => `
                        <td class="py-3 px-3 text-center">
                          <input id="i_${st.id}_${it.id}" type="number" min="0" max="${it.total}" step="0.5" value="${hasVal(items[it.id]) ? items[it.id] : ''}" onchange="setItemScore('${st.id}', '${activeSub.id}', '${it.id}', this.value, ${it.total})" class="${scoreCls}" />
                        </td>`).join('')}
                      <td class="py-3 px-3 text-center font-mono font-black text-brand-600 dark:text-amber-400">${agg ? agg.pct.toFixed(1) + '%' : '-'}</td>
                    </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>`}`;
    }

    // ----- EXAM -----
    if (view === 'exam') {
      const ex = cw.exam;
      return `
        <form onsubmit="setExamTotal(event)" class="flex flex-col sm:flex-row gap-3 sm:items-end">
          <div class="space-y-1 w-full sm:w-48">
            <label class="text-xs font-bold text-slate-600 dark:text-slate-400">${termLabel} exam total points</label>
            <input type="number" id="examTotalInput" required min="1" step="0.5" value="${ex ? ex.total : ''}" placeholder="100" class="w-full ${field} font-mono" />
          </div>
          <button type="submit" class="px-5 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold text-xs shadow-md transition-all">${ex ? 'Update Total' : '+ Set Exam'}</button>
          ${ex ? `<button type="button" onclick="removeExam()" class="px-4 py-2.5 rounded-xl bg-rose-500/10 text-rose-600 hover:bg-rose-500 hover:text-white font-bold text-xs transition-all">Remove Exam</button>` : ''}
        </form>
        ${!ex ? emptyBox(`No exam set for ${termLabel}. Enter the total points above, then record each student's score.`) : `
          <div id="entryScroll" class="overflow-x-auto">
            <table class="w-full text-left text-xs">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                  <th class="py-3 px-3">Student Name</th>
                  <th class="py-3 px-3 text-center">Exam score<div class="normal-case font-semibold opacity-70">/ ${ex.total} pts</div></th>
                  <th class="py-3 px-3 text-center">Exam %</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
                ${sectionStudents.map(st => {
                  const rec = (appState.grades[st.id] || {})[activeSub.id] || {};
                  const items = rec.items || {};
                  const bd = computeTermBreakdown(st, activeSub.id, term);
                  return `
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                      <td class="py-3 px-3">
                        <div class="font-bold text-slate-800 dark:text-slate-200">${st.name}</div>
                        <div class="text-[10px] text-slate-400 font-mono">${st.id}</div>
                      </td>
                      <td class="py-3 px-3 text-center">
                        <input id="i_${st.id}_${ex.id}" type="number" min="0" max="${ex.total}" step="0.5" value="${hasVal(items[ex.id]) ? items[ex.id] : ''}" onchange="setItemScore('${st.id}', '${activeSub.id}', '${ex.id}', this.value, ${ex.total})" class="${scoreCls}" />
                      </td>
                      <td class="py-3 px-3 text-center font-mono font-black text-brand-600 dark:text-amber-400">${bd.exam ? bd.exam.pct.toFixed(1) + '%' : '-'}</td>
                    </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>`}`;
    }

    // ----- ATTENDANCE -----
    const dates = cw.dates;
    return `
      <form onsubmit="addAttendanceDate(event)" class="flex flex-col sm:flex-row gap-3 sm:items-end">
        <div class="space-y-1 w-full sm:w-52">
          <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Class date</label>
          <input type="date" id="newAttDate" required class="w-full ${field}" />
        </div>
        <button type="submit" class="px-5 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold text-xs shadow-md transition-all">+ Add Date</button>
        <p class="text-[11px] text-slate-500 dark:text-slate-400">☑ Checked = Present • Unchecked = Absent • L = Late (counts as present) • E = Excused (not counted). New dates start with everyone present.</p>
      </form>
      ${dates.length === 0 ? emptyBox(`No class dates yet for ${termLabel}. Add a date above, then mark each student.`) : `
        <div id="entryScroll" class="overflow-x-auto">
          <table class="w-full text-left text-xs">
            <thead>
              <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                <th class="py-3 px-3">Student Name</th>
                ${dates.map(d => `
                  <th class="py-3 px-3 text-center">
                    <div class="normal-case text-slate-600 dark:text-slate-300 font-bold">${fmtDate(d.date)}</div>
                    <button type="button" onclick="markAllPresent('${d.id}')" class="normal-case mt-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 text-emerald-600 hover:bg-emerald-500 hover:text-white font-bold transition-all">✓ All present</button>
                    <span class="opacity-40">•</span>
                    <button type="button" onclick="removeAttendanceDate('${d.id}')" class="normal-case text-rose-500 hover:text-rose-700 font-bold">Remove</button>
                  </th>`).join('')}
                <th class="py-3 px-3 text-center">Attendance %</th>
                <th class="py-3 px-3 text-center">P / L / A / E</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
              ${sectionStudents.map(st => {
                const rec = (appState.grades[st.id] || {})[activeSub.id] || {};
                const att = rec.att || {};
                const a = computeTermBreakdown(st, activeSub.id, term).attendance;
                return `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td class="py-3 px-3">
                      <div class="font-bold text-slate-800 dark:text-slate-200">${st.name}</div>
                      <div class="text-[10px] text-slate-400 font-mono">${st.id}</div>
                    </td>
                    ${dates.map(d => `
                      <td class="py-3 px-3 text-center">
                        <div class="inline-flex items-center gap-1.5">
                          <input id="a_${st.id}_${d.id}" type="checkbox" ${att[d.id] === 'P' || att[d.id] === 'L' ? 'checked' : ''} onchange="setAttendance('${st.id}', '${activeSub.id}', '${d.id}', this.checked ? 'P' : 'A')" class="w-5 h-5 accent-emerald-600 cursor-pointer" title="Checked = Present, unchecked = Absent" />
                          <button type="button" title="Late (counts as present)" onclick="setAttendance('${st.id}', '${activeSub.id}', '${d.id}', '${att[d.id] === 'L' ? 'P' : 'L'}')" class="w-5 h-5 rounded text-[10px] font-black ${att[d.id] === 'L' ? 'bg-amber-500 text-slate-950' : 'bg-slate-200 dark:bg-slate-800 text-slate-400'}">L</button>
                          <button type="button" title="Excused (not counted)" onclick="setAttendance('${st.id}', '${activeSub.id}', '${d.id}', '${att[d.id] === 'E' ? 'A' : 'E'}')" class="w-5 h-5 rounded text-[10px] font-black ${att[d.id] === 'E' ? 'bg-sky-500 text-white' : 'bg-slate-200 dark:bg-slate-800 text-slate-400'}">E</button>
                        </div>
                      </td>`).join('')}
                    <td class="py-3 px-3 text-center font-mono font-black text-brand-600 dark:text-amber-400">${a.pct !== null ? a.pct.toFixed(1) + '%' : '-'}</td>
                    <td class="py-3 px-3 text-center font-mono text-slate-500">${a.present} / ${a.late} / ${a.absent} / ${a.excused}</td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>`}`;
  };

  return `
    <div class="space-y-6">
      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <div>
          <h1 class="text-xl font-black text-slate-800 dark:text-slate-100">3–Term Class Record</h1>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Record quizzes, activities, exam scores and attendance by date. Students can see these (view only).</p>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Course</label>
            <select onchange="updateEntryCourse(this.value)" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-800 dark:text-slate-200">
              ${appState.courses.map(c => `<option value="${c.code}" ${uiState.entryFilter.course === c.code ? 'selected' : ''}>${c.code} - ${c.name}</option>`).join('')}
            </select>
          </div>

          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Section</label>
            <select onchange="updateEntrySection(this.value)" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-800 dark:text-slate-200">
              ${appState.sections.filter(s => s.course === uiState.entryFilter.course).map(s => `<option value="${s.id}" ${uiState.entryFilter.section === s.id ? 'selected' : ''}>${s.id}</option>`).join('')}
            </select>
          </div>

          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Subject</label>
            <select onchange="updateEntrySubject(this.value)" ${courseSubjects.length ? '' : 'disabled'} class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-800 dark:text-slate-200 disabled:opacity-60">
              ${courseSubjects.length
                ? courseSubjects.map(sub => `<option value="${sub.id}" ${uiState.entryFilter.subject === sub.id ? 'selected' : ''}>${sub.code} - ${sub.title} (${sub.type.toUpperCase()})</option>`).join('')
                : '<option value="" selected>No active subjects assigned</option>'}
            </select>
          </div>
        </div>

        ${activeSub ? `
          <div class="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pt-3 border-t border-slate-200 dark:border-slate-800">
            <div class="flex items-center gap-3">
              <span class="px-2.5 py-1 rounded-lg text-xs font-bold uppercase tracking-wider ${activeSub.type === 'major' ? 'bg-brand-500/10 text-brand-600 dark:text-brand-400' : 'bg-amber-500/10 text-amber-600 dark:text-amber-400'}">${activeSub.type}</span>
              <div>
                <div class="text-sm font-black text-slate-800 dark:text-slate-100">${activeSub.title}</div>
                <div class="text-xs text-slate-400 font-mono">${activeSub.code} • ${activeSub.units} Units</div>
              </div>
            </div>
            <div class="w-full sm:w-72">
              <input id="entryStudentSearch" type="text" placeholder="Search student by name or ID..." value="${escapeHtml(uiState.entryFilter.search)}" oninput="updateEntrySearch(this.value)" class="w-full px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
            </div>
          </div>

          <div class="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div class="flex rounded-xl bg-slate-200/80 dark:bg-slate-800/80 p-1 border border-slate-300 dark:border-slate-700/60 w-full md:w-auto">
              ${TERMS.map(t => `
                <button type="button" onclick="setEntryTerm('${t.key}')" class="flex-1 md:flex-none px-5 py-2 text-xs font-bold rounded-lg transition-all ${term === t.key ? 'bg-brand-500 text-white shadow-md' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'}">${t.label}</button>
              `).join('')}
            </div>
            <p class="text-[11px] text-slate-500 dark:text-slate-400 font-semibold">
              ${termLabel} grade = Class Standing <b>×${TERM_MULT[term].cs}</b> + Exam <b>×${TERM_MULT[term].ex}</b> <span class="opacity-70">(Class Standing = Quizzes ${w.quiz} : Activities ${w.activity} : Attendance ${w.attendance})</span>
              <span class="opacity-70">(change in Portal Settings)</span>
            </p>
          </div>

          <div class="flex flex-wrap gap-2">
            ${VIEWS.map(v => `
              <button type="button" onclick="setEntryView('${v.key}')" class="px-4 py-2 text-xs font-bold rounded-xl border transition-all ${view === v.key ? 'bg-amber-500 text-slate-950 border-amber-500 shadow-md' : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-800'}">${v.label}</button>
            `).join('')}
          </div>
        ` : ''}
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        ${viewBody()}
      </div>
    </div>
  `;
}

function setEntryTerm(key) {
  uiState.entryFilter.term = key;
  renderApp();
}

function setEntryView(key) {
  uiState.entryFilter.view = key;
  renderApp();
}

function updateEntryCourse(val) {
  uiState.entryFilter.course = val;
  const firstSec = appState.sections.find(s => s.course === val);
  uiState.entryFilter.section = firstSec ? firstSec.id : '';
  const firstSub = getSubjectsForSection(val, uiState.entryFilter.section)[0];
  uiState.entryFilter.subject = firstSub ? firstSub.id : '';
  renderApp();
}

function updateEntrySection(val) {
  uiState.entryFilter.section = val;
  renderApp();
}

function updateEntrySubject(val) {
  uiState.entryFilter.subject = val;
  renderApp();
}

function updateEntrySearch(val) {
  uiState.entryFilter.search = val;
  const input = document.getElementById('entryStudentSearch');
  const cursor = input?.selectionStart ?? val.length;
  renderApp();
  const updatedInput = document.getElementById('entryStudentSearch');
  if (updatedInput) {
    updatedInput.focus();
    updatedInput.setSelectionRange(cursor, cursor);
  }
}

function rerenderKeepPosition() {
  const activeId = document.activeElement && document.activeElement.id;
  const main = document.querySelector('main');
  const mainTop = main ? main.scrollTop : 0;
  const sc = document.getElementById('entryScroll');
  const left = sc ? sc.scrollLeft : 0;
  renderApp();
  const main2 = document.querySelector('main');
  if (main2) main2.scrollTop = mainTop;
  const sc2 = document.getElementById('entryScroll');
  if (sc2) sc2.scrollLeft = left;
  if (activeId) {
    const el = document.getElementById(activeId);
    if (el) { el.focus(); if (el.select) el.select(); }
  }
}

function entryCtx() {
  const courseSubjects = appState.subjects.filter(s => s.course === uiState.entryFilter.course);
  const sub = courseSubjects.find(s => s.id === uiState.entryFilter.subject) || courseSubjects[0];
  return { section: uiState.entryFilter.section, subjectId: sub ? sub.id : null, term: uiState.entryFilter.term || 'p' };
}

function requireTeacher() {
  if (!isTeacherSession()) {
    showToast('Only teachers can edit grades.', 'error');
    return false;
  }
  return true;
}

function addClassItem(e, kind) {
  e.preventDefault();
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  if (!subjectId) return;
  const name = document.getElementById('newItemName').value.trim();
  const total = parseFloat(document.getElementById('newItemTotal').value);
  if (!name || isNaN(total) || total <= 0) {
    showToast('Enter a name and total points greater than 0.', 'error');
    return;
  }
  const cw = getClassWork(section, subjectId, term, true);
  cw[kind].push({ id: newItemId(kind === 'quizzes' ? 'q' : 'a'), name, total });
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast(`${name} added.`, 'success');
}

function removeClassItem(kind, itemId) {
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  const cw = getClassWork(section, subjectId, term, true);
  const it = cw[kind].find(x => x.id === itemId);
  if (!it || !confirm(`Remove "${it.name}" and all student scores for it?`)) return;
  cw[kind] = cw[kind].filter(x => x.id !== itemId);
  appState.students.filter(st => st.section === section).forEach(st => {
    const rec = (appState.grades[st.id] || {})[subjectId];
    if (rec && rec.items) delete rec.items[itemId];
  });
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast('Removed.', 'success');
}

function setExamTotal(e) {
  e.preventDefault();
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  if (!subjectId) return;
  const total = parseFloat(document.getElementById('examTotalInput').value);
  if (isNaN(total) || total <= 0) {
    showToast('Enter total points greater than 0.', 'error');
    return;
  }
  const cw = getClassWork(section, subjectId, term, true);
  if (cw.exam) cw.exam.total = total;
  else cw.exam = { id: newItemId('x'), total };
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast('Exam saved.', 'success');
}

function removeExam() {
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  const cw = getClassWork(section, subjectId, term, true);
  if (!cw.exam || !confirm('Remove the exam and all student exam scores for this term?')) return;
  const exId = cw.exam.id;
  cw.exam = null;
  appState.students.filter(st => st.section === section).forEach(st => {
    const rec = (appState.grades[st.id] || {})[subjectId];
    if (rec && rec.items) delete rec.items[exId];
  });
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast('Exam removed.', 'success');
}

function setItemScore(studentId, subjectId, itemId, rawVal, total) {
  if (!requireTeacher()) return;
  const { section, term } = entryCtx();
  const num = rawVal === '' ? null : parseFloat(rawVal);
  if (rawVal !== '' && (isNaN(num) || num < 0 || num > total)) {
    showToast(`Score must be between 0 and ${total}.`, 'error');
    setTimeout(rerenderKeepPosition, 0);
    return;
  }
  if (!appState.grades[studentId]) appState.grades[studentId] = {};
  const rec = appState.grades[studentId][subjectId] || (appState.grades[studentId][subjectId] = { p: null, m: null, pf: null });
  if (!rec.items) rec.items = {};
  if (num === null) delete rec.items[itemId];
  else rec.items[itemId] = num;

  const st = appState.students.find(s => s.id === studentId);
  if (st) syncTermGrade(st, subjectId, term);
  saveState();
  setTimeout(rerenderKeepPosition, 0);
  showToast('Saved', 'success');
}

function addAttendanceDate(e) {
  e.preventDefault();
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  if (!subjectId) return;
  const date = document.getElementById('newAttDate').value;
  if (!date) return;
  const cw = getClassWork(section, subjectId, term, true);
  if (cw.dates.some(d => d.date === date)) {
    showToast('That date is already added.', 'error');
    return;
  }
  const nd = { id: newItemId('d'), date };
  cw.dates.push(nd);
  appState.students.filter(st => st.section === section).forEach(st => {
    if (!appState.grades[st.id]) appState.grades[st.id] = {};
    const r = appState.grades[st.id][subjectId] || (appState.grades[st.id][subjectId] = { p: null, m: null, pf: null });
    if (!r.att) r.att = {};
    r.att[nd.id] = 'P';
  });
  cw.dates.sort((a, b) => a.date.localeCompare(b.date));
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast(`${fmtDate(date)} added.`, 'success');
}

function removeAttendanceDate(dateId) {
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  const cw = getClassWork(section, subjectId, term, true);
  const d = cw.dates.find(x => x.id === dateId);
  if (!d || !confirm(`Remove ${fmtDate(d.date)} and every student's attendance mark for it?`)) return;
  cw.dates = cw.dates.filter(x => x.id !== dateId);
  appState.students.filter(st => st.section === section).forEach(st => {
    const rec = (appState.grades[st.id] || {})[subjectId];
    if (rec && rec.att) delete rec.att[dateId];
  });
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast('Date removed.', 'success');
}

function setAttendance(studentId, subjectId, dateId, status) {
  if (!requireTeacher()) return;
  const { term } = entryCtx();
  if (status && !ATT_STATUS[status]) return;
  if (!appState.grades[studentId]) appState.grades[studentId] = {};
  const rec = appState.grades[studentId][subjectId] || (appState.grades[studentId][subjectId] = { p: null, m: null, pf: null });
  if (!rec.att) rec.att = {};
  if (status) rec.att[dateId] = status;
  else delete rec.att[dateId];

  const st = appState.students.find(s => s.id === studentId);
  if (st) syncTermGrade(st, subjectId, term);
  saveState();
  setTimeout(rerenderKeepPosition, 0);
  showToast('Saved', 'success');
}

function markAllPresent(dateId) {
  if (!requireTeacher()) return;
  const { section, subjectId, term } = entryCtx();
  let n = 0;
  appState.students.filter(st => st.section === section).forEach(st => {
    if (!appState.grades[st.id]) appState.grades[st.id] = {};
    const rec = appState.grades[st.id][subjectId] || (appState.grades[st.id][subjectId] = { p: null, m: null, pf: null });
    if (!rec.att) rec.att = {};
    if (rec.att[dateId] !== 'P') { rec.att[dateId] = 'P'; n++; }
  });
  syncClass(section, subjectId, term);
  saveState();
  rerenderKeepPosition();
  showToast(n ? `Marked ${n} student(s) present.` : 'Everyone is already present.', 'success');
}

/* ==========================================================================
   9. STUDENT RECORDS & CSV / MANUAL ENROLLMENT PAGE
   ========================================================================== */
function updateStudentRosterFilter(key, value) {
  uiState.studentRosterFilters[key] = value;
  const filters = uiState.studentRosterFilters;
  const choices = appState.sections.filter(section =>
    (filters.course === 'all' || section.course === filters.course) &&
    (filters.year === 'all' || section.year === filters.year) &&
    (filters.academicYear === 'all' || section.academicYear === filters.academicYear) &&
    (filters.semester === 'all' || section.semester === filters.semester)
  );
  uiState.studentsSectionFilter = choices[0]?.id || '';
  renderApp();
}

function renderStudentsPage() {
  const rosterFilters = uiState.studentRosterFilters;
  const rosterSections = appState.sections.filter(section =>
    (rosterFilters.course === 'all' || section.course === rosterFilters.course) &&
    (rosterFilters.year === 'all' || section.year === rosterFilters.year) &&
    (rosterFilters.academicYear === 'all' || section.academicYear === rosterFilters.academicYear) &&
    (rosterFilters.semester === 'all' || section.semester === rosterFilters.semester)
  );
  if (!rosterSections.some(section => section.id === uiState.studentsSectionFilter)) uiState.studentsSectionFilter = rosterSections[0]?.id || '';
  const selectedSection = uiState.studentsSectionFilter;
  const sectionStudents = appState.students.filter(s => s.section === selectedSection && (
    !uiState.studentsSearch || 
    s.name.toLowerCase().includes(uiState.studentsSearch.toLowerCase()) || 
    s.id.includes(uiState.studentsSearch)
  ));

  const currentSecObj = appState.sections.find(s => s.id === selectedSection);
  const courseCode = currentSecObj ? currentSecObj.course : 'BSIT';
  const selectedCourse = appState.courses.find(course => course.code === courseCode);
  const currentSectionCount = appState.students.filter(student => student.section === selectedSection).length;
  const sectionFull = Number(currentSecObj?.capacity) > 0 && currentSectionCount >= Number(currentSecObj.capacity);
  const hasEnrollmentPeriod = Boolean(currentSecObj?.year && currentSecObj?.academicYear && currentSecObj?.semester);
  const canEnrollHere = currentSecObj && currentSecObj.status !== 'inactive' && selectedCourse?.status !== 'inactive' && hasEnrollmentPeriod && !sectionFull;

  return `
    <div class="space-y-6">
      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <div class="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <div>
            <h1 class="text-xl font-black text-slate-800 dark:text-slate-100">Student Records & CSV Database</h1>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Manage student rosters or import/export section CSV databases.</p>
          </div>

          <div class="flex flex-col gap-2 w-full md:w-auto md:items-end">
            <div class="grid grid-cols-2 gap-2 w-full md:w-[32rem]">
              <select aria-label="Filter student sections by course" onchange="updateStudentRosterFilter('course',this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs"><option value="all">All courses</option>${appState.courses.map(course=>`<option value="${escapeHtml(course.code)}" ${rosterFilters.course===course.code?'selected':''}>${escapeHtml(course.code)} · ${escapeHtml(course.name)}</option>`).join('')}</select>
              <select aria-label="Filter student sections by year" onchange="updateStudentRosterFilter('year',this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs"><option value="all">All years</option>${[...new Set(appState.sections.map(section=>section.year).filter(Boolean))].map(year=>`<option value="${escapeHtml(year)}" ${rosterFilters.year===year?'selected':''}>${escapeHtml(year)}</option>`).join('')}</select>
              <select aria-label="Filter student sections by academic year" onchange="updateStudentRosterFilter('academicYear',this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs"><option value="all">All academic years</option>${[...new Set(appState.sections.map(section=>section.academicYear).filter(Boolean))].map(year=>`<option value="${escapeHtml(year)}" ${rosterFilters.academicYear===year?'selected':''}>${escapeHtml(year)}</option>`).join('')}</select>
              <select aria-label="Filter student sections by semester" onchange="updateStudentRosterFilter('semester',this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs"><option value="all">All semesters</option>${CURRICULUM_SEMESTERS.map(semester=>`<option value="${semester}" ${rosterFilters.semester===semester?'selected':''}>${semester}</option>`).join('')}</select>
            </div>
            <select aria-label="Choose section roster" onchange="uiState.studentsSectionFilter = this.value; renderApp();" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 w-full md:w-[32rem]">
              ${rosterSections.map(s => `<option value="${escapeHtml(s.id)}" ${selectedSection === s.id ? 'selected' : ''}>${escapeHtml(s.name || s.id)} — ${escapeHtml(s.course)} · ${escapeHtml(s.year || '')} · ${escapeHtml(s.academicYear || 'year not set')} · ${escapeHtml(s.semester || 'semester not set')}${s.status === 'inactive' ? ' · Inactive (history)' : ''}</option>`).join('') || '<option value="">No sections match</option>'}
            </select>
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 w-24">Students CSV</span>
              <button type="button" onclick="downloadRosterTemplate('${selectedSection}')" class="${BTN_GRAY}">Template</button>
              <button type="button" onclick="exportRosterCSV('${selectedSection}')" class="${BTN_BLUE}">Export</button>
              <label class="${BTN_GOLD}">Import<input type="file" accept=".csv" class="hidden" onchange="importRosterCSV(event, '${selectedSection}')" /></label>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 w-24">Grades CSV</span>
              <select onchange="uiState.csvTerm = this.value; renderApp();" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200">
                ${[['p', 'Prelim'], ['m', 'Midterm'], ['pf', 'Final (all terms)']].map(t => `<option value="${t[0]}" ${(uiState.csvTerm || 'p') === t[0] ? 'selected' : ''}>${t[1]}</option>`).join('')}
              </select>
              <button type="button" onclick="downloadGradesTemplate('${selectedSection}')" class="${BTN_GRAY}">Template</button>
              <button type="button" onclick="exportGradesCSV('${selectedSection}')" class="${BTN_BLUE}">Export</button>
              <label class="${BTN_GOLD}">Import<input type="file" accept=".csv" class="hidden" onchange="importGradesCSV(event, '${selectedSection}')" /></label>
            </div>
          </div>
        </div>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Enroll New Individual Student in ${escapeHtml(currentSecObj?.name || selectedSection)}</h2>
        ${!canEnrollHere ? `<p class="text-xs text-rose-600">${!currentSecObj ? 'Create a section before enrolling students.' : sectionFull ? 'This section is at capacity.' : !hasEnrollmentPeriod ? 'Complete the section year, academic year, and semester before enrolling students.' : 'This section or its course is inactive and cannot accept new enrollments.'}</p>` : `<p class="text-xs text-slate-500">${escapeHtml(courseCode)} · ${escapeHtml(currentSecObj.year)} · ${escapeHtml(currentSecObj.academicYear)} · ${escapeHtml(currentSecObj.semester)} · ${currentSectionCount}${Number(currentSecObj.capacity) > 0 ? ` of ${Number(currentSecObj.capacity)} seats` : ' students'}</p>`}
        <form onsubmit="handleManualStudentAdd(event, '${selectedSection}', '${courseCode}')" class="space-y-4">
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-600 dark:text-slate-400">School ID (10 digits)</label>
              <input type="text" id="mStudentId" required maxlength="10" placeholder="2026000101" class="w-full px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-mono text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Full Name</label>
              <input type="text" id="mStudentName" required placeholder="Juan Dela Cruz" class="w-full px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Student Email</label>
              <input type="email" id="mStudentEmail" required placeholder="juan.delacruz@student.ua.edu.ph" class="w-full px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-bold text-slate-600 dark:text-slate-400">Guardian Name & Email</label>
              <div class="flex gap-2">
                <input type="text" id="mGuardianName" required placeholder="Parent Name" class="w-1/2 px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
                <input type="email" id="mGuardianEmail" required placeholder="parent@example.com" class="w-1/2 px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
              </div>
            </div>
          </div>
          <div class="flex justify-end pt-2">
            <button type="submit" ${canEnrollHere ? '' : 'disabled'} class="px-5 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 disabled:opacity-50 text-white font-bold text-xs shadow-md transition-all">
              + Enroll Student
            </button>
          </div>
        </form>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Enrolled Students in ${selectedSection} (${sectionStudents.length})</h2>
          <div class="w-72">
            <input type="text" placeholder="Search student..." value="${uiState.studentsSearch}" oninput="uiState.studentsSearch = this.value; renderApp();" class="w-full px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
        </div>

        ${sectionStudents.length === 0 ? `
          <div class="text-center py-12 text-slate-500 text-xs">No students found in section <b>${selectedSection}</b>. Import a CSV roster or add a student above.</div>
        ` : `
          <div class="overflow-x-auto">
            <table class="w-full text-left text-xs">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                  <th class="py-3 px-4">Student ID & Name</th>
                  <th class="py-3 px-4">Course / Section</th>
                  <th class="py-3 px-4">Student Email</th>
                  <th class="py-3 px-4">Guardian / Parent</th>
                  <th class="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
                ${sectionStudents.map(st => `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td class="py-3 px-4">
                      <div class="font-bold text-slate-800 dark:text-slate-200">${st.name}</div>
                      <div class="text-[10px] text-slate-400 font-mono">${st.id}</div>
                    </td>
                    <td class="py-3 px-4">
                      <span class="px-2 py-0.5 rounded-md bg-brand-500/10 text-brand-600 dark:text-brand-400 font-semibold">${st.section}</span>
                    </td>
                    <td class="py-3 px-4 text-slate-600 dark:text-slate-300">${st.email}</td>
                    <td class="py-3 px-4">
                      <div class="font-semibold">${st.parent.name}</div>
                      <div class="text-[10px] text-slate-400">${st.parent.email}</div>
                    </td>
                    <td class="py-3 px-4 text-right space-x-2">
                      <button type="button" onclick="openTranscriptModal('${st.id}')" class="px-3 py-1.5 rounded-lg bg-brand-500/10 text-brand-600 dark:text-brand-400 hover:bg-brand-500 hover:text-white font-bold transition-all text-xs">
                        Transcript
                      </button>
                      ${authUser.role === 'administrator' ? `
                        <button type="button" onclick="openStudentTransfer('${encodeURIComponent(st.id)}')" class="px-3 py-1.5 rounded-lg bg-violet-500/10 text-violet-600 hover:bg-violet-500 hover:text-white font-bold transition-all text-xs">Transfer</button>
                        <button type="button" onclick="openStudentSubjectEditor('${encodeURIComponent(st.id)}')" class="px-3 py-1.5 rounded-lg bg-brand-500/10 text-brand-600 dark:text-amber-400 hover:bg-brand-500 hover:text-white font-bold transition-all text-xs">
                          Subjects
                        </button>
                        <button type="button" onclick="resetStudentPassword('${st.id}')" class="px-3 py-1.5 rounded-lg bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500 hover:text-white font-bold transition-all text-xs">
                          Password Reset
                        </button>
                      ` : ''}
                      ${authUser.role === 'administrator' ? `
                        <button type="button" onclick="deleteStudent('${st.id}')" class="px-2.5 py-1.5 rounded-lg bg-rose-500/10 text-rose-600 hover:bg-rose-500 hover:text-white font-bold transition-all text-xs">
                          Delete Account
                        </button>
                      ` : ''}
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    </div>
  `;
}

let subjectAssignmentStudentId = null;

function openStudentTransfer(encodedStudentId) {
  if (authUser?.role !== 'administrator') return showToast('Only administrators can transfer students between sections.', 'error');
  const student = appState.students.find(item => String(item.id) === decodeURIComponent(encodedStudentId));
  if (!student) return showToast('Student record not found.', 'error');
  const currentSection = appState.sections.find(section => section.id === student.section);
  const candidates = appState.sections.filter(section => {
    const course = appState.courses.find(item => item.code === section.course);
    const count = appState.students.filter(item => item.section === section.id && item.id !== student.id).length;
    const sameOffering = currentSection && section.course === currentSection.course && section.year === currentSection.year && section.academicYear === currentSection.academicYear && section.semester === currentSection.semester;
    return sameOffering && section.status !== 'inactive' && course?.status !== 'inactive' && section.year && section.academicYear && section.semester && (Number(section.capacity) <= 0 || count < Number(section.capacity));
  });
  if (!candidates.length) return showToast('There are no active sections with available capacity.', 'error');
  const root = document.getElementById('modalRoot');
  root.innerHTML = `<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70"><section class="glass-panel w-full max-w-lg rounded-2xl p-5"><h2 class="text-lg font-black">Transfer Student</h2><p class="text-xs text-slate-500 mt-1">${escapeHtml(student.name)} · current section ${escapeHtml(student.section)}. Grade records remain unchanged.</p><form onsubmit="saveStudentTransfer(event,'${encodeURIComponent(student.id)}')" class="mt-4 space-y-4"><label class="block text-xs font-bold">Destination section<select id="studentTransferTarget" required class="mt-1 w-full px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs">${candidates.map(section=>`<option value="${escapeHtml(section.id)}" ${section.id === student.section ? 'selected' : ''}>${escapeHtml(section.name || section.id)} · ${escapeHtml(section.course)} · ${escapeHtml(section.year)} · ${escapeHtml(section.academicYear || '')} · ${escapeHtml(section.semester || '')}</option>`).join('')}</select></label><div class="flex justify-end gap-2"><button type="button" onclick="closeStudentSubjectEditor()" class="px-4 py-2 rounded-xl border text-xs font-bold">Cancel</button><button class="px-4 py-2 rounded-xl bg-brand-500 text-white text-xs font-bold">Transfer</button></div></form></section></div>`;
}

async function saveStudentTransfer(event, encodedStudentId) {
  event.preventDefault();
  if (authUser?.role !== 'administrator') return;
  const studentId = decodeURIComponent(encodedStudentId);
  const student = appState.students.find(item => String(item.id) === studentId);
  const targetId = document.getElementById('studentTransferTarget').value;
  const target = appState.sections.find(item => item.id === targetId);
  if (!student || !target) return showToast('Student or destination section was not found.', 'error');
  if (student.section === target.id) return showToast('The student is already assigned to that section.', 'info');
  const course = appState.courses.find(item => item.code === target.course);
  if (target.status === 'inactive' || course?.status === 'inactive') return showToast('Choose an active section in an active course.', 'error');
  const count = appState.students.filter(item => item.section === target.id && String(item.id) !== studentId).length;
  if (Number(target.capacity) > 0 && count >= Number(target.capacity)) return showToast('The selected section has reached capacity.', 'error');
  const now = new Date().toISOString();
  const updated = { ...student, course: target.course, section: target.id, yearLevel: target.year, academicYear: target.academicYear || '', semester: target.semester || '', enrollmentStatus: 'Enrolled', enrollmentHistory: [...(student.enrollmentHistory || []), { course: student.course, section: student.section, yearLevel: student.yearLevel || '', academicYear: student.academicYear || '', semester: student.semester || '', status: 'Transferred', transferredAt: now }] };
  try {
    await syncTableToSupabase('students', studentId, updated);
    Object.assign(student, updated);
    saveState(false); closeCourseSectionModal(); renderApp();
    showToast(`Student transferred to ${target.name || target.id}. Grade history was preserved.`, 'success');
  } catch (error) { showToast(error.message || 'Student transfer could not be saved.', 'error'); }
}

function openStudentSubjectEditor(encodedStudentId) {
  if (authUser?.role !== 'administrator') return showToast('Only administrators can adjust student subjects.', 'error');
  const studentId = decodeURIComponent(encodedStudentId);
  const student = appState.students.find(item => String(item.id) === studentId);
  if (!student) return showToast('Student record not found.', 'error');
  subjectAssignmentStudentId = studentId;
  const subjects = appState.subjects.filter(subject => subject.course === student.course);
  const existingAssignments = Array.isArray(student.subjectEnrollments)
    ? student.subjectEnrollments
    : getStudentSubjects(student).map(subject => ({ subjectId: subject.id, status: 'Enrolled', source: 'Legacy' }));
  const enrolledIds = new Set(existingAssignments
    .filter(item => ['enrolled', 'completed'].includes(String(item.status || 'enrolled').toLowerCase()))
    .map(item => String(item.subjectId)));
  const root = document.getElementById('modalRoot');
  root.innerHTML = `
    <div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-sm overflow-y-auto">
      <section class="glass-panel w-full max-w-2xl rounded-3xl shadow-2xl overflow-hidden">
        <header class="flex items-center justify-between p-5 border-b border-slate-200 dark:border-slate-800"><div><h2 class="text-lg font-black text-slate-900 dark:text-white">Student Subject Enrollment</h2><p class="text-xs text-slate-500 mt-1">${escapeHtml(student.name)} • ${escapeHtml(student.course)} • ${escapeHtml(student.yearLevel || appState.sections.find(section => section.id === student.section)?.year || 'Year not set')}</p></div><button type="button" onclick="closeStudentSubjectEditor()" class="p-2 rounded-xl hover:bg-slate-200 dark:hover:bg-slate-800">✕</button></header>
        <form onsubmit="saveStudentSubjectAssignments(event)" class="p-5 space-y-4">
          <p class="text-xs text-slate-500">Adjust this student’s subject enrollments without changing the official curriculum. Removed subjects are marked dropped; existing grades are retained.</p>
          <div class="max-h-[55vh] overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800 border-y border-slate-200 dark:border-slate-800">
            ${subjects.length ? subjects.map(subject => `<label class="flex items-start gap-3 p-3 hover:bg-slate-50 dark:hover:bg-slate-900/50"><input type="checkbox" name="studentSubject" value="${escapeHtml(subject.id)}" ${enrolledIds.has(String(subject.id)) ? 'checked' : ''} class="mt-1 accent-amber-500" /><span class="flex-1"><span class="font-mono font-bold text-brand-600 dark:text-amber-400">${escapeHtml(subject.code)}</span><span class="ml-2 text-slate-700 dark:text-slate-200">${escapeHtml(subject.title)}</span><span class="block text-[10px] text-slate-500 mt-1">${escapeHtml(subject.yearLevel || 'Unassigned year')} · ${escapeHtml(subject.semester || 'Unassigned semester')} · ${escapeHtml(subject.units)} units${subject.status === 'inactive' ? ' · Inactive (historical/manual only)' : ''}</span></span></label>`).join('') : `<p class="p-6 text-center text-sm text-slate-500">No curriculum subjects exist for this program yet.</p>`}
          </div>
          <div class="flex justify-end gap-2"><button type="button" onclick="closeStudentSubjectEditor()" class="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold">Cancel</button><button type="submit" class="px-5 py-2 rounded-xl bg-brand-500 hover:bg-brand-600 text-white text-xs font-bold">Save Student Subjects</button></div>
        </form>
      </section>
    </div>`;
}

function closeStudentSubjectEditor() {
  subjectAssignmentStudentId = null;
  const root = document.getElementById('modalRoot');
  if (root) root.innerHTML = '';
}

async function saveStudentSubjectAssignments(event) {
  event.preventDefault();
  if (authUser?.role !== 'administrator' || !subjectAssignmentStudentId) return;
  const student = appState.students.find(item => String(item.id) === subjectAssignmentStudentId);
  if (!student) return showToast('Student record not found.', 'error');
  const selected = new Set([...document.querySelectorAll('input[name="studentSubject"]:checked')].map(input => input.value));
  const current = Array.isArray(student.subjectEnrollments)
    ? student.subjectEnrollments
    : getStudentSubjects(student).map(subject => ({ subjectId: subject.id, status: 'Enrolled', source: 'Legacy', createdAt: new Date().toISOString() }));
  const records = new Map(current.map(item => [String(item.subjectId), { ...item }]));
  for (const item of records.values()) {
    if (selected.has(String(item.subjectId))) {
      if (String(item.status).toLowerCase() !== 'completed') item.status = 'Enrolled';
    } else if (String(item.status).toLowerCase() !== 'completed') {
      item.status = 'Dropped';
    }
  }
  for (const subjectId of selected) {
    if (!records.has(subjectId)) records.set(subjectId, {
      subjectId,
      status: 'Enrolled',
      source: 'Manual',
      yearLevel: student.yearLevel || appState.sections.find(section => section.id === student.section)?.year || '',
      semester: getCurrentCurriculumSemester(),
      academicTerm: appState.settings?.term || '',
      createdAt: new Date().toISOString()
    });
  }
  const updated = { ...student, subjectEnrollments: [...records.values()] };
  try {
    await syncTableToSupabase('students', String(student.id), updated);
    Object.assign(student, updated);
    saveState(false);
    closeStudentSubjectEditor();
    renderApp();
    showToast('Student subject enrollments saved. Existing grade records were preserved.', 'success');
  } catch (error) {
    showToast(error.message || 'Student subjects could not be saved.', 'error');
  }
}

async function handleManualStudentAdd(e, sectionId, courseCode) {
  e.preventDefault();
  const id = document.getElementById('mStudentId').value.trim();
  const name = document.getElementById('mStudentName').value.trim();
  const email = document.getElementById('mStudentEmail').value.trim();
  const pName = document.getElementById('mGuardianName').value.trim();
  const pEmail = document.getElementById('mGuardianEmail').value.trim();

  if (!/^\d{10}$/.test(id)) {
    showToast('School ID must be exactly 10 digits.', 'error');
    return;
  }

  if (appState.students.some(s => s.id === id)) {
    showToast('Student ID already exists in database.', 'error');
    return;
  }
  if (email && appState.students.some(s => String(s.email || '').trim().toLowerCase() === email.toLowerCase())) {
    showToast('Student email already exists in the database.', 'error');
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    showToast('Enter a valid student email address.', 'error');
    return;
  }

  const newStudent = {
    id,
    name,
    course: courseCode,
    section: sectionId,
    email,
    parent: { name: pName, email: pEmail }
  };

  appState.students.push(newStudent);
  appState.grades[id] = {};
  try {
    const result = await saveStudentToSupabase(newStudent, true);
    Object.assign(newStudent, result?.student || {});
    saveState(false);
    renderApp();
    if (result?.temporaryPassword) {
      window.prompt(
        `Student account created. Copy this one-time password, then share it through an approved secure channel.\n${name} (${id})`,
        result.temporaryPassword
      );
    }
    showToast(`Successfully enrolled ${name} into ${sectionId}!`, 'success');
  } catch (error) {
    appState.students = appState.students.filter(s => s.id !== id);
    delete appState.grades[id];
    showToast(error.message || 'Enrollment failed. The unsaved student was not added.', 'error');
  }
}

async function resetStudentPassword(id) {
  const st = appState.students.find(s => s.id === id);
  if (!st) return;
  if (authUser?.role !== 'administrator') {
    showToast('Only administrators can send student password reset emails.', 'error');
    return;
  }
  if (!confirm(`Send a password reset email to ${st.name} at ${st.email}?`)) return;

  const session = getAuthSession();
  if (!session?.accessToken) {
    showToast('Please sign in again before requesting a password reset.', 'error');
    return;
  }

  try {
    const response = await fetch('/api/auth/request-password-reset', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.accessToken}`
      },
      body: JSON.stringify({ studentId: String(id) })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Could not send the password reset email.');
    showToast(`Password reset email sent to ${st.email}.`, 'success');
  } catch (error) {
    showToast(error.message || 'Could not send the password reset email.', 'error');
  }
}

async function deleteStudent(id) {
  if (!confirm(`Permanently delete ${id}, their grades, profile, and Supabase sign-in account? This cannot be undone.`)) return;

  try {
    const session = getAuthSession();
    if (!session?.accessToken) throw new Error('Please sign in again before deleting student accounts.');
    const response = await fetch('/api/auth/delete-student', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.accessToken}`
      },
      body: JSON.stringify({ studentId: id })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(result.error || `Student account deletion failed (${response.status}).`);
      error.statusCode = response.status;
      throw error;
    }
  } catch (error) {
    showToast(error.message || 'The student account could not be deleted.', 'error');
    return;
  }

  appState.students = appState.students.filter(s => s.id !== id);
  delete appState.grades[id];
  // The remote student and grade rows were already deleted explicitly above.
  // Persist the UI state locally without resyncing every table (which could
  // reinsert unrelated rows or surface unrelated schema errors, such as log).
  sanitizeSensitiveState(appState);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(appState));
  } catch (storageError) {
    console.error('Storage write error:', storageError);
  }
  renderApp();
  showToast('Student account, profile, student record, and grades deleted.', 'success');
}

/* ==========================================================================
   10. COURSES & SECTIONS MANAGEMENT PAGE
   ========================================================================== */
function renderCoursesSectionsPage() {
  if (authUser?.role !== 'administrator') return '<div class="glass-panel p-6 rounded-2xl">Only administrators can manage courses and sections.</div>';
  const cf = uiState.courseFilters, sf = uiState.sectionFilters;
  const activeCourses = appState.courses.filter(course => course.status !== 'inactive');
  const activeSections = appState.sections.filter(section => section.status !== 'inactive');
  const counts = { courses: appState.courses.length, activeCourses: activeCourses.length, sections: appState.sections.length, activeSections: activeSections.length };
  const field = 'px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100';
  const option = (value, label, selected) => `<option value="${escapeHtml(value)}" ${selected ? 'selected' : ''}>${escapeHtml(label)}</option>`;
  const filteredCourses = appState.courses.filter(course =>
    (cf.status === 'all' || (course.status === 'inactive' ? 'inactive' : 'active') === cf.status) &&
    (cf.department === 'all' || (course.department || 'Unassigned') === cf.department) &&
    `${course.code} ${course.name} ${course.department || ''}`.toLowerCase().includes(cf.search.toLowerCase())
  );
  const filteredSections = appState.sections.filter(section =>
    (sf.course === 'all' || section.course === sf.course) &&
    (sf.year === 'all' || section.year === sf.year) &&
    (sf.academicYear === 'all' || (section.academicYear || '') === sf.academicYear) &&
    (sf.semester === 'all' || (section.semester || '') === sf.semester) &&
    (sf.status === 'all' || (section.status === 'inactive' ? 'inactive' : 'active') === sf.status) &&
    `${section.name || section.id} ${section.course} ${section.year} ${section.academicYear || ''}`.toLowerCase().includes(sf.search.toLowerCase())
  );
  const departments = [...new Set(appState.courses.map(course => course.department || 'Unassigned'))];
  const years = [...new Set(appState.sections.map(section => section.year).filter(Boolean))];
  const academicYears = [...new Set(appState.sections.map(section => section.academicYear).filter(Boolean))];
  const courseRows = filteredCourses.map(course => {
    const subjectCount = appState.subjects.filter(subject => subject.course === course.code).length;
    const sectionCount = appState.sections.filter(section => section.course === course.code).length;
    const studentCount = appState.students.filter(student => student.course === course.code).length;
    const inactive = course.status === 'inactive';
    const key = encodeURIComponent(course.code);
    return `<tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40"><td class="p-3 font-mono font-bold text-brand-600 dark:text-amber-400">${escapeHtml(course.code)}</td><td class="p-3"><div class="font-semibold">${escapeHtml(course.name)}</div><div class="text-[10px] text-slate-500">${escapeHtml(course.department || 'Department not set')} · ${Number(course.duration) || '—'} years</div></td><td class="p-3 text-center">${subjectCount}</td><td class="p-3 text-center">${sectionCount}</td><td class="p-3 text-center">${studentCount}</td><td class="p-3"><span class="px-2 py-1 rounded-full text-[10px] font-bold ${inactive ? 'bg-slate-200 text-slate-600' : 'bg-emerald-500/10 text-emerald-700'}">${inactive ? 'Inactive' : 'Active'}</span></td><td class="p-3 text-right whitespace-nowrap"><button onclick="openCourseView('${key}')" class="font-bold text-slate-500 mr-2">View</button><button onclick="openCourseEditor('${key}')" class="font-bold text-brand-600 mr-2">Edit</button><button onclick="toggleCourseStatus('${key}')" class="font-bold ${inactive ? 'text-emerald-600' : 'text-rose-600'}">${inactive ? 'Activate' : 'Deactivate'}</button></td></tr>`;
  }).join('');
  const sectionRows = filteredSections.map(section => {
    const studentList = appState.students.filter(student => student.section === section.id);
    const adviser = appState.teachers.find(teacher => (teacher.username || teacher.id) === section.adviserId);
    const isFull = Number.isInteger(Number(section.capacity)) && Number(section.capacity) > 0 && studentList.length >= Number(section.capacity);
    const inactive = section.status === 'inactive';
    const key = encodeURIComponent(section.id);
    return `<tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40"><td class="p-3 font-semibold">${escapeHtml(section.name || section.id)}<div class="font-mono text-[10px] text-slate-500">${escapeHtml(section.id)}</div></td><td class="p-3">${escapeHtml(section.course)}</td><td class="p-3">${escapeHtml(section.year || '—')}</td><td class="p-3">${escapeHtml(section.academicYear || '—')}</td><td class="p-3">${escapeHtml(section.semester || '—')}</td><td class="p-3">${escapeHtml(adviser?.name || (section.adviserId ? 'Unavailable teacher' : 'Not assigned'))}</td><td class="p-3 text-center ${isFull ? 'text-rose-600 font-bold' : ''}">${studentList.length}${Number(section.capacity) > 0 ? ` / ${Number(section.capacity)}` : ' / ∞'}${isFull ? '<div class="text-[10px]">Full</div>' : ''}</td><td class="p-3"><span class="px-2 py-1 rounded-full text-[10px] font-bold ${inactive ? 'bg-slate-200 text-slate-600' : 'bg-emerald-500/10 text-emerald-700'}">${inactive ? 'Inactive' : 'Active'}</span></td><td class="p-3 text-right whitespace-nowrap"><button onclick="openSectionView('${key}')" class="font-bold text-slate-500 mr-2">Students</button><button onclick="openSectionEditor('${key}')" class="font-bold text-brand-600 mr-2">Edit</button><button onclick="toggleSectionStatus('${key}')" class="font-bold ${inactive ? 'text-emerald-600' : 'text-rose-600'}">${inactive ? 'Activate' : 'Deactivate'}</button></td></tr>`;
  }).join('');
  return `<div class="space-y-6">
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3"><div><h1 class="text-xl font-black text-slate-800 dark:text-slate-100">Courses & Sections</h1><p class="mt-1 text-xs text-slate-500">Manage academic programs and their section offerings. Existing relationships and grade history remain linked to stable IDs.</p></div></div>
    <div class="grid grid-cols-2 xl:grid-cols-4 gap-3">${[['Courses', counts.courses], ['Active courses', counts.activeCourses], ['Sections', counts.sections], ['Active sections', counts.activeSections]].map(([label, value]) => `<div class="glass-panel p-4 rounded-2xl"><p class="text-[10px] uppercase font-extrabold tracking-wider text-slate-500">${label}</p><p class="text-2xl font-black text-brand-600 dark:text-amber-400 mt-2">${value}</p></div>`).join('')}</div>
    <section class="glass-panel p-5 sm:p-6 rounded-2xl space-y-4"><div class="flex flex-col sm:flex-row justify-between gap-3"><div><h2 class="text-base font-black">Academic Courses</h2><p class="text-xs text-slate-500 mt-1">Programs remain available for historical records after deactivation.</p></div><button onclick="openCourseEditor()" class="px-4 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 text-white text-xs font-bold">+ Add Course</button></div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3"><input aria-label="Search courses" placeholder="Search code, name, department" value="${escapeHtml(cf.search)}" oninput="updateCourseFilter('search',this.value)" class="${field}"/><select aria-label="Filter course status" onchange="updateCourseFilter('status',this.value)" class="${field}">${option('all','All statuses',cf.status==='all')}${option('active','Active',cf.status==='active')}${option('inactive','Inactive',cf.status==='inactive')}</select><select aria-label="Filter course department" onchange="updateCourseFilter('department',this.value)" class="${field}">${option('all','All departments',cf.department==='all')}${departments.map(item=>option(item,item,cf.department===item)).join('')}</select></div>
      <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800"><table class="w-full min-w-[900px] text-left text-xs"><thead class="bg-slate-50 dark:bg-slate-900 text-slate-500 uppercase text-[10px]"><tr><th class="p-3">Code</th><th class="p-3">Program</th><th class="p-3 text-center">Subjects</th><th class="p-3 text-center">Sections</th><th class="p-3 text-center">Students</th><th class="p-3">Status</th><th class="p-3 text-right">Actions</th></tr></thead><tbody class="divide-y divide-slate-100 dark:divide-slate-800">${courseRows || '<tr><td colspan="7" class="p-8 text-center text-slate-500">No courses match these filters.</td></tr>'}</tbody></table></div>
    </section>
    <section class="glass-panel p-5 sm:p-6 rounded-2xl space-y-4"><div class="flex flex-col sm:flex-row justify-between gap-3"><div><h2 class="text-base font-black">Sections</h2><p class="text-xs text-slate-500 mt-1">A section connects one program, year, academic year, and semester to its roster.</p></div><button onclick="openSectionEditor()" class="px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold" ${activeCourses.length ? '' : 'disabled title="Create an active course first"'}>+ Add Section</button></div>
      <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-6 gap-3"><input aria-label="Search sections" placeholder="Search sections" value="${escapeHtml(sf.search)}" oninput="updateSectionFilter('search',this.value)" class="${field}"/><select aria-label="Filter section course" onchange="updateSectionFilter('course',this.value)" class="${field}">${option('all','All courses',sf.course==='all')}${appState.courses.map(course=>option(course.code,`${course.code} — ${course.name}`,sf.course===course.code)).join('')}</select><select aria-label="Filter section year" onchange="updateSectionFilter('year',this.value)" class="${field}">${option('all','All years',sf.year==='all')}${years.map(year=>option(year,year,sf.year===year)).join('')}</select><select aria-label="Filter section academic year" onchange="updateSectionFilter('academicYear',this.value)" class="${field}">${option('all','All academic years',sf.academicYear==='all')}${academicYears.map(value=>option(value,value,sf.academicYear===value)).join('')}</select><select aria-label="Filter section semester" onchange="updateSectionFilter('semester',this.value)" class="${field}">${option('all','All semesters',sf.semester==='all')}${CURRICULUM_SEMESTERS.map(value=>option(value,value,sf.semester===value)).join('')}</select><select aria-label="Filter section status" onchange="updateSectionFilter('status',this.value)" class="${field}">${option('all','All statuses',sf.status==='all')}${option('active','Active',sf.status==='active')}${option('inactive','Inactive',sf.status==='inactive')}</select></div>
      <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800"><table class="w-full min-w-[1150px] text-left text-xs"><thead class="bg-slate-50 dark:bg-slate-900 text-slate-500 uppercase text-[10px]"><tr><th class="p-3">Section</th><th class="p-3">Course</th><th class="p-3">Year</th><th class="p-3">Academic year</th><th class="p-3">Semester</th><th class="p-3">Adviser</th><th class="p-3 text-center">Roster / capacity</th><th class="p-3">Status</th><th class="p-3 text-right">Actions</th></tr></thead><tbody class="divide-y divide-slate-100 dark:divide-slate-800">${sectionRows || '<tr><td colspan="9" class="p-8 text-center text-slate-500">No sections match these filters.</td></tr>'}</tbody></table></div>
    </section>
  </div>`;
}

function updateCourseFilter(key, value) { uiState.courseFilters[key] = value; renderApp(); }
function updateSectionFilter(key, value) { uiState.sectionFilters[key] = value; renderApp(); }

function makeSectionId(course, name) {
  let suffix = String(name).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '');
  const prefix = `${String(course).toUpperCase()}-`;
  if (suffix.startsWith(prefix)) suffix = suffix.slice(prefix.length);
  if (!suffix) suffix = 'SECTION';
  return `${course}-${suffix}`;
}

function openCourseEditor(encodedCode = '') {
  if (authUser?.role !== 'administrator') return showToast('Only administrators can manage courses.', 'error');
  const course = encodedCode ? appState.courses.find(item => item.code === decodeURIComponent(encodedCode)) : null;
  if (encodedCode && !course) return showToast('Course not found.', 'error');
  const root = document.getElementById('modalRoot');
  const input = 'w-full px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs';
  root.innerHTML = `<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70"><section class="glass-panel w-full max-w-xl rounded-2xl p-5 sm:p-6"><h2 class="text-lg font-black">${course ? 'Edit Course' : 'Add Course'}</h2><form onsubmit="saveCourse(event,'${encodeURIComponent(course?.code || '')}')" class="mt-5 grid sm:grid-cols-2 gap-4"><label class="space-y-1 text-xs font-bold">Course Code<input id="courseCode" required maxlength="20" value="${escapeHtml(course?.code || '')}" ${course ? 'readonly' : ''} class="${input} ${course ? 'opacity-70' : ''}"/></label><label class="space-y-1 text-xs font-bold">Course Name<input id="courseName" required maxlength="120" value="${escapeHtml(course?.name || '')}" class="${input}"/></label><label class="space-y-1 text-xs font-bold">Department (optional)<input id="courseDepartment" maxlength="100" value="${escapeHtml(course?.department || '')}" class="${input}"/></label><label class="space-y-1 text-xs font-bold">Program duration (years)<input id="courseDuration" type="number" min="1" max="10" step="1" value="${escapeHtml(course?.duration || '')}" class="${input}"/></label><label class="space-y-1 text-xs font-bold sm:col-span-2">Description<textarea id="courseDescription" maxlength="1000" rows="3" class="${input}">${escapeHtml(course?.description || '')}</textarea></label><label class="space-y-1 text-xs font-bold">Status<select id="courseStatus" class="${input}"><option value="active" ${course?.status !== 'inactive' ? 'selected' : ''}>Active</option><option value="inactive" ${course?.status === 'inactive' ? 'selected' : ''}>Inactive</option></select></label><div class="sm:col-span-2 flex justify-end gap-2"><button type="button" onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Cancel</button><button class="px-5 py-2 rounded-xl bg-brand-500 text-white text-xs font-bold">Save Course</button></div></form></section></div>`;
}

function closeCourseSectionModal() { const root = document.getElementById('modalRoot'); if (root) root.innerHTML = ''; }

async function saveCourse(event, encodedExistingCode = '') {
  event.preventDefault();
  if (authUser?.role !== 'administrator') return;
  const existingCode = encodedExistingCode ? decodeURIComponent(encodedExistingCode) : '';
  const code = document.getElementById('courseCode').value.trim().toUpperCase();
  const name = document.getElementById('courseName').value.trim();
  const department = document.getElementById('courseDepartment').value.trim();
  const durationText = document.getElementById('courseDuration').value.trim();
  const duration = durationText ? Number(durationText) : null;
  if (!/^[A-Z0-9][A-Z0-9-]{1,19}$/.test(code)) return showToast('Course code must be 2–20 letters, numbers, or hyphens.', 'error');
  if (!name) return showToast('Course name is required.', 'error');
  if (durationText && (!Number.isInteger(duration) || duration < 1 || duration > 10)) return showToast('Program duration must be a whole number from 1 to 10 years.', 'error');
  if (appState.courses.some(item => item.code.toLowerCase() === code.toLowerCase() && item.code !== existingCode)) return showToast('That course code already exists.', 'error');
  const prior = appState.courses.find(item => item.code === existingCode);
  const saved = { ...(prior || {}), code: existingCode || code, name, description: document.getElementById('courseDescription').value.trim(), department, duration, status: document.getElementById('courseStatus').value, ...(!prior ? { createdAt: new Date().toISOString() } : {}) };
  try {
    await syncTableToSupabase('courses', saved.code, saved);
    if (prior) Object.assign(prior, saved); else appState.courses.push(saved);
    saveState(false); closeCourseSectionModal(); renderApp(); showToast(prior ? 'Course updated.' : 'Course added.', 'success');
  } catch (error) { showToast(error.message || 'Course could not be saved. Your entries remain open.', 'error'); }
}

function openCourseView(encodedCode) {
  const course = appState.courses.find(item => item.code === decodeURIComponent(encodedCode));
  if (!course) return showToast('Course not found.', 'error');
  const subjects = appState.subjects.filter(subject => subject.course === course.code);
  const sections = appState.sections.filter(section => section.course === course.code);
  const students = appState.students.filter(student => student.course === course.code);
  const list = (title, entries) => `<div><h3 class="text-xs font-black uppercase text-slate-500">${title} (${entries.length})</h3><div class="mt-2 text-xs space-y-1 max-h-32 overflow-auto">${entries.map(item => `<div>${escapeHtml(item.title || item.name || item.id)}</div>`).join('') || '<div class="text-slate-400">None</div>'}</div></div>`;
  document.getElementById('modalRoot').innerHTML = `<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70"><section class="glass-panel w-full max-w-xl rounded-2xl p-5 sm:p-6 space-y-4"><div><h2 class="text-lg font-black">${escapeHtml(course.code)} — ${escapeHtml(course.name)}</h2><p class="text-xs text-slate-500">${escapeHtml(course.description || 'No description')} · ${escapeHtml(course.department || 'Department not set')} · ${course.status === 'inactive' ? 'Inactive' : 'Active'}</p></div><div class="grid sm:grid-cols-3 gap-4">${list('Curriculum subjects',subjects)}${list('Sections',sections)}${list('Students',students)}</div><div class="flex justify-end"><button onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Close</button></div></section></div>`;
}

async function toggleCourseStatus(encodedCode) {
  if (authUser?.role !== 'administrator') return;
  const course = appState.courses.find(item => item.code === decodeURIComponent(encodedCode));
  if (!course) return;
  const status = course.status === 'inactive' ? 'active' : 'inactive';
  if (status === 'inactive' && !confirm(`Deactivate ${course.code}? Existing sections, students, subjects, and grades will be preserved.`)) return;
  const updated = { ...course, status };
  try { await syncTableToSupabase('courses', course.code, updated); Object.assign(course, updated); saveState(false); renderApp(); showToast(`Course ${status}. Existing academic records remain intact.`, 'success'); }
  catch (error) { showToast(error.message || 'Course status could not be saved.', 'error'); }
}

function openSectionEditor(encodedId = '') {
  if (authUser?.role !== 'administrator') return showToast('Only administrators can manage sections.', 'error');
  const section = encodedId ? appState.sections.find(item => item.id === decodeURIComponent(encodedId)) : null;
  if (encodedId && !section) return showToast('Section not found.', 'error');
  const activeCourses = appState.courses.filter(course => course.status !== 'inactive' || course.code === section?.course);
  const input = 'w-full px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs';
  const years = [...new Set([...CURRICULUM_YEAR_LEVELS, ...(appState.sections || []).map(item => item.year).filter(Boolean)])];
  document.getElementById('modalRoot').innerHTML = `<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 overflow-y-auto"><section class="glass-panel w-full max-w-2xl rounded-2xl p-5 sm:p-6 my-5"><h2 class="text-lg font-black">${section ? 'Edit Section' : 'Add Section'}</h2><form onsubmit="saveSection(event,'${encodeURIComponent(section?.id || '')}')" class="mt-5 grid sm:grid-cols-2 gap-4"><label class="space-y-1 text-xs font-bold">Section Name<input id="sectionName" required maxlength="80" value="${escapeHtml(section?.name || section?.id || '')}" class="${input}" placeholder="BSIT 1A"/></label><label class="space-y-1 text-xs font-bold">Course<select id="sectionCourse" required class="${input}">${activeCourses.map(course=>`<option value="${escapeHtml(course.code)}" ${course.code === (section?.course || activeCourses[0]?.code) ? 'selected' : ''}>${escapeHtml(course.code)} — ${escapeHtml(course.name)}</option>`).join('')}</select></label><label class="space-y-1 text-xs font-bold">Year level<select id="sectionYear" required class="${input}">${years.map(year=>`<option value="${escapeHtml(year)}" ${year === section?.year ? 'selected' : ''}>${escapeHtml(year)}</option>`).join('')}</select></label><label class="space-y-1 text-xs font-bold">Academic year<input id="sectionAcademicYear" required maxlength="20" value="${escapeHtml(section?.academicYear || '')}" placeholder="2026-2027" class="${input}"/></label><label class="space-y-1 text-xs font-bold">Semester<select id="sectionSemester" required class="${input}">${CURRICULUM_SEMESTERS.map(value=>`<option value="${value}" ${value === section?.semester ? 'selected' : ''}>${value}</option>`).join('')}</select></label><label class="space-y-1 text-xs font-bold">Section adviser<select id="sectionAdviser" class="${input}"><option value="">Not assigned</option>${appState.teachers.map(teacher=>{const id=teacher.username||teacher.id;return `<option value="${escapeHtml(id)}" ${id === section?.adviserId ? 'selected' : ''}>${escapeHtml(teacher.name || id)} (${escapeHtml(id)})</option>`}).join('')}</select></label><label class="space-y-1 text-xs font-bold">Maximum capacity<input id="sectionCapacity" type="number" min="1" max="1000" step="1" value="${escapeHtml(section?.capacity ?? '')}" placeholder="Optional" class="${input}"/><span class="block text-[10px] text-slate-500">Leave blank for no capacity limit.</span></label><label class="space-y-1 text-xs font-bold">Status<select id="sectionStatus" class="${input}"><option value="active" ${section?.status !== 'inactive' ? 'selected' : ''}>Active</option><option value="inactive" ${section?.status === 'inactive' ? 'selected' : ''}>Inactive</option></select></label><div class="sm:col-span-2 flex justify-end gap-2"><button type="button" onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Cancel</button><button class="px-5 py-2 rounded-xl bg-brand-500 text-white text-xs font-bold" ${activeCourses.length ? '' : 'disabled'}>Save Section</button></div></form></section></div>`;
}

async function saveSection(event, encodedExistingId = '') {
  event.preventDefault();
  if (authUser?.role !== 'administrator') return;
  const existingId = encodedExistingId ? decodeURIComponent(encodedExistingId) : '';
  const prior = appState.sections.find(item => item.id === existingId);
  const name = document.getElementById('sectionName').value.trim();
  const course = document.getElementById('sectionCourse').value;
  const year = document.getElementById('sectionYear').value;
  const academicYear = document.getElementById('sectionAcademicYear').value.trim().replace(/\s*[-–]\s*/, '-');
  const semester = document.getElementById('sectionSemester').value;
  const capacityText = document.getElementById('sectionCapacity').value.trim();
  const capacity = capacityText ? Number(capacityText) : null;
  const adviserId = document.getElementById('sectionAdviser').value || null;
  const status = document.getElementById('sectionStatus').value;
  const courseRecord = appState.courses.find(item => item.code === course);
  if (!name) return showToast('Section name is required.', 'error');
  if (!courseRecord || (courseRecord.status === 'inactive' && courseRecord.code !== prior?.course)) return showToast('Choose an active course.', 'error');
  if (!year) return showToast('Year level is required.', 'error');
  if (!/^\d{4}\s*[-–]\s*\d{4}$/.test(academicYear) || Number(academicYear.slice(0, 4)) + 1 !== Number(academicYear.slice(-4))) return showToast('Enter an academic year such as 2026-2027.', 'error');
  if (!CURRICULUM_SEMESTERS.includes(semester)) return showToast('Choose a valid semester.', 'error');
  if (capacityText && (!Number.isInteger(capacity) || capacity < 1 || capacity > 1000)) return showToast('Capacity must be a whole number from 1 to 1000.', 'error');
  if (adviserId && !appState.teachers.some(teacher => (teacher.username || teacher.id) === adviserId)) return showToast('Choose an existing teacher as adviser.', 'error');
  if (status === 'active' && courseRecord?.status === 'inactive') return showToast('Activate the associated course before activating this section.', 'error');
  const sectionId = prior?.id || makeSectionId(course, name);
  const currentCount = appState.students.filter(student => student.section === sectionId).length;
  if (prior && currentCount && (prior.course !== course || prior.year !== year || (prior.academicYear && prior.academicYear !== academicYear) || (prior.semester && prior.semester !== semester))) {
    return showToast('This section has students. Its course and academic period are locked to preserve enrollment history.', 'error');
  }
  const duplicate = appState.sections.some(item => item.id !== prior?.id && item.course === course && item.year === year && item.academicYear === academicYear && item.semester === semester && String(item.name || item.id).toLowerCase() === name.toLowerCase());
  if (duplicate || appState.sections.some(item => item.id !== prior?.id && item.id === sectionId)) return showToast('A section with this name already exists for the same course, year, academic year, and semester.', 'error');
  if (capacity && capacity < currentCount) return showToast(`Capacity cannot be lower than the ${currentCount} students already assigned.`, 'error');
  const adviserHistory = Array.isArray(prior?.adviserHistory) ? [...prior.adviserHistory] : [];
  if (prior && (prior.adviserId || null) !== adviserId) adviserHistory.push({ adviserId: prior.adviserId || null, replacedBy: adviserId, changedAt: new Date().toISOString() });
  const configurationHistory = Array.isArray(prior?.configurationHistory) ? [...prior.configurationHistory] : [];
  if (prior && (prior.course !== course || prior.year !== year || prior.academicYear !== academicYear || prior.semester !== semester)) configurationHistory.push({ course: prior.course, year: prior.year, academicYear: prior.academicYear || '', semester: prior.semester || '', changedAt: new Date().toISOString() });
  const saved = { ...(prior || {}), id: sectionId, name, course, year, academicYear, semester, adviserId, adviserHistory, configurationHistory, capacity, status, ...(!prior ? { createdAt: new Date().toISOString() } : {}) };
  try { await syncTableToSupabase('sections', sectionId, saved); if (prior) Object.assign(prior, saved); else appState.sections.push(saved); saveState(false); closeCourseSectionModal(); renderApp(); showToast(prior ? 'Section updated.' : 'Section created.', 'success'); }
  catch (error) { showToast(error.message || 'Section could not be saved. Your entries remain open.', 'error'); }
}

function openSectionView(encodedId) {
  const section = appState.sections.find(item => item.id === decodeURIComponent(encodedId));
  if (!section) return showToast('Section not found.', 'error');
  const adviser = appState.teachers.find(item => (item.username || item.id) === section.adviserId);
  const students = appState.students.filter(item => item.section === section.id);
  document.getElementById('modalRoot').innerHTML = `<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70"><section class="glass-panel w-full max-w-2xl rounded-2xl p-5 sm:p-6"><h2 class="text-lg font-black">${escapeHtml(section.name || section.id)} — Student Roster</h2><p class="text-xs text-slate-500 mt-1">${escapeHtml(section.course)} · ${escapeHtml(section.year)} · ${escapeHtml(section.academicYear || 'Academic year not set')} · ${escapeHtml(section.semester || 'Semester not set')} · Adviser: ${escapeHtml(adviser?.name || 'Not assigned')}</p><div class="max-h-[55vh] overflow-auto mt-4 divide-y">${students.map(student=>`<div class="py-2 text-xs"><b>${escapeHtml(student.id)}</b> — ${escapeHtml(student.name)}</div>`).join('') || '<p class="py-8 text-center text-xs text-slate-500">No students in this section.</p>'}</div><div class="flex justify-end mt-4"><button onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Close</button></div></section></div>`;
}

async function toggleSectionStatus(encodedId) {
  if (authUser?.role !== 'administrator') return;
  const section = appState.sections.find(item => item.id === decodeURIComponent(encodedId));
  if (!section) return;
  const status = section.status === 'inactive' ? 'active' : 'inactive';
  if (status === 'inactive' && !confirm(`Deactivate ${section.name || section.id}? Existing students and grade history will be preserved.`)) return;
  const course = appState.courses.find(item => item.code === section.course);
  if (status === 'active' && course?.status === 'inactive') return showToast('Activate the associated course before reactivating this section.', 'error');
  const updated = { ...section, status };
  try { await syncTableToSupabase('sections', section.id, updated); Object.assign(section, updated); saveState(false); renderApp(); showToast(`Section ${status}. Existing student and grade records were preserved.`, 'success'); }
  catch (error) { showToast(error.message || 'Section status could not be saved.', 'error'); }
}

function handleAddCourse(event) { openCourseEditor(); if (event?.preventDefault) event.preventDefault(); }
function handleAddSection(event) { openSectionEditor(); if (event?.preventDefault) event.preventDefault(); }
function handleRemoveSection(id) { toggleSectionStatus(encodeURIComponent(id)); }

/* ==========================================================================
   11. CURRICULUM SUBJECTS PAGE
   ========================================================================== */
function renderSubjectsPage() {
  if (!appState.courses.length) {
    return `<div class="glass-panel p-8 rounded-2xl text-center text-sm text-slate-500">Add an academic program in Courses &amp; Sections before creating its curriculum.</div>`;
  }
  const filters = uiState.curriculumFilters;
  const allSubjects = appState.subjects || [];
  const activeCount = allSubjects.filter(subject => subject.status !== 'inactive').length;
  const inactiveCount = allSubjects.length - activeCount;
  const programsWithSubjects = new Set(allSubjects.map(subject => subject.course)).size;
  const years = getYearLevelOptions();
  const matching = allSubjects.filter(subject => {
    if (filters.course !== 'all' && subject.course !== filters.course) return false;
    if (filters.yearLevel !== 'all' && (filters.yearLevel === 'unassigned' ? !!subject.yearLevel : subject.yearLevel !== filters.yearLevel)) return false;
    if (filters.semester !== 'all' && (filters.semester === 'unassigned' ? !!subject.semester : subject.semester !== filters.semester)) return false;
    const status = subject.status === 'inactive' ? 'inactive' : 'active';
    if (filters.status !== 'all' && status !== filters.status) return false;
    const needle = String(filters.search || '').trim().toLowerCase();
    return !needle || `${subject.code} ${subject.title}`.toLowerCase().includes(needle);
  });
  const field = 'px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100';
  const option = (value, label, selected) => `<option value="${escapeHtml(value)}" ${selected ? 'selected' : ''}>${escapeHtml(label)}</option>`;

  return `
    <div class="space-y-6">
      <div class="grid grid-cols-2 xl:grid-cols-4 gap-3">
        ${[
          ['Programs with curricula', programsWithSubjects],
          ['Curriculum subjects', allSubjects.length],
          ['Active subjects', activeCount],
          ['Inactive subjects', inactiveCount]
        ].map(([label, value]) => `<div class="glass-panel p-5 rounded-2xl"><p class="text-[10px] uppercase font-extrabold tracking-wider text-slate-500">${label}</p><p class="text-2xl font-black text-brand-600 dark:text-amber-400 mt-2">${value}</p></div>`).join('')}
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-5">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h1 class="text-xl font-black text-slate-800 dark:text-slate-100">Curriculum Subjects</h1>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Organize each program’s subjects by year and semester. Existing grades remain linked to their subject IDs.</p>
          </div>
          <button type="button" onclick="openSubjectEditor()" class="px-4 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold text-xs shadow-md">+ Add Curriculum Subject</button>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3" aria-label="Choose an academic program">
          ${appState.courses.map(course => {
            const selected = filters.course === course.code;
            const courseSubjects = allSubjects.filter(subject => subject.course === course.code);
            const encodedCourse = encodeURIComponent(course.code);
            return `<button type="button" aria-pressed="${selected}" onclick="updateCurriculumFilter('course','${encodedCourse}')" class="text-left rounded-2xl border p-4 transition ${selected ? 'border-amber-400 bg-amber-500/10 ring-2 ring-amber-400/30' : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/60 hover:border-brand-400 dark:hover:border-amber-400'}">
              <span class="flex items-start justify-between gap-3"><span><span class="block text-sm font-black text-slate-900 dark:text-white">${escapeHtml(course.code)}</span><span class="block text-xs text-slate-500 dark:text-slate-400 mt-1">${escapeHtml(course.name)}</span></span><span class="shrink-0 rounded-full px-2.5 py-1 text-[10px] font-extrabold ${selected ? 'bg-amber-500 text-slate-950' : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300'}">${courseSubjects.length} subject${courseSubjects.length === 1 ? '' : 's'}</span></span>
              <span class="block mt-3 text-[11px] font-bold ${selected ? 'text-amber-700 dark:text-amber-300' : 'text-brand-600 dark:text-slate-400'}">${selected ? 'Currently viewing subjects' : 'Click to view subjects'} →</span>
            </button>`;
          }).join('')}
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3">
          <select aria-label="Filter by program" onchange="updateCurriculumFilter('course', this.value)" class="${field}">
            ${option('all', 'All Programs', filters.course === 'all')}
            ${appState.courses.map(course => option(course.code, `${course.code} — ${course.name}`, filters.course === course.code)).join('')}
          </select>
          <select aria-label="Filter by year" onchange="updateCurriculumFilter('yearLevel', this.value)" class="${field}">
            ${option('all', 'All Year Levels', filters.yearLevel === 'all')}
            ${years.map(year => option(year, year, filters.yearLevel === year)).join('')}
            ${option('unassigned', 'Needs curriculum details', filters.yearLevel === 'unassigned')}
          </select>
          <select aria-label="Filter by semester" onchange="updateCurriculumFilter('semester', this.value)" class="${field}">
            ${option('all', 'All Semesters', filters.semester === 'all')}
            ${CURRICULUM_SEMESTERS.map(semester => option(semester, semester, filters.semester === semester)).join('')}
            ${option('unassigned', 'Needs curriculum details', filters.semester === 'unassigned')}
          </select>
          <select aria-label="Filter by status" onchange="updateCurriculumFilter('status', this.value)" class="${field}">
            ${option('all', 'All Statuses', filters.status === 'all')}
            ${option('active', 'Active', filters.status === 'active')}
            ${option('inactive', 'Inactive', filters.status === 'inactive')}
          </select>
          <input type="search" aria-label="Search subjects" placeholder="Search code or title…" value="${escapeHtml(filters.search)}" oninput="updateCurriculumFilter('search', this.value)" class="${field}" />
        </div>

        <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
          <table class="w-full min-w-[1050px] text-left text-xs">
            <thead><tr class="bg-slate-50 dark:bg-slate-900/70 text-slate-500 uppercase font-extrabold text-[10px]">
              <th class="p-3">Subject Code</th><th class="p-3">Subject Title</th><th class="p-3">Program</th><th class="p-3">Year</th><th class="p-3">Semester</th><th class="p-3 text-center">Units</th><th class="p-3">Status</th><th class="p-3 text-right">Actions</th>
            </tr></thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
              ${matching.length ? matching.map(subject => {
                const encodedId = encodeURIComponent(subject.id);
                const inactive = subject.status === 'inactive';
                const prereqCount = (subject.prerequisites || []).length;
                return `<tr class="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                  <td class="p-3 font-mono font-bold text-brand-600 dark:text-amber-400">${escapeHtml(subject.code)}</td>
                  <td class="p-3 font-semibold text-slate-800 dark:text-slate-200">${escapeHtml(subject.title)}${prereqCount ? `<div class="text-[10px] text-slate-400 mt-1">${prereqCount} prerequisite${prereqCount > 1 ? 's' : ''}</div>` : ''}</td>
                  <td class="p-3">${escapeHtml(subject.course)}</td><td class="p-3">${escapeHtml(subject.yearLevel || 'Unassigned')}</td><td class="p-3">${escapeHtml(subject.semester || 'Unassigned')}</td>
                  <td class="p-3 text-center font-mono">${escapeHtml(subject.units)}</td>
                  <td class="p-3"><span class="px-2 py-1 rounded-full text-[10px] font-bold ${inactive ? 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-300' : 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'}">${inactive ? 'Inactive' : 'Active'}</span></td>
                  <td class="p-3 text-right whitespace-nowrap"><button type="button" onclick="openSubjectView('${encodedId}')" class="text-slate-500 hover:text-brand-600 font-bold mr-3">View</button><button type="button" onclick="openSubjectEditor('${encodedId}')" class="text-brand-600 dark:text-amber-400 font-bold mr-3">Edit</button><button type="button" onclick="handleRemoveSubject('${encodedId}')" class="${inactive ? 'text-emerald-600' : 'text-rose-600'} font-bold">${inactive ? 'Activate' : 'Deactivate'}</button></td>
                </tr>`;
              }).join('') : `<tr><td colspan="8" class="p-10 text-center text-slate-500">No subjects match these filters. Add a curriculum subject or adjust the filters.</td></tr>`}
            </tbody>
          </table>
        </div>
        <p class="text-[11px] text-slate-500">${matching.length} of ${allSubjects.length} subject${allSubjects.length === 1 ? '' : 's'} shown. Existing subject records without year/semester are retained and marked “Unassigned” until an administrator completes their curriculum details.</p>
      </div>
    </div>`;
}

function updateCurriculumFilter(key, value) {
  if (key === 'course') {
    try { value = decodeURIComponent(value); } catch {}
  }
  uiState.curriculumFilters[key] = value;
  renderApp();
}

let subjectEditorId = null;
let subjectEditorReadOnly = false;

function openSubjectView(encodedId) {
  openSubjectEditor(encodedId, true);
}

function openSubjectEditor(encodedId = '', readOnly = false) {
  if (authUser?.role !== 'administrator') return showToast('Only administrators can manage curricula.', 'error');
  const id = encodedId ? decodeURIComponent(encodedId) : '';
  const subject = id ? appState.subjects.find(item => item.id === id) : null;
  if (id && !subject) return showToast('Curriculum subject not found.', 'error');
  subjectEditorId = id || null;
  subjectEditorReadOnly = readOnly;
  const root = document.getElementById('modalRoot');
  const value = key => escapeHtml(subject?.[key] ?? '');
  const disabled = readOnly ? 'disabled' : '';
  const selectedCourse = subject?.course || uiState.curriculumFilters.course !== 'all' && uiState.curriculumFilters.course || appState.courses[0]?.code || '';
  const prereqs = subject?.prerequisites || [];
  const inputClass = 'w-full px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100';
  root.innerHTML = `
    <div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-sm overflow-y-auto">
      <section class="glass-panel w-full max-w-3xl rounded-3xl shadow-2xl overflow-hidden">
        <header class="flex items-center justify-between p-5 sm:p-6 border-b border-slate-200 dark:border-slate-800"><div><h2 class="text-lg font-black text-slate-900 dark:text-white">${readOnly ? 'Curriculum Subject Details' : subject ? 'Edit Curriculum Subject' : 'Add Curriculum Subject'}</h2><p class="text-xs text-slate-500 mt-1">Subject identifiers remain stable so historical grades stay attached.</p></div><button type="button" onclick="closeSubjectEditor()" class="p-2 rounded-xl hover:bg-slate-200 dark:hover:bg-slate-800">✕</button></header>
        <form onsubmit="saveCurriculumSubject(event)" class="p-5 sm:p-6 space-y-4">
          <input type="hidden" id="currSubjectId" value="${value('id')}" />
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label class="space-y-1 text-xs font-bold">Subject code<input id="currSubjectCode" required maxlength="24" value="${value('code')}" ${disabled} class="${inputClass} font-mono uppercase" placeholder="e.g. IT101" /></label>
            <label class="space-y-1 text-xs font-bold">Subject title<input id="currSubjectTitle" required maxlength="160" value="${value('title')}" ${disabled} class="${inputClass}" placeholder="Subject title" /></label>
            <label class="space-y-1 text-xs font-bold">Academic program<select id="currSubjectCourse" required ${disabled} onchange="refreshPrerequisiteOptions()" class="${inputClass}">${appState.courses.map(course => `<option value="${escapeHtml(course.code)}" ${selectedCourse === course.code ? 'selected' : ''}>${escapeHtml(course.code)} — ${escapeHtml(course.name)}</option>`).join('')}</select></label>
            <label class="space-y-1 text-xs font-bold">Year level<select id="currSubjectYear" required ${disabled} class="${inputClass}"><option value="">Select year</option>${getYearLevelOptions().map(year => `<option value="${escapeHtml(year)}" ${subject?.yearLevel === year ? 'selected' : ''}>${escapeHtml(year)}</option>`).join('')}</select></label>
            <label class="space-y-1 text-xs font-bold">Semester<select id="currSubjectSemester" required ${disabled} class="${inputClass}"><option value="">Select semester</option>${CURRICULUM_SEMESTERS.map(semester => `<option value="${semester}" ${subject?.semester === semester ? 'selected' : ''}>${semester}</option>`).join('')}</select></label>
            <label class="space-y-1 text-xs font-bold">Units<input id="currSubjectUnits" type="number" required min="0.01" max="30" step="0.01" value="${value('units') || '3'}" ${disabled} class="${inputClass}" /></label>
            <label class="space-y-1 text-xs font-bold">Status<select id="currSubjectStatus" ${disabled} class="${inputClass}"><option value="active" ${(subject?.status || 'active') !== 'inactive' ? 'selected' : ''}>Active</option><option value="inactive" ${subject?.status === 'inactive' ? 'selected' : ''}>Inactive</option></select></label>
            <label class="space-y-1 text-xs font-bold sm:col-span-2">Prerequisites <select id="currSubjectPrerequisites" multiple ${disabled} class="${inputClass} min-h-28">${appState.subjects.filter(item => item.course === selectedCourse && item.id !== id).map(item => `<option value="${escapeHtml(item.id)}" ${prereqs.includes(item.id) ? 'selected' : ''}>${escapeHtml(item.code)} — ${escapeHtml(item.title)}</option>`).join('')}</select><span class="block font-normal text-slate-500">Optional. Use Ctrl (Windows) or Command (Mac) to select multiple.</span></label>
            <label class="space-y-1 text-xs font-bold sm:col-span-2">Description (optional)<textarea id="currSubjectDescription" maxlength="1500" rows="3" ${disabled} class="${inputClass}" placeholder="Brief subject description">${value('description')}</textarea></label>
          </div>
          <div class="flex justify-end gap-2 pt-2"><button type="button" onclick="closeSubjectEditor()" class="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold">${readOnly ? 'Close' : 'Cancel'}</button>${readOnly ? '' : `<button type="submit" class="px-5 py-2 rounded-xl bg-brand-500 hover:bg-brand-600 text-white text-xs font-bold">${subject ? 'Save Changes' : 'Create Subject'}</button>`}</div>
        </form>
      </section>
    </div>`;
}

function refreshPrerequisiteOptions() {
  const select = document.getElementById('currSubjectPrerequisites');
  const courseInput = document.getElementById('currSubjectCourse');
  const id = document.getElementById('currSubjectId')?.value || '';
  if (!select || !courseInput) return;
  const selected = [...select.selectedOptions].map(option => option.value);
  select.innerHTML = appState.subjects
    .filter(item => item.course === courseInput.value && item.id !== id)
    .map(item => `<option value="${escapeHtml(item.id)}" ${selected.includes(item.id) ? 'selected' : ''}>${escapeHtml(item.code)} — ${escapeHtml(item.title)}</option>`)
    .join('');
}

function closeSubjectEditor() {
  subjectEditorId = null;
  subjectEditorReadOnly = false;
  const root = document.getElementById('modalRoot');
  if (root) root.innerHTML = '';
}

async function saveCurriculumSubject(event) {
  event.preventDefault();
  if (authUser?.role !== 'administrator' || subjectEditorReadOnly) return;
  const existing = subjectEditorId && appState.subjects.find(item => item.id === subjectEditorId);
  const code = document.getElementById('currSubjectCode').value.trim().toUpperCase();
  const title = document.getElementById('currSubjectTitle').value.trim();
  const course = document.getElementById('currSubjectCourse').value;
  const yearLevel = document.getElementById('currSubjectYear').value;
  const semester = document.getElementById('currSubjectSemester').value;
  const units = Number(document.getElementById('currSubjectUnits').value);
  const status = document.getElementById('currSubjectStatus').value === 'inactive' ? 'inactive' : 'active';
  const description = document.getElementById('currSubjectDescription').value.trim();
  const prerequisites = [...document.getElementById('currSubjectPrerequisites').selectedOptions].map(option => option.value);
  if (!appState.courses.some(item => item.code === course)) return showToast('Choose a program that exists in Courses & Sections.', 'error');
  if (!/^[A-Z0-9][A-Z0-9-]{1,23}$/.test(code)) return showToast('Subject code must use 2–24 letters, numbers, or hyphens.', 'error');
  if (!title) return showToast('Subject title is required.', 'error');
  if (!getYearLevelOptions().includes(yearLevel)) return showToast('Choose a valid year level.', 'error');
  if (!CURRICULUM_SEMESTERS.includes(semester)) return showToast('Choose a valid semester.', 'error');
  if (!Number.isFinite(units) || units <= 0 || units > 30) return showToast('Units must be a number greater than zero and no more than 30.', 'error');
  if (appState.subjects.some(item => item.id !== existing?.id && item.course === course && item.code.toLowerCase() === code.toLowerCase())) {
    return showToast('That subject code already exists in this program.', 'error');
  }
  if (prerequisites.some(prerequisiteId => prerequisiteId === existing?.id)) return showToast('A subject cannot be its own prerequisite.', 'error');
  if (prerequisites.some(prerequisiteId => !appState.subjects.some(item => item.id === prerequisiteId && item.course === course))) {
    return showToast('Prerequisites must be existing subjects in the same program.', 'error');
  }
  if (hasPrerequisiteCycle(existing?.id || `${course}-${code}`, prerequisites)) return showToast('These prerequisites would create a circular prerequisite chain.', 'error');

  const subject = {
    ...(existing || {}),
    id: existing?.id || `${course}-${code}`,
    course, code, title, units, yearLevel, semester, prerequisites, description, status,
    type: existing?.type || 'major'
  };
  try {
    await syncTableToSupabase('subjects', subject.id, subject);
    const index = appState.subjects.findIndex(item => item.id === subject.id);
    if (index < 0) appState.subjects.push(subject);
    else appState.subjects[index] = subject;
    saveState(false);
    closeSubjectEditor();
    renderApp();
    showToast(existing ? `${code} updated.` : `${code} added to ${course}.`, 'success');
  } catch (error) {
    showToast(error.message || 'The subject could not be saved. Your form entries are still open.', 'error');
  }
}

async function handleRemoveSubject(encodedId) {
  if (authUser?.role !== 'administrator') return showToast('Only administrators can manage curricula.', 'error');
  const id = decodeURIComponent(encodedId);
  const subject = appState.subjects.find(item => item.id === id);
  if (!subject) return;
  const nextStatus = subject.status === 'inactive' ? 'active' : 'inactive';
  const prompt = nextStatus === 'inactive'
    ? `Deactivate ${subject.code}? Existing student assignments and grades will be preserved.`
    : `Reactivate ${subject.code} for future curriculum assignments?`;
  if (!confirm(prompt)) return;
  const updated = { ...subject, status: nextStatus };
  try {
    await syncTableToSupabase('subjects', updated.id, updated);
    appState.subjects = appState.subjects.map(item => item.id === id ? updated : item);
    saveState(false);
    renderApp();
    showToast(nextStatus === 'inactive' ? `${subject.code} deactivated; history was preserved.` : `${subject.code} reactivated.`, 'success');
  } catch (error) {
    showToast(error.message || 'The subject status could not be saved.', 'error');
  }
}

/* ==========================================================================
   12. DISPATCH LOG PAGE
   ========================================================================== */
function renderLogPage() {
  return `
    <div class="glass-panel p-6 rounded-2xl space-y-4">
      <h1 class="text-xl font-black text-slate-800 dark:text-slate-100">Transcript Dispatch Log</h1>
      <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">History of password-protected transcripts dispatched to students and guardians.</p>

      ${appState.log.length === 0 ? `
        <div class="text-center py-16 text-slate-500 text-xs">No transcripts dispatched yet. Click "Transcript" on any student record to send.</div>
      ` : `
        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs">
            <thead>
              <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-bold text-[10px]">
                <th class="py-3 px-4">Timestamp</th>
                <th class="py-3 px-4">Student</th>
                <th class="py-3 px-4">Recipient</th>
                <th class="py-3 px-4">Password Protection</th>
                <th class="py-3 px-4">File Name</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
              ${appState.log.map(l => `
                <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                  <td class="py-3 px-4 text-slate-500">${l.when}</td>
                  <td class="py-3 px-4 font-bold text-slate-800 dark:text-slate-200">${l.name} <span class="text-[10px] text-slate-400 font-mono">(${l.sid})</span></td>
                  <td class="py-3 px-4">${l.to}</td>
                  <td class="py-3 px-4"><span class="px-2 py-0.5 rounded bg-brand-500/10 text-brand-600 font-mono font-semibold">${l.pwLabel}</span></td>
                  <td class="py-3 px-4 font-mono text-slate-500">${l.file}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `}
    </div>
  `;
}

/* ==========================================================================
   13. SETTINGS PAGE
   ========================================================================== */
function renderTeachersPage() {
  if (authUser?.role !== 'administrator') return '<div class="glass-panel p-6 rounded-2xl">Only administrators can manage faculty.</div>';
  const filters = uiState.facultyFilters;
  const faculty = appState.teachers || [];
  const active = faculty.filter(item => item.status !== 'inactive');
  const assigned = teacher => (teacher.assignments || []).some(item => String(item.status || 'active').toLowerCase() === 'active');
  const departments = [...new Set(faculty.map(item => item.department).filter(Boolean))];
  const shown = faculty.filter(item => {
    const status = item.status === 'inactive' ? 'inactive' : 'active';
    const haystack = `${item.employeeId || ''} ${item.name || ''} ${item.email || ''} ${item.username || ''}`.toLowerCase();
    return (filters.status === 'all' || filters.status === status) &&
      (filters.department === 'all' || item.department === filters.department) &&
      haystack.includes(String(filters.search || '').toLowerCase());
  });
  const field = 'px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100';
  return `<div class="space-y-6">
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3"><div><h1 class="text-xl font-black">Faculty Management</h1><p class="text-xs text-slate-500 mt-1">Register professor accounts and assign teaching responsibilities independently from section adviser roles.</p></div><button onclick="openTeacherEditor()" class="px-4 py-2.5 rounded-xl bg-brand-500 text-white text-xs font-bold">+ Add Professor</button></div>
    <div class="grid grid-cols-2 xl:grid-cols-4 gap-3">${[['Total professors',faculty.length],['Active',active.length],['Inactive',faculty.length-active.length],['With teaching assignments',faculty.filter(assigned).length]].map(([label,value])=>`<div class="glass-panel p-4 rounded-2xl"><p class="text-[10px] uppercase font-extrabold text-slate-500">${label}</p><p class="mt-2 text-2xl font-black text-brand-600 dark:text-amber-400">${value}</p></div>`).join('')}</div>
    <section class="glass-panel p-5 sm:p-6 rounded-2xl space-y-4"><div class="grid grid-cols-1 sm:grid-cols-3 gap-3"><input aria-label="Search faculty" class="${field}" placeholder="Search employee ID, name, email, username" value="${escapeHtml(filters.search)}" oninput="updateFacultyFilter('search',this.value)"/><select aria-label="Filter faculty department" class="${field}" onchange="updateFacultyFilter('department',this.value)"><option value="all">All departments</option>${departments.map(department=>`<option value="${escapeHtml(department)}" ${department===filters.department?'selected':''}>${escapeHtml(department)}</option>`).join('')}</select><select aria-label="Filter faculty status" class="${field}" onchange="updateFacultyFilter('status',this.value)"><option value="all">All statuses</option><option value="active" ${filters.status==='active'?'selected':''}>Active</option><option value="inactive" ${filters.status==='inactive'?'selected':''}>Inactive</option></select></div>
      <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800"><table class="w-full min-w-[1000px] text-left text-xs"><thead class="bg-slate-50 dark:bg-slate-900 uppercase text-[10px] text-slate-500"><tr><th class="p-3">Employee ID</th><th class="p-3">Professor</th><th class="p-3">Email</th><th class="p-3">Department</th><th class="p-3 text-center">Assignments</th><th class="p-3">Status</th><th class="p-3 text-right">Actions</th></tr></thead><tbody class="divide-y divide-slate-100 dark:divide-slate-800">${shown.map(item=>{const key=encodeURIComponent(item.username||item.id);const count=(item.assignments||[]).filter(a=>String(a.status||'active').toLowerCase()==='active').length;const inactive=item.status==='inactive';return `<tr><td class="p-3 font-mono font-bold">${escapeHtml(item.employeeId||'—')}</td><td class="p-3"><div class="font-bold">${escapeHtml(item.name||'')}</div><div class="text-[10px] text-slate-500">${escapeHtml(item.username||item.id)}${item.academicRank?` · ${escapeHtml(item.academicRank)}`:''}</div></td><td class="p-3">${escapeHtml(item.email||'')}${item.pendingEmail?`<div class="text-[10px] text-amber-600">Email change awaiting confirmation: ${escapeHtml(item.pendingEmail)}</div>`:''}</td><td class="p-3">${escapeHtml(item.department||'—')}</td><td class="p-3 text-center">${count}</td><td class="p-3"><span class="px-2 py-1 rounded-full text-[10px] font-bold ${inactive?'bg-slate-200 text-slate-600':'bg-emerald-500/10 text-emerald-700'}">${inactive?'Inactive':'Active'}</span></td><td class="p-3 text-right whitespace-nowrap"><button onclick="openTeacherView('${key}')" class="font-bold text-slate-500 mr-2">View</button><button onclick="openTeacherEditor('${key}')" class="font-bold text-brand-600 mr-2">Edit</button><button onclick="openTeacherAssignments('${key}')" class="font-bold text-violet-600 mr-2">Assignments</button><button onclick="deleteTeacher('${key}')" class="font-bold text-rose-600">Delete</button></td></tr>`}).join('')||'<tr><td colspan="7" class="p-10 text-center text-slate-500">No faculty records match these filters.</td></tr>'}</tbody></table></div>
    </section></div>`;
}

function updateFacultyFilter(key,value){uiState.facultyFilters[key]=value;renderApp();}

function openTeacherEditor(encodedUsername='') {
  if(authUser?.role!=='administrator')return showToast('Only administrators can manage faculty.','error');
  const username=encodedUsername?decodeURIComponent(encodedUsername):'';
  const teacher= username ? appState.teachers.find(item=>(item.username||item.id)===username):null;
  if(username&&!teacher)return showToast('Faculty record not found.','error');
  const cls='w-full px-3 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs';
  document.getElementById('modalRoot').innerHTML=`<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 overflow-y-auto"><section class="glass-panel w-full max-w-2xl rounded-2xl p-5 sm:p-6 my-5"><h2 class="text-lg font-black">${teacher?'Edit Professor':'Enroll Professor'}</h2><p class="text-xs text-slate-500 mt-1">A secure one-time password is generated for new accounts. Passwords are never stored in the faculty record.</p><form onsubmit="saveTeacherProfile(event,'${encodeURIComponent(username)}')" class="mt-5 grid sm:grid-cols-2 gap-4"><label class="space-y-1 text-xs font-bold">Employee ID<input id="facultyEmployeeId" required maxlength="30" value="${escapeHtml(teacher?.employeeId||'')}" class="${cls}" ${teacher?'readonly':''}/></label><label class="space-y-1 text-xs font-bold">Username<input id="facultyUsername" required maxlength="32" pattern="[a-zA-Z0-9._-]{3,32}" value="${escapeHtml(teacher?.username||'')}" class="${cls}" ${teacher?'readonly':''}/></label><label class="space-y-1 text-xs font-bold">First name<input id="facultyFirstName" required maxlength="60" value="${escapeHtml(teacher?.firstName||'')}" class="${cls}"/></label><label class="space-y-1 text-xs font-bold">Middle name<input id="facultyMiddleName" maxlength="60" value="${escapeHtml(teacher?.middleName||'')}" class="${cls}"/></label><label class="space-y-1 text-xs font-bold">Last name<input id="facultyLastName" required maxlength="60" value="${escapeHtml(teacher?.lastName||'')}" class="${cls}"/></label><label class="space-y-1 text-xs font-bold">Email<input id="facultyEmail" type="email" required value="${escapeHtml(teacher?.email||'')}" class="${cls}"/></label><label class="space-y-1 text-xs font-bold">Department<input id="facultyDepartment" required maxlength="100" value="${escapeHtml(teacher?.department||'')}" class="${cls}" placeholder="Academic department"/></label><label class="space-y-1 text-xs font-bold">Contact number (optional)<input id="facultyContact" type="tel" maxlength="30" value="${escapeHtml(teacher?.contactNumber||'')}" class="${cls}"/></label><label class="space-y-1 text-xs font-bold">Academic rank (optional)<input id="facultyRank" maxlength="80" value="${escapeHtml(teacher?.academicRank||'')}" class="${cls}" placeholder="Instructor, Assistant Professor…"/></label>${teacher?`<p class="sm:col-span-2 text-[11px] text-slate-500">Email changes require confirmation at the current and new addresses. Confirmation links will be provided after saving.</p>`:''}<div class="sm:col-span-2 flex justify-end gap-2"><button type="button" onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Cancel</button><button class="px-5 py-2 rounded-xl bg-brand-500 text-white text-xs font-bold">${teacher?'Save Changes':'Create Faculty Account'}</button></div></form></section></div>`;
}

async function saveTeacherProfile(event,encodedUsername='') {
  event.preventDefault();if(authUser?.role!=='administrator')return;
  const username=encodedUsername?decodeURIComponent(encodedUsername):document.getElementById('facultyUsername').value.trim().toLowerCase();
  const teacher={username,employeeId:document.getElementById('facultyEmployeeId').value.trim(),firstName:document.getElementById('facultyFirstName').value.trim(),middleName:document.getElementById('facultyMiddleName').value.trim(),lastName:document.getElementById('facultyLastName').value.trim(),email:document.getElementById('facultyEmail').value.trim().toLowerCase(),department:document.getElementById('facultyDepartment').value.trim(),contactNumber:document.getElementById('facultyContact').value.trim(),academicRank:document.getElementById('facultyRank').value.trim()};
  if(!/^[A-Z0-9-]{3,30}$/i.test(teacher.employeeId)||!teacher.firstName||!teacher.lastName||!teacher.department||!/^[-a-z0-9._]{3,32}$/i.test(username)||!/^\S+@\S+\.\S+$/.test(teacher.email))return showToast('Complete the required faculty fields with valid values.','error');
  const session=getAuthSession();if(!session?.accessToken)return showToast('Please sign in again before saving faculty.','error');
  const prior=appState.teachers.find(item=>(item.username||item.id)===username);
  try{
    const response=await fetch(`/api/auth/${prior?'update-teacher':'enroll-teacher'}`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.accessToken}`},body:JSON.stringify({teacher})});
    const result=await response.json().catch(()=>({}));if(!response.ok)throw new Error(result.error||'Faculty record could not be saved.');
    const saved=result.teacher||{...teacher,name:[teacher.firstName,teacher.middleName,teacher.lastName].filter(Boolean).join(' '),status:'active',assignments:[],assignmentHistory:[],createdAt:new Date().toISOString()};
    const index=appState.teachers.findIndex(item=>(item.username||item.id)===username);if(index<0)appState.teachers.push(saved);else appState.teachers[index]={...appState.teachers[index],...saved};
    saveState(false);closeCourseSectionModal();renderApp();
    if(result.temporaryPassword)window.prompt(`Share this one-time sign-in password securely with ${saved.name}. They should change it after signing in.`,result.temporaryPassword);
    if(result.verificationLinks?.length)for(const item of result.verificationLinks)window.prompt(`Send this one-time email confirmation link to ${item.recipient} through a secure channel.`,item.actionLink);
    showToast(prior?'Professor details updated.':'Professor account created.','success');
  }catch(error){showToast(error.message||'Faculty details could not be saved.','error');}
}

function openTeacherView(encodedUsername) {
  const username=decodeURIComponent(encodedUsername);const teacher=appState.teachers.find(item=>(item.username||item.id)===username);if(!teacher)return showToast('Faculty record not found.','error');
  const assignments=(teacher.assignments||[]).filter(item=>String(item.status||'active').toLowerCase()==='active');
  const details=assignments.map(item=>{const section=appState.sections.find(value=>value.id===item.sectionId);const subject=appState.subjects.find(value=>value.id===item.subjectId);return `<div class="py-2 border-b border-slate-100 dark:border-slate-800 text-xs">${escapeHtml(subject?.code||item.subjectId)} — ${escapeHtml(subject?.title||'Subject')} · ${escapeHtml(section?.name||section?.id||item.sectionId)} · ${escapeHtml(item.academicYear)} · ${escapeHtml(item.semester)}</div>`}).join('')||'<p class="text-xs text-slate-500">No active teaching assignments.</p>';
  document.getElementById('modalRoot').innerHTML=`<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70"><section class="glass-panel w-full max-w-xl rounded-2xl p-5 sm:p-6"><h2 class="text-lg font-black">${escapeHtml(teacher.name||username)}</h2><div class="mt-3 grid grid-cols-2 gap-2 text-xs"><div>Employee ID: <b>${escapeHtml(teacher.employeeId||'—')}</b></div><div>Username: <b>${escapeHtml(username)}</b></div><div>Email: <b>${escapeHtml(teacher.email||'—')}</b></div><div>Department: <b>${escapeHtml(teacher.department||'—')}</b></div><div>Rank: <b>${escapeHtml(teacher.academicRank||'—')}</b></div><div>Contact: <b>${escapeHtml(teacher.contactNumber||'—')}</b></div><div>Account: <b>${teacher.status==='inactive'?'Inactive':'Active'}</b></div><div>Assignments: <b>${assignments.length}</b></div></div><h3 class="mt-5 mb-1 text-xs uppercase font-black text-slate-500">Assigned classes</h3><div class="max-h-56 overflow-auto">${details}</div><div class="mt-4 flex justify-end"><button onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Close</button></div></section></div>`;
}

function openTeacherAssignments(encodedUsername) {
  if(authUser?.role!=='administrator')return showToast('Only administrators can assign teaching responsibilities.','error');
  const username=decodeURIComponent(encodedUsername);const teacher=appState.teachers.find(item=>(item.username||item.id)===username);if(!teacher)return showToast('Faculty record not found.','error');if(teacher.status==='inactive')return showToast('Activate this professor before assigning classes.','error');
  const choices=[];
  for(const section of appState.sections){const course=appState.courses.find(item=>item.code===section.course);if(section.status==='inactive'||course?.status==='inactive'||!section.academicYear||!section.semester||!section.year)continue;
    for(const subject of appState.subjects){if(subject.course!==section.course||subject.yearLevel!==section.year||subject.semester!==section.semester||subject.status==='inactive')continue;const id=`${section.id}|||${subject.id}`;choices.push({id,sectionId:section.id,subjectId:subject.id,academicYear:section.academicYear,semester:section.semester,label:`${subject.code} — ${subject.title} · ${section.name||section.id} · ${section.academicYear} · ${section.semester}`});}}
  const current=new Set((teacher.assignments||[]).filter(item=>String(item.status||'active').toLowerCase()==='active').map(item=>`${item.sectionId}|||${item.subjectId}`));
  const root=document.getElementById('modalRoot');root.innerHTML=`<div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70"><section class="glass-panel w-full max-w-3xl rounded-2xl p-5 sm:p-6"><h2 class="text-lg font-black">Teaching Assignments</h2><p class="text-xs text-slate-500 mt-1">${escapeHtml(teacher.name)} · Select exact subject and section offerings. Adviser roles do not grant subject-teaching access.</p><form onsubmit="saveTeacherAssignments(event,'${encodeURIComponent(username)}')" class="mt-4"><div class="max-h-[55vh] overflow-auto divide-y divide-slate-100 dark:divide-slate-800">${choices.map(item=>`<label class="flex gap-3 p-3 items-start"><input type="checkbox" name="facultyAssignment" value="${escapeHtml(encodeURIComponent(item.id))}" ${current.has(item.id)?'checked':''} class="mt-1 accent-amber-500"/><span class="text-xs"><b>${escapeHtml(item.label)}</b><span class="block text-[10px] text-slate-500">Course ${escapeHtml(appState.sections.find(section=>section.id===item.sectionId)?.course||'')}</span></span></label>`).join('')||'<p class="p-8 text-center text-xs text-slate-500">No active section and curriculum subject combinations are available.</p>'}</div><div class="mt-4 flex justify-end gap-2"><button type="button" onclick="closeCourseSectionModal()" class="px-4 py-2 rounded-xl border text-xs font-bold">Cancel</button><button class="px-4 py-2 rounded-xl bg-brand-500 text-white text-xs font-bold">Save Assignments</button></div></form></section></div>`;
}

async function saveTeacherAssignments(event,encodedUsername){
  event.preventDefault();if(authUser?.role!=='administrator')return;const username=decodeURIComponent(encodedUsername);const teacher=appState.teachers.find(item=>(item.username||item.id)===username);if(!teacher)return;
  const choices=new Map();for(const section of appState.sections)for(const subject of appState.subjects)if(section.course===subject.course&&section.year===subject.yearLevel&&section.semester===subject.semester)choices.set(`${section.id}|||${subject.id}`,{sectionId:section.id,subjectId:subject.id,academicYear:section.academicYear,semester:section.semester});
  const selected=[...document.querySelectorAll('input[name="facultyAssignment"]:checked')].map(input=>choices.get(decodeURIComponent(input.value))).filter(Boolean);const session=getAuthSession();
  try{const response=await fetch('/api/auth/save-teacher-assignments',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.accessToken}`},body:JSON.stringify({username,assignments:selected})});const result=await response.json().catch(()=>({}));if(!response.ok)throw new Error(result.error||'Assignments could not be saved.');const activeIds=new Set((result.assignments||[]).map(item=>item.id));const old=teacher.assignments||[];const inactive=old.filter(item=>String(item.status||'active').toLowerCase()!=='active'||!activeIds.has(item.id)).map(item=>activeIds.has(item.id)?item:{...item,status:'inactive'});teacher.assignments=[...(result.assignments||[]),...inactive];saveState(false);closeCourseSectionModal();renderApp();showToast('Teaching assignments saved.','success');}catch(error){showToast(error.message||'Teaching assignments could not be saved.','error');}
}

async function deleteTeacher(encodedUsername){
  if(authUser?.role!=='administrator')return;
  const username=decodeURIComponent(encodedUsername);
  const teacher=appState.teachers.find(item=>(item.username||item.id)===username);
  if(!teacher)return;
  const confirmMessage=`Permanently delete ${teacher.name||username}? Their faculty record and sign-in account will be removed. Any sections where they are adviser will be left without an adviser. Student records, grades, and classwork will remain. This cannot be undone.`;
  if(!confirm(confirmMessage))return;
  try{
    const session=getAuthSession();
    if(!session?.accessToken)throw new Error('Please sign in again before deleting faculty accounts.');
    const response=await fetch('/api/auth/delete-teacher',{
      method:'POST',
      headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.accessToken}`},
      body:JSON.stringify({username})
    });
    const result=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(result.error||'The faculty account could not be deleted.');
    appState.teachers=appState.teachers.filter(item=>(item.username||item.id)!==username);
    const updatedSections=new Map((result.clearedAdviserSections||[]).map(section=>[String(section.id),section]));
    appState.sections=appState.sections.map(section=>updatedSections.get(String(section.id))||section);
    saveState(false);
    renderApp();
    showToast('Faculty account deleted. Student records and grades were preserved.','success');
  }catch(error){showToast(error.message||'The faculty account could not be deleted.','error');}
}

function renderSettingsPage() {
  const s = appState.settings;
  return `
    <div class="space-y-6 max-w-2xl">
      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <h1 class="text-xl font-black text-slate-800 dark:text-slate-100">Portal Settings</h1>
        <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Customize institutional details shown on official PDF transcripts.</p>

        <form onsubmit="handleSaveSettings(event)" class="space-y-4 pt-2">
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-700 dark:text-slate-300">School Name</label>
            <input type="text" id="setSchool" required value="${s.school}" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Registrar / Professor Name</label>
            <input type="text" id="setRegistrar" required value="${s.registrar}" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Active Term</label>
            <input type="text" id="setTerm" required value="${s.term}" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
          <button type="submit" class="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shadow-md transition-all">
            Save Settings
          </button>
        </form>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-3">
        <div>
          <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Student Grade Release</h2>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Prelim shows only Prelim grades, Midterm shows only Midterm grades, and Pre-Final shows all grades with GWA, standing and the PDF transcript.</p>
        </div>
        <select onchange="handleReleasedTerm(this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200">
          ${[['p', 'Prelim period'], ['m', 'Midterm period'], ['pf', 'Finals (show all grades)']].map(o =>
            `<option value="${o[0]}" ${releasedTerm() === o[0] ? 'selected' : ''}>${o[1]}</option>`).join('')}
        </select>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <div>
          <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Grade Computation Weights</h2>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">These set how Quizzes, Activities and Attendance are split inside Class Standing (relative weights). Prelim & Midterm = Class Standing ×2 + Exam ×1; Pre-Final = Class Standing ×1 + Exam ×2. Saving recomputes all term grades.</p>
        </div>
        <form onsubmit="handleSaveWeights(event)" class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Quizzes %</label>
            <input type="number" id="wQuiz" min="0" max="100" step="1" required value="${s.weights.quiz}" class="w-full px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-mono text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Activities %</label>
            <input type="number" id="wActivity" min="0" max="100" step="1" required value="${s.weights.activity}" class="w-full px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-mono text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Attendance %</label>
            <input type="number" id="wAttendance" min="0" max="100" step="1" required value="${s.weights.attendance}" class="w-full px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-mono text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400" />
          </div>
          <div class="col-span-1 sm:col-span-3 flex justify-end">
            <button type="submit" class="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shadow-md transition-all">Save Weights</button>
          </div>
        </form>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Faculty Management</h2>
        <p class="text-xs text-slate-500 dark:text-slate-400">Faculty accounts and teaching assignments are managed on the dedicated Faculty Management page.</p>
        <button type="button" onclick="switchPage('faculty')" class="px-4 py-2 rounded-xl bg-brand-500 text-white text-xs font-bold">Open Faculty Management</button>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-3">
        <h2 class="text-sm font-black text-rose-600 uppercase tracking-wider">Danger Zone</h2>
        <p class="text-xs text-slate-500 dark:text-slate-400">Resetting the database clears all students, sections, and grade records back to a clean state.</p>
        <button type="button" onclick="if(confirm('Reset all data?')) resetStateToDefault();" class="px-4 py-2 rounded-xl bg-rose-500/10 text-rose-600 hover:bg-rose-500 hover:text-white font-bold text-xs transition-all">
          Reset Database
        </button>
      </div>
    </div>
  `;
}

function handleReleasedTerm(val) {
  if (!isTeacherSession()) return;
  appState.settings.releasedTerm = val;
  saveState();
  renderApp();
  showToast('Student view updated.', 'success');
}

async function handleAddTeacher(e) {
  e?.preventDefault?.();
  if(authUser?.role!=='administrator')return showToast('Only administrators can enroll professors.','error');
  uiState.activePage='faculty';renderApp();openTeacherEditor();
}

function handleRemoveTeacher(username) { return deleteTeacher(encodeURIComponent(username)); }

function handleSaveWeights(e) {
  e.preventDefault();
  if (!isTeacherSession()) return;
  const quiz = parseFloat(document.getElementById('wQuiz').value);
  const activity = parseFloat(document.getElementById('wActivity').value);
  const exam = (appState.settings.weights || {}).exam || 0;
  const attendance = parseFloat(document.getElementById('wAttendance').value);
  const all = [quiz, activity, exam, attendance];
  if (all.some(v => isNaN(v) || v < 0)) {
    showToast('Enter valid percentages.', 'error');
    return;
  }
  if (quiz + activity + attendance <= 0) {
    showToast('Enter at least one weight above 0.', 'error');
    return;
  }
  appState.settings.weights = { quiz, activity, exam, attendance };
  recomputeAllTermGrades();
  saveState();
  renderApp();
  showToast('Weights saved. All term grades recomputed.', 'success');
}

function handleSaveSettings(e) {
  e.preventDefault();
  appState.settings = {
    ...appState.settings,
    school: document.getElementById('setSchool').value.trim(),
    registrar: document.getElementById('setRegistrar').value.trim(),
    term: document.getElementById('setTerm').value.trim()
  };
  saveState();
  renderApp();
  showToast('Settings saved successfully!', 'success');
}

/* ==========================================================================
   14. STUDENT DASHBOARD VIEW
   ========================================================================== */
function renderStudentDashboard() {
  const currentStudentId = authUser?.studentId || 
                           authUser?.id || 
                           JSON.parse(sessionStorage.getItem(AUTH_KEY) || '{}').studentId || 
                           sessionStorage.getItem('studentId');


  let student = null;
  if (appState?.students) {
    if (appState.students[currentStudentId]) {
      const raw = appState.students[currentStudentId];
      student = raw.data || raw;
    } else {
      const list = Array.isArray(appState.students) ? appState.students : Object.values(appState.students);
      const found = list.find(s => {
        const sObj = s.data || s;
        const sId = String(sObj.id || sObj.studentNumber || s.id || '').trim();
        return sId === String(currentStudentId).trim();
      });
      if (found) {
        student = found.data || found;
      }
    }
  }


  if (!student) return `<div class="p-8 text-center text-xs text-slate-500">Student account not found in database.</div>`;

  // Released-term gating: Prelim/Midterm show only that term; Finals show everything
  const fin = finalsReleased();
  if (!visibleTerms().includes(uiState.studentTerm)) uiState.studentTerm = releasedTerm();
  const lockTxt = '<div class="text-sm font-bold text-slate-400 mt-2">Available after Finals</div>';

  const sm = getStudentSummary(student);
  const classData = getStudentClassData(student);

  return `
    <div class="space-y-6 max-w-5xl mx-auto">
      <div class="glass-panel p-6 rounded-3xl flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
        <div class="flex items-center gap-4">
          <div class="w-14 h-14 rounded-2xl bg-amber-500 text-slate-950 font-black text-lg flex items-center justify-center shadow-lg">
            ${student.name.split(' ').map(n=>n[0]).slice(0,2).join('')}
          </div>
          <div>
            <h1 class="text-xl font-black text-slate-900 dark:text-white">${student.name}</h1>
            <p class="text-xs text-slate-500 dark:text-slate-400 font-mono mt-0.5">${student.id} • ${student.section} • ${student.email}</p>
          </div>
        </div>

        ${fin ? `<button type="button" onclick="openTranscriptModal('${student.id}')" class="px-5 py-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shadow-lg shadow-amber-500/20 transition-all flex items-center gap-2">
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
          <span>Download PDF Transcript</span>
        </button>` : `<span class="text-xs font-bold text-slate-400">PDF transcript available after Finals</span>`}
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="glass-panel p-5 rounded-2xl">
          <span class="text-xs font-bold text-slate-500 uppercase">General Weighted Average</span>
          ${fin ? `<div class="text-3xl font-black text-brand-600 dark:text-amber-400 mt-2 font-mono">${formatGwa(sm.gwa)}</div>
          <p class="text-xs text-slate-400 mt-1">1.00 Highest • 3.00 Passing</p>` : lockTxt}
        </div>

        <div class="glass-panel p-5 rounded-2xl">
          <span class="text-xs font-bold text-slate-500 uppercase">Academic Standing</span>
          ${fin ? `<div class="mt-2"><span class="px-3 py-1 rounded-full text-xs font-bold bg-${sm.standing.color}-500/10 text-${sm.standing.color}-600 dark:text-${sm.standing.color}-400">${sm.standing.label}</span></div>
          <p class="text-xs text-slate-400 mt-2">Current term evaluation</p>` : lockTxt}
        </div>

        <div class="glass-panel p-5 rounded-2xl">
          <span class="text-xs font-bold text-slate-500 uppercase">Subjects Passed</span>
          ${fin ? `<div class="text-3xl font-black text-slate-900 dark:text-white mt-2 font-mono">${sm.passedCount} / ${sm.rows.length}</div>
          <p class="text-xs text-slate-400 mt-1">${sm.failedCount} failed, ${sm.incCount} incomplete</p>` : lockTxt}
        </div>

        <div class="glass-panel p-5 rounded-2xl">
          <span class="text-xs font-bold text-slate-500 uppercase">Credited Units</span>
          ${fin ? `<div class="text-3xl font-black text-slate-900 dark:text-white mt-2 font-mono">${sm.unitsEvaluated} / ${sm.totalUnits}</div>
          <p class="text-xs text-slate-400 mt-1">Successfully earned units</p>` : lockTxt}
        </div>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-4">
        <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">${fin ? 'Official 3–Term Grade Breakdown' : (TERMS.find(t => t.key === releasedTerm()).label + ' Grades')}</h2>
        <div id="gradeCanvasWrap" class="overflow-x-auto protected-grades" oncontextmenu="return false" ondragstart="return false">
          <canvas id="gradeCanvas" role="img" aria-label="Official grade breakdown (image)" oncontextmenu="return false"></canvas>
        </div>
      </div>

      <div class="glass-panel p-6 rounded-2xl space-y-5">
        <div class="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h2 class="text-sm font-black text-slate-800 dark:text-slate-100 uppercase tracking-wider">Class Record</h2>
            <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Class Standing (quizzes, activities, attendance) ×${TERM_MULT[uiState.studentTerm || 'p'].cs} + Exam ×${TERM_MULT[uiState.studentTerm || 'p'].ex} • View only</p>
          </div>
          <div class="flex rounded-xl bg-slate-200/80 dark:bg-slate-800/80 p-1 border border-slate-300 dark:border-slate-700/60 w-full md:w-auto">
            ${TERMS.filter(t => visibleTerms().includes(t.key)).map(t => `
              <button type="button" onclick="setStudentTerm('${t.key}')" class="flex-1 md:flex-none px-5 py-2 text-xs font-bold rounded-lg transition-all ${uiState.studentTerm === t.key ? 'bg-brand-500 text-white shadow-md' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'}">${t.label}</button>
            `).join('')}
          </div>
        </div>

        <div class="space-y-2">
          <h3 class="text-xs font-black text-slate-700 dark:text-slate-200 uppercase tracking-wider">All Subjects — ${(TERMS.find(t => t.key === uiState.studentTerm) || TERMS[0]).label}</h3>
          <div id="stSummaryWrap" class="overflow-x-auto protected-grades" oncontextmenu="return false" ondragstart="return false">
            <canvas id="stSummaryCanvas" role="img" aria-label="Term summary per subject (image)" oncontextmenu="return false"></canvas>
          </div>
        </div>

        <div class="space-y-4 pt-4 border-t border-slate-200 dark:border-slate-800">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <h3 class="text-xs font-black text-slate-700 dark:text-slate-200 uppercase tracking-wider">Details per Subject</h3>
            <select onchange="setStudentSubject(this.value)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200">
              ${classData.subjects.map(sub => `<option value="${sub.id}" ${classData.subjectId === sub.id ? 'selected' : ''}>${sub.code} - ${sub.title}</option>`).join('')}
            </select>
          </div>

          ${[
            { id: 'Quiz', title: 'Quizzes', n: classData.detail.quizzes.length, none: 'No quizzes recorded yet.' },
            { id: 'Act', title: 'Activities', n: classData.detail.activities.length, none: 'No activities recorded yet.' },
            { id: 'Exam', title: 'Exam', n: classData.detail.exam.length, none: 'No exam recorded yet.' },
            { id: 'Att', title: 'Attendance', n: classData.detail.attendance.length, none: 'No attendance recorded yet.' }
          ].map(b => `
            <div class="space-y-2">
              <h4 class="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">${b.title}</h4>
              ${b.n === 0
                ? `<p class="text-xs text-slate-500 dark:text-slate-400 px-1">${b.none}</p>`
                : `<div id="st${b.id}Wrap" class="overflow-x-auto protected-grades" oncontextmenu="return false" ondragstart="return false">
                     <canvas id="st${b.id}Canvas" role="img" aria-label="${b.title} (image)" oncontextmenu="return false"></canvas>
                   </div>`}
            </div>
          `).join('')}
        </div>
      </div>
    </div>
  `;
}
/* ==========================================================================
   15. TRANSCRIPT MODAL & PDF + GUARDIAN EMAIL DISPATCHER
   ========================================================================== */
let activeTranscriptState = null;

function openTranscriptModal(studentId) {
  // Students can only open their transcript once Finals are released
  if (authUser && authUser.role === 'student' && !finalsReleased()) {
    showToast('Your transcript is available after Finals are released.', 'error');
    return;
  }

  const student = appState.students.find(s => String(s.id) === String(studentId));
  
  if (!student) {
    showToast('Student record not found for ID: ' + studentId, 'error');
    return;
  }

  activeTranscriptState = {
    studentId: student.id,
    to: authUser?.role === 'teacher'
      ? String(authUser.email || appState.teachers.find(item => (item.username || item.id) === authUser.username)?.email || '').trim()
      : '',
    passwordMode: 'id',
    note: ''
  };

  renderTranscriptModal();
}

function transcriptEmail(st) {
  const T = activeTranscriptState;
  const pass = st.id, label = 'School ID';
  return { pass, label, subject: `Official Report of Grades - ${st.name}`,
    body: `Good day,\n\nAttached is the password-protected report of grades for ${st.name} (${st.section}). To open the PDF document, please use your secure ${label}: ${pass}.\n\n${T.note ? 'Teacher Note: ' + T.note + '\n\n' : ''}*** This is an auto-generated email. DO NOT REPLY TO THIS MESSAGE ***` };
}

function refreshEmailPreview() {
  const st = activeTranscriptState && appState.students.find(s => s.id === activeTranscriptState.studentId);
  if (!st) return;
  const a = document.getElementById('emailPreviewTo'), b = document.getElementById('emailPreviewBody');
  if (a) a.textContent = activeTranscriptState.to || '(type the recipient email)';
  if (b) b.textContent = transcriptEmail(st).body;
}

function renderTranscriptModal() {
  const root = document.getElementById('modalRoot');
  const T = activeTranscriptState;
  const st = T && appState.students.find(s => s.id === T.studentId);
  if (!st) { root.innerHTML = ''; return; }
  const sm = getStudentSummary(st);
  const on = 'bg-amber-500 text-slate-950 border-amber-500 shadow-md', off = 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300';
  const inp = 'w-full px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-amber-400';
  root.innerHTML = `
    <div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-sm overflow-y-auto">
      <div class="glass-panel w-full max-w-4xl rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div class="flex items-center justify-between p-6 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h2 class="text-lg font-black text-slate-900 dark:text-white">Official Transcript & Email Dispatch</h2>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${st.name} (${st.id}) • ${st.section}</p>
          </div>
          <button type="button" onclick="closeTranscriptModal()" class="p-2 rounded-xl text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800 transition-all">✕</button>
        </div>
        <div class="p-6 overflow-y-auto space-y-6 flex-1">
          <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div class="space-y-4">
              <div class="space-y-1">
                <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Recipient email${authUser?.role === 'teacher' ? ' (defaults to your faculty email)' : ''}</label>
                <input type="email" id="modalTo" value="${(T.to || '').replace(/"/g, '&quot;')}" oninput="activeTranscriptState.to = this.value.trim(); refreshEmailPreview()" placeholder="Enter recipient email" class="${inp}" />
              </div>
              <div class="space-y-2">
                <label class="text-xs font-bold text-slate-700 dark:text-slate-300">PDF Password Protection</label>
                <div class="grid grid-cols-2 gap-2">
                  <button type="button" onclick="activeTranscriptState.passwordMode='id'; renderTranscriptModal();" class="py-2.5 rounded-xl font-bold text-xs border transition-all ${T.passwordMode === 'id' ? on : off}">School ID (${st.id})</button>
                </div>
              </div>
              <div class="space-y-1">
                <label class="text-xs font-bold text-slate-700 dark:text-slate-300">Additional Message / Note</label>
                <textarea id="modalNote" oninput="activeTranscriptState.note = this.value; refreshEmailPreview()" placeholder="Optional notes from teacher..." class="${inp}" rows="3">${T.note}</textarea>
              </div>
            </div>
            <div class="bg-slate-900 text-slate-100 p-5 rounded-2xl space-y-3 font-mono text-xs flex flex-col justify-between border border-slate-800">
              <div class="space-y-2">
                <div class="text-[10px] text-amber-400 font-bold uppercase tracking-wider">Email Preview</div>
                <div class="text-slate-400">To: <span id="emailPreviewTo" class="text-white"></span></div>
                <div class="text-slate-400 pt-1 border-t border-slate-800">Subject: Official Report of Grades - ${st.name}</div>
                <div id="emailPreviewBody" class="bg-slate-950 p-3 rounded-xl text-slate-300 whitespace-pre-line mt-2 text-[11px] leading-relaxed border border-slate-800/80"></div>
              </div>
              <button type="button" onclick="copyEmailDraftText()" class="w-full py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold transition-all">Copy Email Draft</button>
            </div>
          </div>
          <div class="bg-slate-50 dark:bg-slate-900/60 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-3 text-xs">
            <h3 class="font-bold text-slate-800 dark:text-slate-100">Transcript Summary Preview</h3>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-4 font-mono">
              <div>GWA: <b class="text-brand-600 dark:text-amber-400">${formatGwa(sm.gwa)}</b></div>
              <div>Standing: <b>${sm.standing.label}</b></div>
              <div>Passed: <b>${sm.passedCount} / ${sm.rows.length}</b></div>
              <div>Units: <b>${sm.unitsEvaluated}</b></div>
            </div>
          </div>
        </div>
        <div class="flex flex-wrap items-center justify-end gap-3 p-6 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/40">
          <button type="button" onclick="closeTranscriptModal()" class="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 font-bold text-xs">Cancel</button>
          <button type="button" onclick="dispatchTranscriptAndPDF(false)" class="px-4 py-2.5 rounded-xl bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-bold text-xs transition-all">📥 Download PDF</button>
          <button type="button" onclick="dispatchTranscriptAndPDF(true)" class="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shadow-lg shadow-amber-500/20 transition-all">✉️ Download PDF & Open Gmail</button>
        </div>
      </div>
    </div>`;
  refreshEmailPreview();
}

function closeTranscriptModal() {
  activeTranscriptState = null;
  renderTranscriptModal();
}

function copyEmailDraftText() {
  const T = activeTranscriptState, st = appState.students.find(s => s.id === T.studentId), em = transcriptEmail(st);
  navigator.clipboard.writeText(`To: ${T.to}\nSubject: ${em.subject}\n\n${em.body}`).then(() => showToast('Email draft copied!', 'success'));
}

function dispatchTranscriptAndPDF(openMail) {
  const T = activeTranscriptState;
  if (!T) return;
  const st = appState.students.find(s => s.id === T.studentId);
  if (!st) return;
  const to = (T.to || '').trim();
  if (openMail && !/^\S+@\S+\.\S+$/.test(to)) return showToast('Type a valid recipient email first.', 'error');
  if (!window.jspdf) return showToast('jsPDF library failed to load. Check internet connection.', 'error');

  const sm = getStudentSummary(st), em = transcriptEmail(st), S = appState.settings;
  const doc = new window.jspdf.jsPDF({ unit: 'mm', format: 'a4', encryption: { userPassword: em.pass, ownerPassword: em.pass, userPermissions: ['print'] } });
  const BLUE = [0, 43, 102], GOLD = [245, 166, 35], GRAY = [100, 116, 139], INK = [30, 41, 59];
  const g = v => (v === null || v === undefined || v === '' || isNaN(Number(v))) ? '-' : Number(v).toFixed(1);

  // Header band
  doc.setFillColor(...BLUE); doc.rect(0, 0, 210, 30, 'F');
  doc.setFillColor(...GOLD); doc.rect(0, 30, 210, 1.5, 'F');
  doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(16);
  doc.text(S.school, 105, 13, { align: 'center' });
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
  doc.text('OFFICIAL REPORT OF GRADES', 105, 20, { align: 'center' });
  doc.text(S.term, 105, 25.5, { align: 'center' });

  // Student info card
  doc.setDrawColor(203, 213, 225); doc.setFillColor(248, 250, 252); doc.roundedRect(14, 37, 182, 22, 2, 2, 'FD');
  const kv = (l, v, x, y) => { doc.setFontSize(9); doc.setFont('helvetica', 'bold'); doc.setTextColor(...GRAY); doc.text(l, x, y); doc.setFont('helvetica', 'normal'); doc.setTextColor(...INK); doc.text(String(v), x + 30, y); };
  kv('Student Name', st.name, 18, 44); kv('School ID', st.id, 18, 50); kv('Course', st.course, 18, 56);
  kv('Section', st.section, 112, 44); kv('Date Issued', new Date().toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric' }), 112, 50); kv('Units Credited', `${sm.unitsEvaluated} / ${sm.totalUnits}`, 112, 56);

  // Grades table
  const cols = [['CODE', 16, 'left'], ['SUBJECT TITLE', 36, 'left'], ['UNITS', 99, 'center'], ['PRELIM', 113, 'center'], ['MIDTERM', 129, 'center'], ['PRE-FINAL', 146, 'center'], ['AVG %', 162, 'center'], ['GRADE', 176, 'center'], ['STATUS', 188, 'center']];
  const head = y => {
    doc.setFillColor(...BLUE); doc.rect(14, y, 182, 8, 'F');
    doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5);
    cols.forEach(c => doc.text(c[0], c[1], y + 5.3, { align: c[2] }));
  };
  let y = 65; head(y); y += 8;
  sm.rows.forEach((r, i) => {
    if (y > 262) { doc.addPage(); y = 20; head(y); y += 8; }
    if (i % 2 === 0) { doc.setFillColor(241, 245, 249); doc.rect(14, y, 182, 7.5, 'F'); }
    const gr = r.g || {}, st2 = r.calc.status, ty = y + 5;
    doc.setFontSize(8.5); doc.setTextColor(...INK);
    doc.setFont('helvetica', 'bold'); doc.text(r.sub.code, 16, ty);
    doc.setFont('helvetica', 'normal'); doc.text(doc.splitTextToSize(r.sub.title, 56)[0], 36, ty);
    [[String(r.sub.units), 99], [g(gr.p), 113], [g(gr.m), 129], [g(gr.pf), 146], [r.calc.pct !== null ? r.calc.pct.toFixed(1) : '-', 162]].forEach(v => doc.text(v[0], v[1], ty, { align: 'center' }));
    doc.setFont('helvetica', 'bold'); doc.text(formatGradeEq(r.calc.eq), 176, ty, { align: 'center' });
    doc.setTextColor(...(st2 === 'passed' ? [5, 150, 105] : st2 === 'failed' ? [225, 29, 72] : [217, 119, 6]));
    doc.setFontSize(7.5); doc.text(st2 === 'passed' ? 'PASSED' : st2 === 'failed' ? 'FAILED' : 'INC', 188, ty, { align: 'center' });
    y += 7.5;
  });
  doc.setDrawColor(...BLUE); doc.setLineWidth(0.4); doc.line(14, y, 196, y);

  // Summary card
  if (y > 225) { doc.addPage(); y = 20; }
  y += 8;
  doc.setFillColor(238, 242, 255); doc.setDrawColor(203, 213, 225); doc.roundedRect(14, y, 182, 24, 2, 2, 'FD');
  doc.setTextColor(...GRAY); doc.setFont('helvetica', 'bold'); doc.setFontSize(8); doc.text('GENERAL WEIGHTED AVERAGE', 20, y + 7);
  doc.setTextColor(...BLUE); doc.setFontSize(20); doc.text(formatGwa(sm.gwa), 20, y + 18);
  doc.setFontSize(9); doc.setTextColor(...INK);
  doc.text(`Standing: ${sm.standing.label}`, 80, y + 9);
  doc.setFont('helvetica', 'normal'); doc.text(`Passed: ${sm.passedCount}   Failed: ${sm.failedCount}   Incomplete: ${sm.incCount}   Total subjects: ${sm.rows.length}`, 80, y + 16);
  y += 31;

  if (T.note) {
    doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(...INK); doc.text('Teacher Note:', 14, y);
    doc.setFont('helvetica', 'normal'); const lines = doc.splitTextToSize(T.note, 180); doc.text(lines, 14, y + 5); y += 5 + lines.length * 4.5 + 4;
  }
  if (y > 245) { doc.addPage(); y = 20; }
  doc.setFont('helvetica', 'normal'); doc.setFontSize(7); doc.setTextColor(...GRAY);
  doc.text(doc.splitTextToSize('Grading scale: 97-100 = 1.00 | 94-96 = 1.25 | 91-93 = 1.50 | 88-90 = 1.75 | 85-87 = 2.00 | 82-84 = 2.25 | 79-81 = 2.50 | 76-78 = 2.75 | 75 = 3.00 (lowest passing) | below 75 = 5.00 (failed). Term grades: Prelim & Midterm = Class Standing x2 + Exam x1; Pre-Final = Class Standing x1 + Exam x2.', 182), 14, y);
  y += 22;
  doc.setDrawColor(...INK); doc.setLineWidth(0.3); doc.line(130, y, 192, y);
  doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(...INK); doc.text(S.registrar, 161, y + 5, { align: 'center' });
  doc.setFont('helvetica', 'normal'); doc.setFontSize(7.5); doc.setTextColor(...GRAY); doc.text('Registrar / Professor', 161, y + 9.5, { align: 'center' });

  // Footer on every page
  const n = doc.getNumberOfPages();
  for (let p = 1; p <= n; p++) {
    doc.setPage(p); doc.setDrawColor(203, 213, 225); doc.setLineWidth(0.2); doc.line(14, 285, 196, 285);
    doc.setFontSize(7); doc.setTextColor(...GRAY);
    doc.text(`${S.school} • ${st.name} (${st.id}) • Confidential`, 14, 290);
    doc.text(`Page ${p} of ${n}`, 196, 290, { align: 'right' });
  }

  const filename = `UA_Grades_${st.id}_${st.section}.pdf`;
  doc.save(filename);
  appState.log.unshift({ when: new Date().toLocaleString(), sid: st.id, name: st.name, to: to || '(download only)', pwLabel: em.label, file: filename });
  saveState();
  if (openMail) window.open(`https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(to)}&su=${encodeURIComponent(em.subject)}&body=${encodeURIComponent(em.body)}`, '_blank');
  showToast(openMail ? 'PDF downloaded. Attach it in the Gmail window.' : 'PDF downloaded successfully!', 'success');
}

/* ==========================================================================
   16. APPLICATION BOOTSTRAP & INITIALIZATION
   ========================================================================== */
/* ==========================================================================
   Student grade table drawn as an image (canvas) so the numbers are not
   present as text in the page's HTML.
   ========================================================================== */
function drawGradeCanvas() {
  const canvas = document.getElementById('gradeCanvas');
  const wrap = document.getElementById('gradeCanvasWrap');
  if (!canvas || !wrap || !authUser || authUser.role !== 'student') return;
  const student = appState.students.find(s => s.id === authUser.studentId);
  if (!student) return;
  const sm = getStudentSummary(student);

  const dark = uiState.darkMode;
  const C = dark ? {
    text: '#e2e8f0', muted: '#94a3b8', line: 'rgba(148,163,184,0.18)', code: '#fbbf24', grade: '#fbbf24',
    passedBg: 'rgba(16,185,129,0.15)', passedFg: '#34d399', failedBg: 'rgba(244,63,94,0.15)', failedFg: '#fb7185',
    otherBg: 'rgba(245,158,11,0.15)', otherFg: '#fbbf24'
  } : {
    text: '#1e293b', muted: '#94a3b8', line: 'rgba(148,163,184,0.35)', code: '#002B66', grade: '#002B66',
    passedBg: 'rgba(16,185,129,0.12)', passedFg: '#059669', failedBg: 'rgba(244,63,94,0.12)', failedFg: '#e11d48',
    otherBg: 'rgba(245,158,11,0.15)', otherFg: '#d97706'
  };

  // Only the released term(s) are shown; average/grade/status appear after Finals
  const vis = visibleTerms(), fin = finalsReleased();
  const cols = [
    { key: 'code', w: 96, align: 'left', label: 'CODE' },
    { key: 'title', w: 0, align: 'left', label: 'SUBJECT TITLE' },
    { key: 'units', w: 64, align: 'center', label: 'UNITS' },
    ...(vis.includes('p') ? [{ key: 'p', w: 80, align: 'center', label: 'PRELIM' }] : []),
    ...(vis.includes('m') ? [{ key: 'm', w: 84, align: 'center', label: 'MIDTERM' }] : []),
    ...(vis.includes('pf') ? [{ key: 'pf', w: 90, align: 'center', label: 'PRE-FINAL' }] : []),
    ...(fin ? [
      { key: 'pct', w: 100, align: 'center', label: 'AVERAGE %' },
      { key: 'eq', w: 80, align: 'center', label: 'GRADE' },
      { key: 'status', w: 120, align: 'center', label: 'STATUS' }
    ] : [])
  ];
  const fixed = cols.reduce((a, c) => a + c.w, 0);
  const W = Math.max(wrap.clientWidth || 0, fixed + 280);
  cols.find(c => c.key === 'title').w = W - fixed;

  const headerH = 44, rowH = 52, H = headerH + rowH * sm.rows.length + 4;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  canvas.style.width = W + 'px';
  canvas.style.height = H + 'px';
  canvas.style.display = 'block';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const SANS = '"Plus Jakarta Sans", sans-serif';
  const MONO = '"JetBrains Mono", monospace';
  const fmt = v => (v === null || v === undefined || v === '' || isNaN(Number(v))) ? '-' : Number(v).toFixed(1);

  const fit = (text, maxW) => {
    if (ctx.measureText(text).width <= maxW) return text;
    while (text.length > 1 && ctx.measureText(text + '…').width > maxW) text = text.slice(0, -1);
    return text + '…';
  };

  const colX = [];
  let x = 0;
  cols.forEach(c => { colX.push(x); x += c.w; });
  const place = (c, i, pad = 16) => c.align === 'left' ? colX[i] + pad : colX[i] + c.w / 2;

  // header
  ctx.textBaseline = 'middle';
  ctx.font = `700 10px ${SANS}`;
  cols.forEach((c, i) => {
    ctx.fillStyle = C.muted;
    ctx.textAlign = c.align === 'left' ? 'left' : 'center';
    ctx.fillText(c.label, place(c, i), headerH / 2);
  });
  ctx.strokeStyle = C.line; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, headerH + 0.5); ctx.lineTo(W, headerH + 0.5); ctx.stroke();

  // rows
  sm.rows.forEach((r, ri) => {
    const cy = headerH + ri * rowH + rowH / 2;
    const g = r.g || {};
    const status = r.calc.status;
    const vals = {
      code: r.sub.code, title: r.sub.title, units: r.sub.units,
      p: fmt(g.p), m: fmt(g.m), pf: fmt(g.pf),
      pct: r.calc.pct !== null ? r.calc.pct.toFixed(1) + '%' : '-',
      eq: formatGradeEq(r.calc.eq)
    };

    cols.forEach((c, i) => {
      if (c.key === 'status') return;
      ctx.textAlign = c.align === 'left' ? 'left' : 'center';
      if (c.key === 'code') { ctx.font = `700 12px ${MONO}`; ctx.fillStyle = C.code; }
      else if (c.key === 'title') { ctx.font = `600 12px ${SANS}`; ctx.fillStyle = C.text; }
      else if (c.key === 'eq') { ctx.font = `800 13px ${MONO}`; ctx.fillStyle = C.grade; }
      else if (c.key === 'pct') { ctx.font = `600 12px ${MONO}`; ctx.fillStyle = C.text; }
      else { ctx.font = `400 12px ${MONO}`; ctx.fillStyle = C.text; }
      const t = c.key === 'title' ? fit(String(vals.title), c.w - 24) : String(vals[c.key]);
      ctx.fillText(t, place(c, i), cy);
    });

    // status pill (only when Finals are released)
    const si = cols.findIndex(c => c.key === 'status');
    if (si >= 0) {
      const sc = cols[si];
      const label = status.toUpperCase();
      ctx.font = `700 10px ${SANS}`;
      const pw = ctx.measureText(label).width + 22, ph = 22;
      const px = colX[si] + sc.w / 2 - pw / 2, py = cy - ph / 2;
      ctx.fillStyle = status === 'passed' ? C.passedBg : status === 'failed' ? C.failedBg : C.otherBg;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(px, py, pw, ph, 11); else ctx.rect(px, py, pw, ph);
      ctx.fill();
      ctx.fillStyle = status === 'passed' ? C.passedFg : status === 'failed' ? C.failedFg : C.otherFg;
      ctx.textAlign = 'center';
      ctx.fillText(label, colX[si] + sc.w / 2, cy + 0.5);
    }

    if (ri < sm.rows.length - 1) {
      ctx.strokeStyle = C.line;
      ctx.beginPath(); ctx.moveTo(0, headerH + (ri + 1) * rowH + 0.5); ctx.lineTo(W, headerH + (ri + 1) * rowH + 0.5); ctx.stroke();
    }
  });
}

function setStudentTerm(key) {
  uiState.studentTerm = key;
  renderApp();
}

function setStudentSubject(id) {
  uiState.studentSubject = id;
  renderApp();
}

function getStudentClassData(student) {
  const term = uiState.studentTerm || 'p';
  const subjects = getStudentSubjects(student);
  const picked = subjects.find(s => s.id === uiState.studentSubject) || subjects[0];
  const subjectId = picked ? picked.id : null;

  const summary = subjects.map(sub => {
    const bd = computeTermBreakdown(student, sub.id, term);
    const rec = (appState.grades[student.id] || {})[sub.id] || {};
    return { sub, bd, grade: rec[term] };
  });

  const detail = { quizzes: [], activities: [], exam: [], attendance: [] };
  if (subjectId) {
    const cw = getClassWork(student.section, subjectId, term, false);
    const rec = (appState.grades[student.id] || {})[subjectId] || {};
    const items = rec.items || {};
    const att = rec.att || {};
    const pct = (sc, tt) => hasVal(sc) ? pctOf(sc, tt).toFixed(1) + '%' : '-';
    const row = it => [it.name, hasVal(items[it.id]) ? String(items[it.id]) : '-', String(it.total), pct(items[it.id], it.total)];
    detail.quizzes = cw.quizzes.map(row);
    detail.activities = cw.activities.map(row);
    if (cw.exam) detail.exam = [row({ id: cw.exam.id, name: 'Exam', total: cw.exam.total })];
    detail.attendance = cw.dates.map(d => {
      const st = att[d.id];
      return [fmtDate(d.date), st ? { t: ATT_STATUS[st].label, pill: true, tone: ATT_STATUS[st].tone } : { t: 'Not marked', tone: 'muted' }];
    });
  }
  return { term, subjects, subjectId, summary, detail };
}

/* Generic image-table renderer: draws text onto a canvas so it is not present in the page HTML */
function drawGenericTable(canvasId, wrapId, cols, rows, minFlex) {
  const canvas = document.getElementById(canvasId);
  const wrap = document.getElementById(wrapId);
  if (!canvas || !wrap) return;

  const dark = uiState.darkMode;
  const C = dark
    ? { text: '#e2e8f0', muted: '#94a3b8', line: 'rgba(148,163,184,0.18)', code: '#fbbf24', accent: '#fbbf24',
        pass: ['rgba(16,185,129,0.15)', '#34d399'], fail: ['rgba(244,63,94,0.15)', '#fb7185'],
        warn: ['rgba(245,158,11,0.15)', '#fbbf24'], muted2: ['rgba(148,163,184,0.15)', '#94a3b8'] }
    : { text: '#1e293b', muted: '#94a3b8', line: 'rgba(148,163,184,0.35)', code: '#002B66', accent: '#002B66',
        pass: ['rgba(16,185,129,0.12)', '#059669'], fail: ['rgba(244,63,94,0.12)', '#e11d48'],
        warn: ['rgba(245,158,11,0.15)', '#d97706'], muted2: ['rgba(100,116,139,0.12)', '#64748b'] };

  const flexIdx = cols.findIndex(c => c.w === 0);
  const fixed = cols.reduce((a, c) => a + c.w, 0);
  const W = Math.max(wrap.clientWidth || 0, fixed + (minFlex || 200));
  if (flexIdx >= 0) cols[flexIdx].w = W - fixed;

  const headerH = 42, rowH = 44, H = headerH + rowH * rows.length + 4;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  canvas.style.width = W + 'px';
  canvas.style.height = H + 'px';
  canvas.style.display = 'block';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const SANS = '"Plus Jakarta Sans", sans-serif';
  const MONO = '"JetBrains Mono", monospace';
  const colX = [];
  let x = 0;
  cols.forEach(c => { colX.push(x); x += c.w; });
  const place = (c, i) => c.align === 'left' ? colX[i] + 16 : colX[i] + c.w / 2;
  const fit = (text, maxW) => {
    if (ctx.measureText(text).width <= maxW) return text;
    while (text.length > 1 && ctx.measureText(text + '…').width > maxW) text = text.slice(0, -1);
    return text + '…';
  };

  ctx.textBaseline = 'middle';
  ctx.font = `700 10px ${SANS}`;
  cols.forEach((c, i) => {
    ctx.fillStyle = C.muted;
    ctx.textAlign = c.align === 'left' ? 'left' : 'center';
    ctx.fillText(c.label, place(c, i), headerH / 2);
  });
  ctx.strokeStyle = C.line; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, headerH + 0.5); ctx.lineTo(W, headerH + 0.5); ctx.stroke();

  rows.forEach((r, ri) => {
    const cy = headerH + ri * rowH + rowH / 2;
    cols.forEach((c, i) => {
      const cell = (r[i] !== null && typeof r[i] === 'object') ? r[i] : { t: String(r[i]) };
      ctx.textAlign = c.align === 'left' ? 'left' : 'center';
      if (cell.pill) {
        ctx.font = `700 10px ${SANS}`;
        const label = cell.t.toUpperCase();
        const pw = ctx.measureText(label).width + 22, ph = 22;
        const px = colX[i] + c.w / 2 - pw / 2, py = cy - ph / 2;
        const pal = cell.tone === 'pass' ? C.pass : cell.tone === 'fail' ? C.fail : cell.tone === 'warn' ? C.warn : C.muted2;
        ctx.fillStyle = pal[0];
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(px, py, pw, ph, 11); else ctx.rect(px, py, pw, ph);
        ctx.fill();
        ctx.fillStyle = pal[1];
        ctx.textAlign = 'center';
        ctx.fillText(label, colX[i] + c.w / 2, cy + 0.5);
        return;
      }
      if (c.font === 'code') { ctx.font = `700 12px ${MONO}`; ctx.fillStyle = C.code; }
      else if (c.font === 'title') { ctx.font = `600 12px ${SANS}`; ctx.fillStyle = C.text; }
      else if (c.font === 'grade') { ctx.font = `800 13px ${MONO}`; ctx.fillStyle = C.accent; }
      else { ctx.font = `400 12px ${MONO}`; ctx.fillStyle = C.text; }
      if (cell.tone === 'muted') ctx.fillStyle = C.muted;
      const t = c.align === 'left' ? fit(cell.t, c.w - 24) : cell.t;
      ctx.fillText(t, place(c, i), cy);
    });
    if (ri < rows.length - 1) {
      ctx.strokeStyle = C.line;
      ctx.beginPath(); ctx.moveTo(0, headerH + (ri + 1) * rowH + 0.5); ctx.lineTo(W, headerH + (ri + 1) * rowH + 0.5); ctx.stroke();
    }
  });
}

function drawCompCanvas() {
  if (!authUser || authUser.role !== 'student') return;
  const student = appState.students.find(s => s.id === authUser.studentId);
  if (!student) return;
  const d = getStudentClassData(student);
  const pct = v => (v === null || v === undefined) ? '-' : v.toFixed(1) + '%';

  drawGenericTable('stSummaryCanvas', 'stSummaryWrap', [
    { w: 90, align: 'left', label: 'CODE', font: 'code' },
    { w: 0, align: 'left', label: 'SUBJECT TITLE', font: 'title' },
    { w: 100, align: 'center', label: 'QUIZZES', font: 'mono' },
    { w: 100, align: 'center', label: 'ACTIVITIES', font: 'mono' },
    { w: 90, align: 'center', label: 'EXAM', font: 'mono' },
    { w: 110, align: 'center', label: 'ATTENDANCE', font: 'mono' },
    { w: 110, align: 'center', label: 'TERM GRADE', font: 'grade' }
  ], d.summary.map(r => [
    r.sub.code, r.sub.title,
    pct(r.bd.quiz && r.bd.quiz.pct), pct(r.bd.act && r.bd.act.pct), pct(r.bd.exam && r.bd.exam.pct), pct(r.bd.attendance.pct),
    (r.grade === null || r.grade === undefined) ? '-' : Number(r.grade).toFixed(1) + '%'
  ]), 240);

  const scoreCols = label => [
    { w: 0, align: 'left', label, font: 'title' },
    { w: 100, align: 'center', label: 'SCORE', font: 'mono' },
    { w: 100, align: 'center', label: 'TOTAL', font: 'mono' },
    { w: 110, align: 'center', label: 'PERCENT', font: 'grade' }
  ];
  drawGenericTable('stQuizCanvas', 'stQuizWrap', scoreCols('QUIZ'), d.detail.quizzes, 200);
  drawGenericTable('stActCanvas', 'stActWrap', scoreCols('ACTIVITY'), d.detail.activities, 200);
  drawGenericTable('stExamCanvas', 'stExamWrap', scoreCols('EXAM'), d.detail.exam, 200);
  drawGenericTable('stAttCanvas', 'stAttWrap', [
    { w: 0, align: 'left', label: 'DATE', font: 'title' },
    { w: 160, align: 'center', label: 'STATUS', font: 'mono' }
  ], d.detail.attendance, 200);
}

let gradeCanvasResizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(gradeCanvasResizeTimer);
  gradeCanvasResizeTimer = setTimeout(() => { drawGradeCanvas(); drawCompCanvas(); }, 150);
});

function renderPasswordRecoveryPage() {
  if (recoveryLinkError || !recoveryAccessToken) {
    return `
      <main class="min-h-screen flex items-center justify-center p-6">
        <section class="glass-panel w-full max-w-md p-8 rounded-3xl space-y-4 text-center">
          <h1 class="text-2xl font-black text-slate-800 dark:text-slate-100">Reset link unavailable</h1>
          <p class="text-sm text-slate-600 dark:text-slate-300">This password reset link is invalid or has expired. Ask your administrator to send a new one.</p>
          <button type="button" onclick="returnFromPasswordRecovery()" class="w-full py-3 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold">Return to sign in</button>
        </section>
      </main>`;
  }

  return `
    <main class="min-h-screen flex items-center justify-center p-6">
      <section class="glass-panel w-full max-w-md p-8 rounded-3xl space-y-5">
        <div class="text-center space-y-2">
          <h1 class="text-2xl font-black text-slate-800 dark:text-slate-100">Choose a new password</h1>
          <p class="text-sm text-slate-600 dark:text-slate-300">Enter a new password for your student account. Use at least 8 characters.</p>
        </div>
        <form class="space-y-4" onsubmit="handlePasswordRecoverySubmit(event)">
          <label class="block space-y-1 text-sm font-bold text-slate-700 dark:text-slate-200">
            New password
            <input id="recoveryPassword" type="password" minlength="8" maxlength="256" autocomplete="new-password" required class="w-full px-4 py-3 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white" />
          </label>
          <label class="block space-y-1 text-sm font-bold text-slate-700 dark:text-slate-200">
            Confirm new password
            <input id="recoveryPasswordConfirm" type="password" minlength="8" maxlength="256" autocomplete="new-password" required class="w-full px-4 py-3 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white" />
          </label>
          <button type="submit" class="w-full py-3 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold">Update password</button>
        </form>
      </section>
    </main>`;
}

async function handlePasswordRecoverySubmit(event) {
  event.preventDefault();
  const password = document.getElementById('recoveryPassword')?.value || '';
  const confirmation = document.getElementById('recoveryPasswordConfirm')?.value || '';
  if (password.length < 8 || password.length > 256) {
    showToast('Choose a password between 8 and 256 characters.', 'error');
    return;
  }
  if (password !== confirmation) {
    showToast('The passwords do not match.', 'error');
    return;
  }
  if (!recoveryAccessToken) {
    recoveryMode = true;
    recoveryLinkError = 'missing recovery token';
    renderApp();
    return;
  }

  try {
    const response = await fetch('/api/auth/update-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${recoveryAccessToken}`
      },
      body: JSON.stringify({ password })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'The password could not be updated.');
    recoveryMode = false;
    recoveryAccessToken = '';
    recoveryLinkError = '';
    setAuth(null);
    renderApp();
    showToast('Password updated. You can now sign in with your new password.', 'success');
  } catch (error) {
    showToast(error.message || 'The password could not be updated.', 'error');
  }
}

function returnFromPasswordRecovery() {
  recoveryMode = false;
  recoveryAccessToken = '';
  recoveryLinkError = '';
  renderApp();
}

function renderStudentPrivacyAcknowledgment() {
  return `
    <main class="min-h-screen flex items-center justify-center p-4 sm:p-6 bg-slate-950 text-slate-100">
      <section role="dialog" aria-modal="true" aria-labelledby="studentPrivacyTitle" class="glass-panel w-full max-w-xl p-6 sm:p-8 rounded-3xl space-y-5 border border-white/10">
        <div>
          <p class="text-xs font-bold uppercase tracking-widest text-amber-400">GradeFlow Student Portal</p>
          <h1 id="studentPrivacyTitle" class="mt-2 text-2xl font-black">Student Privacy &amp; Responsible Use</h1>
          <p class="mt-3 text-sm text-slate-300">Your account can display your academic information and grades. Please use it carefully:</p>
        </div>
        <ul class="space-y-2 text-sm text-slate-300 list-disc pl-5">
          <li>Access only your own student account and academic records.</li>
          <li>Keep your password private, and sign out when using a shared device.</li>
          <li>Do not copy, share, or attempt to access another student’s records.</li>
          <li>Contact your teacher or school administrator if you notice incorrect or exposed information.</li>
        </ul>
        <label class="flex items-start gap-3 rounded-xl border border-slate-700 bg-slate-900/70 p-4 text-sm text-slate-200">
          <input id="studentPrivacyConsent" type="checkbox" onchange="document.getElementById('studentPrivacyContinue').disabled = !this.checked" class="mt-1 h-4 w-4 shrink-0 accent-amber-500" />
          <span>I have read and agree to use the GradeFlow student portal responsibly and access only my own academic information.</span>
        </label>
        <div class="flex flex-col-reverse sm:flex-row sm:justify-end gap-3">
          <button type="button" onclick="handleLogout()" class="px-5 py-3 rounded-xl border border-slate-600 text-slate-200 text-sm font-bold hover:bg-slate-800">Log Out</button>
          <button id="studentPrivacyContinue" type="button" disabled onclick="acceptStudentPrivacyAcknowledgment()" class="px-5 py-3 rounded-xl bg-amber-500 text-slate-950 text-sm font-bold hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-40">Agree and Continue</button>
        </div>
        <p class="text-center text-[11px] text-slate-500">You may be asked to acknowledge this notice again after signing out.</p>
      </section>
    </main>`;
}

async function acceptStudentPrivacyAcknowledgment() {
  const checkbox = document.getElementById('studentPrivacyConsent');
  if (!authUser || authUser.role !== 'student' || !checkbox?.checked) return;

  try {
    sessionStorage.setItem(studentPrivacyConsentKey(), 'accepted');
  } catch {
    showToast('Your browser could not save the acknowledgment. Enable session storage and try again.', 'error');
    return;
  }

  const loaded = await initializeAppFromSupabase();
  if (!loaded) {
    try { sessionStorage.removeItem(studentPrivacyConsentKey()); } catch {}
    renderApp();
    return;
  }
  showToast('Thank you. Your student portal is ready.', 'success');
}

function renderApp() {
  const root = document.getElementById('app');
  if (!root) return;

  if (recoveryMode) {
    root.innerHTML = renderPasswordRecoveryPage();
  } else if (!authUser) {
    root.innerHTML = renderLoginPage();
  } else if (authUser.role === 'student' && !hasStudentPrivacyConsent()) {
    root.innerHTML = renderStudentPrivacyAcknowledgment();
  } else {
    root.innerHTML = renderMainLayout();
    drawGradeCanvas();
    drawCompCanvas();
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { drawGradeCanvas(); drawCompCanvas(); });
  }
}

/* Deterrents for student view: block right-click, copy and common dev-tool shortcuts */
function isStudentSession() {
  return authUser && authUser.role === 'student';
}
document.addEventListener('contextmenu', e => { if (isStudentSession()) e.preventDefault(); });
document.addEventListener('copy', e => { if (isStudentSession()) e.preventDefault(); });
document.addEventListener('selectstart', e => { if (isStudentSession()) e.preventDefault(); });
document.addEventListener('keydown', e => {
  if (!isStudentSession()) return;
  const k = e.key.toLowerCase();
  const blocked = e.key === 'F12' ||
    (e.ctrlKey && e.shiftKey && ['i', 'j', 'c'].includes(k)) ||
    (e.ctrlKey && ['u', 's', 'c', 'a'].includes(k));
  if (blocked) e.preventDefault();
});

document.addEventListener('DOMContentLoaded', () => {
  (async () => {
    if (recoveryMode) {
      renderApp();
      return;
    }
    await initializeAppFromSupabase();
    recomputeAllTermGrades();
    saveState(false);
    renderApp();
  })();
});
>>>>>>> a5e7a3934e2371cd3eb535a7bddd08bd9cad1b2c
