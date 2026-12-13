# Open In Zed

在 DeepSeek Harness 的会话菜单里，用 [Zed](https://zed.dev/) 打开当前工作区 —— 就像打开 VS Code 或资源管理器一样。

> **仅适用于 Windows。** macOS 与 Linux 的官方版本已内置 Zed 选项，不需要这个插件。

## 为什么需要它

DeepSeek Harness 的「在应用中打开」子菜单由一个编译期固定的应用清单驱动。该清单为 Zed 只声明了 macOS 和 Linux 的启动方式，Windows 上缺失，因此菜单里始终看不到 Zed。本插件补上这一项。

## 安装

```bash
dsh plugin --profile desktop add open-in-zed
```

或从本地目录安装：

```bash
dsh plugin --profile desktop add /path/to/open-in-zed
```

安装后重启 DeepSeek Harness。

## 使用

1. 确保本机已安装 [Zed](https://zed.dev/)。
2. 在任意会话标题上**右键**。
3. 选择「**在应用中打开**」→「**Zed**」。

Zed 会打开该会话正在使用的工作区文件夹。如果打不开，界面会提示原因。

## 配置

插件默认使用 Zed 的标准安装位置：

```
%LOCALAPPDATA%\Programs\Zed\zed.exe
```

装在别处时不必手填路径：

1. 打开 **设置 → 插件**，点开 **Open In Zed**。
2. 页面正文里有「**Zed 程序位置**」，点「**选择…**」。
3. 在弹出的窗口里逐级进入 Zed 所在文件夹（默认停在安装目录；找不到该目录时改为从主目录开始）。
4. 看到 `zed.exe` 后，点「**使用此文件**」——自动保存，立即生效。

## 常见问题

**菜单里没有 Zed？**
确认是 Windows 版 DeepSeek Harness，且该会话已有工作区目录；Zed 需要装在本机。

**会影响原有的打开方式吗？**
不会。资源管理器、VS Code、Windows Terminal、Git Bash 等原有选项照常可用。

**改了路径后要重启吗？**
不用。保存会走宿主的配置编辑器，插件行随之重载一次，下一次点击就用新路径；不需要重启 DeepSeek Harness。

## 兼容性说明

本插件通过扩展 DeepSeek Harness 内置的 open-in-app 路由来工作：它替换官方三条路由的 handler，属于对宿主内部实现的依赖，而非稳定的公开 API。因此版本范围收在 `^0.3.0-rc.1`（只接受 0.3.x），升级宿主主版本前请先确认插件已跟进。

已在 DeepSeek Harness `0.3.0-rc.1` 上验证。老版本（0.2.x 及更早）请安装 1.0.1：

```sh
dsh plugin --profile desktop add open-in-zed@1.0.1
```

## 依赖

零运行时依赖：`package.json` 没有任何 `dependencies`，安装后不产生 `node_modules`。配置行按原样读入，取值与默认值都在代码里校验，不依赖宿主的 schema 层。

## License

[MIT](LICENSE)
