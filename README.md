# dshforge

多租户 DeepSeek Harness (dsh) 托管平台 — 每个租户一台 KVM micro-VM。

## 架构

```
浏览器 ──▶ dshforge hub (:3080) ──▶ 每租户 qemu micro-VM
             │                        ├─ dsh web (127.0.0.1:8080)
             │                        ├─ socat relay (:8081)
             │                        └─ dshforge 面板（设置页内置）
             └─ 管理台 /admin（管理员）
```

- **hub**：登录、租户管理、HTTP+WS 反向代理（cookie 路由）
- **driver-kvm**：qemu micro-VM 生命周期（provision/start/stop/hibernate/自愈）
- **golden image**：debootstrap 最小化 Ubuntu，含 dsh + 插件种子服务
- **dshforge 面板插件**：dsh 设置页内置的工作区状态/运维面板

## 目录

```
dshforge/           主项目
  src/              hub 服务端（server/driver/store/proxy/config）
  tools/            golden image 构建 + 插件种子
  web/              管理台 SPA（React + Vite）
  cli/              hub-admin 管理命令行
  deploy/           systemd 单元 + 网络配置
dshforge-plugin/    dshforge 工作区面板（dsh 设置页内置插件）
dsh-hub-src/        dsh-hub 参考实现
```

## 快速部署

```bash
# 1. 构建 golden image（需 Ubuntu 宿主机 + debootstrap + qemu）
sudo bash dshforge/tools/build-basevm.sh

# 2. 安装 hub 服务
sudo cp dshforge/deploy/* /etc/systemd/system/
sudo systemctl enable --now dshforge

# 3. 创建管理员 + 租户
sudo node dshforge/cli/hub-admin.mjs bootstrap-admin
sudo node dshforge/cli/hub-admin.mjs add <tenant> <password>
```

## 面板功能（dsh 设置页内置）

- 运行状态：CPU / 内存 / 负载 / 数据盘水位 / 网络速率 / 会话
- 连通性：模型 API / 代理 / DNS 三项探活
- 快捷操作：一键清理 / 代理切换 / 重启 dsh / 休眠（秒级恢复）
- 账号与数据：自助修改密码 / 每日备份列表 + 恢复

## License

原创贡献使用 [MITNC-1.0](LICENSE)。

dsh-hub 参考实现及其复用代码继续使用 [上游 MIT 许可证](dsh-hub-src/LICENSE)，内置第三方依赖适用各自的许可证。
