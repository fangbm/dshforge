#!/usr/bin/env node
// dsh-hub tenant management CLI (AUTH_MODE=virtual).
// Run as root:  sudo node src/hub-user.mjs <add|list|passwd|disable|enable|rm> [args]
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserStore, validName, provisionSysUser, purgeSysUser } from './users.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.HUB_DATA_DIR ?? path.join(__dirname, '..', 'data');
const store = new UserStore(path.join(DATA_DIR, 'users.json'));

function die(msg) {
  console.error(`错误: ${msg}`);
  process.exit(1);
}

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl._writeToOutput = function writeToOutput(s) {
      if (!rl.stdoutMuted) rl.output.write(s);
    };
    rl.question(question, (ans) => {
      rl.stdoutMuted = false;
      rl.close();
      resolve(ans);
    });
    rl.stdoutMuted = true; // mute from here on (question text already printed)
  });
}

async function readPassword(twice) {
  const pw = await ask('密码: ');
  if (!pw || pw.length < 6) die('密码至少 6 位');
  if (twice) {
    const again = await ask('再输一遍: ');
    if (pw !== again) die('两次输入不一致');
  }
  return pw;
}

const [cmd, name, arg] = process.argv.slice(2);

switch (cmd) {
  case 'add': {
    if (!validName(name)) die('用户名需为 2-27 位小写字母/数字/下划线/连字符，且以字母或数字或下划线开头');
    if (store.get(name)) die(`租户 ${name} 已存在`);
    const sysuser = `dhb-${name}`;
    const info = provisionSysUser(sysuser);
    const pw = arg ?? await readPassword(true);
    store.data.users[name] = {
      sysuser,
      hash: store.hash(pw),
      created: Date.now(),
      disabled: false,
    };
    store.save();
    console.log(`已创建租户 ${name} -> ${sysuser} (uid ${info.uid}, home ${info.home})`);
    break;
  }

  case 'list': {
    const rows = store.list();
    if (!rows.length) { console.log('(无租户)'); break; }
    for (const r of rows) {
      const state = r.disabled ? 'disabled' : 'active';
      console.log(`${r.name}\t${r.sysuser}\t${state}\t${new Date(r.created).toISOString()}`);
    }
    break;
  }

  case 'passwd': {
    const rec = store.get(name);
    if (!rec) die(`租户 ${name} 不存在`);
    const pw = arg ?? await readPassword(false);
    rec.hash = store.hash(pw);
    store.save();
    console.log(`已更新 ${name} 的密码（已有会话不受影响，可用 disable 立即吊销）`);
    break;
  }

  case 'disable': {
    const rec = store.get(name);
    if (!rec) die(`租户 ${name} 不存在`);
    rec.disabled = true;
    store.save();
    console.log(`已禁用 ${name}（其活动会话将被即时吊销）`);
    break;
  }

  case 'enable': {
    const rec = store.get(name);
    if (!rec) die(`租户 ${name} 不存在`);
    rec.disabled = false;
    store.save();
    console.log(`已启用 ${name}`);
    break;
  }

  case 'rm': {
    const rec = store.get(name);
    if (!rec) die(`租户 ${name} 不存在`);
    delete store.data.users[name];
    store.save();
    console.log(`已删除租户 ${name} 的登录记录`);
    if (arg === '--purge') {
      try {
        purgeSysUser(rec.sysuser);
        console.log(`已连同影子系统用户 ${rec.sysuser} 及其 home 一并删除`);
      } catch (err) {
        die(`${err.message}（可手动处理: sudo userdel -r ${rec.sysuser}）`);
      }
    } else {
      console.log(`影子系统用户 ${rec.sysuser} 已保留；彻底清除请加 --purge 重跑`);
    }
    break;
  }

  default:
    console.log(`用法: node src/hub-user.mjs <命令> [参数]
  add <name> [password]   创建租户（省略 password 则交互输入）
  list                    列出租户
  passwd <name> [password] 重置密码
  disable <name>          禁用登录并即时吊销会话
  enable <name>           重新启用
  rm <name> [--purge]     删除租户（--purge 连影子系统用户+home 一起删）`);
    process.exit(cmd ? 1 : 0);
}
