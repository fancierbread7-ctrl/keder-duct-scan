"""End to end: real Chromium, a fake camera showing printed Code 128 labels,
and the REAL backend/Code.js answering (run under node by gas_bridge.js, the
sheet kept in a JSON file). Hold is set to 13 s so every case fits in ~45 s.

The camera feed loops every ~12 s: DCT-1234, blank, PLM-7, blank.
  DCT  0 s  new        -> size picker -> tap 20" x 25'  -> STARTED      (blue)
  PLM  6 s  new        -> size picker -> tap 12" x 8'  -> request fails -> SAVED ON PHONE
  DCT 12 s  started    -> inside the 13 s hold   -> ALREADY STARTED (amber, nothing written)
  PLM 18 s  started    -> inside the hold        -> ALREADY STARTED (queued START has gone through by now)
  DCT 24 s  started    -> past the hold          -> FINISHED     (green)
  PLM 30 s  started    -> past the hold          -> FINISHED     (green)
  DCT 36 s  finished                              -> DUPLICATE    (red)
plus one pre-v7 row (STR-5) that must come through untouched.
Headless Chromium on Windows has no native BarcodeDetector, so this also
exercises the ZXing/WebAssembly path the iPhones use.

    python tests/test_e2e.py
"""
import io, json, urllib.parse, pathlib, subprocess, sys, threading, functools, http.server, time
from PIL import Image
sys.stdout.reconfigure(encoding="utf-8")
import barcode
from barcode.writer import ImageWriter
from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).parent
ROOT = HERE.parent
API = "https://script.google.com/macros/s/TEST/exec"
TMP = ROOT / "tests" / "_e2e"
TMP.mkdir(exist_ok=True)
STATE = TMP / "sheet.json"
HOLD = 13
NOWIN = 0x08000000  # CREATE_NO_WINDOW

subprocess.run([sys.executable, str(ROOT / "build.py"), API], check=True, stdout=subprocess.DEVNULL,
               creationflags=NOWIN)

# one pre-v7 row: a single completion scan, no Event/Size
LEGACY_T = int(time.time() * 1000) - 86400000
STATE.write_text(json.dumps([[{"$d": LEGACY_T}, "STR", "5", "STR-5"]]))

# ---- fake camera: 3"x1" style label on a bench ----
def frame(code):
    im = Image.new("RGB", (640, 480), (70, 72, 76))
    if code:
        buf = io.BytesIO()
        barcode.get("code128", code, writer=ImageWriter()).write(
            buf, {"module_width": 0.35, "module_height": 12, "font_size": 8, "quiet_zone": 4})
        lab = Image.open(buf).convert("RGB")
        lab.thumbnail((480, 200))
        im.paste(lab, ((640 - lab.width) // 2, (480 - lab.height) // 2))
    out = io.BytesIO(); im.save(out, "JPEG", quality=90); return out.getvalue()

# CTR-777 flashes for 2 frames (~0.07 s): a one-off misread the app must ignore
script = [("DCT-1234", 30), (None, 70), ("CTR-777", 2), (None, 78), ("PLM-7", 30), (None, 150)]  # ~30 fps -> 12 s loop
mjpeg = TMP / "cam.mjpeg"
with open(mjpeg, "wb") as f:
    for code, n in script:
        jpg = frame(code)
        for _ in range(n): f.write(jpg)

# ---- serve docs/ on localhost (a secure context, so the camera is allowed) ----
class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
Handler = functools.partial(Quiet, directory=str(ROOT / "docs"))
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()
url = "http://127.0.0.1:%d/" % srv.server_port

# ---- the real Code.js behind the API URL ----
calls, failed = [], []
lock = threading.Lock()
def api(route):
    q = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(route.request.url).query))
    # the PLM START is lost in transit once, as with a dead spot on the floor
    if q.get("code") == "PLM-7" and q.get("size") and not failed:
        failed.append(dict(q, failed_at=int(time.time() * 1000)))
        return route.abort()
    with lock:
        out = subprocess.run(["node", str(HERE / "gas_bridge.js"), str(STATE), str(HOLD), json.dumps(q)],
                             capture_output=True, text=True, check=True, creationflags=NOWIN).stdout
    if "code" in q: calls.append((q, json.loads(out)))
    route.fulfill(status=200, body=out, headers={
        "content-type": "application/json", "access-control-allow-origin": "*"})

SIZE_FOR = {"DCT": '20" x 25\'', "PLM": '12" x 8\''}
with sync_playwright() as p:
    b = p.chromium.launch(args=["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
                                "--use-file-for-fake-video-capture=" + str(mjpeg)])
    ctx = b.new_context(viewport={"width": 390, "height": 844}, permissions=["camera"])
    ctx.route("https://script.google.com/**", api)
    pg = ctx.new_page()
    pg.add_init_script("""
      window.__log = [];
      new MutationObserver(ms => ms.forEach(m => [...m.addedNodes, m.target].forEach(n => {
        if (n.classList && n.classList.contains('toast') && !n.classList.contains('wait') && !n.classList.contains('out'))
          window.__log.push(n.className.replace('toast ', '').trim() + ' | ' + n.innerText.replace(/\\n/g, ' / '));
      }))).observe(document, {subtree: true, childList: true, attributes: true, attributeFilter: ['class']});
    """)
    msgs = []
    pg.on("console", lambda m: msgs.append("console " + m.type + ": " + m.text))
    pg.on("pageerror", lambda e: msgs.append("pageerror: " + str(e)))
    pg.goto(url)
    shot = False
    deadline = time.time() + 90
    try:
        while time.time() < deadline:
            if pg.is_visible("#pick.show"):
                if not shot:
                    pg.wait_for_timeout(300); pg.screenshot(path=str(TMP / "picker.png")); shot = True
                who = pg.inner_text("#pickWhat")[:3]
                pg.evaluate("s => [...document.querySelectorAll('#sizes button')].find(b => b.textContent === s).click()",
                            SIZE_FOR[who])
            log = pg.evaluate("window.__log")
            if any(l.startswith("dup") and "DCT" in l for l in log) and \
               sum(1 for l in log if "FINISHED" in l) >= 2:
                break
            pg.wait_for_timeout(150)
        else:
            raise TimeoutError("scenario did not complete")
    except Exception:
        pg.screenshot(path=str(TMP / "fail.png"))
        print("status:", pg.inner_text("#st"), "| msg:", pg.inner_text("#msg"))
        print("log:", pg.evaluate("window.__log")); print(chr(10).join(msgs[-15:]))
        print("sheet:", STATE.read_text())
        raise
    pg.wait_for_timeout(400)
    pg.screenshot(path=str(TMP / "phone.png"))
    log = list(dict.fromkeys(pg.evaluate("window.__log")))
    b.close()
srv.shutdown()

for l in log: print("   ", l)
rows = json.loads(STATE.read_text())
for r in rows: print("    row:", r)

has = lambda kind, *words: any(l.startswith(kind) and all(w in l for w in words) for l in log)
assert has("go", "STARTED", "DCT", '20" x 25\''), log
assert has("warn", "SAVED ON PHONE", "PLM", '12" x 8\''), log
assert has("ok", "FINISHED", "DCT", '20" x 25\'', "min"), log
assert has("ok", "FINISHED", "PLM", '12" x 8\''), log
assert has("dup", "DCT", "already finished"), log
assert not any("CTR" in l for l in log), log                       # the 2-frame flash never became a scan
assert not any(q.get("code", "").startswith("CTR") for q, _ in calls), calls
assert has("warn", "ALREADY STARTED", "DCT"), log
assert not any(l.startswith("warn") and ("NOT ADDED" in l or "NOT STARTED" in l) for l in log), log

# the sheet: legacy row untouched, then exactly one START + one FINISH per duct, sizes carried
assert rows[0] == [{"$d": LEGACY_T}, "STR", "5", "STR-5"], rows[0]
got = sorted((r[3], r[4], r[5]) for r in rows[1:])
assert got == [("DCT-1234", "FINISH", '20" x 25\''), ("DCT-1234", "START", '20" x 25\''),
               ("PLM-7", "FINISH", '12" x 8\''), ("PLM-7", "START", '12" x 8\'')], got
# the PLM START that failed in transit carries the time it was scanned, not the time it got through
plm_start = next(r for r in rows if r[3] == "PLM-7" and r[4] == "START")
assert abs(plm_start[0]["$d"] - int(failed[0]["t"])) == 0, (plm_start, failed)
plm_sent = next(q for q, r in calls if q.get("code") == "PLM-7" and r.get("event") == "START")
assert plm_sent["t"] == failed[0]["t"]
# START comes before FINISH for each duct
for c in ("DCT-1234", "PLM-7"):
    s = next(r[0]["$d"] for r in rows if r[3] == c and r[4] == "START")
    f = next(r[0]["$d"] for r in rows if r[3] == c and r[4] == "FINISH")
    assert f - s >= HOLD * 1000, (c, s, f)
print("e2e passed: start, saved-offline start, finish x2, dup; sheet rows =", got)
