import { useEffect, useState, type ReactNode } from 'react';

// A plain working interface over the documented APIs, one panel per role.
// The brief judges the core; this exists so each role can drive the system.

type Session = { token: string; role: string; sub: string };
const SVC = { reg: 'registration', alloc: 'allocation', scan: 'scanning', score: 'scoring', results: 'results', notif: 'notification', sim: 'simulators' } as const;

function useApi(session: Session | null) {
  return async (svc: keyof typeof SVC, path: string, opts: { method?: string; body?: unknown } = {}) => {
    const r = await fetch(`/api/${SVC[svc]}${path}`, {
      method: opts.method ?? (opts.body ? 'POST' : 'GET'),
      headers: { 'content-type': 'application/json', ...(session ? { authorization: `Bearer ${session.token}` } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const text = await r.text();
    let json: any = text;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    if (!r.ok) throw new Error(`${r.status}: ${typeof json === 'string' ? json : json.error ?? JSON.stringify(json)}`);
    return json;
  };
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return <section><h2>{title}</h2>{children}</section>;
}

function Output({ value }: { value: unknown }) {
  if (value === undefined) return null;
  if (value instanceof Error) return <p className="error">{value.message}</p>;
  return <pre>{JSON.stringify(value, null, 2)}</pre>;
}

/** A button that calls the API and shows the answer underneath. */
function Action({ label, run, secondary }: { label: string; run: () => Promise<unknown>; secondary?: boolean }) {
  const [out, setOut] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  return (
    <div>
      <button className={secondary ? 'secondary' : ''} disabled={busy} onClick={async () => { setBusy(true); try { setOut(await run()); } catch (e) { setOut(e); } setBusy(false); }}>{busy ? '…' : label}</button>
      <Output value={out} />
    </div>
  );
}

function Login({ onLogin }: { onLogin: (s: Session) => void }) {
  const [mode, setMode] = useState<'candidate' | 'staff'>('candidate');
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [err, setErr] = useState('');
  const submit = async () => {
    setErr('');
    const body = mode === 'candidate' ? { applicantId: a, dob: b } : { username: a, password: b };
    const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) return setErr(j.error);
    onLogin(j);
  };
  return (
    <Panel title="Sign in">
      <div className="row">
        <select value={mode} onChange={(e) => setMode(e.target.value as any)}>
          <option value="candidate">Candidate</option>
          <option value="staff">Staff / department</option>
        </select>
        <input placeholder={mode === 'candidate' ? 'Roll number (e.g. A0000001)' : 'Username'} value={a} onChange={(e) => setA(e.target.value)} />
        <input placeholder={mode === 'candidate' ? 'Date of birth YYYY-MM-DD' : 'Password'} type={mode === 'staff' ? 'password' : 'text'} value={b} onChange={(e) => setB(e.target.value)} />
        <button onClick={submit}>Sign in</button>
      </div>
      {err && <p className="error">{err}</p>}
      <p className="muted">Demo staff logins: controller/controller123, expert/expert123, reviewer/reviewer123, finance/finance123, admin/admin123, D01/dept123. Demo candidates: see README.</p>
      <Register />
    </Panel>
  );
}

function Register() {
  const [f, setF] = useState({ name: '', dob: '', phone: '', p1: 'DIST01', p2: 'DIST02', p3: 'DIST03', groundFloor: false, scribe: false, feeWaiver: false });
  const [out, setOut] = useState<unknown>();
  const ds = Array.from({ length: 30 }, (_, i) => `DIST${String(i + 1).padStart(2, '0')}`);
  const set = (k: string, v: unknown) => setF({ ...f, [k]: v });
  return (
    <details>
      <summary>New applicant? Apply</summary>
      <div className="row">
        <input placeholder="Full name" value={f.name} onChange={(e) => set('name', e.target.value)} />
        <input placeholder="DOB YYYY-MM-DD" value={f.dob} onChange={(e) => set('dob', e.target.value)} />
        <input placeholder="Phone" value={f.phone} onChange={(e) => set('phone', e.target.value)} />
        {(['p1', 'p2', 'p3'] as const).map((k) => (
          <select key={k} value={f[k]} onChange={(e) => set(k, e.target.value)}>{ds.map((d) => <option key={d}>{d}</option>)}</select>
        ))}
        <label><input type="checkbox" checked={f.groundFloor} onChange={(e) => set('groundFloor', e.target.checked)} /> ground floor</label>
        <label><input type="checkbox" checked={f.scribe} onChange={(e) => set('scribe', e.target.checked)} /> scribe</label>
        <label><input type="checkbox" checked={f.feeWaiver} onChange={(e) => set('feeWaiver', e.target.checked)} /> fee waiver</label>
        <button onClick={async () => {
          const r = await fetch('/api/registration/applicants', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: f.name, dob: f.dob, phone: f.phone, districtPrefs: [f.p1, f.p2, f.p3], groundFloor: f.groundFloor, scribe: f.scribe, feeWaiver: f.feeWaiver }) });
          setOut(await r.json());
        }}>Apply</button>
      </div>
      <Output value={out} />
    </details>
  );
}

function Candidate({ s }: { s: Session }) {
  const api = useApi(s);
  const [obj, setObj] = useState({ shift: 'S1', question: 1, claimed: 'A' });
  return (
    <>
      <Panel title="My application and fee">
        <Action label="Show application" run={() => api('reg', `/applicants/${s.sub}`)} />
        <Action label="Pay exam fee (₹500)" run={async () => {
          const p = await api('reg', `/applicants/${s.sub}/payments`, { method: 'POST', body: {} });
          // Demo: the simulated gateway's "customer pays" step.
          const paid = await fetch(`/api/simulators/gw/orders/${p.orderId}/pay`, { method: 'POST' }).then((r) => r.json());
          return { order: p, gateway: paid };
        }} />
      </Panel>
      <Panel title="Admit card">
        <Action label="Where is my admit card?" run={() => api('alloc', `/admit-cards/${s.sub}`)} />
        <button className="secondary" onClick={async () => {
          const r = await fetch(`/api/allocation/admit-cards/${s.sub}/pdf`, { headers: { authorization: `Bearer ${s.token}` } });
          if (!r.ok) return alert(await r.text());
          window.open(URL.createObjectURL(await r.blob()));
        }}>Download PDF</button>
      </Panel>
      <Panel title="Answer key objection (₹100 per question, refunded if upheld)">
        <div className="row">
          <select value={obj.shift} onChange={(e) => setObj({ ...obj, shift: e.target.value })}><option>S1</option><option>S2</option><option>S3</option></select>
          <input type="number" min={1} max={150} value={obj.question} onChange={(e) => setObj({ ...obj, question: Number(e.target.value) })} />
          <select value={obj.claimed} onChange={(e) => setObj({ ...obj, claimed: e.target.value })}>{['A', 'B', 'C', 'D'].map((x) => <option key={x}>{x}</option>)}</select>
        </div>
        <Action label="File and pay" run={async () => {
          const o = await api('reg', `/applicants/${s.sub}/objections`, { body: obj });
          await fetch(`/api/simulators/gw/orders/${o.orderId}/pay`, { method: 'POST' });
          return o;
        }} />
      </Panel>
      <Panel title="Result">
        <Action label="Show my result (with every correction and why)" run={() => api('results', `/results/${s.sub}`)} />
        <Action label="My notifications" secondary run={() => api('notif', `/notifications/${s.sub}`)} />
      </Panel>
    </>
  );
}

function Controller({ s }: { s: Session }) {
  const api = useApi(s);
  const [centre, setCentre] = useState('C001');
  const [rev, setRev] = useState(1);
  const [at, setAt] = useState('');
  const [shift, setShift] = useState('S1');
  return (
    <>
      <Panel title="Allocation and admit cards">
        <div className="row">
          <Action label="Run allocation" run={() => api('alloc', '/allocation/runs', { body: { mode: 'commit' } })} />
          <Action label="Verify (re-run, compare)" secondary run={() => api('alloc', '/allocation/runs', { body: { mode: 'verify' } })} />
          <Action label="Release admit cards" run={() => api('alloc', '/admit-cards/release', { method: 'POST', body: {} })} />
          <Action label="Card status" secondary run={() => api('alloc', '/admit-cards-summary')} />
        </div>
        <div className="row">
          <input value={centre} onChange={(e) => setCentre(e.target.value)} />
          <Action label="Cancel centre (move only its candidates)" run={() => api('alloc', `/centres/${centre}/cancel`, { body: { reason: 'cancelled by controller' } })} />
        </div>
        <Action label="Centres" secondary run={() => api('alloc', '/centres')} />
      </Panel>
      <Panel title="Scanning">
        <div className="row">
          <Action label="Scanning stats" secondary run={() => api('scan', '/stats')} />
          <select value={shift} onChange={(e) => setShift(e.target.value)}><option>S1</option><option>S2</option><option>S3</option></select>
          <Action label="Close shift" run={() => api('scan', `/shifts/${shift}/close`, { body: {} })} />
          <Action label="Corrupt images" secondary run={() => api('scan', '/corrupt')} />
        </div>
      </Panel>
      <Panel title="Scoring and results">
        <div className="row">
          <Action label="Scoring status" secondary run={() => api('score', '/status')} />
          <Action label="Revisions" secondary run={() => api('results', '/revisions')} />
          <Action label="Merit (top 100)" secondary run={() => api('results', '/merit')} />
          <Action label="Department deliveries" secondary run={() => api('results', '/departments/deliveries')} />
        </div>
        <div className="row">
          <input type="number" value={rev} onChange={(e) => setRev(Number(e.target.value))} />
          <input placeholder="publish at, e.g. 2027-01-20T10:00:00+05:30" value={at} onChange={(e) => setAt(e.target.value)} size={32} />
          <Action label="Schedule publication" run={() => api('results', '/publications', { body: { revision: rev, publishAt: new Date(at).toISOString() } })} />
        </div>
      </Panel>
      <Panel title="Operations">
        <div className="row">
          <Action label="Alerts" secondary run={() => api('reg', '/admin/alerts')} />
          <Action label="Queues" secondary run={() => api('reg', '/admin/queues')} />
          <Action label="Platform clock" secondary run={() => api('reg', '/admin/clock')} />
        </div>
      </Panel>
    </>
  );
}

function Expert({ s }: { s: Session }) {
  const api = useApi(s);
  const [shift, setShift] = useState('S1');
  const [changes, setChanges] = useState('[{"question": 5, "accept": ["B"]}, {"question": 100, "dropped": true}]');
  const [final, setFinal] = useState(false);
  return (
    <Panel title="Answer keys">
      <div className="row">
        <select value={shift} onChange={(e) => setShift(e.target.value)}><option>S1</option><option>S2</option><option>S3</option></select>
        <Action label="Show key versions" secondary run={() => api('score', `/keys/${shift}`)} />
        <Action label="Objections summary" secondary run={() => api('reg', '/objections')} />
      </div>
      <p className="muted">Revise the latest key. Changes: question, accept (one or more answers), or dropped.</p>
      <textarea rows={3} cols={80} value={changes} onChange={(e) => setChanges(e.target.value)} />
      <div className="row">
        <label><input type="checkbox" checked={final} onChange={(e) => setFinal(e.target.checked)} /> final</label>
        <Action label="Publish revised key" run={() => api('score', `/keys/${shift}`, { body: { changes: JSON.parse(changes), final, reason: 'revised by subject experts' } })} />
      </div>
    </Panel>
  );
}

function Reviewer({ s }: { s: Session }) {
  const api = useApi(s);
  const [q, setQ] = useState<any>();
  const load = async () => setQ(await api('scan', '/review-queue'));
  useEffect(() => void load(), []);
  return (
    <Panel title={`Manual review queue (${q?.total ?? '…'})`}>
      <p className="muted">'?' marks could not be read. Replace each with A–D or '-' (blank) and submit.</p>
      {q?.items.map((it: any) => <ReviewItem key={it.serial} it={it} submit={async (r) => { await api('scan', `/review/${it.serial}`, { body: { responses: r } }); await load(); }} />)}
    </Panel>
  );
}
function ReviewItem({ it, submit }: { it: any; submit: (r: string) => Promise<void> }) {
  const [v, setV] = useState(it.bubbles);
  return (
    <div className="row">
      <code>{it.serial}</code>
      <input value={v} onChange={(e) => setV(e.target.value)} size={60} />
      <button onClick={() => submit(v)}>Submit</button>
    </div>
  );
}

function Department({ s }: { s: Session }) {
  const api = useApi(s);
  return (
    <Panel title={`Department ${s.sub}`}>
      <Action label="Current selections" run={() => api('results', `/departments/${s.sub}/selections`)} />
      <Action label="Notification feed (catch up after downtime)" secondary run={() => api('results', `/departments/${s.sub}/feed?after=0`)} />
    </Panel>
  );
}

export function App() {
  const [s, setS] = useState<Session | null>(() => {
    try { return JSON.parse(sessionStorage.getItem('ph') ?? 'null'); } catch { return null; }
  });
  const login = (x: Session | null) => {
    try { x ? sessionStorage.setItem('ph', JSON.stringify(x)) : sessionStorage.removeItem('ph'); } catch { /* storage unavailable */ }
    setS(x);
  };
  return (
    <>
      <header><strong>ParikshaHub · Saptagiri State Recruitment Board</strong>{s && <span>{s.role} {s.sub} <button className="secondary" onClick={() => login(null)}>Sign out</button></span>}</header>
      <main>
        {!s && <Login onLogin={login} />}
        {s?.role === 'candidate' && <Candidate s={s} />}
        {(s?.role === 'controller' || s?.role === 'admin') && <Controller s={s} />}
        {(s?.role === 'expert' || s?.role === 'admin') && <Expert s={s} />}
        {s?.role === 'reviewer' && <Reviewer s={s} />}
        {s?.role === 'department' && <Department s={s} />}
        {s?.role === 'finance' && <Panel title="Finance"><p className="muted">Payment reconciliation runs automatically. Look up an applicant's payments:</p><FinanceLookup s={s} /></Panel>}
      </main>
    </>
  );
}

function FinanceLookup({ s }: { s: Session }) {
  const api = useApi(s);
  const [id, setId] = useState('');
  return <div className="row"><input placeholder="Applicant id" value={id} onChange={(e) => setId(e.target.value)} /><Action label="Show" run={() => api('reg', `/applicants/${id}`)} /></div>;
}
