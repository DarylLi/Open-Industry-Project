# The live link

The live link lets another program on this computer watch the program the simulator is running: an editor that shows
live values on its own diagram, a plotter, a test. It is the app's own interface, for any client. It works for every
program the app runs, its own text and [controller modules](controller-module.md) alike, and it knows nothing of any
client's diagrams or languages. A client adapts to it on its own side, outside this repository.

This is version 1. It shows values, and changes something only where the person allows it. It is experimental: it may change until this line is gone.

Desktop only: a browser tab cannot be connected to. [scripts/live-link-client.mjs](../scripts/live-link-client.mjs) is a
whole client in one file.

## Connecting

It is on unless the person turned it off in Settings > Live link. Being on lets no program in by itself: a program
connects with a token, which it gets by asking the person (Pairing, below). It is off in a profile of its own
(`--user-data-dir`, as every gate launches), and with `OIP_LIVE=0`. When the port is taken, by another copy of the app,
the link is off for that launch without a word, and Settings says why. The address is `http://127.0.0.1:5190`, and
every request but one carries a token:

```
Authorization: Bearer <token>
```

A request without a token the link takes is answered 401, and one that does not name this server in its `Host` header
403.

### Pairing

A client gets a token of its own by asking for one: `POST /v1/pair` with
`{ "name": "IronPLC Playground", "wants": ["load", "control"] }`, and no token. `wants` lists the permissions it will
use (below), and may be left out. The person is asked once, in the app, about all of it: the question names the
program, the address a page's browser gives for it (the `Origin` header, which a page cannot set), and each thing it
wants to do. The answer comes once they have answered: `{ "token": "..." }`, or 403 when they say no. A name is 1 to 60
characters, and is the program's own word for itself.

The client keeps its token and uses it from then on. What it may change is its own: what it asked for and was allowed,
and nothing another program was allowed. Settings lists every program that was let in, with what it may do, each with
Remove, which ends its streams and stops its token working. While a program has a stream open, the app's toolbar
names it beside Play and Stop, and a click there opens that list. The app keeps only a hash of each token. Turning the link
off pauses it: every stream ends, and turned on again it knows the same programs, each with what it may do.

The question says so when the program is a web page, and to allow it only when the person opened that page to use with
the app. While the question is open, other requests from the same place wait for the same answer. After a no, that place
is not asked again, so a page cannot keep putting the question on the screen. A page's address is remembered across
launches, and Settings lists it with Ask again. A program that is not a page is asked again after the app restarts,
since all of those come from the same place.

### The token in Settings

For a client that cannot ask, Settings shows a token and the address, and copies both as one connection, the address
with the token after a `#`: `http://127.0.0.1:5190#<token>`. A client that asks for one thing to paste takes that, and
splits it at the `#`. A token is never sent in a URL: it goes in the header. A new token, made in Settings, disconnects
whoever has the old one, and no paired program.

Answers are JSON. An error is `{ "error": "..." }`, in words for a person.

## Requests

### `GET /v1/hello`

What is running now.

```json
{
  "oip": 1,
  "app": "Open Industry Project",
  "version": "1.4.0",
  "allowed": { "write": false, "force": false, "control": false, "load": false },
  "program": { "kind": "text", "id": "<sha256>", "source": "<sha256>", "variables": 412 },
  "state": { "running": true, "paused": false, "speed": 1, "time": 12.3, "fault": null },
  "forced": ["Line.Start"]
}
```

`program` is null while there is none: the simulation is stopped, the first values have not arrived, or something other
than the simulator runs the default controller. With [named controllers](projects.md), the program is the whole text
and the variables are the default controller's and theirs.

| Field | |
|---|---|
| `kind` | `text` for the app's own program text, `module` for a controller module |
| `id` | changes whenever the program does |
| `source` | SHA-256 of what the program was made from: the program's whole text as UTF-8 (from a project folder, its `plc/` files joined as [projects.md](projects.md) says), or the module manifest's `source.sha256`. Null when it is not known |
| `variables` | how many it has |

`forced` lists the names the program holds forced now, whoever forced them: a client, the Watch panel or the
toolbar. Names are spelled as the app keys them, which may differ in case from a client's. It is empty while there
is no program, and a program that replaces another starts with none.

**A client shows live values over source only when `source` is the hash of that source.** Over any other source, or when
`source` is null, it says that they do not match and draws none: values of another program on a diagram look true.

### `GET /v1/variables`

`{ "program": "<id>", "variables": [{ "name": "Line.Eye", "type": "BOOL" }] }`. Names are spelled as the program
declares them, and a client uses that spelling.

The list leaves out the elements of an array of more than 512, and what is inside a function block other than the outputs
of one that is a variable itself: its inputs (`Line.Fill.PT`), its own variables, the blocks inside it, and a block inside
an array or a structure (`Line.Zones[3].Timer.Q`). A stream that names one is sent it. A name is found in any case, and sent as it was asked for. `missing` says which
names there are not: a controller module has only the variables it lists, and so has a program text that runs on the
slower reference engine or beside named controllers.

### `POST /v1/stream`

The body says what to watch: `{ "names": ["Line.Eye", "Line.Run"] }`, or `{ "all": true }` for a program of at most
5,000 variables. At most 5,000 names. The answer is an event stream (`text/event-stream`) that stays open. Each event has
a name and one line of JSON:

| Event | |
|---|---|
| `hello` | as `GET /v1/hello`. First, and again whenever the program changes. What was known of the last program is forgotten |
| `state` | the `state` object, whenever it changes other than by its time |
| `values` | `{ "time": 12.3, "scan": 1230, "values": { "Line.Eye": true } }`: the ones that changed, and every one of them the first time |
| `forced` | `{ "names": [...] }`: the names forced now, whenever that changes. It replaces what the last `forced` or `hello` said |
| `missing` | `{ "names": [...] }`: asked for, and not in this program |
| `error` | `{ "error": "..." }`. The stream ends |

Values are sent up to 10 times a second of real time. A change that comes and goes between two sends is not seen, so
this is for showing and not for timing. `time` is simulated seconds. `scan` counts the default controller's scans in
this run: all the values a client holds after an event were read between the same two scans, the one it names and the
next. Two events with the same `scan` are the same scan.

A value is `true` or `false`, a number, or text. A REAL that is not a number or not finite is the text `NaN`, `Infinity`
or `-Infinity`. A 64-bit integer past what a number holds exactly is its decimal digits.
A `TIME` is milliseconds.

A client that does not keep up is sent the newest value of each name, not every one. At most 8 streams are open at once.

While a stream is open the simulation goes on when the app's window is covered or minimized. Otherwise it stops then.
With several windows open, the link is to the one the person used last, and a stream moves with it: a `hello` says so.

## Cameras

A part's camera link (`camera` in its rig, docs/part-authoring-guide.md; the Vision Camera part has one) takes pictures
of the scene for a vision program on this computer: OpenCV, a trained detector, a commercial vision stack. The app draws
a camera only while a client asks for its pictures, from where the link stands, without the editor's own drawings
(gizmos, sensor beams, the grid, flow arrows). The program's result goes back to the PLC as any outside input does:
over MQTT, OPC UA, or this link's `POST /v1/write`.

### `GET /v1/cameras`

`{ "cameras": [{ "id": "<part id>/<link>", "partId": "...", "link": "eye", "fovDeg": 60, "width": 640, "height": 480,
"fps": 15, "near": 0.05, "far": 50 }] }`: every camera of the parts in the scene, at their params now. The id stays the
same across saves. It holds a `/`, so a URL carries it encoded (`p1%2Feye`).

### `GET /v1/cameras/<id>/frame`

One picture, taken now: `image/jpeg`, or `image/png` with `?format=png` (lossless, for a test that compares pixels).
`?quality=` sets the JPEG quality, above 0 and at most 1 (default 0.85). `X-OIP-Time` is the simulated seconds it
shows. 404 when there is no such camera.

### `GET /v1/cameras/<id>/feed`

Pictures for as long as the client keeps the request open, as `multipart/x-mixed-replace` (MJPEG with JPEG frames),
each part with its own `Content-Type`, `Content-Length` and `X-OIP-Time`. They come at the camera's `fps`, or slower
with `?fps=`, and never faster than 60 a second. `format` and `quality` are as for `frame`. A client that does not keep
up misses pictures rather than holding older ones. At most 4 feeds are open at once. While one is open the simulation
goes on when the app's window is covered or minimized, as it does for a stream. 404 when there is no such camera, and
503 when the editor did not answer, before the first picture.

The rate is wall-clock time. A picture shows the scene at its `X-OIP-Time`, so a program that needs a picture at known
simulated times pauses the simulation (`POST /v1/control`) or asks for single frames.

In Python, with OpenCV:

```python
import cv2, numpy as np, requests

URL, TOKEN = "http://127.0.0.1:5190", "<the token from Settings > Live link>"
auth = {"Authorization": f"Bearer {TOKEN}"}
cam = requests.get(f"{URL}/v1/cameras", headers=auth).json()["cameras"][0]
feed = requests.get(f"{URL}/v1/cameras/{requests.utils.quote(cam['id'], safe='')}/feed", headers=auth, stream=True)
buf = b""
for chunk in feed.iter_content(64 * 1024):
    buf += chunk
    start, end = buf.find(b"\xff\xd8"), buf.find(b"\xff\xd9")
    if start < 0 or end < start:
        continue
    img = cv2.imdecode(np.frombuffer(buf[start:end + 2], np.uint8), cv2.IMREAD_COLOR)
    buf = buf[end + 2:]
    # find the parcels in img, then write what was found to the PLC (MQTT, OPC UA or POST /v1/write)
```

## Changing things

Each of four permissions is off until the person turns it on. A paired program has its own, which it asked for when it
paired (Pairing, above). The token in Settings has the switches there. Turning the link off keeps them all.
`hello` says which are on, for the client asking, as `allowed`.

A request for a permission that is off asks the person then, and waits for the answer. Allow turns it on for that
client: for a paired program, for it alone; for the token in Settings, as its switch would. Then the request goes on.
Cancel answers it 403. After a Cancel that permission is not asked for again for that client, and its requests are
answered 403 at once, until the person decides in Settings, turns the link off, or makes a new token. Requests that
come while the question is open wait for the same answer.

| Request | Permission | Body |
|---|---|---|
| `POST /v1/write` | `write` | `{ "program": "<id>", "values": { "Line.Start": true } }` |
| `POST /v1/force` | `force` | the same. Each value is held until it is released |
| `POST /v1/release` | `force` | `{ "program": "<id>", "names": ["Line.Start"] }`, or `"all": true` for every force, whoever set it |
| `POST /v1/control` | `control` | `{ "action": "run" }`: or `pause`, `resume`, `stop`, `reload`; or `{ "action": "speed", "speed": 4 }`; or `{ "action": "step" }` |
| `POST /v1/program` | `load` | `{ "wasm": "<base64>", "manifest": { ... }, "name": "line" }` |

`program` is the `id` the client was told. With another program running, or none, nothing is done and the answer is 409.
A value is `true`, `false`, a number, or a text of at most 1024 characters for a `STRING` variable, and is set as a person sets it in the Watch panel. `{ "done": true, "refused": {} }`
is the answer, where `refused` gives the reason for each name that was not set; the others were. A force's answer also lists as `around` the names the
program does not hold through a scan, whose value may be another within one ([controller-module.md](controller-module.md),
Forces). An action that cannot be
done is answered 409. `run` needs no program: it starts the one the project holds. `speed` sets how many times real time the simulation runs, as the speed button in the toolbar does, running or stopped: one of 0.5, 1, 2, 4 and 8. A program that runs on a connected PLC goes in real time, so the app sets 1 again when such a run starts.

`step` pauses a running simulation and runs it on by one physics step, or by `"steps": 3`, `"seconds": 0.5` or
`"until": 20` (a sim time), as the toolbar's Step does. Give at most one of them. A step covers at most 120 s of sim
time, and `until` only goes forward. The answer comes when the simulation has stopped again:
`{ "done": true, "time": 20, "steps": 1200 }`, with `"interrupted": true` when the simulation was resumed before the
steps ran out. Stopped, the answer is 409.

`/v1/program` puts a [controller module](controller-module.md) in the project, as PLC > Load Compiled Program does:
the module's bytes as base64, and its manifest. `name` is what the project calls it, and is `program` when it is left
out. It names no program, because it replaces whatever is there. It is one undo step, and the PLC panel says what was
loaded. A module that does not conform is answered 409 with the reason, and the project keeps what it had. The module
is at most 16 MB, and a body of this request at most 40 MB. A simulation that is running goes on with the program it
had until `reload`, and a stopped one starts it with `run`. A program text is kept beside the module and does not run
while it is there.

Writing program text is not in version 1.
