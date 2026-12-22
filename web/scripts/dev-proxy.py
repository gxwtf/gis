"""本地联调服务：静态托管 dist + /api 反代到后端。
仅用于开发联调，不属于构建产物。

环境变量：
  GIS_DIST_DIR  静态目录，默认 ../dist（相对本文件）
  GIS_API_UP    后端地址，默认 http://127.0.0.1:3030
  GIS_SHOT_PATH /__shot 接口落盘路径，默认系统临时目录下 gis-shot.png
  PORT          监听端口，默认 8089
"""
import http.server, socketserver, urllib.request, urllib.error, os, sys, tempfile

ROOT = os.environ.get(
    "GIS_DIST_DIR",
    os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "dist")),
)
UP = os.environ.get("GIS_API_UP", "http://127.0.0.1:3030").rstrip("/")
SHOT_PATH = os.environ.get("GIS_SHOT_PATH", os.path.join(tempfile.gettempdir(), "gis-shot.png"))


class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def do_GET(self):
        if self.path.startswith("/api/"):
            return self.proxy()
        return super().do_GET()

    def do_HEAD(self):
        if self.path.startswith("/api/"):
            return self.proxy(head=True)
        return super().do_HEAD()

    def do_POST(self):
        # /__shot : 收 base64 PNG，落盘用于人工核对渲染结果（仅联调用）
        if self.path == "/__shot":
            import base64, json
            n = int(self.headers.get("Content-Length", 0))
            payload = json.loads(self.rfile.read(n) or b"{}")
            data = payload.get("data", "")
            b64 = data.split(",", 1)[-1]
            out = payload.get("path", SHOT_PATH)
            with open(out, "wb") as f:
                f.write(base64.b64decode(b64))
            body = ('{"ok":true,"bytes":%d}' % len(b64)).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()

    def proxy(self, head=False):
        url = UP + self.path
        req = urllib.request.Request(url, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                body = r.read()
                self.send_response(r.status)
                for k, v in r.headers.items():
                    if k.lower() in ("transfer-encoding", "connection", "content-length"):
                        continue
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if not head:
                    self.wfile.write(body)
        except urllib.error.HTTPError as e:
            body = e.read()
            self.send_response(e.code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if not head:
                self.wfile.write(body)
        except Exception as e:
            msg = ('{"ok":false,"error":{"code":"PROXY","message":%s}}' % repr(str(e))).replace("'", '"').encode()
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            if not head:
                self.wfile.write(msg)


class S(socketserver.ThreadingTCPServer):
    allow_reuse_address = True


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8089"))
    with S(("127.0.0.1", port), H) as httpd:
        print("serving %s on %d -> api %s" % (ROOT, port, UP), flush=True)
        httpd.serve_forever()
