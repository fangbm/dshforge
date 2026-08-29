## 环境

- Ubuntu 24.04，Node 22.14.0（按 README 要求 `Node >= 20` 安装）
- dsh：`@deepseek-ai/dsh@0.1.1-rc.2`（npm 全局安装，`DSH_BIN` 指向其 `lib/bin.js`）
- dsh-hub：main 分支最新，systemd 以 root 运行（full isolation mode）

## 现象

登录后浏览器报错：

```
Failed to load plugins
failed to import loader entry ... (@deepseek-ai/dsh-cordis-client-runner):
client-modules: bundle /plugins/@deepseek-ai/dsh-cordis-client-runner/client.js?rev=...
loaded without registering "@deepseek-ai/dsh-cordis-client-runner" via __ModuleLoader__.load
```

hub 日志中每个用户实例 spawn 后立刻退出并反复重启：

```
[hub] proxy error: read ECONNRESET
[hub] dsh for fangbm exited (code=1 signal=null)
[hub] spawning dsh for fangbm (uid 1000) ...
[hub] dsh for fangbm exited (code=1 signal=null)
```

## 根因

后端实例日志里的真实错误：

```
SyntaxError: The requested module 'node:zlib' does not provide an export named 'createZstdDecompress'
    at file:///usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js:10
```

`createZstdDecompress` 等 zstd API 是 Node 24 才加入的。当前 npm 版 dsh 实际要求 **Node >= 24**，README 的 `Node >= 20` 已不成立；`dsh-hub.service` 示例里引用的 `node/v22.22.2` 同样会踩坑。

## 验证

升级到 Node v24.19.0 后，同一套部署一切正常。

## 建议

- README 与 `engines` 要求更新为 `node >= 24`
- `dsh-hub.service` 示例中的 v22 路径同步更新，或加注释提醒 Node 版本需跟随 dsh 上游要求
- 可选：启动时对 spawn 出的 dsh 做一次快速健康检查，把「后端秒退」的根因直接打进 hub 日志（这次浏览器端的 ModuleLoader 报错与真实原因相距甚远，排查绕了弯路）
