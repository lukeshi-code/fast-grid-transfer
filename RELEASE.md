### Windows x64 绿色免安装版

下载附件中以 `-win-x64.exe` 结尾的文件，放在可写目录并双击运行。主程序内置 Electron，无需安装 Node.js，无需启动本地服务器。首次启动需要解压运行时，请稍候。

- 在主页选择发送、接收或制作 Git / SVN 增量包。
- 发送端使用 V14 四色双网格，自动适应窗口和屏幕缩放。接收端可选择窗口或屏幕，分块写入并校验 SHA-256。
- 默认接收位置为 `%USERPROFILE%\FastGridDownloads`，可以在采集前修改。
- 制作增量包需要对应的 Git 或 SVN 命令行工具，创建 TAR 需要 `tar.exe`。

本版未进行代码签名，Windows 可能提示未知发布者。可用 PowerShell 的 `Get-FileHash` 计算 EXE 的 SHA-256，与同名 `.sha256` 附件核对。
