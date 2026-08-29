## 复现

```bash
# Node 22.14.0 (LTS)
npm i -g @deepseek-ai/dsh        # 0.1.1-rc.2
dsh web --port 40000
```

进程启动即崩：

```
SyntaxError: The requested module 'node:zlib' does not provide an export named 'createZstdDecompress'
    at file:///usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js:10
    import { constants, createZstdDecompress, zstdCompress, zstdDecompress, zstdDecompressSync } from "node:zlib";
                                                                                              ^^^^^^^^^^^^^^^^^^^^
```

升级到 Node v24.19.0 后同一环境完全正常。

## 问题

1. 这些 `zstd*` API 需要 Node >= 24，但 `@deepseek-ai/dsh` 的 `package.json` 没有声明 `engines` 字段，`npm install -g` 时不会有任何警告
2. 报错发生在 ESM 模块实例化阶段，是一条与版本无关的 `SyntaxError`，用户很难联想到 Node 版本问题——我们排查时一开始怀疑的是插件加载系统（宿主是第三方的 dsh-hub，浏览器端表现为 `loaded without registering "@deepseek-ai/dsh-cordis-client-runner"`）

## 建议

- 声明 `"engines": { "node": ">=24" }`（至少在依赖了 zstd API 的子包上声明）
- CLI 入口处做运行时版本检查，低版本时给出明确的错误提示而不是让 zlib 的 SyntaxError 冒出来
