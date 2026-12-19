import React, { useEffect, useState } from 'react';
import { apiRequest, type UserRole } from './api';

interface CandidateInfo {
  id: string;
  applicationNo: string;
  name: string;
  email: string;
  phone?: string;
  dob?: string;
  status: string;
  photoVersion: number;
  feeWaiverEligible?: boolean;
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
  issuedAt: string;
}

interface AdmitStatusResponse {
  candidateId: string;
  allocated: boolean;
  allocation?: {
    seatNumber: number;
    isGroundFloor: boolean;
    hasScribe: boolean;
    preferenceMatched: number;
    centre?: { centreCode: string; name: string; district?: { name: string } };
    shift?: { id: string; name: string; examDate: string };
  } | null;
  latestCard?: AdmitCardData | null;
  bulkGenerationStatus?: { status: string; completedCount: number; totalRequested: number } | null;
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
  publishedAt: string;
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

export function App() {
  const [role, setRole] = useState<UserRole>('CANDIDATE');
  const [token, setToken] = useState<string>('');
  const [candidate, setCandidate] = useState<CandidateInfo | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const [clockIso, setClockIso] = useState<string>('');
  const [traces, setTraces] = useState<TraceItem[]>([]);

  // Candidate application form (all fields start empty — require full user entry)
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

  // Candidate Sign-in by Application No & Photo upload state
  const [loginAppNo, setLoginAppNo] = useState('');
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [admitStatus, setAdmitStatus] = useState<AdmitStatusResponse | null>(null);

  // Result Lookup, Objection & QR Verification (start empty)
  const [lookupAppNo, setLookupAppNo] = useState('');
  const [resultData, setResultData] = useState<ResultRecord | null>(null);
  const [objQuestionNo, setObjQuestionNo] = useState('');
  const [objClaimedOpt, setObjClaimedOpt] = useState('');
  const [objReason, setObjReason] = useState('');
  const [qrInput, setQrInput] = useState('');
  const [qrResult, setQrResult] = useState<QrResultData | null>(null);

  // Admin / Ops / Expert / Hub / Department data
  const [allocStats, setAllocStats] = useState<Record<string, number> | null>(null);
  const [scoringStats, setScoringStats] = useState<Record<string, unknown> | null>(null);
  const [centres, setCentres] = useState<Array<Record<string, unknown>>>([]);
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

  // Expert / Hub / Clock forms (start empty)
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

  async function switchRole(targetRole: UserRole) {
    setRole(targetRole);
    setStatusMsg(null);
    if (targetRole === 'CANDIDATE') {
      // Do NOT auto-login a demo candidate; require explicit application or sign-in
      return;
    }
    try {
      const res = await apiRequest<{ token: string }>('/api/identity/auth/demo-login', {
        method: 'POST',
        body: JSON.stringify({ role: targetRole })
      });
      setToken(res.token);
      setStatusMsg({ type: 'ok', text: `Signed in as ${targetRole}` });
      await loadAdminPanels(res.token);
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function refreshClock() {
    try {
      const res = await apiRequest<{ now: string }>('/api/read/clock');
      setClockIso(res.now);
    } catch {
      // ignore initial boot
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
          setTraces((prev) => [msg.data, ...prev].slice(0, 40));
        }
      } catch {
        // ignore
      }
    };
    return () => ws.close();
  }, []);

  async function handleCandidateSignIn(e: React.FormEvent) {
    e.preventDefault();
    if (!loginAppNo.trim()) {
      setStatusMsg({ type: 'error', text: 'Please enter an Application Number first.' });
      return;
    }
    try {
      const res = await apiRequest<{ token: string; candidate?: CandidateInfo | null }>(
        '/api/identity/auth/demo-login',
        {
          method: 'POST',
          body: JSON.stringify({ role: 'CANDIDATE', applicationNo: loginAppNo.trim() })
        }
      );
      if (!res.candidate) {
        setStatusMsg({ type: 'error', text: `No candidate found for ${loginAppNo.trim()}` });
        return;
      }
      setToken(res.token);
      setCandidate(res.candidate);
      setAdmitStatus(null);
      setStatusMsg({ type: 'ok', text: `Signed in as ${res.candidate.name} (${res.candidate.applicationNo})` });
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handleApply(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !email.trim() || !phone.trim() || !dob || !pref1 || !pref2 || !pref3) {
      setStatusMsg({ type: 'error', text: 'Please fill in all application fields before submitting.' });
      return;
    }
    if (!/^\d{10}$/.test(phone.trim())) {
      setStatusMsg({ type: 'error', text: 'Phone number must be exactly 10 digits.' });
      return;
    }
    if (new Set([pref1, pref2, pref3]).size < 3) {
      setStatusMsg({ type: 'error', text: 'Please choose 3 different district preferences.' });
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
      setToken(res.token);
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
        text: `Application submitted! Your Application Number is ${res.candidate.applicationNo}`
      });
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
        text: `Exam fee status: ${res.payment.status}${res.idempotentHit ? ' (already paid — duplicate charge prevented)' : ''}`
      });
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handlePhotoUpdate(e: React.FormEvent) {
    e.preventDefault();
    if (!candidate || !photoFile) {
      setStatusMsg({ type: 'error', text: 'Please choose an image file before clicking Update Photo.' });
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
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank', 'noopener');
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
      setStatusMsg({ type: 'ok', text: `Result loaded for ${res.applicationNo}` });
    } catch (err) {
      setResultData(null);
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handleFileObjection(e: React.FormEvent) {
    e.preventDefault();
    if (!candidate || !objQuestionNo || !objClaimedOpt || !objReason.trim()) {
      setStatusMsg({ type: 'error', text: 'Fill Question No, Claimed Option, and Reason before filing objection.' });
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
        body: JSON.stringify({
          candidateId: candidate.id,
          purpose: 'OBJECTION_FEE',
          referenceId: created.objection.id
        })
      });
      setObjQuestionNo('');
      setObjClaimedOpt('');
      setObjReason('');
      setStatusMsg({ type: 'ok', text: `Objection ${created.objection.id.slice(0, 8)} filed and ₹100 fee paid.` });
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

  async function loadAdminPanels(authToken = token) {
    try {
      const [cData, aStats, sStats, rqData, objData, nStats, simC, simL] = await Promise.all([
        apiRequest<{ centres: Array<Record<string, unknown>> }>('/api/allocation/centres'),
        apiRequest<Record<string, number>>('/api/allocation/stats'),
        apiRequest<Record<string, unknown>>('/api/scoring/stats'),
        apiRequest<{ sheets: Array<Record<string, unknown>> }>('/api/scoring/review-queue', { token: authToken }).catch(
          () => ({ sheets: [] })
        ),
        apiRequest<{ objections: Array<Record<string, unknown>> }>('/api/scoring/objections'),
        apiRequest<Record<string, unknown>>('/api/notify/stats'),
        apiRequest<{
          payment: { simulateTimeout: boolean; duplicateCallback: boolean };
          sms: { dropRate: number; forceOutage: boolean };
          departments: { downDepartmentIds: string[] };
        }>('/sim/config'),
        apiRequest<Record<string, unknown>>('/sim/ledger')
      ]);
      setCentres(cData.centres.slice(0, 15));
      setAllocStats(aStats);
      setScoringStats(sStats);
      setReviewQueue(rqData.sheets);
      setObjections(objData.objections);
      setNotifyStats(nStats);
      setSimConfig(simC);
      setSimLedger(simL);

      try {
        const m = await apiRequest<{ entries: Array<Record<string, unknown>> }>('/api/read/merit?limit=50');
        setMeritEntries(m.entries);
      } catch {
        setMeritEntries([]);
      }
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function runAdminAction(url: string, body: unknown = {}, method = 'POST') {
    try {
      await apiRequest<Record<string, unknown>>(url, {
        method,
        token,
        body: method === 'GET' ? undefined : JSON.stringify(body)
      });
      setStatusMsg({ type: 'ok', text: `Completed action: ${url}` });
      await loadAdminPanels();
      await refreshClock();
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handlePublishKey(e: React.FormEvent) {
    e.preventDefault();
    if (!keyShift || !keyNotes.trim()) {
      setStatusMsg({ type: 'error', text: 'Select a Shift and enter Change Notes before publishing key.' });
      return;
    }
    const droppedNo = dropQNo ? Number(dropQNo) : null;
    const questions = Array.from({ length: 150 }, (_, idx) => ({
      questionNo: idx + 1,
      correctOptions: [['A', 'B', 'C', 'D'][idx % 4]],
      isDropped: droppedNo === idx + 1
    }));
    await runAdminAction('/api/scoring/keys', {
      shiftId: keyShift,
      isFinal: keyIsFinal,
      questions,
      changeNotes: keyNotes.trim()
    });
    setKeyShift('');
    setKeyNotes('');
    setDropQNo('');
    setKeyIsFinal(false);
  }

  async function handleHubUpload(e: React.FormEvent) {
    e.preventDefault();
    if (!hubBatchKey.trim() || !hubCandAppNo.trim() || !hubShift) {
      setStatusMsg({ type: 'error', text: 'Fill Batch ID, Candidate App No, and Shift before uploading.' });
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
    await runAdminAction('/api/scoring/batches/upload-chunk', {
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

  const notifySummary = (notifyStats?.summary ?? {}) as Record<string, number>;
  const deptDeliveries = ((notifyStats?.departmentDeliveries ?? []) as Array<Record<string, unknown>>);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <h1>ParikshaHub</h1>
          <p>Saptagiri State Recruitment Board · Virtual System Clock: {clockIso || 'loading...'}</p>
        </div>
        <nav className="role-bar" aria-label="Role Switcher">
          {(['CANDIDATE', 'ADMIN', 'EXPERT', 'HUB_OPERATOR', 'DEPARTMENT'] as UserRole[]).map((r) => (
            <button
              key={r}
              type="button"
              className={role === r ? 'active-tab' : ''}
              onClick={() => void switchRole(r)}
            >
              {r}
            </button>
          ))}
        </nav>
      </header>

      {statusMsg && (
        <div role="status" aria-live="polite" className={`status-banner ${statusMsg.type}`}>
          {statusMsg.text}
        </div>
      )}

      {role === 'CANDIDATE' && (
        <div className="grid-two">
          <section className="card" aria-labelledby="apply-heading">
            <h2 id="apply-heading">1. New Candidate Application</h2>
            <p className="muted">All fields are required before submitting your application.</p>
            <form onSubmit={handleApply} autoComplete="off">
              <div className="form-group">
                <label htmlFor="cand-name">Full Name</label>
                <input
                  id="cand-name"
                  name="name"
                  placeholder="Enter full name"
                  autoComplete="off"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label htmlFor="cand-email">Email</label>
                <input
                  id="cand-email"
                  name="email"
                  type="email"
                  placeholder="Enter email address"
                  autoComplete="off"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label htmlFor="cand-phone">Phone (10 digits)</label>
                <input
                  id="cand-phone"
                  name="phone"
                  inputMode="numeric"
                  pattern="\d{10}"
                  placeholder="Enter 10-digit phone number"
                  autoComplete="off"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label htmlFor="cand-dob">Date of Birth</label>
                <input
                  id="cand-dob"
                  name="dob"
                  type="date"
                  autoComplete="off"
                  value={dob}
                  onChange={(e) => setDob(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label htmlFor="pref1">District Preference 1</label>
                <select id="pref1" value={pref1} onChange={(e) => setPref1(e.target.value)} required>
                  <option value="">-- Select District --</option>
                  {DISTRICTS.map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </div>
              <div className="form-group">
                <label htmlFor="pref2">District Preference 2</label>
                <select id="pref2" value={pref2} onChange={(e) => setPref2(e.target.value)} required>
                  <option value="">-- Select District --</option>
                  {DISTRICTS.map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </div>
              <div className="form-group">
                <label htmlFor="pref3">District Preference 3</label>
                <select id="pref3" value={pref3} onChange={(e) => setPref3(e.target.value)} required>
                  <option value="">-- Select District --</option>
                  {DISTRICTS.map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </div>
              <div className="checkbox-row">
                <input id="gf" type="checkbox" checked={needsGroundFloor} onChange={(e) => setNeedsGroundFloor(e.target.checked)} />
                <label htmlFor="gf">Disability: Ground-floor seat required</label>
              </div>
              <div className="checkbox-row">
                <input id="scribe" type="checkbox" checked={needsScribe} onChange={(e) => setNeedsScribe(e.target.checked)} />
                <label htmlFor="scribe">Scribe required</label>
              </div>
              <div className="checkbox-row">
                <input id="waiver" type="checkbox" checked={feeWaiver} onChange={(e) => setFeeWaiver(e.target.checked)} />
                <label htmlFor="waiver">Eligible for full ₹500 fee waiver</label>
              </div>
              <button type="submit" className="primary">Submit Application</button>
            </form>
          </section>

          <div>
            <section className="card">
              <h2>2. Candidate Portal & Admit Card</h2>
              <form onSubmit={handleCandidateSignIn} className="btn-row" style={{ marginBlockEnd: '0.85rem' }}>
                <div className="form-group" style={{ flex: 1, marginBlockEnd: 0 }}>
                  <label htmlFor="signin-appno">Sign in with Existing Application No</label>
                  <input
                    id="signin-appno"
                    placeholder="e.g. APP123456789"
                    value={loginAppNo}
                    onChange={(e) => setLoginAppNo(e.target.value)}
                    required
                  />
                </div>
                <button type="submit" style={{ alignSelf: 'flex-end' }}>Sign In</button>
              </form>

              {candidate ? (
                <div>
                  <div className="kv-grid">
                    <div className="kv-item">
                      <span className="kv-label">Candidate</span>
                      <span className="kv-val">{candidate.name}</span>
                    </div>
                    <div className="kv-item">
                      <span className="kv-label">Application No</span>
                      <span className="kv-val">{candidate.applicationNo}</span>
                    </div>
                    <div className="kv-item">
                      <span className="kv-label">Fee Status</span>
                      <span className="kv-val">
                        <span className={`badge ${candidate.status === 'FEE_PAID' ? 'ok' : 'warn'}`}>
                          {candidate.status}
                        </span>
                      </span>
                    </div>
                    <div className="kv-item">
                      <span className="kv-label">Photo Version</span>
                      <span className="kv-val">v{candidate.photoVersion}</span>
                    </div>
                  </div>

                  <div className="btn-row" style={{ marginBlockEnd: '0.85rem' }}>
                    {candidate.status !== 'FEE_PAID' && (
                      <button type="button" className="primary" onClick={handlePayFee}>
                        Pay ₹500 Exam Fee
                      </button>
                    )}
                    <button type="button" onClick={handleCheckAdmit}>
                      Check Admit Card Status
                    </button>
                  </div>

                  <form onSubmit={handlePhotoUpdate} style={{ borderTop: '1px solid var(--border)', paddingTop: '0.75rem' }}>
                    <div className="form-group">
                      <label htmlFor="photo-upload">Upload New Photo (select file first for Urgent Reissue)</label>
                      <input
                        id="photo-upload"
                        type="file"
                        accept="image/*"
                        onChange={(e) => setPhotoFile(e.target.files?.[0] ?? null)}
                        required
                      />
                    </div>
                    <button type="submit" disabled={!photoFile}>
                      Update Photo (Urgent Reissue)
                    </button>
                  </form>

                  {admitStatus && (
                    <div style={{ marginTop: '0.9rem' }}>
                      <h3>Admit Card Details</h3>
                      {admitStatus.allocated && admitStatus.allocation ? (
                        <>
                          <div className="kv-grid">
                            <div className="kv-item">
                              <span className="kv-label">Card Status</span>
                              <span className="kv-val">
                                <span className={`badge ${admitStatus.latestCard?.status === 'VALID' ? 'ok' : 'warn'}`}>
                                  {admitStatus.latestCard?.status ?? 'PENDING GENERATION'}
                                </span>
                              </span>
                            </div>
                            <div className="kv-item">
                              <span className="kv-label">Exam Centre</span>
                              <span className="kv-val">
                                {admitStatus.allocation.centre?.centreCode} — {admitStatus.allocation.centre?.name}
                              </span>
                            </div>
                            <div className="kv-item">
                              <span className="kv-label">Shift</span>
                              <span className="kv-val">{admitStatus.allocation.shift?.name ?? admitStatus.allocation.shift?.id}</span>
                            </div>
                            <div className="kv-item">
                              <span className="kv-label">Seat & Accessibility</span>
                              <span className="kv-val">
                                Seat #{admitStatus.allocation.seatNumber}
                                {admitStatus.allocation.isGroundFloor ? ' · Ground Floor' : ''}
                                {admitStatus.allocation.hasScribe ? ' · Scribe' : ''}
                              </span>
                            </div>
                            {admitStatus.latestCard && (
                              <>
                                <div className="kv-item">
                                  <span className="kv-label">Card Version</span>
                                  <span className="kv-val">v{admitStatus.latestCard.version}</span>
                                </div>
                                <div className="kv-item">
                                  <span className="kv-label">QR Token</span>
                                  <span className="kv-val">{admitStatus.latestCard.qrToken}</span>
                                </div>
                              </>
                            )}
                          </div>
                          {admitStatus.latestCard?.status === 'VALID' && (
                            <div className="btn-row">
                              <button type="button" className="primary" onClick={handleDownloadAdmitPdf}>
                                Download Admit Card PDF
                              </button>
                              <button
                                type="button"
                                onClick={() => setQrInput(admitStatus.latestCard?.qrToken ?? '')}
                              >
                                Copy Token to QR Verifier
                              </button>
                            </div>
                          )}
                        </>
                      ) : (
                        <p className="muted">Seat allocation has not run for this candidate yet.</p>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <p className="muted">Submit a new application on the left or sign in with your Application Number above.</p>
              )}
            </section>

            <section className="card">
              <h2>3. Result Lookup & Mark Breakdown</h2>
              <form onSubmit={handleLookupResult} className="btn-row">
                <div className="form-group" style={{ flex: 1, marginBlockEnd: 0 }}>
                  <label htmlFor="app-lookup">Application Number</label>
                  <input
                    id="app-lookup"
                    placeholder="Enter Application Number"
                    value={lookupAppNo}
                    onChange={(e) => setLookupAppNo(e.target.value)}
                    required
                  />
                </div>
                <button type="submit" className="primary" style={{ alignSelf: 'flex-end' }}>
                  Fetch Result
                </button>
              </form>

              {resultData && (
                <div style={{ marginTop: '0.85rem' }}>
                  <div className="kv-grid">
                    <div className="kv-item">
                      <span className="kv-label">Merit Rank</span>
                      <span className="kv-val">#{resultData.rank}</span>
                    </div>
                    <div className="kv-item">
                      <span className="kv-label">Normalised Marks</span>
                      <span className="kv-val">{resultData.normalisedMarks}</span>
                    </div>
                    <div className="kv-item">
                      <span className="kv-label">Raw Marks</span>
                      <span className="kv-val">{resultData.rawMarks} (Wrong: {resultData.wrongCount})</span>
                    </div>
                    <div className="kv-item">
                      <span className="kv-label">Selection</span>
                      <span className="kv-val">
                        {resultData.selectedPost ? (
                          <span className="badge ok">
                            {resultData.selectedPost} ({resultData.departmentId})
                          </span>
                        ) : (
                          'Not in top merit quota'
                        )}
                      </span>
                    </div>
                    <div className="kv-item">
                      <span className="kv-label">Traceability</span>
                      <span className="kv-val">
                        Key v{resultData.keyVersion} · Norm v{resultData.normalisationVersion} · Rev {resultData.revision}
                      </span>
                    </div>
                    <div className="kv-item">
                      <span className="kv-label">Sheet Reference</span>
                      <span className="kv-val">{resultData.sheetImageKey}</span>
                    </div>
                  </div>

                  {(resultData.previousRawMarks !== null && resultData.previousRawMarks !== undefined) ||
                  (resultData.previousNormalised !== null && resultData.previousNormalised !== undefined) ? (
                    <div className="status-banner ok">
                      <strong>Why marks changed (Rev {resultData.revision}):</strong> {resultData.reason}. Raw:{' '}
                      {resultData.previousRawMarks ?? resultData.rawMarks} → {resultData.rawMarks}, Normalised:{' '}
                      {resultData.previousNormalised ?? resultData.normalisedMarks} → {resultData.normalisedMarks}.
                    </div>
                  ) : null}

                  {candidate && (
                    <form onSubmit={handleFileObjection} style={{ borderTop: '1px solid var(--border)', paddingTop: '0.75rem' }}>
                      <h3>File Answer Key Objection (₹100, refunded if upheld)</h3>
                      <div className="grid-two">
                        <div className="form-group">
                          <label htmlFor="obj-q">Question No (1–150)</label>
                          <input
                            id="obj-q"
                            type="number"
                            min={1}
                            max={150}
                            placeholder="e.g. 12"
                            value={objQuestionNo}
                            onChange={(e) => setObjQuestionNo(e.target.value)}
                            required
                          />
                        </div>
                        <div className="form-group">
                          <label htmlFor="obj-opt">Claimed Correct Option</label>
                          <select id="obj-opt" value={objClaimedOpt} onChange={(e) => setObjClaimedOpt(e.target.value)} required>
                            <option value="">-- Select Option --</option>
                            {['A', 'B', 'C', 'D'].map((o) => (
                              <option key={o} value={o}>{o}</option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div className="form-group">
                        <label htmlFor="obj-reason">Justification / Textbook Reference</label>
                        <input
                          id="obj-reason"
                          placeholder="Enter evidence for objection"
                          value={objReason}
                          onChange={(e) => setObjReason(e.target.value)}
                          required
                        />
                      </div>
                      <button type="submit">Submit & Pay ₹100 Objection Fee</button>
                    </form>
                  )}
                </div>
              )}
            </section>

            <section className="card">
              <h2>4. Public Admit Card QR Verification</h2>
              <form onSubmit={handleVerifyQr} className="btn-row">
                <div className="form-group" style={{ flex: 1, marginBlockEnd: 0 }}>
                  <label htmlFor="qr-token">QR Token</label>
                  <input
                    id="qr-token"
                    placeholder="Enter or paste QR token"
                    value={qrInput}
                    onChange={(e) => setQrInput(e.target.value)}
                    required
                  />
                </div>
                <button type="submit" style={{ alignSelf: 'flex-end' }}>Verify QR</button>
              </form>
              {qrResult && (
                <div className={`status-banner ${qrResult.valid ? 'ok' : 'error'}`} style={{ marginTop: '0.75rem' }}>
                  <strong>{qrResult.valid ? 'VALID ADMIT CARD' : `INVALID (${qrResult.status})`}</strong>
                  {qrResult.applicationNo && ` · App: ${qrResult.applicationNo} · Centre: ${qrResult.centreCode} · Shift: ${qrResult.shiftId} · Seat #${qrResult.seatNumber} (v${qrResult.version})`}
                  {(qrResult.reason || qrResult.error) && ` — ${qrResult.reason ?? qrResult.error}`}
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {role !== 'CANDIDATE' && (
        <div>
          <div className="metric-row">
            <div className="metric-box">
              <div className="num">{allocStats?.candidatesCount ?? '-'}</div>
              <div className="lbl">Paid / Applied Candidates</div>
            </div>
            <div className="metric-box">
              <div className="num">{allocStats?.allocatedCount ?? '-'}</div>
              <div className="lbl">Seats Allocated</div>
            </div>
            <div className="metric-box">
              <div className="num">{allocStats?.validCardsCount ?? '-'}</div>
              <div className="lbl">Valid Admit Cards</div>
            </div>
            <div className="metric-box">
              <div className="num">{String(scoringStats?.scoredSheets ?? '-')}</div>
              <div className="lbl">Scored Sheets</div>
            </div>
            <div className="metric-box">
              <div className="num">{reviewQueue.length}</div>
              <div className="lbl">Review / Flagged Sheets</div>
            </div>
            <div className="metric-box">
              <div className="num">{notifySummary.smsDelivered ?? 0} / {notifySummary.waDelivered ?? 0}</div>
              <div className="lbl">SMS / WhatsApp Delivered</div>
            </div>
          </div>

          {role === 'ADMIN' && (
            <>
              <section className="card">
                <h2>Controller & Board Admin Actions</h2>
                <div className="btn-row" style={{ marginBlockEnd: '1rem' }}>
                  <button type="button" onClick={() => void loadAdminPanels()}>Refresh Dashboard</button>
                  <button type="button" className="primary" onClick={() => void runAdminAction('/api/allocation/run')}>
                    Run Deterministic Allocation
                  </button>
                  <button type="button" onClick={() => void runAdminAction('/api/allocation/admit-cards/generate-bulk')}>
                    Bulk Generate Admit Cards
                  </button>
                  <button type="button" onClick={() => void runAdminAction('/api/scoring/score-all', { mode: 'sync' })}>
                    Score Sheets & Normalise
                  </button>
                  <button type="button" className="primary" onClick={() => void runAdminAction('/api/scoring/publish', { reason: 'Official Result Publication' })}>
                    Publish Results
                  </button>
                  <button type="button" onClick={() => void runAdminAction('/api/notify/reconcile')}>
                    Reconcile SMS Silent Drops
                  </button>
                  <button type="button" className="danger" onClick={() => void runAdminAction('/api/read/merit/delete')}>
                    Delete Merit List
                  </button>
                  <button type="button" onClick={() => void runAdminAction('/api/read/rebuild')}>
                    Rebuild Merit from Events
                  </button>
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void runAdminAction('/api/read/clock', { isoTime: clockInput || null });
                  }}
                  className="btn-row"
                >
                  <div className="form-group" style={{ flex: 1, marginBlockEnd: 0 }}>
                    <label htmlFor="clock-iso">Virtual System Clock (ISO timestamp, leave blank to reset to live time)</label>
                    <input
                      id="clock-iso"
                      placeholder="e.g. 2026-12-28T10:00:00.000Z"
                      value={clockInput}
                      onChange={(e) => setClockInput(e.target.value)}
                    />
                  </div>
                  <button type="submit" style={{ alignSelf: 'flex-end' }}>Set System Clock</button>
                </form>

                {centres.length > 0 && (
                  <div tabIndex={0} role="region" aria-labelledby="centres-cap" className="table-wrapper">
                    <table>
                      <caption id="centres-cap">Exam Centres & Capacity Invariant Check</caption>
                      <thead>
                        <tr>
                          <th>Centre Code</th>
                          <th>District</th>
                          <th>Capacity</th>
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
                              <th>{String(c.centreCode)}</th>
                              <td data-label="District">{String(c.districtId)}</td>
                              <td data-label="Capacity">{String(c.totalSeats)} x 3 shifts</td>
                              <td data-label="Allocated">{allocs.length}</td>
                              <td data-label="Status">
                                <span className={`badge ${c.isCancelled ? 'bad' : 'ok'}`}>
                                  {c.isCancelled ? 'CANCELLED' : 'ACTIVE'}
                                </span>
                              </td>
                              <td data-label="Action">
                                {!c.isCancelled && (
                                  <button
                                    type="button"
                                    className="danger"
                                    onClick={() =>
                                      void runAdminAction(`/api/allocation/centres/${String(c.id)}/cancel`, {
                                        reason: 'Controller cancellation'
                                      })
                                    }
                                  >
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
                )}
              </section>

              <section className="card">
                <h2>Fault Injection Simulator Controls</h2>
                {simConfig && (
                  <div className="btn-row">
                    <button
                      type="button"
                      onClick={() =>
                        void runAdminAction('/sim/config', {
                          payment: { simulateTimeout: !simConfig.payment.simulateTimeout }
                        })
                      }
                    >
                      Payment Timeout: {simConfig.payment.simulateTimeout ? 'ON' : 'OFF'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void runAdminAction('/sim/config', {
                          payment: { duplicateCallback: !simConfig.payment.duplicateCallback }
                        })
                      }
                    >
                      Duplicate Callback: {simConfig.payment.duplicateCallback ? 'ON' : 'OFF'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void runAdminAction('/sim/config', {
                          sms: { dropRate: simConfig.sms.dropRate > 0 ? 0 : 0.02 }
                        })
                      }
                    >
                      SMS Silent Drop Rate: {Math.round(simConfig.sms.dropRate * 100)}%
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void runAdminAction('/sim/config', {
                          departments: {
                            downDepartmentIds: simConfig.departments.downDepartmentIds.includes('DEPT-01')
                              ? []
                              : ['DEPT-01']
                          }
                        })
                      }
                    >
                      DEPT-01 Outage: {simConfig.departments.downDepartmentIds.includes('DEPT-01') ? 'DOWN' : 'UP'}
                    </button>
                  </div>
                )}
                {simLedger && (
                  <div className="kv-grid">
                    <div className="kv-item">
                      <span className="kv-label">Gateway Charges</span>
                      <span className="kv-val">{((simLedger.payments as unknown[]) ?? []).length}</span>
                    </div>
                    <div className="kv-item">
                      <span className="kv-label">Gateway Refunds</span>
                      <span className="kv-val">{((simLedger.refunds as unknown[]) ?? []).length}</span>
                    </div>
                    <div className="kv-item">
                      <span className="kv-label">SMS Sent (Dropped)</span>
                      <span className="kv-val">
                        {String(simLedger.smsCount ?? 0)} ({String(simLedger.smsDroppedCount ?? 0)})
                      </span>
                    </div>
                    <div className="kv-item">
                      <span className="kv-label">WhatsApp Fallbacks</span>
                      <span className="kv-val">{String(simLedger.whatsappCount ?? 0)}</span>
                    </div>
                  </div>
                )}
              </section>
            </>
          )}

          {role === 'EXPERT' && (
            <div className="grid-two">
              <section className="card">
                <h2>Publish Provisional / Revised Answer Key</h2>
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
                    <label htmlFor="drop-q">Drop Question No (Optional, gives +1 to all)</label>
                    <input
                      id="drop-q"
                      type="number"
                      min={1}
                      max={150}
                      placeholder="Leave blank if none"
                      value={dropQNo}
                      onChange={(e) => setDropQNo(e.target.value)}
                    />
                  </div>
                  <div className="form-group">
                    <label htmlFor="key-notes">Revision / Change Notes</label>
                    <input
                      id="key-notes"
                      placeholder="Explain provisional or revised key changes"
                      value={keyNotes}
                      onChange={(e) => setKeyNotes(e.target.value)}
                      required
                    />
                  </div>
                  <div className="checkbox-row">
                    <input id="key-final" type="checkbox" checked={keyIsFinal} onChange={(e) => setKeyIsFinal(e.target.checked)} />
                    <label htmlFor="key-final">Mark as FINAL Answer Key</label>
                  </div>
                  <button type="submit" className="primary">Publish Answer Key</button>
                </form>
              </section>

              <section className="card">
                <h2>Candidate Objections ({objections.length})</h2>
                <div tabIndex={0} role="region" aria-labelledby="obj-cap" className="table-wrapper">
                  <table>
                    <caption id="obj-cap">Filed Objections & Refund Actions</caption>
                    <thead>
                      <tr>
                        <th>Question</th>
                        <th>Claim</th>
                        <th>Status</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {objections.map((o) => (
                        <tr key={String(o.id)}>
                          <th>{String(o.shiftId)} Q{String(o.questionNo)}</th>
                          <td data-label="Claim">{String(o.claimedOption)} ({String(o.reason)})</td>
                          <td data-label="Status">
                            <span className={`badge ${o.status === 'UPHELD' ? 'ok' : o.status === 'REJECTED' ? 'bad' : 'warn'}`}>
                              {String(o.status)}
                            </span>
                          </td>
                          <td data-label="Action">
                            {o.status === 'FILED' && (
                              <div className="btn-row">
                                <button
                                  type="button"
                                  className="primary"
                                  onClick={() =>
                                    void runAdminAction(`/api/scoring/objections/${String(o.id)}/resolve`, {
                                      decision: 'UPHELD'
                                    })
                                  }
                                >
                                  Uphold & Refund
                                </button>
                                <button
                                  type="button"
                                  className="danger"
                                  onClick={() =>
                                    void runAdminAction(`/api/scoring/objections/${String(o.id)}/resolve`, {
                                      decision: 'REJECTED'
                                    })
                                  }
                                >
                                  Reject
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}

          {role === 'HUB_OPERATOR' && (
            <div className="grid-two">
              <section className="card">
                <h2>Upload District OMR Sheet Batch</h2>
                <form onSubmit={handleHubUpload}>
                  <div className="form-group">
                    <label htmlFor="hub-batch">Batch Key</label>
                    <input
                      id="hub-batch"
                      placeholder="e.g. HUB01-BATCH-101"
                      value={hubBatchKey}
                      onChange={(e) => setHubBatchKey(e.target.value)}
                      required
                    />
                  </div>
                  <div className="form-group">
                    <label htmlFor="hub-app">Candidate Application Number</label>
                    <input
                      id="hub-app"
                      placeholder="Enter Application Number"
                      value={hubCandAppNo}
                      onChange={(e) => setHubCandAppNo(e.target.value)}
                      required
                    />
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
                    <label htmlFor="hub-unread">Simulate Unreadable OMR (route to Review Queue)</label>
                  </div>
                  <div className="checkbox-row">
                    <input id="hub-corrupt" type="checkbox" checked={hubCorrupt} onChange={(e) => setHubCorrupt(e.target.checked)} />
                    <label htmlFor="hub-corrupt">Simulate Corrupt Image (route to DLQ)</label>
                  </div>
                  <button type="submit" className="primary">Upload Sheet Chunk</button>
                </form>
              </section>

              <section className="card">
                <h2>Manual Review & Flagged Queue ({reviewQueue.length})</h2>
                <div tabIndex={0} role="region" aria-labelledby="rq-cap" className="table-wrapper">
                  <table>
                    <caption id="rq-cap">Unreadable, Corrupt & Absent-Conflict Sheets</caption>
                    <thead>
                      <tr>
                        <th>Application No</th>
                        <th>Status</th>
                        <th>Reason</th>
                        <th>Resolve</th>
                      </tr>
                    </thead>
                    <tbody>
                      {reviewQueue.map((s) => {
                        const id = String(s.id);
                        return (
                          <tr key={id}>
                            <th>{String(s.applicationNo)}</th>
                            <td data-label="Status">
                              <span className={`badge ${s.status === 'NEEDS_REVIEW' ? 'warn' : 'bad'}`}>
                                {String(s.status)}
                              </span>
                            </td>
                            <td data-label="Reason">{String(s.flagReason ?? '-')}</td>
                            <td data-label="Resolve">
                              {s.status === 'NEEDS_REVIEW' && (
                                <div className="btn-row">
                                  <input
                                    aria-label={`Q1 answer for ${String(s.applicationNo)}`}
                                    placeholder="Q1 (A/B/C/D)"
                                    style={{ width: '90px', minHeight: '36px', padding: '0.25rem' }}
                                    value={reviewAnswersInput[id] ?? ''}
                                    onChange={(e) =>
                                      setReviewAnswersInput({ ...reviewAnswersInput, [id]: e.target.value.toUpperCase() })
                                    }
                                  />
                                  <button
                                    type="button"
                                    className="primary"
                                    disabled={!reviewAnswersInput[id]}
                                    onClick={() =>
                                      void runAdminAction(`/api/scoring/review-queue/${id}/resolve`, {
                                        answers: { '1': reviewAnswersInput[id] }
                                      })
                                    }
                                  >
                                    Resolve
                                  </button>
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}

          {role === 'DEPARTMENT' && (
            <section className="card">
              <h2>Recruiting Department Signed Webhook Deliveries</h2>
              <div className="btn-row" style={{ marginBlockEnd: '0.75rem' }}>
                <button type="button" onClick={() => void loadAdminPanels()}>Refresh Deliveries</button>
                <button type="button" className="primary" onClick={() => void runAdminAction('/api/notify/departments/retry-pending')}>
                  Retry Pending Department Webhooks
                </button>
              </div>
              <div tabIndex={0} role="region" aria-labelledby="dept-cap" className="table-wrapper">
                <table>
                  <caption id="dept-cap">HMAC-SHA256 Signed Selection Notifications</caption>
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
                    {deptDeliveries.map((d) => (
                      <tr key={String(d.id)}>
                        <th>{String(d.departmentId)}</th>
                        <td data-label="Revision">Rev {String(d.revision)}</td>
                        <td data-label="Status">
                          <span className={`badge ${d.status === 'DELIVERED' ? 'ok' : 'warn'}`}>{String(d.status)}</span>
                        </td>
                        <td data-label="Attempts">{String(d.attempts)}</td>
                        <td data-label="Last Error">{String(d.lastError ?? 'None')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {meritEntries.length > 0 && (
            <section className="card">
              <div tabIndex={0} role="region" aria-labelledby="merit-cap" className="table-wrapper">
                <table>
                  <caption id="merit-cap">Published Merit List (Top 50)</caption>
                  <thead>
                    <tr>
                      <th>Rank</th>
                      <th>Application No</th>
                      <th>Shift</th>
                      <th>Raw</th>
                      <th>Normalised</th>
                      <th>Post</th>
                      <th>Revision</th>
                    </tr>
                  </thead>
                  <tbody>
                    {meritEntries.map((m) => (
                      <tr key={String(m.candidateId)}>
                        <th>#{String(m.rank)}</th>
                        <td data-label="Application No">{String(m.applicationNo)}</td>
                        <td data-label="Shift">{String(m.shiftId)}</td>
                        <td data-label="Raw">{String(m.rawMarks)}</td>
                        <td data-label="Normalised">{String(m.normalisedMarks)}</td>
                        <td data-label="Post">{String(m.selectedPost ?? '-')}</td>
                        <td data-label="Revision">v{String(m.revision)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}

      <section className="card">
        <h3>Live Cross-Service Trace Feed (WebSocket + Correlation IDs)</h3>
        <div className="trace-log" aria-live="off">
          {traces.length === 0 ? (
            <div>Waiting for live events...</div>
          ) : (
            traces.map((t, i) => (
              <div key={`${t.correlationId}-${i}`} className="trace-line">
                [{t.timestamp.slice(11, 19)}] [{t.correlationId.slice(0, 8)}] [{t.service}] {t.stage}: {t.message}
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
