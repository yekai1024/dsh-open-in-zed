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
3. 在弹出的窗口里逐级进入 Zed 所在文件夹（默认已停在安装目录）。
4. 看到 `zed.exe` 后，点「**使用此文件**」——自动保存，立即生效。

## 常见问题

**菜单里没有 Zed？**
确认是 Windows 版 DeepSeek Harness，且该会话已有工作区目录；Zed 需要装在本机。

**会影响原有的打开方式吗？**
不会。资源管理器、VS Code、Windows Terminal、Git Bash 等原有选项照常可用。

**改了路径后要重启吗？**
不用。保存后下一次点击即生效；只有升级插件或 DeepSeek Harness 时才需要重启。

## 兼容性说明

本插件通过扩展 DeepSeek Harness 内置的 open-in-app 路由来工作，属于对宿主内部实现的依赖，而非稳定的公开 API。DeepSeek Harness 升级后若相关内部结构变化，插件可能失效，届时需要更新。

已在 DeepSeek Harness `0.2.2-rc.5` 上验证。

## License

MIT
