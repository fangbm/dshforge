import React, { useState } from 'react';

export default function Login() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function onSubmit(e) {
    e.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const res = await fetch('/hub/login', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username, password }),
        redirect: 'manual',
      });
      if (res.type === 'opaqueredirect' || res.status === 303) {
        // Session cookie is set; route by role.
        const me = await fetch('/hub/me').then((r) => r.json());
        window.location = me.role === 'admin' ? '/admin' : '/';
        return;
      }
      const text = await res.text();
      setError(res.status === 401 ? '用户名或密码错误'
        : res.status === 429 ? '尝试过多，请 1 分钟后再试'
        : text.slice(0, 120) || `登录失败 (${res.status})`);
    } catch {
      setError('网络错误，请重试');
    }
    setBusy(false);
  }

  return (
    <div className="page" style={{ justifyContent: 'center' }}>
      <form className="card" onSubmit={onSubmit}>
        <h1>DeepSeek Harness</h1>
        <p className="sub">登录你的独立工作区</p>
        <div className="field">
          <label htmlFor="u">用户名</label>
          <input id="u" className="input" autoComplete="username" autoFocus required
            value={username} onChange={(e) => setUsername(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="p">密码</label>
          <input id="p" className="input" type="password" autoComplete="current-password" required
            value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        <button className="btn btn-primary" disabled={busy}>{busy ? '登录中…' : '登录'}</button>
        <div className="error">{error}</div>
      </form>
    </div>
  );
}
