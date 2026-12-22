# Docker 构建时依赖下载超时

## 现象

本地使用冻结锁文件安装成功，Docker 却在 SDK 或应用的安装步骤反复报告下载响应超时，最后出现 `ERR_PNPM_TARBALL_FETCH_TARBALL`。包下载失败时，普通 Docker 层无法保存本轮已完成的下载。项目的 SDK 和应用还会重复获取共同依赖。

## 定位

在 NestCloud 根目录运行 `docker buildx bake --allow=fs.read=.. --file docker-bake.hcl --progress=plain --load`。先看失败的步骤，再区分以下情况。

- `Verifying lockfile against supply-chain policies` 阶段的慢请求通常在读取注册表元数据。即使安装进度中的 `reused` 很高，该步骤仍可能需要网络。
- `Failed to fetch` 指向压缩包且包含 `operation timed out` 时，核对构建器访问包仓库的连接与响应速度。宿主机安装成功不能证明容器的连接正常。
- `tsc`、`nest build` 或资源复制出错时，应按具体报错检查源码与构建上下文。

## 处理与复核

当前 Dockerfile 将 pnpm store 指向 `/pnpm/store`，在 SDK 和应用安装时挂载同一个加锁的 BuildKit 缓存。两个项目继续按各自锁文件安装。应用清单和安装脚本先于源码复制，单纯的源码更新可复用安装层。

网络恢复后在同一个构建器重试，核对 `resolved`、`reused`、`downloaded` 与最终退出码。多个构建会等待同一把缓存锁，避免并发启动重复构建。不能用 Windows 生成的 `node_modules` 覆盖 Linux 运行依赖。

最终镜像需验证 `dist/main.js`、`public/js/`、`runtime/call-graph/` 以及生产依赖。用隔离项目验证一次真实 HTTP 调用、事件订阅与探针停止，确保开发依赖裁剪后仍可运行。
