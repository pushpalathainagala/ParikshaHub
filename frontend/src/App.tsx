import React, { useEffect, useState } from 'react';
import { apiRequest, type UserRole } from './api';

interface CandidateInfo {
  id: string;
  applicationNo: string;
  name: string;
  email: string;
  status: string;
  photoVersion: number;
}

interface TraceItem {
  correlationId: string;
  service: string;
  stage: string;
  message: string;
  timestamp: string;
}

export function App() {
  const [role, setRole] = useState<UserRole>('CANDIDATE');
  const [token, setToken] = useState<string>('');
  const [candidate, setCandidate] = useState<CandidateInfo | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const [clockIso, setClockIso] = useState<string>('');
  const [traces, setTraces] = useState<TraceItem[]>([]);

  // Candidate application form state (empty by default — no prefilled values)
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [dob, setDob] = useState('');
  const [pref1, setPref1] = useState('DIST-01');
  const [pref2, setPref2] = useState('DIST-02');
  const [pref3, setPref3] = useState('DIST-03');
  const [needsGroundFloor, setNeedsGroundFloor] = useState(false);
  const [needsScribe, setNeedsScribe] = useState(false);
  const [feeWaiver, setFeeWaiver] = useState(false);

  // Lookup & QR state
  const [qrInput, setQrInput] = useState('');
  const [qrResult, setQrResult] = useState<Record<string, unknown> | null>(null);
  const [lookupAppNo, setLookupAppNo] = useState('');
  const [resultData, setResultData] = useState<Record<string, unknown> | null>(null);
  const [admitStatus, setAdmitStatus] = useState<Record<string, unknown> | null>(null);

  // Admin / Ops data
  const [centres, setCentres] = useState<Array<Record<string, unknown>>>([]);
  const [reviewQueue, setReviewQueue] = useState<Array<Record<string, unknown>>>([]);
  const [objections, setObjections] = useState<Array<Record<string, unknown>>>([]);
  const [meritEntries, setMeritEntries] = useState<Array<Record<string, unknown>>>([]);
  const [simConfig, setSimConfig] = useState<Record<string, unknown> | null>(null);
  const [simLedger, setSimLedger] = useState<Record<string, unknown> | null>(null);

  async function loginAs(targetRole: UserRole, appNo?: string) {
    try {
      const res = await apiRequest<{ token: string; candidate?: CandidateInfo | null }>(
        '/api/identity/auth/demo-login',
        {
          method: 'POST',
          body: JSON.stringify({ role: targetRole, applicationNo: appNo })
        }
      );
      setRole(targetRole);
      setToken(res.token);
      if (res.candidate) {
        setCandidate(res.candidate);
      }
      setStatusMsg({ type: 'ok', text: `Signed in as ${targetRole}` });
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
    void loginAs('CANDIDATE');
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

  async function handleApply(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await apiRequest<{ candidate: CandidateInfo; token: string }>('/api/identity/candidates', {
        method: 'POST',
        body: JSON.stringify({
          name,
          email,
          phone,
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
      setName('');
      setEmail('');
      setPhone('');
      setDob('');
      setNeedsGroundFloor(false);
      setNeedsScribe(false);
      setFeeWaiver(false);
      setStatusMsg({ type: 'ok', text: `Application created: ${res.candidate.applicationNo}` });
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
      setStatusMsg({
        type: 'ok',
        text: `Payment status: ${res.payment.status}${res.idempotentHit ? ' (idempotent, not double-charged)' : ''}`
      });
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handlePhotoUpdate() {
    if (!candidate) return;
    try {
      const res = await apiRequest<{ candidate: CandidateInfo; message: string }>(
        `/api/identity/candidates/${candidate.id}/photo`,
        { method: 'POST', token, body: JSON.stringify({}) }
      );
      setCandidate(res.candidate);
      setStatusMsg({ type: 'ok', text: res.message });
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handleCheckAdmit() {
    if (!candidate) return;
    try {
      const data = await apiRequest<Record<string, unknown>>(
        `/api/allocation/admit-cards/${candidate.id}/status`,
        { token }
      );
      setAdmitStatus(data);
      const card = data.latestCard as { qrToken?: string } | null;
      if (card?.qrToken) setQrInput(card.qrToken);
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function handleVerifyQr(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await apiRequest<Record<string, unknown>>(`/api/read/qr/${encodeURIComponent(qrInput)}`);
      setQrResult(res);
    } catch (err) {
      setQrResult({ valid: false, error: (err as Error).message });
    }
  }

  async function handleLookupResult(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await apiRequest<Record<string, unknown>>(`/api/read/results/${encodeURIComponent(lookupAppNo)}`);
      setResultData(res);
      setStatusMsg({ type: 'ok', text: `Loaded result for ${lookupAppNo}` });
    } catch (err) {
      setResultData(null);
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  async function loadAdminPanels() {
    try {
      const [cData, rqData, objData, simC, simL] = await Promise.all([
        apiRequest<{ centres: Array<Record<string, unknown>> }>('/api/allocation/centres'),
        apiRequest<{ sheets: Array<Record<string, unknown>> }>('/api/scoring/review-queue', { token }).catch(() => ({
          sheets: []
        })),
        apiRequest<{ objections: Array<Record<string, unknown>> }>('/api/scoring/objections'),
        apiRequest<Record<string, unknown>>('/sim/config'),
        apiRequest<Record<string, unknown>>('/sim/ledger')
      ]);
      setCentres(cData.centres.slice(0, 15));
      setReviewQueue(rqData.sheets);
      setObjections(objData.objections);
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
      const res = await apiRequest<Record<string, unknown>>(url, {
        method,
        token,
        body: method === 'GET' ? undefined : JSON.stringify(body)
      });
      setStatusMsg({ type: 'ok', text: `Action succeeded: ${JSON.stringify(res).slice(0, 160)}` });
      await loadAdminPanels();
      await refreshClock();
    } catch (err) {
      setStatusMsg({ type: 'error', text: (err as Error).message });
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <h1>ParikshaHub</h1>
          <p>Saptagiri State Recruitment Board · System Clock: {clockIso || 'live'}</p>
        </div>
        <nav className="role-bar" aria-label="Role Switcher">
          {(['CANDIDATE', 'ADMIN', 'EXPERT', 'HUB_OPERATOR', 'DEPARTMENT'] as UserRole[]).map((r) => (
            <button
              key={r}
              type="button"
              className={role === r ? 'active-tab' : ''}
              onClick={() => {
                void loginAs(r).then(() => {
                  if (r !== 'CANDIDATE') void loadAdminPanels();
                });
              }}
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
            <h2 id="apply-heading">1. Candidate Application</h2>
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
                <label htmlFor="cand-phone">Phone</label>
                <input
                  id="cand-phone"
                  name="phone"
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
                <select id="pref1" value={pref1} onChange={(e) => setPref1(e.target.value)}>
                  {Array.from({ length: 10 }, (_, i) => `DIST-${String(i + 1).padStart(2, '0')}`).map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </div>
              <div className="form-group">
                <label htmlFor="pref2">District Preference 2</label>
                <select id="pref2" value={pref2} onChange={(e) => setPref2(e.target.value)}>
                  {Array.from({ length: 10 }, (_, i) => `DIST-${String(i + 1).padStart(2, '0')}`).map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </div>
              <div className="form-group">
                <label htmlFor="pref3">District Preference 3</label>
                <select id="pref3" value={pref3} onChange={(e) => setPref3(e.target.value)}>
                  {Array.from({ length: 10 }, (_, i) => `DIST-${String(i + 1).padStart(2, '0')}`).map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </div>
              <div className="checkbox-row">
                <input
                  id="gf"
                  type="checkbox"
                  checked={needsGroundFloor}
                  onChange={(e) => setNeedsGroundFloor(e.target.checked)}
                />
                <label htmlFor="gf">Disability: Ground-floor seat required</label>
              </div>
              <div className="checkbox-row">
                <input
                  id="scribe"
                  type="checkbox"
                  checked={needsScribe}
                  onChange={(e) => setNeedsScribe(e.target.checked)}
                />
                <label htmlFor="scribe">Scribe required</label>
              </div>
              <div className="checkbox-row">
                <input
                  id="waiver"
                  type="checkbox"
                  checked={feeWaiver}
                  onChange={(e) => setFeeWaiver(e.target.checked)}
                />
                <label htmlFor="waiver">Eligible for full ₹500 fee waiver</label>
              </div>
              <button type="submit" className="primary">Submit Application</button>
            </form>
          </section>

          <div>
            <section className="card">
              <h2>2. Candidate Actions & Admit Card</h2>
              {candidate ? (
                <div>
                  <p>
                    <strong>{candidate.name}</strong> ({candidate.applicationNo}) — Status:{' '}
                    <span className="badge ok">{candidate.status}</span> · Photo v{candidate.photoVersion}
                  </p>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <button type="button" className="primary" onClick={handlePayFee}>
                      Pay ₹500 Exam Fee
                    </button>
                    <button type="button" onClick={handlePhotoUpdate}>
                      Update Photo (Urgent Reissue)
                    </button>
                    <button type="button" onClick={handleCheckAdmit}>
                      Check Admit Card Status
                    </button>
                  </div>
                  {admitStatus && (
                    <pre style={{ background: '#f8fafc', padding: '0.6rem', overflow: 'auto', fontSize: '0.8rem' }}>
                      {JSON.stringify(admitStatus, null, 2)}
                    </pre>
                  )}
                </div>
              ) : (
                <p>No candidate selected yet.</p>
              )}
            </section>

            <section className="card">
              <h2>3. Result Lookup & Mark Breakdown</h2>
              <form onSubmit={handleLookupResult}>
                <div className="form-group">
                  <label htmlFor="app-lookup">Application Number</label>
                  <input
                    id="app-lookup"
                    value={lookupAppNo}
                    onChange={(e) => setLookupAppNo(e.target.value)}
                    required
                  />
                </div>
                <button type="submit" className="primary">Fetch Result</button>
              </form>
              {resultData && (
                <pre style={{ background: '#f8fafc', padding: '0.6rem', overflow: 'auto', fontSize: '0.8rem' }}>
                  {JSON.stringify(resultData, null, 2)}
                </pre>
              )}
            </section>

            <section className="card">
              <h2>4. Public Admit Card QR Verification</h2>
              <form onSubmit={handleVerifyQr}>
                <div className="form-group">
                  <label htmlFor="qr-token">QR Token</label>
                  <input id="qr-token" value={qrInput} onChange={(e) => setQrInput(e.target.value)} required />
                </div>
                <button type="submit">Verify QR</button>
              </form>
              {qrResult && (
                <pre style={{ background: '#f8fafc', padding: '0.6rem', overflow: 'auto', fontSize: '0.8rem' }}>
                  {JSON.stringify(qrResult, null, 2)}
                </pre>
              )}
            </section>
          </div>
        </div>
      )}

      {role !== 'CANDIDATE' && (
        <div>
          <section className="card">
            <h2>{role} Operations Console</h2>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginBlockEnd: '1rem' }}>
              <button type="button" onClick={loadAdminPanels}>Refresh Data</button>
              {role === 'ADMIN' && (
                <>
                  <button type="button" className="primary" onClick={() => runAdminAction('/api/allocation/run')}>
                    Run Deterministic Allocation
                  </button>
                  <button type="button" onClick={() => runAdminAction('/api/allocation/admit-cards/generate-bulk')}>
                    Bulk Generate Admit Cards
                  </button>
                  <button type="button" onClick={() => runAdminAction('/api/scoring/score-all', { mode: 'sync' })}>
                    Score Sheets & Normalise
                  </button>
                  <button type="button" className="primary" onClick={() => runAdminAction('/api/scoring/publish', { reason: 'Final Publication' })}>
                    Publish Results
                  </button>
                  <button type="button" onClick={() => runAdminAction('/api/notify/reconcile')}>
                    Reconcile SMS Silent Drops
                  </button>
                  <button type="button" className="danger" onClick={() => runAdminAction('/api/read/merit/delete')}>
                    Delete Merit List
                  </button>
                  <button type="button" onClick={() => runAdminAction('/api/read/rebuild')}>
                    Rebuild Merit from Events
                  </button>
                </>
              )}
              {role === 'DEPARTMENT' && (
                <button type="button" className="primary" onClick={() => runAdminAction('/api/notify/departments/retry-pending')}>
                  Retry Pending Dept Webhooks
                </button>
              )}
            </div>

            {role === 'ADMIN' && centres.length > 0 && (
              <div tabIndex={0} role="region" aria-labelledby="centres-cap" className="table-wrapper">
                <table>
                  <caption id="centres-cap">Exam Centres & Capacity Check (First 15)</caption>
                  <thead>
                    <tr>
                      <th>Centre Code</th>
                      <th>District</th>
                      <th>Total Seats</th>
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
                          <td data-label="Total Seats">{String(c.totalSeats)} x 3 shifts</td>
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
                                onClick={() => runAdminAction(`/api/allocation/centres/${String(c.id)}/cancel`, { reason: 'Admin cancellation' })}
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

          {meritEntries.length > 0 && (
            <section className="card">
              <div tabIndex={0} role="region" aria-labelledby="merit-cap" className="table-wrapper">
                <table>
                  <caption id="merit-cap">Published Merit List</caption>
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

          <div className="grid-two">
            <section className="card">
              <h3>Review Queue ({reviewQueue.length}) & Objections ({objections.length})</h3>
              <pre style={{ background: '#f8fafc', padding: '0.6rem', maxHeight: '220px', overflow: 'auto', fontSize: '0.8rem' }}>
                {JSON.stringify({ reviewQueue, objections: objections.slice(0, 10) }, null, 2)}
              </pre>
            </section>
            <section className="card">
              <h3>Simulator Fault Config & Ledger</h3>
              <pre style={{ background: '#f8fafc', padding: '0.6rem', maxHeight: '220px', overflow: 'auto', fontSize: '0.8rem' }}>
                {JSON.stringify({ simConfig, simLedger }, null, 2)}
              </pre>
            </section>
          </div>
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
