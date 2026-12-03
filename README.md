# stun-jump：有了 NAT1，用 Cloudflare Worker 给家里服务一个固定入口

家宽没有公网 IPv4，但测出来是 NAT1（全锥形）？用 Lucky 的 STUN 打洞就能让外网直接连进家里。
问题是 STUN 拿到的「公网 IP:端口」过一阵就会变。这个 Worker 只做一件事：**记住最新地址，把人和 App 指过去**。

- 流量全部直连回家，不经过 Cloudflare 中转，不限速、不吃 Worker 流量。
- 地址变化后最多约 1 分钟自动跟上（KV 边缘缓存）。
- 一个 Worker 可以挂多个服务（immich、NAS、博客……），每个服务一个 name。

> 本仓库是抖音 / B站「vibe」账号第 4 期视频的配套代码：《有了 NAT1，能拿来干嘛？》

## 流程

```mermaid
flowchart LR
  subgraph 家里
    S[immich 等服务] --- L[Lucky STUN<br/>打洞 + TLS 证书]
  end
  L -- 地址变了就 POST /_update --> W[Cloudflare Worker<br/>KV 记住 IP:端口]
  W -- 同时把 A 记录改成新 IP --> D[im.example.com]
  U[浏览器] -- go.example.com/immich --> W
  W -- 302 跳到 https://im.example.com:端口 --> U
  A[immich App] -- photos.example.com/.well-known/immich --> W
  W -- 告诉它真实 API 地址 --> A
  U & A == 之后全部直连 ==> L
```

## 三种入口

| 入口 | 给谁用 | Worker 做什么 |
| --- | --- | --- |
| `https://go.example.com/<name>/` | 发给朋友的链接 | 302 跳到当前 `IP:端口` |
| `https://photos.example.com/` | 想要一个像正经网站的地址 | 返回一个全屏 iframe 页面，里面是直连地址 |
| `photos.example.com` 填进 immich App | 手机 App | `/.well-known/immich` 返回真实 API 地址；`/api/*` 用 307 指过去（保留 POST 上传） |

## 部署

1. **Lucky**（家里常开的那台机器）
   - 打开 STUN 内网穿透，新建规则：TCP，目标填服务的内网地址，例如 `192.168.1.10:2283`。
   - **光猫后面还有一层 OpenWrt 路由时**：路由的全锥形（fullcone）通常只对 UDP 生效，TCP 从外面进来会被拒。给规则定一个固定的「本地端口」（例如 9445），再在路由「端口转发」里把 wan 9445 转到这台机器的 9445。
   - 想用 https：Lucky 里给 `im.example.com` 申请证书，在 STUN 规则上开 TLS。
   - Webhook：
     - 地址 `https://go.example.com/_update`，方法 POST
     - 请求头 `Authorization: Bearer <你的 UPDATE_TOKEN>`
     - 请求体 `{"name":"immich","addr":"#{ipAddr}"}`
     - 成功判断字符串 `success`，只在地址变化时触发
2. **Cloudflare**
   ```bash
   npm i -g wrangler && wrangler login
   wrangler kv namespace create STUN          # 把 id 填进 wrangler.toml
   cp wrangler.toml.example wrangler.toml     # 改域名、ZONE_ID
   wrangler secret put UPDATE_TOKEN           # 自己生成一个长随机串，和 Lucky 里一致
   wrangler secret put CF_DNS_TOKEN           # 只给「编辑该域 DNS」权限的 API Token
   wrangler deploy
   ```
   - 在 DNS 里先建一条 `im.example.com` 的 A 记录（灰云，不代理），把它的 record id 填进 `worker.js` 的 `SITES`。
3. **验证**
   - `curl -I https://go.example.com/immich/` 应该返回 302 和当前地址。
   - immich App 服务器地址填 `https://photos.example.com`。

## 注意

- 家宽 80 / 443 通常被封，STUN 拿到的是非标端口，地址会带端口号。
- 手机开着代理时，有些节点不放行非标端口，会打不开：给 `im.example.com` 加一条 `DIRECT` 直连规则。
- 暴露到公网的服务**务必改默认密码**（Lucky 后台默认 666/666），只给自己和朋友用。
- Windows 上 `wrangler secret put` 别用 PowerShell 管道喂值（`echo xxx | wrangler secret put`），会多带字符，Lucky 上报一直 401；直接运行命令后粘贴。
- 演示/测试用的 Worker 放到独立目录里部署，别在有正式 `wrangler.toml` 的目录下跑 `deploy` / `delete`，否则会套用正式配置、把正式域名挂走。
- 不是所有 NAT1 都稳定，端口变化频繁时跳转会短暂失效约 1 分钟。

## 文件

- `worker.js`：Worker 全部代码（约 100 行，无依赖）
- `wrangler.toml.example`：配置模板

MIT License
