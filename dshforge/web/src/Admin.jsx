import React, { useCallback, useEffect, useState } from 'react';

async function api(method, path, body) {
  const res = await fetch(`/admin/api${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { window.location = '/hub/login'; throw new Error('会话已过期'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

function fmtTime(ts) {
  return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-';
}

function Pill({ tenant }) {
  const [cls, label] = tenant.disabled
    ? ['dis', '已禁用']
    : tenant.running ? ['on', '运行中'] : ['off', '已停止'];
  return <span className={`pill ${cls}`}>{label}</span>;
}

export default function Admin() {
  const [tenants, setTenants] = useState(null);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api('GET', '/tenants');
      setTenants(data.tenants);
      setError('');
    } catch (e) {
      if (e.message !== '会话已过期') setError(e.message);
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  async function create(e) {
    e.preventDefault();
    if (!name || !password) { setError('请填写租户名和密码'); return; }
    setCreating(true); setError('');
    try {
      await api('POST', '/tenants', { name, password });
      setName(''); setPassword('');
      await load();
    } catch (err) { setError(err.message); }
    setCreating(false);
  }

  async function changePassword(t) {
    const pw = window.prompt(`为 ${t.name} 设置新密码（至少 6 位）：`);
    if (!pw) return;
    try { await api('POST', `/tenants/${t.name}/passwd`, { password: pw }); }
    catch (err) { setError(err.message); }
    load();
  }

  async function toggleRun(t) {
    try { await api('POST', `/tenants/${t.name}/${t.running ? 'stop' : 'start'}`); await load(); }
    catch (err) { setError(err.message); }
  }

  async function toggleDisabled(t) {
    try { await api('POST', `/tenants/${t.name}/${t.disabled ? 'enable' : 'disable'}`); await load(); }
    catch (err) { setError(err.message); }
  }

  async function destroy(t) {
    if (!window.confirm(`彻底删除租户「${t.name}」及其全部数据？此操作不可恢复。`)) return;
    try { await api('DELETE', `/tenants/${t.name}`); await load(); }
    catch (err) { setError(err.message); }
  }

  return (
    <div className="page">
      <div className="console">
        <div className="console-head">
          <h1>租户管理</h1>
          <a href="/hub/logout">退出登录</a>
        </div>

        <form className="create-bar" onSubmit={create}>
          <input className="input" placeholder="租户名（小写字母、数字、- 或 _）"
            value={name} onChange={(e) => setName(e.target.value)} />
          <input className="input" placeholder="密码（≥6 位）" type="password"
            value={password} onChange={(e) => setPassword(e.target.value)} />
          <button className="btn btn-primary" disabled={creating}>
            {creating ? '创建中…' : '创建租户'}
          </button>
        </form>

        {error && <div className="toast-error">{error}</div>}

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th style={{ width: '18%' }}>租户</th>
                <th style={{ width: '16%' }}>IP</th>
                <th style={{ width: '14%' }}>状态</th>
                <th style={{ width: '22%' }}>创建时间</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {!tenants && (
                <tr><td className="empty" colSpan={5}>加载中…</td></tr>
              )}
              {tenants && tenants.length === 0 && (
                <tr><td className="empty" colSpan={5}>还没有租户，用上方表单创建第一个</td></tr>
              )}
              {tenants && tenants.map((t) => (
                <tr key={t.name}>
                  <td style={{ fontWeight: 500 }}>{t.name}</td>
                  <td className="mono">{t.ip ?? '-'}</td>
                  <td><Pill tenant={t} /></td>
                  <td className="mono">{fmtTime(t.createdAt)}</td>
                  <td className="actions">
                    <button className="btn btn-ghost" onClick={() => changePassword(t)}>改密</button>
                    <button className="btn btn-ghost" onClick={() => toggleRun(t)}>
                      {t.running ? '停止' : '启动'}
                    </button>
                    <button className="btn btn-ghost" onClick={() => toggleDisabled(t)}>
                      {t.disabled ? '启用' : '禁用'}
                    </button>
                    <button className="btn btn-danger" onClick={() => destroy(t)}>删除</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
