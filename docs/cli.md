# Command-line tools

The headless CLIs: no browser, real exit codes. This is the door an agent or a pre-commit hook uses.
The everyday commands (dev, test, build, gates) are in [AGENTS.md](../AGENTS.md).

Scene conventions the tools assume (rotationY direction, +X downstream, left = -Z):
[technical-overview.md](technical-overview.md).

Every one of them reads `--name=value` as `--name value`, which is how PowerShell passes a value that starts with a
minus (`--at=-3.6,0.8,0`), and stops with its usage line on a flag it does not know.

A tool that builds parts runs their code in the part sandbox, as the app does, so a project or part from someone else
can be checked without trusting it ([part-sandbox.md](part-sandbox.md)). A new tool that builds parts calls
`lockDownForParts(vite)` (`scripts/lib/cliLockdown.mjs`) right after it creates its vite server. Without it, building
a part throws.

## Parts

- **`npm run catalog`** - every part: footprint / origin / conveyor ends / zones / beams at default params, PLC
  signals, params by group. A part whose solids reach more than 0.1 m past its footprint (a machine from a model, whose
  footprint is its bed) also prints how far they reach. `-- <partId>` shows one part in full with each param's range, unit and doc line;
  `-- <partId> --params length=4,...` its frame facts at those params; `--verbose`; `--json` carries every param's
  full spec. A part of your own: `-- <part-folder>` (baked as `add-part` bakes it), `-- <project-folder>` (every part
  in that project's library), or `-- <partId> --project <project-folder>` (the project's parts answer to their ids
  before the built-ins).
- **`npm run check-part -- <part-folder...>`** - one part: manifest schema + the app's bake + its footprint, signals,
  joints, colliders. A folder with a `part.js` is built in memory the way `build-parts` builds it and the checks run
  on that build. A manifest or behavior beside it that differs from the build is a `stale` problem: the `part.js`
  changed and was not built, or the file was edited (by hand, the Part Editor or an agent tool) and the next build
  would undo that edit. It also warns when a drawn part leaves out a host-fed param its declarations say it needs
  (a conveyor with guards and no `guardHoles`), since that fact then never reaches it (part authoring guide, "Facts
  the host fills in"). On a rig it warns about a fixed solid standing up through a conveying deck inside its lane,
  and about decks that are not where the declared straight bed is, with the offset that fixes it (part authoring
  guide, "A machine that conveys"). Under the joints it notes a gripper the script moves through two or more joints
  of its own, since the host's robot controller could run that arm from waypoints and jobs (part authoring guide,
  "Robots: let the host run the controller"). That is a note, not a warning: a scripted handler is sometimes right. The footprint, the measure, the warnings and
  the notes are `core/parts/partAdvice.ts`, which the app's `check_part`, `create_part` and `edit_part_definition`
  agent tools answer too; a new check goes there. A name the part's author gets wrong is reported, since the host
  takes each without an error: a param the script reads that the part does not declare (also through
  `const p = ctx.params` or a destructuring), a joint, lamp or gripper the script writes that the rig lacks, and a
  model node or material a mesh link names (`node`, `keepNode`, `hideNodes`, `materials`) that the file does not have.
  A conveying rig is also tried alone: a case and a pallet are set down where cargo comes in (a straight bed's -X end,
  else a port of flow `in`, else the centre of the largest fixed level deck) and the part runs until the load leaves
  by an outfeed (the bed's +X end, or a port of flow `out` or `both`), or for as long as its decks end to end take at
  0.25 m/s, 5 to 40 s. `trial` lines say where each rested, how it moved, and whether it left by an outfeed or what it
  ended against, with how far into a lane each solid it touched stands (notes of kind `trial` in `--json`; `--no-trial` skips it). They are facts, never problems, and only
  the CLI runs them. A load that would be set down in a solid is not tried, and the line names the links it stands in.
  `--load 0.16x0.22x0.12` tries a box of that size (length x width x height, m) in place of the case and the pallet:
  the product a narrow machine is made for. The lane warnings are judged for it too: a guide that leaves the lane
  narrower than the load, or a beam lower than it, is reported.
- **`npm run inspect-glb -- <file.glb> [--json]`** - a model's node tree: names, local TRS, materials, subtree boxes,
  and each node's `extras` (the custom data an exporter keeps on a node; a sim-ready model may say there what the node
  is, a collider, a sensor or a joint with its limits). `--json` gives the tree to a script: per node its index, name,
  parent, local TRS, world matrix and position, bounds, materials and extras whole. With a folder (default
  `public/models`) it prints one size line per GLB.
- **`npm run import-model -- <file.step|.stp> [--out <file.glb>]`** - STEP to GLB through the app's own conversion:
  `--up z|y` (default guessed from the exporting program), `--detail normal|coarse`, `--min-part-mm <n>` (default
  10), `--no-merge`, `--json`. Exit 1 = the file could not be converted.
- **`npm run import-model -- <file.glb> [--out <part-folder>] [--id <part-id>] [--name|--description|--attribution <text>] [--update] [--force] [--json]`** - a
  sim-ready model to a part folder: a GLB whose nodes carry the rig's own fields in `extras.oip`
  ([sim-ready-models.md](sim-ready-models.md)). It writes `manifest.json` (the rig, bounds, ports and conveyor), the
  model under `assets/` and a `behavior.js` that does nothing yet, listing the joints, beams, zones and decks it can
  drive, then runs `check-part` on the folder. `--update` brings a re-exported model into a folder that holds the part
  and keeps its `behavior.js`, and the links, joints and ports the author added: those the folder's earlier model
  does not make, read from it again ([sim-ready-models.md](sim-ready-models.md) "The import"). It notes a model link
  the author had changed, whose change is replaced. The name, description, category and attribution follow the
  same rule: one left as the earlier model had it takes the new model's, and one the author changed is kept (the
  output says which). `--update --force` replaces the whole rig. `--name`, `--description` and `--attribution` set
  those manifest fields over the model's own. A GLB without the scene's
  `extras.oip` is refused. Exit 1 = the model could not be read as written (each problem names the node and the
  field), or `check-part` found problems.
- **`npm run import-urdf -- <robot-folder> [--root <description>] [--arg name=value]... [--out <part-folder>]`** - a
  URDF or xacro robot to a part folder (manifest.json, behavior.js, assets/) through the app's own import, run in a
  headless browser on the dev server, since COLLADA meshes and their images need its decoders. `--root` is the
  description's path inside the folder when there are several. `--arg` sets a xacro argument and repeats, and a
  failed expansion names the argument and the values it can take. `--id` (default `user.<robot name>`), `--force`
  to write into a folder that is not empty, `--json`. An arm gets the host's robot behavior, anything else New
  part's empty one. Its tools hang along the tool frame's +Z, ROS-Industrial's direction out of the flange;
  `--tool-axis +y` (or `-y`, `+x`, `-x`, `-z`) names another, for a description that says its flange normal is
  that axis. `--name`, `--description` and `--attribution` set those manifest fields, so a model under a licence
  that asks for credit (CC BY) carries it from the start. An SRDF in the folder with a `home` (or `ready`) pose for
  the arm gives the idle pose and Home waypoint, and the joints' `<limit velocity>` give Speed per joint; the output
  says where each came from. Its waypoints, jobs and tag params start empty: `edit-rig --defaults-file` gives the
  part a program it ships with. Exit 1 = the robot could not be imported.
- **`npm run edit-rig -- <part-folder...> [--links <json | @file>] [--joints <json | @file>] [--materials <json | @file>] [--defaults k=v,... | --defaults-file <file>] [--fit-bounds] [--dry-run]`** - change
  a part definition's rig by link and joint name, as the agent tool `edit_part_definition`'s `links` and `joints`
  do: a field given replaces that field (a `shape` or `offset` whole), null drops it, a new name adds one. It resizes
  a model's collider without hand-editing a manifest of a hundred links:
  `--links '[{"name":"COL_Body_64","shape":{"kind":"box","size":[6,0.27,0.14]},"offset":[0,-0.13,0.52]}]'`.
  `--materials` merges into the manifest's materials by `id` the same way (`'[{"id":"film","color":[0.85,0.9,0.95]}]'`).
  JSON with line breaks goes in a file (`--links @links.json`): `npm run` on Windows ends an argument at a line break,
  and the CLI says so when the JSON it got stops short.
  The bounds follow the model: after a `--links` edit, a side of `geometry.bounds` the model now passes at rest (a
  stand under a robot, a longer tool) moves out to it, and the other sides keep their margin. `--fit-bounds` fits
  every side to the model, alone or with an edit. A part with a conveyor bed takes its footprint from the bed, so only
  `--fit-bounds` changes its bounds.
  `--defaults` sets the default of params the behavior declares, read as add-part's `--params` reads values, and
  `--defaults-file` reads them from a file (a JSON object or `k=v` pairs). An imported robot is given its taught
  program this way: `waypoints`, `waypointNames`, `jobs` and its tag params (`executeTag=CMD_Start`). Only the text of
  each `default:` in `definePart({ params })` changes; a script whose params are not written there as object
  literals is refused, as is a param it does not declare (the error lists those it does).
  Each folder takes the same edit, and its `manifest.json` and `behavior.js` are written only when `check-part` passes on the result,
  which checks each default against its param's type;
  it prints each field old -> new, then the result's warnings, marking `new:` those the edit brought. A link turned
  in its parent takes its `size` in its own axes, and the change line says which of the parent's axes those run
  along: run the edit with `--dry-run` first when resizing one, since that prints the same lines and writes nothing. A folder with
  a `part.js` is refused (make the change there and `build-parts`). A change to a link a model made is replaced by
  the next `import-model --update`. A project keeps its own copy of the part: after editing the part's own folder,
  `add-part <project-folder> <part-folder>` brings the change to it (the output names the command). Exit 1 = an edit
  did not apply or `check-part` failed, 2 = usage or IO.
- **`npm run shot-part -- <part-folder> [--pose j=v,...] [--sub-pose link=<json>]... [--focus x,y,z,r]`** - PNG views of
  one part at rest / posed, through the real renderer. `--sub-pose` poses a link as `ctx.setSubPose` does
  (`'carriage={"position":[0,0.2,0]}'`, `'slat[3]={"rotation":[0,0,1]}'` for one copy of a posable array);
  `--focus` is a close-up of a part-local sphere.
- **`npm run shot-project -- <project-folder> [--at t,...] [--when tag=value[&tag=value...][+s],...] [--until t] [--tags tag,...] [--test <file-or-name>] [--parts id,...] [--focus x,y,z,r] [--views iso,top,front,side] [--clip from-to] [--fps n] [--beside earlier.mp4]`** -
  PNG views of a project's scene through the real renderer, framed on its parts (a building is left out of the
  frame). Every view but `top` keeps the camera under the roof of the hall the parts stand in, as the app frames
  them, so a long line is seen from inside and may not fit whole; `--focus` frames one area. Written to `<project-folder>/shots/` or `--out <dir>`. A file there from an earlier run is replaced, and
  the output says which. `--at` adds a set at each sim time: the project is played, held and stepped to that time, so the cargo and
  the machines are where a test at that time finds them. `--test` applies that test's `inputs` on the way, for a
  line that waits for Start. Each input stands until the test's next one for that tag, as in `test-project`, so a
  part wired to the same tag (a push button at rest) does not write over it. `--when` pictures the first step a tag
  condition holds, so a moment is named by what the program is doing and not by a time looked up first:
  `--when PusherOut=true`, `Step=9`, `Count>=3` (also `!=`, `>`, `<`, `<=`), and `Step=9+0.3` for 0.3 s after it.
  Conditions joined by `&` must all hold on the same step: `--when "M_Belt=true&M_Arm=true"` pictures the first
  moment both machines run. Every condition is watched from the start of the run to `--until` (default: the test's duration, else 60 s), and
  one that never holds is an error. `--tags` prints those tags' values at every pictured time.
  `--parts` frames only those parts and `--focus` a sphere round a world point.
  `--clip 2-10` makes an MP4 of the run from sim time 2 s to 10 s (`--clip 10` starts at 0), for a pull request's
  evidence: the run is stepped one frame at a time (`--fps`, default 25), each frame is a clean shot of the first of
  `--views`, and ffmpeg joins them, so the clip runs at the sim's own speed on any machine and the same command makes
  the same clip. Only those shots of the editor page are captured, in a browser with no window. `--beside
  before.mp4` also writes the new clip to the right of one made before a change, as one before-and-after video.
  ffmpeg comes from `npm install` (ffmpeg-static), else `OIP_FFMPEG` or the PATH. Writes
  into `<project-folder>/shots/` unless `--out` names a folder. Exit 1 = render or run problem, 3 = the project
  does not load. A dev server reloads the page when a file under `src/` is saved. A reload during the run starts
  the whole run again, up to twice, and says so; a third one stops with that reason.
  Both shot commands start the editor's dev server, and Vite runs one per checkout. While `npm run dev` is up, point
  them at it: `OIP_SHARED_PORT=5173 npm run shot-part -- ...`.
- **`npm run build-part-sdk`** - regenerates `packages/part-sdk` from src/core, refusing output that doesn't compile;
  `-- --check` is the CI gate. It also fails when the SDK's surface changed without a raise of `PART_SDK_LEVEL`
  (src/core/parts/partSdk.ts; the levels are recorded in `packages/part-sdk/levels.json`, docs/part-sources.md).
- **`npm run build-parts [-- <dir | path>...]`** - builds parts from their `part.js` sources
  (docs/part-authoring-guide.md "Writing a Part as One part.js"). A source is one `definePart` holding `manifest`,
  the params, `rig(params)` (or a static `manifest.geometry`), `geometry()` and `step()`, importing other modules by
  relative path. From it this writes the behavior (the imports joined in, comments kept, `manifest` / `rig()` and
  unused helpers left out: scripts/lib/bundlePart.mjs) and the manifest (src/core/rig/rigCompile.ts turns each number that follows a param into a
  ref: a straight line in one param, a straight line between two flat ends (the ref's `min` / `max`), a product of
  two params plus a constant (`mulParam`), a sum of a line in each of two params (two refs, the second `plus`), or a
  product plus a line in one of the two (a chain bank's `(chains - 1) × distance + lane`, also two refs), on a
  link offset or rotation, a box, cylinder, grip zone or detection zone size, an array step, a leg row's frame depth, a
  joint's limits (`minParam` / `maxParam`, the static limit the widest over the range; no sums) or a bounds field
  (`bounds.params`); it refuses one it can't express and passes through any ref `rig()` writes itself).
  - A bare name is `examples/parts/<dir>`, and no name means every one of those with a `part.js`. There the files are
    `behavior.ts` and `rig.json`, and shared code is in `examples/parts/_shared/`.
  - A path (anything with a slash) is any folder holding a `part.js`: a project's `parts/<slug>/`, a library's source
    folder. There the files are `manifest.json` and `behavior.js`, the names the app reads (docs/projects.md), and a
    project keeps shared modules in `parts/_shared/`, which the folder sync never writes or removes. The app edits
    such a part through those two files (the Part Editor, the agent tools), so the build refuses to overwrite a file
    that differs from the build and is newer than its sources: move the change into the `part.js` first, or pass
    `--force` to discard it.
  - In a folder with a `part.js` both files are output: edit `part.js`, never them. They carry no header saying so,
    because the same text ships in every project's copy, where it is the file to edit. `-- --check [<dir | path>...]`
    writes nothing and fails on a file that differs from the build. It is the CI gate, and names the `part.js` to
    edit. A folder with no `part.js` is hand-authored and edited in place.
- **`npm run build-library -- <out-dir> --id <library-id> --name <name> (--from <dir> | --category <c> | --part <id>...)`**
  - packs parts as a part library (docs/part-libraries.md): an `index.json` beside one `.oippart` per version, models
  and textures inside each file. `--from libraries/<name>` packs a library's own sources, one part folder each, with
  its `thumbnail.webp` and `description.txt`; `--category` and `--part` pack built-ins. A new version must already be
  in the old-parts corpus (`npm run parts:record`). Append-only: an unchanged part gets nothing new, a changed one a new version. Every
  version is read back the way the app installs it before anything is written. `--dry` writes nothing. `--listed
  --namespaces <file>` packs the parts repository's `parts/` as the listed library: the listing rules of
  `core/parts/partSubmission.ts`, each part's publisher from its id, each new
  version's behaviour digest recorded in the index instead of a corpus entry, the realm locked down while parts run,
  and a part whose folder is gone dropped. The index it writes is unsigned.
- **`PART_LIBRARY_SIGNING_KEY=<pem> npm run sign-library -- <index.json> [--published <index.json>]`** - signs a
  library index with the project's key (core/librarySignature.ts), checks the signature, and says when the key is not
  one this build trusts. Runs no part code, so the CI step that holds the key never runs a part. With `--published`
  (the index the bucket serves now) it signs only an index that appends to it (`checkLibraryAppend`) and whose new
  files hash to the names they are listed under.
- **`npm run library-key -- --repo <owner/name>...`** - makes the project's signing key: the private key goes to each
  repository's `PART_LIBRARY_SIGNING_KEY` Actions secret through `gh secret set` and nowhere else, and the public key is
  added to `src/core/librarySigningKeys.ts`, to commit. Run again to add a key beside the old one.
- **`npm run check-submission -- <parts-dir> --namespaces <file> --author <login> [--orgs <a,b>] [--part <id>...]
  [--pr-body <file>]`** - the parts repository's pull-request check, and what an author can run first. Each part is
  built, checked against the listing rules and its namespace, and run alone at its defaults (twice) and at each
  setting's extremes, in a child process capped at 1.5 GB and 120 s, in the SES sandbox; this process runs no part
  code. `--pr-body` requires the rights line ticked. Exit 1 lists every problem.
- **`npm run library-corpus [-- --index <url>] [-- --no-run]`** - downloads every listed version from the official
  libraries (by hash, into `.cache/library-corpus/`), checks each index's signature, and runs
  `src/sim/libraryCorpus.test.ts` on them: each must install and behave as it did when listed. CI runs it.
- **`npm run sdk-usage [-- --all | --json]`** - how many first-party parts use each thing the Part SDK lets a part
  say, read from the schema + index.d.ts. Unused and one-user entries are the ones to review.
- **`npm run retired-kinds [-- --db <collab.sqlite>]`** - whether a `RETIRED_SHAPE_KINDS` entry may be deleted yet:
  grace period read from git, plus a scan of a collab-db backup for rooms still holding it.

## Editing a project from the command line

Never hand-edit scene.json; these go through the same checks the editor does.

- **`npm run add-part -- <project-folder> <built-in id | own part id | part-folder> [--params k=v,... | --params-file <file>] [--tag-prefix P] [--id <id>] [--at x,z | x,y,z] [--rot <deg>] [--tilt p,r]... [--place]`**
  - The options after a part apply to that part, and place it: a part given any of them is placed without `--place`.
  - It writes the folder's `AGENTS.md` (the project's own guide: its tags, part extents and file formats) from what
    it saved, as `snap-part --write`, `edit-part`, `remove-part` and `duplicate-parts` do.
  - `--at x,z` rests the part on the floor there by the editor's drop rule (its underside on the floor, a legged deck
    at its stand height), as does a placed part with no `--at`. `--at x,y,z` puts its origin exactly there, and a
    legged deck's stand (a belt's `standHeight`) is set so its legs reach the floor, unless `--params` gives it.
  - `--tilt p,r` pitches the part about its own X and rolls it about its own Z, in degrees, after the yaw (a photo
    eye aimed down is `--tilt 90,0`). The run builds a rig's beams, zones, bodies and decks at the tilt. Slope a
    conveyor with its own params: its joins, guards and flow are worked out level, and `check-layout` says so.
  - `--params` values are checked against each param's declared type, and a given value is never written over. One
    that needs a switch setting turns the switch and says so (`speedFpm=200` sets `fpmUnits=true`). One equal to
    what the part already has is printed as not stored. A list is one comma-joined value:
    `--params 'boxColors=#e33,#3e3,width=1'`. Any text with commas in it is written the same way, with no escape:
    a piece with no `=` continues the value before it (`mixAttribute=metal,code`), and a backslash before a comma
    is refused. A value that parses as JSON is read as JSON, so a `numberList` is
    written as one: `--params 'segments=[[3,0],[1,10]]'`. A spawner's product may be any cargo part the project
    holds or the app ships (a built-in is copied in), and the product's own params are given one at a time under
    the settings param, which needs no quoting in any shell:
    `--params product=oip.pallet,productSettings.size=1200x800,productSettings.mass=100`. Each is checked against the
    product's param of that name.
  - `--params-file <file>` reads the same text from a file (a JSON object or `k=v` pairs; a UTF-8 byte order mark
    is dropped), as edit-part and `snap-part` also do. Use it for a value the shell would change on the way, such
    as a text param with line breaks (a robot's `waypointNames`, one name per line). Windows PowerShell 5.1 strips
    the double quotes inside an argument it passes to a native command, so `'names="A\nB"'` arrives as `names=A\nB`
    and is stored with the two characters `\n` (add-part and edit-part warn about it). `npm run` on Windows goes
    through cmd.exe, which ends the command at a line break inside an argument and drops the rest with no error.
  - `--tag-prefix P` puts P before every tag the part's tag params name, its own default included
    (`--tag-prefix MD_`: `M_Run` becomes `MD_M_Run`), so a machine whose part names its own signals becomes one
    station's in one step. An empty tag, a direct address (`%IX0.0`) and a tag already starting with P are left
    alone; a tag `--params` or `--params-file` gives is taken as given. The output names each tag left alone for starting with P, since
    a machine's own `MD_Detect` under `MD_` stays `MD_Detect` and a program reading `MD_MD_Detect` reads nothing.
    add-part also lists the tag params left empty, such as an imported robot's, which has no tag names: name those
    in `--params`. edit-part takes it too, for a part already placed.
  - All or nothing: any bad part or value writes nothing and lists every error.
  - A built-in needs only its id (checked, then placed); an authored part is baked and added to the library. Creates
    the project if missing. A part in the project's `parts/` is named by its id, listed or not. A folder already in
    `parts/` is listed, not copied, and moved to `parts/<id>/` (with its `part.js`) when it has another name.
  - A part folder whose part the project already holds replaces the project's copy (its manifest, behavior and
    assets), and says which files changed. This is how a part changed in its own folder (`edit-rig`,
    `import-model --update`) reaches a project. Given with no options after it, it places nothing; with `--at` or
    another option it also places one more.
  - `building` places the building (at most one per scene; id `bld_1`; `--at x,z` is its floor centre). Its
    `--params` are the ones edit-part takes on it.
- **`npm run edit-part -- <project-folder> <partId> [--params k=v,... | --params-file <file>] [--tag-prefix P] [--at x,y,z] [--rot deg] [--tilt p,r] [--name text] [--docks]`** -
  change a placed part through add-part's param checks, carrying its soft-parented subtree; prints old -> new.
  `--at` raises or lowers a legged deck's stand with it, so its legs stay on the surface they reached, as
  `snap-part --write` and the agent door's `update_part` and `snap_part` do.
  - On the building: `lengthSections`, `widthSections`, `heightSections`, `columnSpacing`, the wall `rules` as a JSON
    list (`rules=[{"wall":"dock_door","run":1,"gap":0,"count":3,"start":19,"doorCount":2,"trailer":true}]`; a bad
    field is refused, not clamped) and `openDoors`, the dock doors that start open (`openDoors=19:0,19:1`). A door
    the rules do not cut is refused, and open doors a rules or size change removes are dropped and listed.
  - `--docks` prints which perimeter cells each wall holds (what a rule's `start` counts) and every dock door with
    its key, wall, position and state. Alone, it writes nothing.
- **`npm run remove-part -- <project-folder> <partId...>`** - takes parts out of a project's scene. A part
  soft-parented under a removed one goes with it, as Delete in the editor does. It names every part left that still
  refers to a removed id in a param (a spawner held with a removed conveyor).
- **`npm run duplicate-parts -- <project-folder> <partId...> --offset dx,dy,dz [--rename Old=New,...] [--tag-suffix S] [--id-suffix S] [--strict]`**
  - copy a station. Its subtree comes along, parent and partRef links inside the group follow the copies, links
  outside are kept, and tags are renamed. A second writer of a tag is a warning that `--strict` fails. Seam geometry
  is re-derived on load by core/scene/sceneResolve.ts, so there is nothing to copy.
- **`npm run snap-part -- <part> --onto <host> [--host-params k=v,...] [--host-at x,y,z] [--host-rot deg] [--at x,y,z [--local]] [--port <name>]`**
  - where the editor's snap engine would seat a part on a host with the params and pose you give, in world
  coordinates plus the host's frame. `--port` seats a conveyor's end on the host's declared port of that name
  from anywhere (`npm run catalog -- <host>` lists them); it also works with `--project` and `--host`. `--at` is the mover's origin, which `npm run catalog -- <id>` locates (e.g. a
  belt's tail).
- **`npm run snap-part -- <part | placed id> --project <folder> [--host <id>] [--at x,y,z [--local]] [--rot deg] [--port <name>] [--params k=v,... | --params-file <file>] --write [--id <id>]`**
  - seats it against that project's placed part and writes the edit through core/snap/snapCommit.ts, the editor's own
  commit: pose, fitted params on both parts, attach parent. Guard openings, railing gaps and lifts are derived from
  the scene on load, never written. A new part is proposed at `--at` (default: the host's centre); a placed part
  being re-seated is proposed where it stands, at its own yaw, unless `--at` / `--rot` say otherwise. Without
  `--host`, a new part needs `--at`.
  - a device that mounts on a `face` (a push button, an HMI) seats on a face of the host's footprint box. A point
  over the host, at its top or above, takes the top, and the device lies face up. A point beside the host, or under
  its top, takes the nearest side. The `face` line of the report names the face it took (`top`, `+X`, `-X`, `+Z`,
  `-Z`, in the host's own axes). To put several devices on one side, give each a point beside that face, outside
  the host.
- **`npm run solve-robot-pose -- <project-folder> <robotId> --at x,y,z [--free] [--yaw <deg>] [--from <n> | --start a,b,...] [--waypoint <n>] [--json]`**
  - the joint row that puts a placed robot's grip point at a world point, by the MCP tool `solve_robot_pose`'s
  solver (core/robot/robotPoseSolve.ts). The tool points straight down unless `--free`. It answers only an arm
  configuration that passes through nothing, judged as `check-layout` judges a robot: the pose, and the moves the jobs
  make into and out of waypoint `--waypoint` (default `--from`), with the load under the tool where a job carries
  one. Of the clear ones it keeps its start's: waypoint `--from`, a row given with `--start`, or the idle pose. So
  elbow up stays elbow up and the wrist keeps its side, and `--start` with an elbow-up row teaches an elbow-up pose,
  unless that configuration cannot reach the point or passes through something; the report says which (`changedFor`
  and `avoided` in `--json`). When every configuration that reaches the point passes through another part, it prints
  the least bad with what it hits (`clear: false`, `passesThrough`) and exits 1: move the robot or the point. Exit 1
  when not reached. It writes nothing: put the row into `waypoints` with
  `edit-part`. Without `--at` it prints where the grip point is for `--row`, waypoint `--from`, or every waypoint.
  Each pose it prints is also checked against the other parts' solids, as `check-layout` checks a robot's motion: a
  line beginning `!` names each arm link and the solid it stands in (`passesThrough` in `--json`).
- **`npm run rename-tag -- <project-folder> <from> <to> [--pou <name>]`** - rename a PLC tag in the program files and
  every part wired to it, the PLC panel's rename. `--pou` names the POU that declares it (none = a top-level tag). A
  name that would collide is refused with the reason. Tests are not changed; it warns about each one that still
  names the old tag.
- **`npm run set-program -- <project-folder> <file.st...>`** - make the project's program of these files, joined in
  the order given. It is checked as check-st checks it and nothing is written on an error; then it is saved as the app
  saves it: one file per POU under `plc/`, named for the POU, and project.json's `program` list. A file the old list
  named and the new one does not is removed; a given file in `plc/` that is no longer in the program is named.
- **`npm run add-module -- <project-folder> <module.wasm> <manifest.json> [--name <name>]`** - put a program compiled
  outside the app into the project, to run in place of its program text (docs/projects.md "A compiled program"). It is
  checked as Play checks it and not run. `-- <project-folder> --remove` takes it out.
- **`npm run check-module -- <module.wasm> <manifest.json> [--stamp]`** - whether a compiled program conforms to the
  controller module interface ([controller-module.md](controller-module.md)): what it exports and imports, where its
  variables are, and, run on a worker that is ended if it hangs, that it goes by the clock it is given and gives the same
  run twice. It warns of a task that seems to skip calls. `--stamp` writes the module's hash into the manifest first.
- **`npm run assign-io -- <project-folder> [--list <io-list.csv>] [--poll <inputBase>,<outputBase>]`** - the PLC
  panel's Assign I/O: each tag a part is wired to by name is declared at an I/O address (`Eye AT %IX0.0 : BOOL`) and
  its parts are rewired to the address. `--list` takes the addresses from an I/O list; `--poll` addresses for a PLC
  the simulator polls. `-- <project-folder> --export [<file.csv>]` prints or writes the I/O list and changes nothing.

## Checking a project

- **`npm run validate-project -- <path>`** - the document loads; lists what loading repaired, `--strict` fails on it.
  `--write` removes from a project folder's scene file the param keys loading drops (one a part's newer version no
  longer declares) and changes nothing else.
- **`npm run check-st -- <path...>`** - ST compiles. A project's program files are checked together, as the program
  they make, and each error is reported at its own file and line. A `.st` file found in a project folder that the
  manifest's `program` does not list is not checked, and a note names it: the project does not run it (`set-program`
  lists it). Named on the command line, such a file is checked alone.
- **`npm run check-wiring -- <path>`** - tags connect. The project's tests count, so a tag a test checks is read and
  one a test input drives is written; `--strict` fails on warnings.
- **`npm run check-layout -- <path> [--strict] [--graph] [--json]`** - parts that declare they seat on something actually do. It reports
  disconnection, not collision: a naive overlap test flags 303 pairs on the correct demo scene (src/core/checkLayout.ts
  explains). Its collision checks are a part standing in an interior building column (src/core/building/buildingColumns.ts)
  and, as a warning, a part's fixed solid standing in another part's conveying lane (a pedestal or a frame placed over a
  conveyor's edge, which cargo runs into; a part that seats on a host, such as a sensor, is left out). A lane is a
  rig's `conveys` decks, or a drawn conveyor's bed (a built-in belt), and a part's reach is its solids, so a machine's
  operator panel well outside its bed is checked. A solid hung over the lane counts when its underside is lower than
  the tallest product that reaches that conveyor: one a spawner or a magazine on the same line names, at its stored
  settings. With no product known, only a solid within 5 cm of the lane's top counts.
  It also warns, and `--strict` fails, when a conveyor's end meets a spur's side (a spur takes end joins only, so its
  guard stays closed there), when a conveyor's end stands close to another's and is not mated to it (a gap, a
  height step or a few degrees: the snap engine is asked where the part would seat, so a pose typed in passes when
  it is the pose the snap gives), when a conveyor is pitched or rolled (the run builds a rig's beams, zones,
  bodies and decks at a part's tilt, but a conveyor's joins, guards and flow are worked out level), and when a box spawner drops onto a belt the program starts and stops without being held
  with it by `conveyorId` + `keepSpacing`: boxes stack on the stopped belt. A spawner on a run tag of its own that drops
  On each enable is dispensing to order (a load put on a waiting pallet) and is left alone. It warns too when two conveyors are mated
  end to end and both discharge there. It warns when a robot's arm passes through another part's solids (a conveyor's
  deck, frame or guard) at its idle pose, at a waypoint, at a slot of its pattern or on a move its jobs make, sampled
  so that no point of the arm or its load travels more than 2 cm between two samples wherever it comes near a solid
  (src/core/robot/robotClearance.ts): the run moves an arm through a solid without stopping, so no test
  shows it. The arm is the collision boxes of the links its joints move, or, for an arm with none (one drawn from a
  model), a slim box from each joint to the next. On a move made while a job's grip is closed, the load hangs from the
  grip point along the tool's approach: the tallest product of the lines the robot picks from (on the line graph,
  without the robots' own joins), its plan a square of its longer side. A job's first move is taken from the idle
  pose and from where each job ends; a Move by index is read at its base waypoint. It fails on a part whose product (a spawner's Product) is not a cargo part
  of the project, which would make nothing in a run and say nothing; `add-part`, `edit-part` and the agent door refuse
  such a value when it is written. `--graph` prints the line as a graph (src/core/flow/lineGraph.ts): one line a
  join, `from -> to` in the direction cargo travels, with its kind (`end`, `merge`, `divert`, `port <name>`,
  `carries`, `feeds`, `sinks`, `picks`, `places`) and where the two meet, then the conveying parts nothing feeds and those that feed
  nothing. A part that makes cargo is joined to the conveying part it drops onto, and one that removes cargo to each
  conveying part its volume reaches, so a lane listed under "feeds nothing" has no sink and no neighbour. A robot is joined to the conveying part under
  each point where one of its jobs takes cargo or lets it go; a part that moves a gripper from its own script is
  listed as carrying cargo by its own program. Only seated parts
  are joined, so a conveyor missing from a join it should be in is not mated. `--json` always carries it as `graph`.
- **`npm run test-project -- <folder>`** - control logic behaves. Exit 1 = a check failed, 3 = the project or a test
  could not run. `--only` takes an exact file or test name and falls back to a substring only when nothing matches
  exactly, or a path to one spec file anywhere (`--only controls/x.test.json`, for a control kept out of `tests/`); `--cargo 5,10` lists where every box is at those times, with its tilt, heading, velocity and what it touches (a part with several solids is named with the link, `wrapper (frame)`). Prefer `passed` + `color` probes, tag-vs-tag
  checks and `from`/`until` windows over exact counts at exact times: [project-tests.md](project-tests.md). Each test
  prints how fast it ran (`ran 720s in 72.8s, 9.9x real time`), and long tests run several at a time (`--jobs <n>`
  sets how many, `--jobs 1` one after another). `--list` first adds each `tests/*.test.json` that project.json's
  `tests` does not list, so the app runs it too.
  `--module prog.wasm` runs a controller module in place of the project's program, and `--junit report.xml` writes
  JUnit XML for CI. `npm run build-test-project` builds the same command into one file that runs with Node alone
  (packages/test-project, [project-tests.md](project-tests.md) "The standalone runner").
- **`npm run check-flow -- <project-folder> [--test <name>] [--seconds N] [--input Tag=v@t] [--json]`** - what
  physically happened on the line: bodies spawned inside a solid, boxes dropped or lost, tipped, eye flickers with the tags that toggled, boxes still
  on a running conveyor. `--test` runs that test's timeline (inputs, uses, faults, duration) without its checks,
  named as `test-project --only` names one; `test-project`'s "flow facts" line gives the command. These are facts,
  never verdicts: a row former's stall is normal accumulation. `test-project` prints the same facts before a failure ([project-tests.md](project-tests.md) "Flow facts"). The tracker (core/flow/flowFacts.ts,
  run every step by sim/flowFacts.ts) only reads, so a bench-sim fingerprint must not move with it.
  `new SimWorld(..., { flowFacts: false })` turns it off for an A/B run.
- **`npm run bench-sim -- <project.oip | folder> [--label before]`** - where a sim step's time goes, in the stats
  overlay's rows (parts / plc / physics / upkeep), run headless and locked down like the worker, plus a fingerprint
  of what the line did. Before and after an engine change the timings compare and the fingerprint must match. Runs
  append to `.bench-sim/results.jsonl`.

## PLC engine

- **`npm run capabilities`** - what the ST engine accepts/refuses, probed, not transcribed. `-- --write` regenerates
  `public/st-capabilities.json` + the `/plc/` page, `-- --check` is the CI gate.
- **ST oracles** (all open source; see the vendor boundary in [AGENTS.md](../AGENTS.md)):
  - `npm run st-oracle` - MATIEC, IEC 2nd ed.
  - `npm run st-oracle:ed3` - STruC++, 3rd ed. `-- --execute` also builds each compiled case with g++, runs it and
    diffs it against the goldens; its known gaps are in `RUN_GAPS`.
  - `npm run st-oracle:xml` - PLCopen TC6 schema.
  - `npm run st-oracle:openplc` - OpenPLC's own editor reads each export, regenerates and builds it (pinned upstream,
    fetched, runs natively on Windows).
  - `npm run st-oracle:dry` - render only, no toolchain.
  - On Windows, `wsl -u root -- bash scripts/oracle-wsl.sh all` builds CI's pinned MATIEC + STruC++ in WSL and runs
    them against the working tree (`--execute` = MATIEC only, `ed3 [--execute]` = STruC++ only; `all` runs both run
    tiers). The `:xml` and `:import` jobs stay CI-only. They need vite, which would need a Linux node_modules and
    so a second checkout that drifts.
- **Live link client**: `node scripts/live-link-client.mjs [--url <url>] [--source <file>] [name ...]`, with the token
  in `OIP_LIVE_TOKEN`, prints what the open desktop editor is running and its values as they change
  ([live-link.md](live-link.md)). It is an example to copy, and imports nothing of the app.
- **PLC in the loop** (see [src/plc/DEVICE-IO.md](../src/plc/DEVICE-IO.md)):
  - `npm run openplc-loop` - a real OpenPLC Runtime v4 polls the headless sim over Modbus TCP and must stop a box
    where the in-process program does, bits and analog (a REAL each way). Uses `OPENPLC_URL`, else the per-user
    Windows install of the runtime's `Setup.exe`, started and stopped for the run.
  - `npm run openplc-loop:cells` - two lines in one scene: the program here runs one, and OpenPLC runs the other as
    the named controller Cell2 (`Cell2::%IX100.0`), on the same addresses. It goes through the app's Play path for
    several controllers (the link area, the session, the shell's `plcIo.cjs` on link 1, the sim's two tag layers),
    and both lines must behave as the in-process run. Same runtime and environment as `openplc-loop`.
  - `npm run s7-loop` - the same case over S7 PUT/GET: the app's own S7 session against snap7's S7 server
    (python-snap7 2.x: `python -m pip install --target .s7-loop/snap7 python-snap7==2.0.2`), the program on the far
    side transcribed into Python over the server's memory. It tests the bytes, not a Siemens CPU. snap7 enforces no
    PUT/GET setting, rack/slot or protection level. `-- --db` puts the two REALs in a data block, DB10.DBD0 /
    DB10.DBD4.
  - No script here drives commercial vendor software (a vendor IDE, runtime or SCADA): the PLC links to those are the
    app's own protocol clients, proven against open-source peers.

## Assets

- **`npm run bake-walls`** - bakes the building walls' light, self-shadows included, into lightmaps.
  [scripts/bake-wall-lighting.mjs](../scripts/bake-wall-lighting.mjs) is where the wall lights are defined, and its
  source models live in `assets/building-bake/`; re-run after changing either. `-- --check` is the CI gate.
