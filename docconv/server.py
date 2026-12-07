"""docconv — HTTP-обёртка над LibreOffice для агентов KIR.

API (только внутренняя сеть Docker, без выхода наружу):

    GET  /health                       -> 200 {"ok": true}
    POST /convert?to=<fmt>&name=<file>  тело — байты исходного файла
         fmt:  pdf | docx | txt
         name: имя исходного файла, по расширению выбирается способ чтения
         -> 200 байты результата
         -> 4xx/5xx {"error": "..."}

Каждое преобразование — отдельный процесс soffice со своим чистым профилем
в отдельном временном каталоге; после ответа каталог удаляется. Одновременно
идёт не больше MAX_JOBS преобразований, остальные ждут очереди.
"""

import json
import os
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LISTEN = ("0.0.0.0", 8080)
MAX_BYTES = 25 * 1024 * 1024
TIMEOUT_S = 90
QUEUE_WAIT_S = 120
MAX_JOBS = 2
PROFILE_TEMPLATE = "/opt/docconv/profile"

# Что принимаем на вход: расширение -> входной фильтр LibreOffice (None — сам).
INPUTS = {
    "doc": None, "docx": None, "docm": None, "dot": None, "dotx": None,
    "rtf": None, "odt": None, "txt": None,
    # HTML открываем как текстовый документ Writer, а не как веб-страницу:
    # иначе экспорт в docx недоступен.
    "html": "HTML (StarWriter)", "htm": "HTML (StarWriter)",
}

OUTPUTS = {
    "pdf": ("pdf:writer_pdf_Export", "application/pdf"),
    "docx": ('docx:MS Word 2007 XML', "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    "txt": ("txt:Text (encoded):UTF8", "text/plain; charset=utf-8"),
}

slots = threading.BoundedSemaphore(MAX_JOBS)


def log(event, **fields):
    print(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                      "event": event, **fields}, ensure_ascii=False), flush=True)


class ConvertError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def convert(data, ext, fmt):
    filt, _ = OUTPUTS[fmt]
    job = tempfile.mkdtemp(prefix="job-", dir="/tmp")
    try:
        profile = os.path.join(job, "profile")
        shutil.copytree(PROFILE_TEMPLATE, profile)
        src = os.path.join(job, "input." + ext)
        out = os.path.join(job, "out")
        os.mkdir(out)
        with open(src, "wb") as f:
            f.write(data)

        cmd = ["soffice", "--headless", "--norestore", "--nologo", "--nodefault",
               "--nolockcheck", "--nofirststartwizard",
               "-env:UserInstallation=file://" + profile]
        if INPUTS[ext]:
            cmd.append("--infilter=" + INPUTS[ext])
        cmd += ["--convert-to", filt, "--outdir", out, src]

        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                cwd=job, env={"HOME": job, "LANG": "C.UTF-8", "PATH": "/usr/bin:/bin"},
                                start_new_session=True)
        try:
            output, _ = proc.communicate(timeout=TIMEOUT_S)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.communicate()
            raise ConvertError(504, "conversion timed out")

        produced = [n for n in os.listdir(out) if not n.startswith(".")]
        if proc.returncode != 0 or len(produced) != 1:
            tail = output.decode("utf-8", "replace")[-400:]
            raise ConvertError(422, "conversion failed: " + tail.strip())
        with open(os.path.join(out, produced[0]), "rb") as f:
            return f.read()
    finally:
        shutil.rmtree(job, ignore_errors=True)


class Handler(BaseHTTPRequestHandler):
    server_version = "docconv"
    sys_version = ""

    def log_message(self, fmt, *args):  # свой журнал — в log()
        pass

    def reply(self, status, body, ctype="application/json"):
        if isinstance(body, dict):
            body = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self.reply(200, {"ok": True})
        return self.reply(404, {"error": "not found"})

    def do_POST(self):
        url = urllib.parse.urlsplit(self.path)
        if url.path != "/convert":
            return self.reply(404, {"error": "not found"})
        q = urllib.parse.parse_qs(url.query)
        fmt = (q.get("to") or [""])[0]
        name = (q.get("name") or [""])[0]
        ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
        if fmt not in OUTPUTS:
            return self.reply(400, {"error": "unsupported target format"})
        if ext not in INPUTS:
            return self.reply(415, {"error": "unsupported input format"})
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.reply(411, {"error": "length required"})
        if length <= 0 or length > MAX_BYTES:
            return self.reply(413, {"error": "file too large or empty"})
        data = self.rfile.read(length)

        if not slots.acquire(timeout=QUEUE_WAIT_S):
            return self.reply(503, {"error": "busy"})
        started = time.monotonic()
        try:
            result = convert(data, ext, fmt)
        except ConvertError as e:
            log("convert_failed", src=ext, to=fmt, bytes=length, error=str(e)[:300])
            return self.reply(e.status, {"error": str(e)})
        except Exception as e:  # noqa: BLE001 — сервер не должен падать
            log("convert_crashed", src=ext, to=fmt, error=repr(e)[:300])
            return self.reply(500, {"error": "internal error"})
        finally:
            slots.release()
        log("converted", src=ext, to=fmt, bytes_in=length, bytes_out=len(result),
            ms=int((time.monotonic() - started) * 1000))
        return self.reply(200, result, OUTPUTS[fmt][1])


if __name__ == "__main__":
    ThreadingHTTPServer.daemon_threads = True
    srv = ThreadingHTTPServer(LISTEN, Handler)
    log("listening", port=LISTEN[1])
    srv.serve_forever()
