# Orbit 手表控制端

官方 Wear Compose Material 3 1.5.6 + Expressive motion；适配 Android 8.0+。

## 构建

安装 JDK 17、Android SDK 35 和 Gradle 8.13。创建本机 `local.properties` 配置 `sdk.dir`，不要提交到仓库。

```sh
gradle :app:assembleDebug
```

第一次打开进入连接配置：填写中转服务 origin 和 Owner token，凭据保存在 App 私有存储。局域网 HTTP 仅供受信任网络测试，公网请使用 HTTPS。

首页选择已批准 Agent，输入真实任务；Agent 页创建邀请并批准申请；任务页显示真实状态/返回文本并可取消；设置页管理连接和 App 内界面 DPI（不更改系统 DPI）。

邀请属于密钥，邀请页禁止截图。不要将连接配置、邀请码、GitHub PAT 或模型凭据提交到 Git。

本机验证设备：372×430、Android 8.1（API 27）。Debug APK 非商店发行包，正式发布需要自有签名、当前目标 SDK 和设备兼容验证。
