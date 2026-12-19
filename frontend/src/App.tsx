import React, { useEffect, useState } from 'react';
import { apiRequest, type UserRole } from './api';
import { Icon } from './Icons';

type NavTab =
  | 'dashboard'
  | 'apply'
  | 'applications'
  | 'portal'
  | 'centres'
  | 'scanning'
  | 'review'
  | 'keys'
  | 'objections'
  | 'results'
  | 'merit'
  | 'qr'
  | 'notifications'
  | 'simulator'
  | 'traces';

interface AuthUser {
  id?: string;
  name: string;
  email?: string;
  role: UserRole;
}

interface CandidateInfo {
  id: string;
  applicationNo: string;
  name: string;
  email: string;
  phone?: string;
  dob?: string;
  status: string;
  photoVersion: number;
  applicationTime?: string;
  districtPref1?: string;
  districtPref2?: string;
  districtPref3?: string;
  needsGroundFloor?: boolean;
  needsScribe?: boolean;
}

interface AdmitCardData {
  id: string;
  centreCode: string;
  shiftId: string;
  seatNumber: number;
  version: number;
  qrToken: string;
  photoVersion: number;
  status: string;
  invalidatedReason?: string | null;
}

interface AdmitStatusResponse {
  candidateId: string;
  allocated: boolean;
  allocation?: {
    seatNumber: number;
    isGroundFloor: boolean;
    hasScribe: boolean;
    centre?: { centreCode: string; name: string };
    shift?: { id: string; name: string; examDate: string };
  } | null;
  latestCard?: AdmitCardData | null;
}

interface ResultRecord {
  candidateId: string;
  applicationNo: string;
  shiftId: string;
  rawMarks: number;
  previousRawMarks?: number | null;
  normalisedMarks: number;
  previousNormalised?: number | null;
  wrongCount: number;
  rank: number;
  selectedPost?: string | null;
  departmentId?: string | null;
  keyVersion: number;
  normalisationVersion: number;
  sheetImageKey: string;
  revision: number;
  reason: string;
}

interface QrResultData {
  valid: boolean;
  status: string;
  applicationNo?: string;
  centreCode?: string;
  shiftId?: string;
  seatNumber?: number;
  version?: number;
  reason?: string | null;
  error?: string;
}

interface TraceItem {
  correlationId: string;
  service: string;
  stage: string;
  message: string;
  timestamp: string;
}

const DISTRICTS = Array.from({ length: 10 }, (_, i) => `DIST-${String(i + 1).padStart(2, '0')}`);

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  group: string;
  icon: Parameters<typeof Icon>[0]['name'];
  roles: UserRole[];
}> = [
  { id: 'dashboard', label: 'Dashboard Overview', group: 'Overview', icon: 'dashboard', roles: ['ADMIN', 'EXPERT', 'HUB_OPERATOR', 'DEPARTMENT', 'CANDIDATE'] },
  { id: 'apply', label: 'New Application (Form)', group: 'Applications', icon: 'filePlus', roles: ['ADMIN', 'CANDIDATE'] },
  { id: 'applications', label: 'Applications Directory', group: 'Applications', icon: 'users', roles: ['ADMIN'] },
  { id: 'portal', label: 'Admit Card & Fees', group: 'Applications', icon: 'badge', roles: ['ADMIN', 'CANDIDATE'] },
  { id: 'centres', label: 'Centres & Seat Allocation', group: 'Examination', icon: 'building', roles: ['ADMIN'] },
  { id: 'scanning', label: 'OMR Batch Upload (Form)', group: 'Examination', icon: 'upload', roles: ['ADMIN', 'HUB_OPERATOR'] },
  { id: 'review', label: 'Review Queue (Table)', group: 'Examination', icon: 'clipboard', roles: ['ADMIN', 'HUB_OPERATOR', 'EXPERT'] },
  { id: 'keys', label: 'Publish Answer Key (Form)', group: 'Evaluation', icon: 'key', roles: ['ADMIN', 'EXPERT'] },
  { id: 'objections', label: 'Objections & Refunds (Table)', group: 'Evaluation', icon: 'alert', roles: ['ADMIN', 'EXPERT'] },
  { id: 'results', label: 'Result Lookup & Objection', group: 'Results', icon: 'search', roles: ['ADMIN', 'CANDIDATE'] },
  { id: 'merit', label: 'Merit List (Table)', group: 'Results', icon: 'award', roles: ['ADMIN', 'EXPERT', 'DEPARTMENT'] },
  { id: 'qr', label: 'QR Verification', group: 'Results', icon: 'shield', roles: ['ADMIN', 'CANDIDATE', 'HUB_OPERATOR'] },
  { id: 'notifications', label: 'SMS & Dept Webhooks', group: 'Operations', icon: 'bell', roles: ['ADMIN', 'DEPARTMENT'] },
  { id: 'simulator', label: 'Simulator & Virtual Clock', group: 'System', icon: 'sliders', roles: ['ADMIN'] },
  { id: 'traces', label: 'Live Event Trace Log', group: 'System', icon: 'activity', roles: ['ADMIN'] }
];

export function App() {
  // Authentication state (Login / Sign Up screen when null)
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [token, setToken] = useState<string>('');
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [signupName, setSignupName] = useState('');
  const [signupEmail, setSignupEmail] = useState('');
  const [signupPassword, setSignupPassword] = useState('');
  const [signupRole, setSignupRole] = useState<UserRole>('CANDIDATE');

  const [activeTab, setActiveTab] = useState<NavTab>('dashboard');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [candidate, setCandidate] = useState<CandidateInfo | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const [clockIso, setClockIso] = useState<string>('');
  const [traces, setTraces] = useState<TraceItem[]>([]);

  // New Candidate Application form (empty by default)
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [dob, setDob] = useState('');
  const [pref1, setPref1] = useState('');
  const [pref2, setPref2] = useState('');
  const [pref3, setPref3] = useState('');
  const [needsGroundFloor, setNeedsGroundFloor] = useState(false);
  const [needsScribe, setNeedsScribe] = useState(false);
  const [feeWaiver, setFeeWaiver] = useState(false);

  // Candidate Portal
  const [loginAppNo, setLoginAppNo] = useState('');
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [admitStatus, setAdmitStatus] = useState<AdmitStatusResponse | null>(null);

  // Result Lookup, Objection, QR
  const [lookupAppNo, setLookupAppNo] = useState('');
  const [resultData, setResultData] = useState<ResultRecord | null>(null);
  const [objQuestionNo, setObjQuestionNo] = useState('');
  const [objClaimedOpt, setObjClaimedOpt] = useState('');
  const [objReason, setObjReason] = useState('');
  const [qrInput, setQrInput] = useState('');
  const [qrResult, setQrResult] = useState<QrResultData | null>(null);

  // Admin / Table datasets
  const [appDirectory, setAppDirectory] = useState<{
    candidates: CandidateInfo[];
    totalCount: number;
    paidCount: number;
    pendingCount: number;
  }>({ candidates: [], totalCount: 0, paidCount: 0, pendingCount: 0 });
  const [allocStats, setAllocStats] = useState<Record<string, number> | null>(null);
  const [scoringStats, setScoringStats] = useState<Record<string, unknown> | null>(null);
  const [centres, setCentres] = useState<Array<Record<string, unknown>>>([]);
  const [shifts, setShifts] = useState<Array<Record<string, unknown>>>([]);
  const [reviewQueue, setReviewQueue] = useState<Array<Record<string, unknown>>>([]);
  const [objections, setObjections] = useState<Array<Record<string, unknown>>>([]);
  const [meritEntries, setMeritEntries] = useState<Array<Record<string, unknown>>>([]);
  const [notifyStats, setNotifyStats] = useState<Record<string, unknown> | null>(null);
  const [simConfig, setSimConfig] = useState<{
    payment: { simulateTimeout: boolean; duplicateCallback: boolean };
    sms: { dropRate: number; forceOutage: boolean };
    departments: { downDepartmentIds: string[] };
  } | null>(null);
  const [simLedger, setSimLedger] = useState<Record<string, unknown> | null>(null);

  // Form States
  const [clockInput, setClockInput] = useState('');
  const [keyShift, setKeyShift] = useState('');
  const [keyNotes, setKeyNotes] = useState('');
  const [keyIsFinal, setKeyIsFinal] = useState(false);
  const [dropQNo, setDropQNo] = useState('');
  const [hubBatchKey, setHubBatchKey] = useState('');
  const [hubCandAppNo, setHubCandAppNo] = useState('');
  const [hubShift, setHubShift] = useState('');
  const [hubUnreadable, setHubUnreadable] = useState(false);
  const [hubCorrupt, setHubCorrupt] = useState(false);
  const [reviewAnswersInput, setReviewAnswersInput] = useState<Record<string, string>>({});

  async function refreshClock() {
    try {
      const res = await apiRequest<{ now: string }>('/api/read/clock');
      setClockIso(res.now);
    } catch {
      // ignore
    }
  }

  async function loadDashboardData(authToken: string, userRole: UserRole) {
    try {
      const [cData, aStats, sStats, objData, nStats, simC, simL] = await Promise.all([
        apiRequest<{ centres: Array<Record<string, unknown>>; shifts: Array<Record<string, unknown>> }>('/api/allocation/centres'),
        apiRequest<Record<string, number>>('/api/allocation/stats'),
        apiRequest<Record<string, unknown>>('/api/scoring/stats'),
        apiRequest<{ objections: Array<Record<string, unknown>> }>('/api/scoring/objections'),
        apiRequest<Record<string, unknown>>('/api/notify/stats'),
        apiRequest<{
          payment: { simulateTimeout: boolean; duplicateCallback: boolean };
          sms: { dropRate: number; forceOutage: boolean };
          departments: { downDepartmentIds: string[] };
        }>('/sim/config'),
        apiRequest<Record<string, unknown>>('/sim/ledger')
      ]);
      setCentres(cData.centres.slice(0, 25));
      setShifts(cData.shifts ?? []);
      setAllocStats(aStats);
      setScoringStats(sStats);
      setObjections(objData.objections);
      setNotifyStats(nStats);
      setSimConfig(simC);
      setSimLedger(simL);

      if (userRole === 'ADMIN') {
        const dir = await apiRequest<{
          candidates: CandidateInfo[];
          totalCount: number;
          paidCount: number;
          pendingCount: number;
        }>('/api/identity/candidates?limit=100', { token: authToken }).catch(() => ({
          candidates: [],
          totalCount: 0,
          paidCount: 0,
          pendingCount: 0
        }));
        setAppDirectory(dir);
      }

      if (userRole === 'ADMIN' || userRole === 'EXPERT' || userRole === 'HUB_OPERATOR') {
        const rq = await apiRequest<{ sheets: Array<Record<string, unknown>> }>('/api/scoring/review-queue', {
          token: authToken
        }).catch(() => ({ sheets: [] }));
        setReviewQueue(rq.sheets);
      }

      try {
        const m = await apiRequest<{ entries: Array<Record<string, unknown>> }>('/api/read/merit?limit=100');
        setMeritEntries(m.entries);
      } catch {
        setMeritEntries([]);
      }
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    void refreshClock();
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${wsProto}//${window.location.host}/ws`);
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as { type: string; data: TraceItem };
        if (msg.type === 'TRACE') {
          setTraces((prev) => [msg.data, ...prev].slice(0, 60));
        }
      } catch {
        // ignore
      }
    };
    return () => ws.close();
  }, []);

  async function handleLoginSubmit(e: React.FormEvent) {
    e.preventDefault();
    setStatusMsg(null);
    if (!loginEmail.trim() || !loginPassword) {
      setStatusMsg({ type: 'error', text: 'Please enter email and password.' });
      return;
    }
    try {
      const res = await apiRequest<{ token: string; user: AuthUser; candidate?: CandidateInfo | null }>(
        '/api/identity/auth/login',
        {
          method: 'POST',
          body: JSON.stringify({ email: loginEmail.trim(), password: loginPassword })
        }
      );
      setToken(res.token);
      setAuthUser(res.user);
      setCandidate(res.candidate ?? null);
      setLoginEmail('');
      setLoginPassword('');
      setActiveTab('dashboard');
      await loadDashboardData(res.token, res.user.role);
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handleSignupSubmit(e: React.FormEvent) {
    e.preventDefault();
    setStatusMsg(null);
    if (!signupName.trim() || !signupEmail.trim() || signupPassword.length < 6) {
      setStatusMsg({ type: 'error', text: 'Enter name, valid email, and password (at least 6 characters).' });
      return;
    }
    try {
      const res = await apiRequest<{ token: string; user: AuthUser; candidate?: CandidateInfo | null }>(
        '/api/identity/auth/signup',
        {
          method: 'POST',
          body: JSON.stringify({
            name: signupName.trim(),
            email: signupEmail.trim(),
            password: signupPassword,
            role: signupRole
          })
        }
      );
      setToken(res.token);
      setAuthUser(res.user);
      setCandidate(res.candidate ?? null);
      setSignupName('');
      setSignupEmail('');
      setSignupPassword('');
      setActiveTab(res.user.role === 'CANDIDATE' ? 'apply' : 'dashboard');
      await loadDashboardData(res.token, res.user.role);
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handleDemoRoleLogin(targetRole: UserRole) {
    setStatusMsg(null);
    try {
      const res = await apiRequest<{ token: string }>('/api/identity/auth/demo-login', {
        method: 'POST',
        body: JSON.stringify({ role: targetRole })
      });
      const userObj: AuthUser = { name: `${targetRole} Account`, role: targetRole };
      setToken(res.token);
      setAuthUser(userObj);
      setCandidate(null);
      setActiveTab('dashboard');
      await loadDashboardData(res.token, targetRole);
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  function handleLogout() {
    setAuthUser(null);
    setToken('');
    setCandidate(null);
    setAdmitStatus(null);
    setResultData(null);
    setQrResult(null);
    setStatusMsg(null);
  }

  async function handleApply(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !email.trim() || !phone.trim() || !dob || !pref1 || !pref2 || !pref3) {
      setStatusMsg({ type: 'error', text: 'Please fill in all fields before submitting.' });
      return;
    }
    if (!/^\d{10}$/.test(phone.trim())) {
      setStatusMsg({ type: 'error', text: 'Phone number must be exactly 10 digits.' });
      return;
    }
    if (new Set([pref1, pref2, pref3]).size < 3) {
      setStatusMsg({ type: 'error', text: 'Please select 3 distinct district preferences.' });
      return;
    }

    try {
      const res = await apiRequest<{ candidate: CandidateInfo; token: string }>('/api/identity/candidates', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          email: email.trim(),
          phone: phone.trim(),
          dob,
          districtPref1: pref1,
          districtPref2: pref2,
          districtPref3: pref3,
          needsGroundFloor,
          needsScribe,
          feeWaiverEligible: feeWaiver
        })
      });
      setCandidate(res.candidate);
      if (authUser?.role === 'CANDIDATE') {
        setToken(res.token);
      }
      setAdmitStatus(null);
      setName('');
      setEmail('');
      setPhone('');
      setDob('');
      setPref1('');
      setPref2('');
      setPref3('');
      setNeedsGroundFloor(false);
      setNeedsScribe(false);
      setFeeWaiver(false);
      setStatusMsg({
        type: 'ok',
        text: `Application submitted. Application Number: ${res.candidate.applicationNo}`
      });
      if (authUser) await loadDashboardData(token, authUser.role);
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handleCandidateLoad(e: React.FormEvent) {
    e.preventDefault();
    if (!loginAppNo.trim()) return;
    try {
      const res = await apiRequest<{ token: string; candidate?: CandidateInfo | null }>(
        '/api/identity/auth/demo-login',
        { method: 'POST', body: JSON.stringify({ role: 'CANDIDATE', applicationNo: loginAppNo.trim() }) }
      );
      if (!res.candidate) {
        setStatusMsg({ type: 'error', text: `No candidate found with Application No ${loginAppNo.trim()}` });
        return;
      }
      setCandidate(res.candidate);
      if (authUser?.role === 'CANDIDATE') setToken(res.token);
      setAdmitStatus(null);
      setLoginAppNo('');
      setStatusMsg({ type: 'ok', text: `Loaded candidate ${res.candidate.name} (${res.candidate.applicationNo})` });
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handlePayFee() {
    if (!candidate) return;
    try {
      const res = await apiRequest<{ payment: { status: string }; idempotentHit?: boolean }>(
        '/api/identity/payments/initiate',
        {
          method: 'POST',
          token,
          body: JSON.stringify({ candidateId: candidate.id, purpose: 'EXAM_FEE', referenceId: 'EXAM' })
        }
      );
      setCandidate({ ...candidate, status: 'FEE_PAID' });
      setStatusMsg({
        type: 'ok',
        text: `Payment ${res.payment.status}${res.idempotentHit ? ' (already paid; duplicate charge prevented)' : ''}`
      });
      if (authUser) await loadDashboardData(token, authUser.role);
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handlePhotoUpdate(e: React.FormEvent) {
    e.preventDefault();
    if (!candidate || !photoFile) {
      setStatusMsg({ type: 'error', text: 'Select an image file before updating photo.' });
      return;
    }
    try {
      const formData = new FormData();
      formData.append('photo', photoFile);
      const res = await apiRequest<{ candidate: CandidateInfo; message: string }>(
        `/api/identity/candidates/${candidate.id}/photo`,
        { method: 'POST', token, body: formData }
      );
      setCandidate(res.candidate);
      setPhotoFile(null);
      setStatusMsg({ type: 'ok', text: res.message });
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handleCheckAdmit() {
    if (!candidate) return;
    try {
      const data = await apiRequest<AdmitStatusResponse>(
        `/api/allocation/admit-cards/${candidate.id}/status`,
        { token }
      );
      setAdmitStatus(data);
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handleDownloadAdmitPdf() {
    if (!candidate) return;
    try {
      const res = await fetch(`/api/allocation/admit-cards/${candidate.id}/download`, {
        headers: { authorization: `Bearer ${token}` }
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as { error?: string };
        throw new Error(err.error ?? `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      window.open(URL.createObjectURL(blob), '_blank', 'noopener');
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handleLookupResult(e: React.FormEvent) {
    e.preventDefault();
    if (!lookupAppNo.trim()) return;
    try {
      const res = await apiRequest<ResultRecord>(`/api/read/results/${encodeURIComponent(lookupAppNo.trim())}`);
      setResultData(res);
      setStatusMsg({ type: 'ok', text: `Loaded result for ${res.applicationNo}` });
    } catch (err) {
      setResultData(null);
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handleFileObjection(e: React.FormEvent) {
    e.preventDefault();
    if (!candidate || !objQuestionNo || !objClaimedOpt || !objReason.trim()) {
      setStatusMsg({ type: 'error', text: 'Complete all objection fields first.' });
      return;
    }
    try {
      const created = await apiRequest<{ objection: { id: string } }>('/api/scoring/objections', {
        method: 'POST',
        token,
        body: JSON.stringify({
          candidateId: candidate.id,
          shiftId: resultData?.shiftId ?? 'SHIFT-1',
          questionNo: Number(objQuestionNo),
          claimedOption: objClaimedOpt,
          reason: objReason.trim()
        })
      });
      await apiRequest('/api/identity/payments/initiate', {
        method: 'POST',
        token,
        body: JSON.stringify({ candidateId: candidate.id, purpose: 'OBJECTION_FEE', referenceId: created.objection.id })
      });
      setObjQuestionNo('');
      setObjClaimedOpt('');
      setObjReason('');
      setStatusMsg({ type: 'ok', text: 'Objection filed and ₹100 fee paid.' });
      if (authUser) await loadDashboardData(token, authUser.role);
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handleVerifyQr(e: React.FormEvent) {
    e.preventDefault();
    if (!qrInput.trim()) return;
    try {
      const res = await apiRequest<QrResultData>(`/api/read/qr/${encodeURIComponent(qrInput.trim())}`);
      setQrResult(res);
    } catch (err) {
      setQrResult({ valid: false, status: 'INVALID', error: (err as Error).message });
    }
  }

  async function runAction(url: string, body: unknown = {}, method = 'POST') {
    try {
      await apiRequest<Record<string, unknown>>(url, {
        method,
        token,
        body: method === 'GET' ? undefined : JSON.stringify(body)
      });
      setStatusMsg({ type: 'ok', text: `Action completed: ${url}` });
      if (authUser) {
        await Promise.all([loadDashboardData(token, authUser.role), refreshClock()]);
      }
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handlePublishKey(e: React.FormEvent) {
    e.preventDefault();
    if (!keyShift || !keyNotes.trim()) {
      setStatusMsg({ type: 'error', text: 'Select a Shift and enter Revision Notes.' });
      return;
    }
    const droppedNo = dropQNo ? Number(dropQNo) : null;
    const questions = Array.from({ length: 150 }, (_, idx) => ({
      questionNo: idx + 1,
      correctOptions: [['A', 'B', 'C', 'D'][idx % 4]],
      isDropped: droppedNo === idx + 1
    }));
    await runAction('/api/scoring/keys', { shiftId: keyShift, isFinal: keyIsFinal, questions, changeNotes: keyNotes.trim() });
    setKeyShift('');
    setKeyNotes('');
    setDropQNo('');
    setKeyIsFinal(false);
  }

  async function handleHubUpload(e: React.FormEvent) {
    e.preventDefault();
    if (!hubBatchKey.trim() || !hubCandAppNo.trim() || !hubShift) {
      setStatusMsg({ type: 'error', text: 'Fill Batch Key, Application Number, and Shift.' });
      return;
    }
    const authRes = await apiRequest<{ candidate?: { id: string; applicationNo: string } | null }>(
      '/api/identity/auth/demo-login',
      { method: 'POST', body: JSON.stringify({ role: 'CANDIDATE', applicationNo: hubCandAppNo.trim() }) }
    );
    if (!authRes.candidate) {
      setStatusMsg({ type: 'error', text: `Candidate ${hubCandAppNo.trim()} not found.` });
      return;
    }
    const answers = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [String(i + 1), ['A', 'B', 'C', 'D'][i % 4]]));
    await runAction('/api/scoring/batches/upload-chunk', {
      batchKey: hubBatchKey.trim(),
      hubId: 'HUB-01',
      chunkIndex: 0,
      totalChunks: 1,
      sheets: [
        {
          candidateId: authRes.candidate.id,
          applicationNo: authRes.candidate.applicationNo,
          shiftId: hubShift,
          answers,
          unreadable: hubUnreadable,
          corrupt: hubCorrupt
        }
      ]
    });
    setHubBatchKey('');
    setHubCandAppNo('');
    setHubShift('');
    setHubUnreadable(false);
    setHubCorrupt(false);
  }

  // --- LOGIN / SIGN UP VIEW ---
  if (!authUser) {
    return (
      <div className="auth-shell">
        <div className="auth-card">
          <div className="auth-brand">
            <span className="brand-pill">PARIKSHAHUB</span>
            <h1>Examination Portal</h1>
            <p>Saptagiri State Recruitment Board</p>
          </div>

          <div className="auth-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={authMode === 'login'}
              className={`auth-tab ${authMode === 'login' ? 'active' : ''}`}
              onClick={() => {
                setAuthMode('login');
                setStatusMsg(null);
              }}
            >
              Sign In
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authMode === 'signup'}
              className={`auth-tab ${authMode === 'signup' ? 'active' : ''}`}
              onClick={() => {
                setAuthMode('signup');
                setStatusMsg(null);
              }}
            >
              Create Account
            </button>
          </div>

          {statusMsg && (
            <div role="status" aria-live="polite" className={`status-banner ${statusMsg.type}`}>
              {statusMsg.text}
            </div>
          )}

          {authMode === 'login' ? (
            <form onSubmit={handleLoginSubmit} autoComplete="off">
              <div className="form-group">
                <label htmlFor="login-email">Email Address</label>
                <input
                  id="login-email"
                  type="email"
                  placeholder="Enter your email"
                  autoComplete="off"
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label htmlFor="login-pw">Password</label>
                <input
                  id="login-pw"
                  type="password"
                  placeholder="Enter your password"
                  autoComplete="off"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  required
                />
              </div>
              <button type="submit" className="primary" style={{ width: '100%' }}>
                Sign In
              </button>
            </form>
          ) : (
            <form onSubmit={handleSignupSubmit} autoComplete="off">
              <div className="form-group">
                <label htmlFor="signup-name">Full Name</label>
                <input
                  id="signup-name"
                  placeholder="Enter your full name"
                  autoComplete="off"
                  value={signupName}
                  onChange={(e) => setSignupName(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label htmlFor="signup-email">Email Address</label>
                <input
                  id="signup-email"
                  type="email"
                  placeholder="Enter email address"
                  autoComplete="off"
                  value={signupEmail}
                  onChange={(e) => setSignupEmail(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label htmlFor="signup-pw">Password (min 6 characters)</label>
                <input
                  id="signup-pw"
                  type="password"
                  minLength={6}
                  placeholder="Create a password"
                  autoComplete="off"
                  value={signupPassword}
                  onChange={(e) => setSignupPassword(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label htmlFor="signup-role">Account Role</label>
                <select id="signup-role" value={signupRole} onChange={(e) => setSignupRole(e.target.value as UserRole)}>
                  <option value="CANDIDATE">Candidate</option>
                  <option value="ADMIN">Board Administration</option>
                  <option value="EXPERT">Subject Expert</option>
                  <option value="HUB_OPERATOR">Scanning Hub Operator</option>
                  <option value="DEPARTMENT">Recruiting Department</option>
                </select>
              </div>
              <button type="submit" className="primary" style={{ width: '100%' }}>
                Create Account
              </button>
            </form>
          )}

          <div className="demo-access-box">
            <p>Quick Demo Role Access (for evaluation)</p>
            <div className="btn-row">
              {(['ADMIN', 'CANDIDATE', 'EXPERT', 'HUB_OPERATOR', 'DEPARTMENT'] as UserRole[]).map((r) => (
                <button key={r} type="button" className="sm" onClick={() => void handleDemoRoleLogin(r)}>
                  {r}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // --- AUTHENTICATED DASHBOARD SHELL ---
  const visibleNav = NAV_ITEMS.filter((item) => item.roles.includes(authUser.role));
  const groups = Array.from(new Set(visibleNav.map((i) => i.group)));
  const notifySummary = (notifyStats?.summary ?? {}) as Record<string, number>;
  const deptDeliveries = (notifyStats?.departmentDeliveries ?? []) as Array<Record<string, unknown>>;

  return (
    <div>
      <header className="app-header">
        <div className="header-left">
          <button
            type="button"
            className="icon-btn"
            aria-label="Toggle sidebar"
            onClick={() => setSidebarOpen((v) => !v)}
          >
            <Icon name="menu" size={18} />
          </button>
          <div className="brand-mark">
            <span className="brand-pill">PARIKSHAHUB</span>
            <span>Administration &amp; Exam Portal</span>
          </div>
          <span className="header-subtitle">Saptagiri State Recruitment Board</span>
        </div>

        <div className="header-right">
          <span className="clock-pill" title="Virtual System Clock">
            <Icon name="clock" size={14} />
            {clockIso ? clockIso.slice(0, 19).replace('T', ' ') : 'Live'}
          </span>
          <span className="user-chip">
            {authUser.name} ({authUser.role})
          </span>
          <button type="button" className="icon-btn" onClick={handleLogout} title="Sign Out">
            <Icon name="logout" size={16} />
            <span>Sign Out</span>
          </button>
        </div>
      </header>

      <div className="app-layout">
        <nav className={`app-sidebar ${sidebarOpen ? '' : 'collapsed'}`} aria-label="Main Navigation">
          {groups.map((group) => (
            <React.Fragment key={group}>
              <div className="nav-group-label">{group}</div>
              {visibleNav
                .filter((i) => i.group === group)
                .map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={activeTab === item.id ? 'page' : undefined}
                    className={`nav-link ${activeTab === item.id ? 'active' : ''}`}
                    onClick={() => {
                      setActiveTab(item.id);
                      setStatusMsg(null);
                    }}
                  >
                    <Icon name={item.icon} size={16} />
                    <span>{item.label}</span>
                  </button>
                ))}
            </React.Fragment>
          ))}
        </nav>

        <main className="app-main">
          {statusMsg && (
            <div role="status" aria-live="polite" className={`status-banner ${statusMsg.type}`}>
              {statusMsg.text}
            </div>
          )}

          {/* PAGE: DASHBOARD OVERVIEW */}
          {activeTab === 'dashboard' && (
            <>
              <div className="page-header">
                <div>
                  <h2>Administration Overview</h2>
                  <p>Live summary of applications, seat allocations, admit cards, and scoring progress.</p>
                </div>
                <button type="button" className="primary sm" onClick={() => void loadDashboardData(token, authUser.role)}>
                  Refresh Summary
                </button>
              </div>

              <div className="kpi-grid">
                <div className="kpi-card">
                  <div className="kpi-icon-circle blue"><Icon name="users" size={20} /></div>
                  <div className="kpi-body">
                    <span className="kpi-label">Total Applications</span>
                    <span className="kpi-num">{appDirectory.totalCount || allocStats?.candidatesCount || 0}</span>
                    <span className="kpi-sub">Paid: {appDirectory.paidCount || allocStats?.candidatesCount || 0} · Pending: {appDirectory.pendingCount || 0}</span>
                  </div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-icon-circle green"><Icon name="check" size={20} /></div>
                  <div className="kpi-body">
                    <span className="kpi-label">Valid Admit Cards</span>
                    <span className="kpi-num">{allocStats?.validCardsCount ?? 0}</span>
                    <span className="kpi-sub">Allocated Seats: {allocStats?.allocatedCount ?? 0}</span>
                  </div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-icon-circle cyan"><Icon name="award" size={20} /></div>
                  <div className="kpi-body">
                    <span className="kpi-label">Scored OMR Sheets</span>
                    <span className="kpi-num">{String(scoringStats?.scoredSheets ?? 0)}</span>
                    <span className="kpi-sub">Published Merit: {meritEntries.length}</span>
                  </div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-icon-circle amber"><Icon name="alert" size={20} /></div>
                  <div className="kpi-body">
                    <span className="kpi-label">Review &amp; Objections</span>
                    <span className="kpi-num">{reviewQueue.length} / {objections.length}</span>
                    <span className="kpi-sub">Pending review / Filed objections</span>
                  </div>
                </div>
              </div>

              <section className="card">
                <div className="card-header">
                  <h3>Exam Shifts Summary</h3>
                  <div className="btn-row">
                    {authUser.role === 'ADMIN' && (
                      <button type="button" className="sm" onClick={() => setActiveTab('applications')}>
                        View Applications Table
                      </button>
                    )}
                    <button type="button" className="primary sm" onClick={() => setActiveTab('apply')}>
                      New Application Form
                    </button>
                  </div>
                </div>
                <div tabIndex={0} role="region" aria-labelledby="shifts-cap" className="table-wrapper">
                  <table>
                    <caption id="shifts-cap" style={{ display: 'none' }}>Exam Shifts</caption>
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Shift ID</th>
                        <th>Schedule</th>
                        <th>Exam Date</th>
                        <th>Centres</th>
                        <th>Allocated</th>
                        <th>Admit Cards</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(shifts.length > 0
                        ? shifts
                        : [
                            { id: 'SHIFT-1', name: 'Day 1 Morning (09:30 - 12:00)', examDate: '2026-12-26' },
                            { id: 'SHIFT-2', name: 'Day 1 Afternoon (14:30 - 17:00)', examDate: '2026-12-26' },
                            { id: 'SHIFT-3', name: 'Day 2 Morning (09:30 - 12:00)', examDate: '2026-12-27' }
                          ]
                      ).map((s, idx) => (
                        <tr key={String(s.id)}>
                          <td>{idx + 1}</td>
                          <td data-label="Shift ID"><strong>{String(s.id)}</strong></td>
                          <td data-label="Schedule">{String(s.name)}</td>
                          <td data-label="Exam Date">{String(s.examDate)}</td>
                          <td data-label="Centres">{centres.length || 60}</td>
                          <td data-label="Allocated">{allocStats?.allocatedCount ?? 0}</td>
                          <td data-label="Admit Cards"><span className="badge ok">{allocStats?.validCardsCount ?? 0}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}

          {/* PAGE: NEW APPLICATION (DEDICATED FORM PAGE) */}
          {activeTab === 'apply' && (
            <>
              <div className="page-header">
                <div>
                  <h2>New Candidate Application</h2>
                  <p>Fill out all candidate details and district preferences to submit an application.</p>
                </div>
                {authUser.role === 'ADMIN' && (
                  <button type="button" className="sm" onClick={() => setActiveTab('applications')}>
                    View All Applications Table
                  </button>
                )}
              </div>

              <section className="card" style={{ maxWidth: '640px' }}>
                <form onSubmit={handleApply} autoComplete="off">
                  <div className="form-group">
                    <label htmlFor="cand-name">Full Name</label>
                    <input id="cand-name" placeholder="Enter full name" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} required />
                  </div>
                  <div className="form-group">
                    <label htmlFor="cand-email">Email Address</label>
                    <input id="cand-email" type="email" placeholder="Enter email address" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} required />
                  </div>
                  <div className="form-group">
                    <label htmlFor="cand-phone">Phone Number (10 digits)</label>
                    <input id="cand-phone" inputMode="numeric" pattern="\d{10}" placeholder="Enter 10-digit mobile number" autoComplete="off" value={phone} onChange={(e) => setPhone(e.target.value)} required />
                  </div>
                  <div className="form-group">
                    <label htmlFor="cand-dob">Date of Birth</label>
                    <input id="cand-dob" type="date" autoComplete="off" value={dob} onChange={(e) => setDob(e.target.value)} required />
                  </div>
                  <div className="form-group">
                    <label htmlFor="pref1">District Preference 1</label>
                    <select id="pref1" value={pref1} onChange={(e) => setPref1(e.target.value)} required>
                      <option value="">-- Select District --</option>
                      {DISTRICTS.map((d) => <option key={d} value={d}>{d}</option>)}
                    </select>
                  </div>
                  <div className="form-group">
                    <label htmlFor="pref2">District Preference 2</label>
                    <select id="pref2" value={pref2} onChange={(e) => setPref2(e.target.value)} required>
                      <option value="">-- Select District --</option>
                      {DISTRICTS.map((d) => <option key={d} value={d}>{d}</option>)}
                    </select>
                  </div>
                  <div className="form-group">
                    <label htmlFor="pref3">District Preference 3</label>
                    <select id="pref3" value={pref3} onChange={(e) => setPref3(e.target.value)} required>
                      <option value="">-- Select District --</option>
                      {DISTRICTS.map((d) => <option key={d} value={d}>{d}</option>)}
                    </select>
                  </div>
                  <div className="checkbox-row">
                    <input id="gf" type="checkbox" checked={needsGroundFloor} onChange={(e) => setNeedsGroundFloor(e.target.checked)} />
                    <label htmlFor="gf">Disability: Ground-floor seat required</label>
                  </div>
                  <div className="checkbox-row">
                    <input id="scribe" type="checkbox" checked={needsScribe} onChange={(e) => setNeedsScribe(e.target.checked)} />
                    <label htmlFor="scribe">Scribe assistance required</label>
                  </div>
                  <div className="checkbox-row">
                    <input id="waiver" type="checkbox" checked={feeWaiver} onChange={(e) => setFeeWaiver(e.target.checked)} />
                    <label htmlFor="waiver">Eligible for full ₹500 fee waiver</label>
                  </div>
                  <button type="submit" className="primary">Submit Application</button>
                </form>
              </section>
            </>
          )}

          {/* PAGE: APPLICATIONS DIRECTORY (DEDICATED TABLE PAGE) */}
          {activeTab === 'applications' && (
            <>
              <div className="page-header">
                <div>
                  <h2>Applications Directory</h2>
                  <p>
                    Total Registered: <strong>{appDirectory.totalCount}</strong> · Fee Paid:{' '}
                    <strong>{appDirectory.paidCount}</strong> · Pending Fee:{' '}
                    <strong>{appDirectory.pendingCount}</strong>
                  </p>
                </div>
                <div className="btn-row">
                  <button type="button" className="sm" onClick={() => void loadDashboardData(token, authUser.role)}>
                    Refresh Table
                  </button>
                  <button type="button" className="primary sm" onClick={() => setActiveTab('apply')}>
                    Add New Application
                  </button>
                </div>
              </div>

              <section className="card">
                <div tabIndex={0} role="region" aria-labelledby="app-dir-cap" className="table-wrapper">
                  <table>
                    <caption id="app-dir-cap" style={{ display: 'none' }}>All Candidate Applications</caption>
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Application No</th>
                        <th>Full Name</th>
                        <th>Email</th>
                        <th>Phone</th>
                        <th>Preferences</th>
                        <th>Fee Status</th>
                        <th>Photo</th>
                        <th>Applied At</th>
                      </tr>
                    </thead>
                    <tbody>
                      {appDirectory.candidates.length === 0 ? (
                        <tr><td colSpan={9} className="muted">No applications found.</td></tr>
                      ) : (
                        appDirectory.candidates.map((c, idx) => (
                          <tr key={c.id}>
                            <td>{idx + 1}</td>
                            <td data-label="Application No"><strong>{c.applicationNo}</strong></td>
                            <td data-label="Full Name">{c.name}</td>
                            <td data-label="Email">{c.email}</td>
                            <td data-label="Phone">{c.phone ?? '-'}</td>
                            <td data-label="Preferences">{c.districtPref1}, {c.districtPref2}, {c.districtPref3}</td>
                            <td data-label="Fee Status">
                              <span className={`badge ${c.status === 'FEE_PAID' ? 'ok' : 'warn'}`}>{c.status}</span>
                            </td>
                            <td data-label="Photo">v{c.photoVersion}</td>
                            <td data-label="Applied At">
                              {c.applicationTime ? c.applicationTime.slice(0, 16).replace('T', ' ') : '-'}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}

          {/* PAGE: ADMIT CARD & FEES */}
          {activeTab === 'portal' && (
            <>
              <div className="page-header">
                <div>
                  <h2>Admit Card, Fee Payment &amp; Photo Update</h2>
                  <p>Load an application by Application Number to pay fees, upload a new photo, or download your Admit Card.</p>
                </div>
              </div>

              <section className="card">
                <form onSubmit={handleCandidateLoad} className="btn-row" style={{ marginBottom: '1rem' }}>
                  <div className="form-group" style={{ flex: 1, maxWidth: '340px', marginBottom: 0 }}>
                    <label htmlFor="signin-appno">Application Number</label>
                    <input id="signin-appno" placeholder="Enter Application Number" value={loginAppNo} onChange={(e) => setLoginAppNo(e.target.value)} required />
                  </div>
                  <button type="submit" className="primary" style={{ alignSelf: 'flex-end' }}>Load Candidate</button>
                </form>

                {candidate ? (
                  <>
                    <div className="kv-grid">
                      <div className="kv-item"><span className="kv-label">Candidate Name</span><span className="kv-val">{candidate.name}</span></div>
                      <div className="kv-item"><span className="kv-label">Application No</span><span className="kv-val">{candidate.applicationNo}</span></div>
                      <div className="kv-item"><span className="kv-label">Fee Status</span><span className="kv-val"><span className={`badge ${candidate.status === 'FEE_PAID' ? 'ok' : 'warn'}`}>{candidate.status}</span></span></div>
                      <div className="kv-item"><span className="kv-label">Photo Version</span><span className="kv-val">v{candidate.photoVersion}</span></div>
                    </div>

                    <div className="btn-row" style={{ marginBottom: '1rem' }}>
                      {candidate.status !== 'FEE_PAID' && (
                        <button type="button" className="primary" onClick={handlePayFee}>Pay ₹500 Exam Fee</button>
                      )}
                      <button type="button" onClick={handleCheckAdmit}>Check Admit Card Status</button>
                    </div>

                    <form onSubmit={handlePhotoUpdate} style={{ borderTop: '1px solid var(--border)', paddingTop: '0.85rem' }}>
                      <div className="form-group" style={{ maxWidth: '420px' }}>
                        <label htmlFor="photo-upload">Select New Photo (triggers urgent priority reissue)</label>
                        <input id="photo-upload" type="file" accept="image/*" onChange={(e) => setPhotoFile(e.target.files?.[0] ?? null)} required />
                      </div>
                      <button type="submit" disabled={!photoFile}>Update Photo</button>
                    </form>

                    {admitStatus && (
                      <div style={{ marginTop: '1rem' }}>
                        <h3>Admit Card Details</h3>
                        {admitStatus.allocated && admitStatus.allocation ? (
                          <>
                            <div className="kv-grid">
                              <div className="kv-item"><span className="kv-label">Card Status</span><span className="kv-val"><span className={`badge ${admitStatus.latestCard?.status === 'VALID' ? 'ok' : 'warn'}`}>{admitStatus.latestCard?.status ?? 'PENDING'}</span></span></div>
                              <div className="kv-item"><span className="kv-label">Centre</span><span className="kv-val">{admitStatus.allocation.centre?.centreCode} — {admitStatus.allocation.centre?.name}</span></div>
                              <div className="kv-item"><span className="kv-label">Shift</span><span className="kv-val">{admitStatus.allocation.shift?.name ?? admitStatus.allocation.shift?.id}</span></div>
                              <div className="kv-item"><span className="kv-label">Seat</span><span className="kv-val">#{admitStatus.allocation.seatNumber}{admitStatus.allocation.isGroundFloor ? ' (Ground Floor)' : ''}{admitStatus.allocation.hasScribe ? ' (Scribe)' : ''}</span></div>
                              {admitStatus.latestCard && (
                                <>
                                  <div className="kv-item"><span className="kv-label">Card Version</span><span className="kv-val">v{admitStatus.latestCard.version}</span></div>
                                  <div className="kv-item"><span className="kv-label">QR Token</span><span className="kv-val">{admitStatus.latestCard.qrToken}</span></div>
                                </>
                              )}
                            </div>
                            {admitStatus.latestCard?.status === 'VALID' && (
                              <div className="btn-row">
                                <button type="button" className="primary" onClick={handleDownloadAdmitPdf}>Download Admit Card PDF</button>
                                <button type="button" onClick={() => { setQrInput(admitStatus.latestCard?.qrToken ?? ''); setActiveTab('qr'); }}>Verify QR Token</button>
                              </div>
                            )}
                          </>
                        ) : (
                          <p className="muted">Seat allocation has not run for this candidate yet.</p>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <p className="muted">Enter an Application Number above or submit a new application first.</p>
                )}
              </section>
            </>
          )}

          {/* PAGE: CENTRES & ALLOCATION TABLE */}
          {activeTab === 'centres' && (
            <>
              <div className="page-header">
                <div>
                  <h2>Exam Centres &amp; Seat Allocation</h2>
                  <p>View seat capacities per centre and run deterministic allocation or surgical centre cancellation.</p>
                </div>
                <div className="btn-row">
                  <button type="button" className="primary sm" onClick={() => void runAction('/api/allocation/run')}>Run Allocation</button>
                  <button type="button" className="sm" onClick={() => void runAction('/api/allocation/admit-cards/generate-bulk')}>Bulk Generate Admit Cards</button>
                </div>
              </div>

              <section className="card">
                <div tabIndex={0} role="region" aria-labelledby="centres-cap" className="table-wrapper">
                  <table>
                    <caption id="centres-cap" style={{ display: 'none' }}>Exam Centres</caption>
                    <thead>
                      <tr>
                        <th>Centre Code</th>
                        <th>District</th>
                        <th>Capacity (Per Shift)</th>
                        <th>Allocated</th>
                        <th>Status</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {centres.map((c) => {
                        const allocs = (c.allocations as unknown[]) ?? [];
                        return (
                          <tr key={String(c.id)}>
                            <td><strong>{String(c.centreCode)}</strong></td>
                            <td data-label="District">{String(c.districtId)}</td>
                            <td data-label="Capacity">{String(c.totalSeats)} x 3 shifts</td>
                            <td data-label="Allocated">{allocs.length}</td>
                            <td data-label="Status"><span className={`badge ${c.isCancelled ? 'bad' : 'ok'}`}>{c.isCancelled ? 'CANCELLED' : 'ACTIVE'}</span></td>
                            <td data-label="Action">
                              {!c.isCancelled && (
                                <button type="button" className="danger sm" onClick={() => void runAction(`/api/allocation/centres/${String(c.id)}/cancel`, { reason: 'Controller cancellation' })}>
                                  Cancel Centre
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}

          {/* PAGE: OMR BATCH UPLOAD (FORM PAGE) */}
          {activeTab === 'scanning' && (
            <>
              <div className="page-header">
                <div>
                  <h2>OMR Batch Upload</h2>
                  <p>Upload scanned answer sheet batches from district scanning hubs.</p>
                </div>
                <button type="button" className="sm" onClick={() => setActiveTab('review')}>View Review Queue Table</button>
              </div>
              <section className="card" style={{ maxWidth: '580px' }}>
                <form onSubmit={handleHubUpload}>
                  <div className="form-group">
                    <label htmlFor="hub-batch">Batch Key</label>
                    <input id="hub-batch" placeholder="e.g. HUB01-BATCH-101" value={hubBatchKey} onChange={(e) => setHubBatchKey(e.target.value)} required />
                  </div>
                  <div className="form-group">
                    <label htmlFor="hub-app">Candidate Application Number</label>
                    <input id="hub-app" placeholder="Enter Application Number" value={hubCandAppNo} onChange={(e) => setHubCandAppNo(e.target.value)} required />
                  </div>
                  <div className="form-group">
                    <label htmlFor="hub-shift">Shift</label>
                    <select id="hub-shift" value={hubShift} onChange={(e) => setHubShift(e.target.value)} required>
                      <option value="">-- Select Shift --</option>
                      <option value="SHIFT-1">SHIFT-1</option>
                      <option value="SHIFT-2">SHIFT-2</option>
                      <option value="SHIFT-3">SHIFT-3</option>
                    </select>
                  </div>
                  <div className="checkbox-row">
                    <input id="hub-unread" type="checkbox" checked={hubUnreadable} onChange={(e) => setHubUnreadable(e.target.checked)} />
                    <label htmlFor="hub-unread">Flag as Unreadable OMR (route to Manual Review Queue)</label>
                  </div>
                  <div className="checkbox-row">
                    <input id="hub-corrupt" type="checkbox" checked={hubCorrupt} onChange={(e) => setHubCorrupt(e.target.checked)} />
                    <label htmlFor="hub-corrupt">Simulate Corrupt Image (isolate to DLQ)</label>
                  </div>
                  <button type="submit" className="primary">Upload Sheet Chunk</button>
                </form>
              </section>
            </>
          )}

          {/* PAGE: REVIEW QUEUE (TABLE PAGE) */}
          {activeTab === 'review' && (
            <>
              <div className="page-header">
                <div>
                  <h2>Manual Review &amp; Flagged Sheets</h2>
                  <p>Total flagged sheets: <strong>{reviewQueue.length}</strong>. Unresolved sheets gate final result publication.</p>
                </div>
                <button type="button" className="sm" onClick={() => void loadDashboardData(token, authUser.role)}>Refresh Queue</button>
              </div>
              <section className="card">
                <div tabIndex={0} role="region" aria-labelledby="rq-cap" className="table-wrapper">
                  <table>
                    <caption id="rq-cap" style={{ display: 'none' }}>Review Queue</caption>
                    <thead>
                      <tr>
                        <th>Application No</th>
                        <th>Shift</th>
                        <th>Status</th>
                        <th>Reason</th>
                        <th>Resolve</th>
                      </tr>
                    </thead>
                    <tbody>
                      {reviewQueue.length === 0 ? (
                        <tr><td colSpan={5} className="muted">No sheets pending manual review.</td></tr>
                      ) : (
                        reviewQueue.map((s) => {
                          const id = String(s.id);
                          return (
                            <tr key={id}>
                              <td><strong>{String(s.applicationNo)}</strong></td>
                              <td data-label="Shift">{String(s.shiftId)}</td>
                              <td data-label="Status"><span className={`badge ${s.status === 'NEEDS_REVIEW' ? 'warn' : 'bad'}`}>{String(s.status)}</span></td>
                              <td data-label="Reason">{String(s.flagReason ?? '-')}</td>
                              <td data-label="Resolve">
                                {s.status === 'NEEDS_REVIEW' && (
                                  <div className="btn-row">
                                    <input
                                      aria-label={`Q1 answer for ${String(s.applicationNo)}`}
                                      placeholder="Q1 (A-D)"
                                      style={{ width: '80px', minHeight: '32px', padding: '0.2rem' }}
                                      value={reviewAnswersInput[id] ?? ''}
                                      onChange={(e) => setReviewAnswersInput({ ...reviewAnswersInput, [id]: e.target.value.toUpperCase() })}
                                    />
                                    <button
                                      type="button"
                                      className="primary sm"
                                      disabled={!reviewAnswersInput[id]}
                                      onClick={() => void runAction(`/api/scoring/review-queue/${id}/resolve`, { answers: { '1': reviewAnswersInput[id] } })}
                                    >
                                      Resolve
                                    </button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}

          {/* PAGE: PUBLISH ANSWER KEY (FORM PAGE) */}
          {activeTab === 'keys' && (
            <>
              <div className="page-header">
                <div>
                  <h2>Publish Answer Key</h2>
                  <p>Publish versioned provisional or final answer keys per exam shift.</p>
                </div>
                <button type="button" className="sm" onClick={() => setActiveTab('objections')}>View Objections Table</button>
              </div>
              <section className="card" style={{ maxWidth: '580px' }}>
                <form onSubmit={handlePublishKey}>
                  <div className="form-group">
                    <label htmlFor="key-shift">Shift</label>
                    <select id="key-shift" value={keyShift} onChange={(e) => setKeyShift(e.target.value)} required>
                      <option value="">-- Select Shift --</option>
                      <option value="SHIFT-1">SHIFT-1</option>
                      <option value="SHIFT-2">SHIFT-2</option>
                      <option value="SHIFT-3">SHIFT-3</option>
                    </select>
                  </div>
                  <div className="form-group">
                    <label htmlFor="drop-q">Drop Question No (Optional, +1 mark to all candidates)</label>
                    <input id="drop-q" type="number" min={1} max={150} placeholder="Leave blank if none" value={dropQNo} onChange={(e) => setDropQNo(e.target.value)} />
                  </div>
                  <div className="form-group">
                    <label htmlFor="key-notes">Revision Notes</label>
                    <input id="key-notes" placeholder="Describe key version changes" value={keyNotes} onChange={(e) => setKeyNotes(e.target.value)} required />
                  </div>
                  <div className="checkbox-row">
                    <input id="key-final" type="checkbox" checked={keyIsFinal} onChange={(e) => setKeyIsFinal(e.target.checked)} />
                    <label htmlFor="key-final">Mark as FINAL Answer Key</label>
                  </div>
                  <button type="submit" className="primary">Publish Answer Key</button>
                </form>
              </section>
            </>
          )}

          {/* PAGE: OBJECTIONS & REFUNDS (TABLE PAGE) */}
          {activeTab === 'objections' && (
            <>
              <div className="page-header">
                <div>
                  <h2>Objections &amp; Refunds</h2>
                  <p>Total objections: <strong>{objections.length}</strong>. Upholding an objection triggers an automatic ₹100 refund once.</p>
                </div>
                <button type="button" className="sm" onClick={() => void loadDashboardData(token, authUser.role)}>Refresh Table</button>
              </div>
              <section className="card">
                <div tabIndex={0} role="region" aria-labelledby="obj-cap" className="table-wrapper">
                  <table>
                    <caption id="obj-cap" style={{ display: 'none' }}>Objections</caption>
                    <thead>
                      <tr>
                        <th>Shift &amp; Question</th>
                        <th>Claimed Option</th>
                        <th>Justification</th>
                        <th>Fee Paid</th>
                        <th>Status</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {objections.length === 0 ? (
                        <tr><td colSpan={6} className="muted">No objections filed yet.</td></tr>
                      ) : (
                        objections.map((o) => (
                          <tr key={String(o.id)}>
                            <td><strong>{String(o.shiftId)} Q{String(o.questionNo)}</strong></td>
                            <td data-label="Claimed Option">{String(o.claimedOption)}</td>
                            <td data-label="Justification">{String(o.reason)}</td>
                            <td data-label="Fee Paid">{o.feePaid ? 'Yes (₹100)' : 'Pending'}</td>
                            <td data-label="Status"><span className={`badge ${o.status === 'UPHELD' ? 'ok' : o.status === 'REJECTED' ? 'bad' : 'warn'}`}>{String(o.status)}</span></td>
                            <td data-label="Action">
                              {o.status === 'FILED' && (
                                <div className="btn-row">
                                  <button type="button" className="primary sm" onClick={() => void runAction(`/api/scoring/objections/${String(o.id)}/resolve`, { decision: 'UPHELD' })}>Uphold &amp; Refund</button>
                                  <button type="button" className="danger sm" onClick={() => void runAction(`/api/scoring/objections/${String(o.id)}/resolve`, { decision: 'REJECTED' })}>Reject</button>
                                </div>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}

          {/* PAGE: RESULT LOOKUP & OBJECTION */}
          {activeTab === 'results' && (
            <>
              <div className="page-header">
                <div>
                  <h2>Result Lookup &amp; Mark Breakdown</h2>
                  <p>Check published marks, ranking, version traceability, or file an answer key objection.</p>
                </div>
              </div>
              <section className="card">
                <form onSubmit={handleLookupResult} className="btn-row">
                  <div className="form-group" style={{ flex: 1, maxWidth: '340px', marginBottom: 0 }}>
                    <label htmlFor="app-lookup">Application Number</label>
                    <input id="app-lookup" placeholder="Enter Application Number" value={lookupAppNo} onChange={(e) => setLookupAppNo(e.target.value)} required />
                  </div>
                  <button type="submit" className="primary" style={{ alignSelf: 'flex-end' }}>Fetch Result</button>
                </form>

                {resultData && (
                  <div style={{ marginTop: '1rem' }}>
                    <div className="kv-grid">
                      <div className="kv-item"><span className="kv-label">Merit Rank</span><span className="kv-val">#{resultData.rank}</span></div>
                      <div className="kv-item"><span className="kv-label">Normalised Marks</span><span className="kv-val">{resultData.normalisedMarks}</span></div>
                      <div className="kv-item"><span className="kv-label">Raw Marks</span><span className="kv-val">{resultData.rawMarks} (Wrong: {resultData.wrongCount})</span></div>
                      <div className="kv-item"><span className="kv-label">Selection Status</span><span className="kv-val">{resultData.selectedPost ? <span className="badge ok">{resultData.selectedPost} ({resultData.departmentId})</span> : 'Not selected'}</span></div>
                      <div className="kv-item"><span className="kv-label">Version Trace</span><span className="kv-val">Key v{resultData.keyVersion} · Norm v{resultData.normalisationVersion} · Rev {resultData.revision}</span></div>
                      <div className="kv-item"><span className="kv-label">Sheet Reference</span><span className="kv-val">{resultData.sheetImageKey}</span></div>
                    </div>

                    {(resultData.previousRawMarks !== null && resultData.previousRawMarks !== undefined) ||
                    (resultData.previousNormalised !== null && resultData.previousNormalised !== undefined) ? (
                      <div className="status-banner ok">
                        <strong>Marks revision breakdown (Rev {resultData.revision}):</strong> {resultData.reason}. Raw: {resultData.previousRawMarks ?? resultData.rawMarks} → {resultData.rawMarks}, Normalised: {resultData.previousNormalised ?? resultData.normalisedMarks} → {resultData.normalisedMarks}.
                      </div>
                    ) : null}

                    {candidate && (
                      <form onSubmit={handleFileObjection} style={{ borderTop: '1px solid var(--border)', paddingTop: '0.85rem' }}>
                        <h3>File Question Objection (₹100, refunded if upheld)</h3>
                        <div className="grid-two">
                          <div className="form-group">
                            <label htmlFor="obj-q">Question No (1–150)</label>
                            <input id="obj-q" type="number" min={1} max={150} placeholder="e.g. 12" value={objQuestionNo} onChange={(e) => setObjQuestionNo(e.target.value)} required />
                          </div>
                          <div className="form-group">
                            <label htmlFor="obj-opt">Claimed Option</label>
                            <select id="obj-opt" value={objClaimedOpt} onChange={(e) => setObjClaimedOpt(e.target.value)} required>
                              <option value="">-- Select Option --</option>
                              {['A', 'B', 'C', 'D'].map((o) => <option key={o} value={o}>{o}</option>)}
                            </select>
                          </div>
                        </div>
                        <div className="form-group">
                          <label htmlFor="obj-reason">Evidence / Reason</label>
                          <input id="obj-reason" placeholder="Enter textbook reference or justification" value={objReason} onChange={(e) => setObjReason(e.target.value)} required />
                        </div>
                        <button type="submit" className="primary">Submit &amp; Pay ₹100 Objection Fee</button>
                      </form>
                    )}
                  </div>
                )}
              </section>
            </>
          )}

          {/* PAGE: MERIT LIST (TABLE PAGE) */}
          {activeTab === 'merit' && (
            <>
              <div className="page-header">
                <div>
                  <h2>Published Merit List</h2>
                  <p>Showing <strong>{meritEntries.length}</strong> ranked candidates.</p>
                </div>
                {authUser.role === 'ADMIN' && (
                  <div className="btn-row">
                    <button type="button" className="sm" onClick={() => void runAction('/api/scoring/score-all', { mode: 'sync' })}>Score All &amp; Normalise</button>
                    <button type="button" className="primary sm" onClick={() => void runAction('/api/scoring/publish', { reason: 'Official Publication' })}>Publish Results</button>
                    <button type="button" className="danger sm" onClick={() => void runAction('/api/read/merit/delete')}>Delete Merit List</button>
                    <button type="button" className="sm" onClick={() => void runAction('/api/read/rebuild')}>Rebuild from Events</button>
                  </div>
                )}
              </div>

              <section className="card">
                <div tabIndex={0} role="region" aria-labelledby="merit-cap" className="table-wrapper">
                  <table>
                    <caption id="merit-cap" style={{ display: 'none' }}>Merit List</caption>
                    <thead>
                      <tr>
                        <th>Rank</th>
                        <th>Application No</th>
                        <th>Shift</th>
                        <th>Raw Marks</th>
                        <th>Normalised</th>
                        <th>Wrong</th>
                        <th>Selected Post</th>
                        <th>Revision</th>
                      </tr>
                    </thead>
                    <tbody>
                      {meritEntries.length === 0 ? (
                        <tr><td colSpan={8} className="muted">No merit entries published or visible at current virtual clock time.</td></tr>
                      ) : (
                        meritEntries.map((m) => (
                          <tr key={String(m.candidateId)}>
                            <td><strong>#{String(m.rank)}</strong></td>
                            <td data-label="Application No">{String(m.applicationNo)}</td>
                            <td data-label="Shift">{String(m.shiftId)}</td>
                            <td data-label="Raw Marks">{String(m.rawMarks)}</td>
                            <td data-label="Normalised"><strong>{String(m.normalisedMarks)}</strong></td>
                            <td data-label="Wrong">{String(m.wrongCount)}</td>
                            <td data-label="Selected Post">{m.selectedPost ? <span className="badge ok">{String(m.selectedPost)}</span> : '-'}</td>
                            <td data-label="Revision">v{String(m.revision)}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}

          {/* PAGE: QR VERIFICATION */}
          {activeTab === 'qr' && (
            <>
              <div className="page-header">
                <div>
                  <h2>Public Admit Card QR Verification</h2>
                  <p>Verify whether an admit card QR token is currently valid or invalidated.</p>
                </div>
              </div>
              <section className="card" style={{ maxWidth: '640px' }}>
                <form onSubmit={handleVerifyQr} className="btn-row">
                  <div className="form-group" style={{ flex: 1, marginBottom: 0 }}>
                    <label htmlFor="qr-token">QR Token</label>
                    <input id="qr-token" placeholder="Enter QR token" value={qrInput} onChange={(e) => setQrInput(e.target.value)} required />
                  </div>
                  <button type="submit" className="primary" style={{ alignSelf: 'flex-end' }}>Verify QR</button>
                </form>
                {qrResult && (
                  <div className={`status-banner ${qrResult.valid ? 'ok' : 'error'}`} style={{ marginTop: '0.85rem' }}>
                    <strong>{qrResult.valid ? 'VALID ADMIT CARD' : `INVALID (${qrResult.status})`}</strong>
                    {qrResult.applicationNo && ` · App: ${qrResult.applicationNo} · Centre: ${qrResult.centreCode} · Shift: ${qrResult.shiftId} · Seat #${qrResult.seatNumber} (v${qrResult.version})`}
                    {(qrResult.reason || qrResult.error) && ` — ${qrResult.reason ?? qrResult.error}`}
                  </div>
                )}
              </section>
            </>
          )}

          {/* PAGE: SMS & DEPARTMENT WEBHOOKS (TABLE PAGE) */}
          {activeTab === 'notifications' && (
            <>
              <div className="page-header">
                <div>
                  <h2>SMS, WhatsApp Fallback &amp; Department Webhooks</h2>
                  <p>Track delivery confirmations, reconcile silent SMS drops, and retry failed department endpoints.</p>
                </div>
                <div className="btn-row">
                  <button type="button" className="sm" onClick={() => void runAction('/api/notify/reconcile')}>Reconcile SMS Drops</button>
                  <button type="button" className="primary sm" onClick={() => void runAction('/api/notify/departments/retry-pending')}>Retry Pending Webhooks</button>
                </div>
              </div>

              <div className="kv-grid">
                <div className="kv-item"><span className="kv-label">SMS Delivered</span><span className="kv-val">{notifySummary.smsDelivered ?? 0}</span></div>
                <div className="kv-item"><span className="kv-label">SMS Unconfirmed</span><span className="kv-val">{notifySummary.smsUnconfirmed ?? 0}</span></div>
                <div className="kv-item"><span className="kv-label">WhatsApp Fallback</span><span className="kv-val">{notifySummary.waDelivered ?? 0}</span></div>
                <div className="kv-item"><span className="kv-label">Dept Webhooks Delivered</span><span className="kv-val">{notifySummary.deptDelivered ?? 0}</span></div>
              </div>

              <section className="card">
                <div tabIndex={0} role="region" aria-labelledby="dept-cap" className="table-wrapper">
                  <table>
                    <caption id="dept-cap" style={{ display: 'none' }}>Department Deliveries</caption>
                    <thead>
                      <tr>
                        <th>Department</th>
                        <th>Revision</th>
                        <th>Status</th>
                        <th>Attempts</th>
                        <th>Last Error</th>
                      </tr>
                    </thead>
                    <tbody>
                      {deptDeliveries.length === 0 ? (
                        <tr><td colSpan={5} className="muted">No department deliveries recorded yet.</td></tr>
                      ) : (
                        deptDeliveries.map((d) => (
                          <tr key={String(d.id)}>
                            <td><strong>{String(d.departmentId)}</strong></td>
                            <td data-label="Revision">Rev {String(d.revision)}</td>
                            <td data-label="Status"><span className={`badge ${d.status === 'DELIVERED' ? 'ok' : 'warn'}`}>{String(d.status)}</span></td>
                            <td data-label="Attempts">{String(d.attempts)}</td>
                            <td data-label="Last Error">{String(d.lastError ?? 'None')}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}

          {/* PAGE: FAULT SIMULATOR & VIRTUAL CLOCK */}
          {activeTab === 'simulator' && (
            <>
              <div className="page-header">
                <div>
                  <h2>Fault Simulator &amp; Virtual Clock</h2>
                  <p>Inject external gateway/vendor failures or adjust the system virtual clock for testing.</p>
                </div>
              </div>
              <div className="grid-two">
                <section className="card">
                  <h3>External Vendor Fault Toggles</h3>
                  {simConfig && (
                    <div className="btn-row" style={{ marginBottom: '1rem' }}>
                      <button type="button" onClick={() => void runAction('/sim/config', { payment: { simulateTimeout: !simConfig.payment.simulateTimeout } })}>
                        Payment Timeout: {simConfig.payment.simulateTimeout ? 'ON' : 'OFF'}
                      </button>
                      <button type="button" onClick={() => void runAction('/sim/config', { payment: { duplicateCallback: !simConfig.payment.duplicateCallback } })}>
                        Duplicate Callback: {simConfig.payment.duplicateCallback ? 'ON' : 'OFF'}
                      </button>
                      <button type="button" onClick={() => void runAction('/sim/config', { sms: { dropRate: simConfig.sms.dropRate > 0 ? 0 : 0.02 } })}>
                        SMS Silent Drop: {Math.round(simConfig.sms.dropRate * 100)}%
                      </button>
                      <button type="button" onClick={() => void runAction('/sim/config', { departments: { downDepartmentIds: simConfig.departments.downDepartmentIds.includes('DEPT-01') ? [] : ['DEPT-01'] } })}>
                        DEPT-01 Outage: {simConfig.departments.downDepartmentIds.includes('DEPT-01') ? 'DOWN' : 'UP'}
                      </button>
                    </div>
                  )}
                  {simLedger && (
                    <div className="kv-grid">
                      <div className="kv-item"><span className="kv-label">Gateway Charges</span><span className="kv-val">{((simLedger.payments as unknown[]) ?? []).length}</span></div>
                      <div className="kv-item"><span className="kv-label">Gateway Refunds</span><span className="kv-val">{((simLedger.refunds as unknown[]) ?? []).length}</span></div>
                      <div className="kv-item"><span className="kv-label">SMS Sent (Dropped)</span><span className="kv-val">{String(simLedger.smsCount ?? 0)} ({String(simLedger.smsDroppedCount ?? 0)})</span></div>
                      <div className="kv-item"><span className="kv-label">WhatsApp Fallbacks</span><span className="kv-val">{String(simLedger.whatsappCount ?? 0)}</span></div>
                    </div>
                  )}
                </section>

                <section className="card">
                  <h3>Virtual System Clock</h3>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void runAction('/api/read/clock', { isoTime: clockInput || null });
                    }}
                  >
                    <div className="form-group">
                      <label htmlFor="clock-iso">ISO Timestamp (leave blank to reset to live wall time)</label>
                      <input id="clock-iso" placeholder="e.g. 2026-12-28T10:00:00.000Z" value={clockInput} onChange={(e) => setClockInput(e.target.value)} />
                    </div>
                    <button type="submit" className="primary">Apply Virtual Clock</button>
                  </form>
                </section>
              </div>
            </>
          )}

          {/* PAGE: LIVE EVENT TRACE LOG */}
          {activeTab === 'traces' && (
            <>
              <div className="page-header">
                <div>
                  <h2>Live Event &amp; Correlation Trace Log</h2>
                  <p>Real-time WebSocket stream of cross-service requests, outbox events, and worker jobs.</p>
                </div>
              </div>
              <section className="card">
                <div className="trace-log" aria-live="off">
                  {traces.length === 0 ? (
                    <div>Waiting for live events across services...</div>
                  ) : (
                    traces.map((t, i) => (
                      <div key={`${t.correlationId}-${i}`} className="trace-line">
                        [{t.timestamp.slice(11, 19)}] [{t.correlationId.slice(0, 8)}] [{t.service}] {t.stage}: {t.message}
                      </div>
                    ))
                  )}
                </div>
              </section>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
