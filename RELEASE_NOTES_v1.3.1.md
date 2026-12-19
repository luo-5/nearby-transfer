## Nearby Transfer v1.3.1

完成多模型三轮深度评审全部 P0–P3 优化修复，并同步发布配套 npm 包与多平台安装包。

### 配套版本
- **桌面端 / 应用主版本**：`v1.3.1`
- **Android 客户端**：`versionName 1.3.1`（`versionCode 6`）
  > 注：本版本 CI 产出的 Android APK 为未配置正式签名密钥的 **Debug 测试包**（`app-debug.apk`），仅供测试体验与回归验证，请勿直接作为正式商店发行包使用。
- **npm 包（OIDC Trusted Publishing + provenance）**：
  - `@luo-5/core@0.2.2`
  - `@luo-5/cli@0.2.2`
  - `@luo-5/localsend-adapter@0.1.2`
- **Docker 镜像**：`ghcr.io/luo-5/nearby-transfer-cli:1.3.1`（`1.3`、`latest`）

### 主要变更
- 完成协议核心、桌面端、CLI、LocalSend 适配器与 Android 客户端的多轮安全/稳定性/体验修复。
- 修复各 npm 工作区包缺失 `LICENSE` 文件问题，统一依赖 `@luo-5/core@^0.2.2` 并重新生成 `src/vendor/luo5-core`。
- 将发布流水线拆分为 npm 单包 OIDC 可信发布（`release.yml`）与应用多平台打包聚合发布（`release-app.yml`），附带 `SHA256SUMS.txt`。

### 校验与说明
- 下载后可通过 `SHA256SUMS.txt` 校验各平台产物完整性。
- 真实局域网多机互联（Windows / Linux / Android 实体机）与 WebDAV NAS 场景建议升级后做一次端到端冒烟测试。
