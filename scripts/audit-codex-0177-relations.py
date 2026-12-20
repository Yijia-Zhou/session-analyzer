"""Exercise the existing 0172 loopback/revert/audio controls without touching its files."""
from pathlib import Path
import argparse
import os
import runpy
import shutil
import subprocess
import tempfile
import threading
import time


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("version", choices=["0.172.0", "0.177.4"])
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    reader = Path(os.environ.get("AUDIT_READER", "tmp/a177")).resolve(strict=True)
    base = runpy.run_path(str(reader / "scripts/audit-codex-0172-writer.py"))
    scratch = (reader / "tmp").resolve()
    scratch.mkdir(exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="relation177-", dir=scratch)).resolve()
    assert tmp.parent == scratch and tmp.name.startswith("relation177-")
    server = base["ThreadingHTTPServer"](("127.0.0.1", 0), base["MockResponses"])
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        local = tmp / "temp"
        local.mkdir()
        os.environ.update(TEMP=str(local), TMP=str(local))
        env = {k: v for k, v in os.environ.items() if k.upper() in
               ("PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP")}
        env.update(HOME=str(tmp), USERPROFILE=str(tmp), CODEX_HOME=str(tmp), APPDATA=str(tmp), LOCALAPPDATA=str(tmp))
        reported = subprocess.check_output([str(binary), "--version"], env=env, cwd=tmp, text=True)
        if reported.strip() != "codex-cli " + args.version:
            raise RuntimeError("wrong binary")
        base["investigate"](binary, tmp, "http://127.0.0.1:" + str(server.server_port))
    finally:
        server.shutdown()
        server.server_close()
        for attempt in range(20):
            try:
                shutil.rmtree(tmp)
                break
            except PermissionError:
                if attempt == 19:
                    raise
                time.sleep(0.3)


if __name__ == "__main__":
    main()
