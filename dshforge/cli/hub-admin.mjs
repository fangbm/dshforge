#!/usr/bin/env node
// dshforge tenant/admin CLI.
// Run as root: sudo node cli/hub-admin.mjs <cmd> ...
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
process.env.DSHFORGE_DATA ??= '/var/lib/dshforge/data';
process.env.DSHFORGE_TENANTS ??= '/var/lib/dshforge/tenants';
process.env.DSHFORGE_BASE ??= '/var/lib/dshforge/base';

const { store, listTenants, createTenant, removeTenant, setPassword, setDisabled, startTenant, stopTenant } =
  await import('../src/tenants.mjs');
const { reapOrphans } = await import('../src/tenants.mjs');

function die(msg) { console.error(`错误: ${msg}`); process.exit(1); }

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl._writeToOutput = function (s) { if (!rl.stdoutMuted) rl.output.write(s); };
    rl.question(question, (ans) => {
      rl.stdoutMuted = false;
      rl.close();
      resolve(ans);
    });
    rl.stdoutMuted = true;
  });
}

async function readPassword() {
  const pw = await ask('密码: ');
  if (!pw || pw.length < 6) die('密码至少 6 位');
  return pw;
}

const [cmd, name, arg] = process.argv.slice(2);

switch (cmd) {
  case 'bootstrap-admin': {
    // First-run helper: create an admin account to use the web console.
    const uname = name ?? 'admin';
    const pw = arg ?? await readPassword();
    store.create(uname, { role: 'admin', password: pw });
    console.log(`已创建管理员 ${uname}，登录 http://<host>:${process.env.HUB_PORT ?? 3080}/admin 管理租户`);
    break;
  }
  case 'add': {
    if (!name) die('用法: add <tenant> [password]');
    const pw = arg ?? await readPassword();
    createTenant(name, pw);
    console.log(`已创建租户 ${name}`);
    break;
  }
  case 'list': {
    const rows = listTenants().concat(store.list('admin').map((a) => ({ name: a.name, role: 'admin', disabled: a.disabled, createdAt: a.createdAt, ip: null, running: false })));
    if (!rows.length) { console.log('(无账号)'); break; }
    for (const r of rows) {
      const role = r.role === 'admin' ? '管理员' : '租户';
      const state = r.disabled ? 'disabled' : (r.role === 'admin' ? '' : (r.running ? '运行中' : '已停止'));
      const when = r.createdAt ? new Date(r.createdAt).toISOString() : '-';
      console.log(`${r.name}\t${role}\t${r.ip ?? '-'}\t${state}\t${when}`);
    }
    break;
  }
  case 'passwd': {
    if (!name) die('用法: passwd <name> [password]');
    const rec = store.get(name);
    if (!rec) die(`不存在: ${name}`);
    setPassword(name, arg ?? await readPassword());
    console.log(`已更新 ${name} 的密码`);
    break;
  }
  case 'disable': setDisabled(name, true); console.log(`已禁用 ${name}`); break;
  case 'enable': setDisabled(name, false); console.log(`已启用 ${name}`); break;
  case 'start': await startTenant(name); console.log(`已启动 ${name}`); break;
  case 'stop': await stopTenant(name); console.log(`已停止 ${name}`); break;
  case 'rm': {
    if (arg !== '--force') {
      const ok = await ask(`彻底删除租户 ${name} 及其全部数据? 输入 yes 确认: `);
      if (ok.trim() !== 'yes') die('已取消');
    }
    await removeTenant(name);
    console.log(`已删除 ${name}`);
    break;
  }
  case 'reap': reapOrphans(); console.log('已清理孤儿容器'); break;
  default:
    console.log(`用法: node cli/hub-admin.mjs <命令>
  bootstrap-admin [name] [password]   创建管理员（首次使用管理台前执行一次）
  add <tenant> [password]             创建租户
  list                                列出全部账号
  passwd <name> [password]            重置密码
  disable|enable <name>               禁用/启用（禁用即时踢下线）
  start|stop <tenant>                 手动启停容器机
  rm <tenant> [--force]               彻底删除租户及数据
  reap                                清理孤儿容器机`);
}
