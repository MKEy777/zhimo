"""Single-instance local server. Launch with pythonw -m reader or python -m reader --no-open."""
from __future__ import annotations

import argparse
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import socket
import sys
import threading
import time
import urllib.request
import webbrowser

PORT = 8769
HOST = "127.0.0.1"


def running(url: str) -> bool:
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(url + "api/health", timeout=0.35) as response:
            return json.loads(response.read(128))["product"] == "zhimo"
    except (OSError, ValueError, KeyError, TypeError):
        return False


def launch(url: str):
    for _ in range(100):
        if running(url):
            webbrowser.open(url)
            return
        time.sleep(0.1)


def claim_instance(data: Path, no_open: bool):
    """Reserve the data directory before importing FastAPI or reading the corpus.

    During a cold start the port is already bound but its health endpoint isn't
    ready yet. A second double-click must wait for this instance, not bind another
    port and run a second writer on the same SQLite data.
    """
    if os.name != "nt":
        return None
    import msvcrt

    handle = os.open(data / "instance.lock", os.O_CREAT | os.O_RDWR | os.O_BINARY)
    try:
        for _ in range(150):
            os.lseek(handle, 0, os.SEEK_SET)
            try:
                msvcrt.locking(handle, msvcrt.LK_NBLCK, 1)
                return handle
            except OSError:
                os.lseek(handle, 1, os.SEEK_SET)
                port = os.read(handle, 5).strip()
                if port.isdigit():
                    url = f"http://{HOST}:{int(port)}/"
                    if running(url):
                        if not no_open:
                            webbrowser.open(url)
                        os.close(handle)
                        return -1
            time.sleep(0.1)
        raise OSError("知墨仍在启动，请查看本地运行日志。")
    except Exception:
        os.close(handle)
        raise


def main():
    parser = argparse.ArgumentParser(description="知墨 · 本地阅读器")
    parser.add_argument("--no-open", action="store_true")
    parser.add_argument("--port", type=int)
    parser.add_argument("--data", type=Path)
    args = parser.parse_args()
    data = args.data or Path(os.getenv("LOCALAPPDATA", str(Path.home()))) / "Zhimo"
    data.mkdir(parents=True, exist_ok=True)
    handler = RotatingFileHandler(data/"reader.log", maxBytes=1_000_000, backupCount=2, encoding="utf8")
    handlers = [handler]
    if sys.stderr:
        handlers.append(logging.StreamHandler())
    logging.basicConfig(format="%(asctime)s %(levelname)s %(message)s", level=logging.WARNING, handlers=handlers)
    log = logging.getLogger("zhimo")
    log.setLevel(logging.INFO)
    lock = None
    try:
        lock = claim_instance(data, args.no_open)
        if lock == -1:
            return
        ports = [args.port] if args.port else range(PORT, PORT+10)
        for port in ports:
            url = f"http://{HOST}:{port}/"
            sock = socket.socket()
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            try:
                sock.bind((HOST, port))
                break
            except OSError:
                sock.close()
                if lock is None and running(url):
                    if not args.no_open:
                        webbrowser.open(url)
                    return
        else:
            raise OSError("知墨无法使用本机端口，请稍后重试。")

        if lock is not None:
            os.lseek(lock, 1, os.SEEK_SET)
            os.write(lock, f"{port:5d}".encode("ascii"))
        import uvicorn
        from .backend.app import FRONTEND, make_app
        if not (FRONTEND/"index.html").exists():
            raise RuntimeError("缺少界面文件，请先在 reader/frontend 执行 npm.cmd run build。")
        app = make_app(data, stop=lambda: setattr(server, "should_exit", True))
        server = uvicorn.Server(uvicorn.Config(app, host=HOST, port=port, log_config=None,
                                               access_log=False, log_level="warning",
                                               timeout_graceful_shutdown=4))
        log.info("知墨 %s", url)
        if not args.no_open:
            threading.Thread(target=launch, args=(url,), daemon=True).start()
        with sock:
            server.run(sockets=[sock])
    except Exception as exc:
        log.exception("知墨启动失败")
        if sys.stderr:
            raise
        if os.name == "nt":
            import ctypes
            ctypes.windll.user32.MessageBoxW(0, f"{exc}\n\n运行日志  {data/'reader.log'}", "知墨 · 启动提示", 16)
    finally:
        if lock is not None and lock >= 0:
            os.close(lock)


if __name__ == "__main__":
    main()
