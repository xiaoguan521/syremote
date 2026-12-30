#!/usr/bin/env python3
"""Read-only ADB diagnostics. No raw logs, identifiers or network addresses are saved."""
import argparse
import datetime
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading
import time

PACKAGE = "com.xiaoguan521.syremote"
SERVICE = PACKAGE + "/.SyRemoteVpnService"
EVENTS = [
    ("Early Go init error", "Go 初始化失败"),
    ("Failed to initialize embedded", "VPN 服务绑定后端失败"),
    ("backend initialized", "Go 初始化完成"),
    ("StartLoginInteractive", "发起节点登录"),
    ("RegisterReq", "发送注册请求"),
    ("RegisterResponse", "收到注册响应"),
    ("invalid.*(auth|key)|key.*expired|unauthorized", "凭据被拒绝或过期"),
    ("NeedsMachineAuth", "等待节点审批"),
    ("NeedsLogin", "需要登录"),
    ("Switching ipn state .* -> Running", "后端 Running"),
    ("Android TUN established", "已建立 Android TUN"),
    ("VPN permission revoked", "系统撤销了 VPN 授权"),
    ("establish.*null|SecurityException|permission denied", "权限或虚拟网卡创建失败"),
    ("protect.*failed", "VPN 套接字保护失败"),
    ("no such host|lookup .*:|UnknownHostException", "DNS 解析异常"),
    ("x509:|TLS handshake|SSLHandshake", "TLS 异常"),
    ("timed out|deadline exceeded|timeout awaiting", "连接超时"),
    ("connection refused|network is unreachable", "连接失败"),
    ("panic:|fatal error:", "Go 运行异常"),
]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("-s", "--serial", default=os.getenv("ANDROID_SERIAL"))
    parser.add_argument("--seconds", type=int, default=120)
    args = parser.parse_args()
    adb = shutil.which("adb") or str(Path.home() / "Library/Android/sdk/platform-tools/adb")
    base = [adb] + (["-s", args.serial] if args.serial else [])

    def read(*cmd):
        try:
            p = subprocess.run(base + list(cmd), capture_output=True, text=True,
                               errors="replace", timeout=8)
            if p.returncode or "Permission Denial" in p.stdout:
                return None
            return p.stdout.strip()
        except (subprocess.TimeoutExpired, OSError):
            return None

    if read("get-state") != "device":
        raise SystemExit("请运行 adb devices -l，确认手机已授权且为 device。多台设备用 -s 序列号指定。")
    info = read("shell", "dumpsys", "package", PACKAGE) or ""
    version = re.search(r"versionName=([0-9.]+)", info)
    if not version:
        raise SystemExit("当前用户未找到 SyRemote 或无权读取包信息。")
    folder = Path.home() / "Downloads"
    folder.mkdir(exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=folder,
                                     prefix="syremote-vpn-", suffix=".txt", delete=False) as report:
        print("报告文件", report.name)
        lock = threading.Lock()

        def log(message):
            now = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
            with lock:
                for f in (None, report):
                    print(now, message, file=f, flush=True)

        log("SyRemote " + version.group(1))
        sdk = read("shell", "getprop", "ro.build.version.sdk") or ""
        if sdk.isdigit():
            log("Android API " + sdk)
        always = read("shell", "settings", "get", "secure", "always_on_vpn_app")
        if always is not None:
            log("始终开启的 VPN " + ("无" if always in ("", "null") else
                                    "SyRemote" if always == PACKAGE else "其他应用"))
        log("现在打开 SyRemote，点击一次接入。若已有自动接入，请勿重复点击。")
        proc = subprocess.Popen(base + ["logcat", "-T", "1", "-v", "brief", "SyRemoteMain:V",
                                        "SyRemoteVPN:V", "GoLog:V", "AndroidRuntime:E", "*:S"],
                                stdout=subprocess.PIPE, text=True, errors="replace")

        def monitor():
            last = {}
            for line in proc.stdout:
                if "AndroidRuntime" in line and PACKAGE in line:
                    log("应用进程出现 AndroidRuntime 错误")
                if not re.search(r"SyRemoteMain|SyRemoteVPN|\[syremotets\]", line):
                    continue
                for pattern, label in EVENTS:
                    if re.search(pattern, line, re.I) and time.monotonic() - last.get(label, -10) > 2:
                        log(label)
                        last[label] = time.monotonic()

        thread = threading.Thread(target=monitor, daemon=True)
        thread.start()
        try:
            end = time.monotonic() + args.seconds
            prev = None
            while time.monotonic() < end:
                if read("get-state") != "device":
                    log("ADB 已断开")
                    break
                svc = read("shell", "dumpsys", "activity", "services", SERVICE)
                ops = read("shell", "cmd", "appops", "get", PACKAGE, "ACTIVATE_VPN") or ""
                op = re.search(r"ACTIVATE_VPN:\s*(allow|ignore|deny|default|foreground|errored)", ops)
                links = read("shell", "ip", "-o", "link", "show")
                tun = "未知" if links is None else str(len(re.findall(r": tun\d+:", links)))
                state = "未知" if svc is None else "运行" if "ServiceRecord{" in svc else "未运行"
                fg = "是" if svc and "isForeground=true" in svc else "未观察到"
                status = f"VPN 授权={op.group(1) if op else '未知'} 服务={state} 前台={fg} 系统 tun 数={tun}"
                if status != prev:
                    log(status)
                    prev = status
                if proc.poll() is not None:
                    log("logcat 已退出，仅采集系统状态")
                    break
                time.sleep(2)
        except KeyboardInterrupt:
            pass
        finally:
            proc.terminate()
            thread.join(timeout=3)
            proc.wait()
            log("采集结束。系统 tun 数包含其他 VPN，不能单独证明 SyRemote 已连接。")


if __name__ == "__main__":
    main()
