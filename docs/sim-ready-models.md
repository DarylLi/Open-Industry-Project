# Sim-ready models: a rig carried in a glTF file

A model exported for simulation can say what each of its nodes is: this box is a collider, this one is a conveying
deck, this node turns about this axis between these limits, this point is a photo-eye. Written in OIP's convention,
such a model imports as a whole part at once, instead of a rig typed by hand around it.

The convention adds no new meaning. A node's `extras.oip` holds fields of the rig manifest
([packages/part-sdk/manifest.d.ts](../packages/part-sdk/manifest.d.ts) `RigLink`, `RigJoint`, `PartPort`), under
the same names and with the same meaning. The node's place in the tree and its transform supply what a link's
`parent`, `offset` and `quat` would. The Part SDK is the one reference for what each field does.

A model that describes itself in another author's names is mapped onto this convention by a script outside the
repository, reading `npm run inspect-glb -- <file> --json` and writing `extras.oip`. Nothing in the tree reads a
third party's names.

## The file

A GLB in metres, +Y up, as glTF requires. The scene's `extras.oip` says the file follows the convention:

```json
"scenes": [{ "nodes": [0], "extras": { "oip": {
  "v": 1,
  "id": "acme.metal-detector",
  "name": "Metal detector conveyor",
  "origin": "Origin",
  "conveyor": { "bed": "straight", "surface": "belt" }
} } }]
```

- `v`: the convention's version, 1. The import refuses another.
- `id`, `name`, `category`, `description`, `attribution`: the part's, as in a manifest. The CLI's `--id`, `--name`,
  `--description` and `--attribution` override them; the app keeps the id unless the project already has a part
  with that id.
- `origin`: the name of the node whose position is the part's origin, or that point itself as `[x, y, z]` in the
  model's axes. A node must not be turned: the part's axes are the model's. A conveying machine puts it at mid-deck on the deck top ("A machine that conveys" in
  [part-authoring-guide.md](part-authoring-guide.md)), and the import says when it is not there. Without it the
  origin is the scene's.
- `conveyor`: the manifest's `conveyor` declaration as written. The import also declares the params it names, so the
  part loads as imported: `speedParam` at 0 m/s (the script runs nothing yet), `frictionParam` at the grip its
  `surface` kind has without one, `reverseParam` as a hidden boolean. Two beds are read from the model:
  - `straight`: the behavior gets the locked `length` and `width` params the guide describes, measured from the
    conveying decks no joint moves. The origin is mid-deck on the deck top.
  - `turntable`: one node turns about Y (a revolute `joint` whose axis is up in the part's frame) and carries the
    conveying decks. Its frame link becomes the round deck the bed is read from, a hidden cylinder that does not
    collide, its rim as far from the axis as the decks' ends reach; and its joint goes first among the rig's joints,
    where the bed looks for it. A neighbour snaps to the rim at the ends of the deck as it stands at rest, as on the
    built-in turntable, and a `port` around the deck seats one at a side. The decks turn with the joint and carry
    their cargo round. The origin is on the axis at the deck top.
- `materials`: the manifest's `materials`, each with its `id`, which a mesh link, a dressing (`ctx.dress`), a joined
  load or a unit load names: a stretch wrapper's film, a sealer's tape. A model is the part's one asset, so a
  material gives `color`, `metalness`, `roughness`, `pattern` or `triplanar`, not an image (`albedo`, `orm`,
  `normal`).

A file without a scene `extras.oip` is not sim-ready and is put on a link as any model is.

## A node

```json
{ "name": "Pusher", "translation": [0.68, 0.85, 0.2], "children": [7],
  "extras": { "oip": {
    "joint": { "name": "push", "type": "prismatic", "axis": [0, 0, -1], "min": 0, "max": 0.505 }
} } }
```

| `extras.oip` field | Becomes |
|---|---|
| `link` | the link's name (default: the node's name, with anything but letters, digits, `_` and `-` made `_`) |
| `shape`, `hidden`, `collision`, `conveys`, `bed`, `friction`, `sideGuard`, `sideRail`, `beam`, `zone`, `grip`, `loadCell`, `camera`, `array` | the same `RigLink` field (`array` makes a row of the node's link: a light curtain's rays from one beam node). `friction` is for a solid that is not a deck: a `conveys` deck's grip is the conveyor's `frictionParam`, and the import refuses `friction` on one |
| `flow` | the deck's travel direction in the node's frame, when it is not +X |
| `lamps` | `RigLamp`s on the mesh link that draws the node |
| `spinNodes` | `MeshNodeSpin`s on the shape of the mesh link that draws the node: rollers and drums that turn with a drive. An entry without `nodes` turns the node itself; one that names a node a joint moves apart from this one is refused |
| `slideNodes` | `MeshNodeSlide`s, placed as `spinNodes` are: a belt top or a chain that slides with a drive and goes back every `pitch` |
| `joint` | a `RigJoint` on the node, every field but `link` (its name defaults to the link's). A `mimic` follows another node's `joint`: a node turned by `spinNodes` is not a joint and cannot lead one, so a sprocket a follower copies is a `joint` node |
| `port` | a `PartPort` at the node's position, every field but `at` (its name defaults to the link's) |

A field the import does not know, or the wrong kind of value, is refused with the node's name and the field. The rig
checks the values themselves, as it checks any part.

**Zones.** A place where the behavior reads what stands there (a wrapper's station, a sealer's tape head, a reject
bin) is a node with a `zone`, the manifest's `{ size, counts? }`, centred on the node. An empty node placed for it is
enough: the import makes it a `frame` link carrying the zone, and the behavior reads it by the node's name
(`ctx.zone('station')`, `ctx.dress('station', ...)`, `ctx.join('station')`, `ctx.mark('SealZone', ...)`).

```json
{ "name": "station", "translation": [0, 1.2, 0], "extras": { "oip": { "zone": { "size": [1.0, 0.8, 1.9] } } } }
```

A switch that a machine's own moving piece trips (a limit switch, a proximity switch at a cylinder's end, a home
cam) has no field. The behavior sets its tag from the joint's position: `ctx.measured.joints.<name>` for a joint it
commands, or the servo's `position` for a servo, compared with the switch's position and its window. A beam or a zone
senses cargo, not the part's own links.

**The model.** One whole-scene mesh link (`body`) draws everything no joint moves. A node with a `joint` becomes a
`frame` link at the node's pose carrying the joint, and a mesh link under it (`<link>_model`, `keepNode` the node)
that draws its subtree. Links of nodes under a moving node hang from its frame. A joint's axis is in the node's
frame, and a joint value of 0 is the pose the model was exported in.

**Colliders and decks.** A `hidden` node with a mesh and no `shape` becomes a box link the size of its own mesh's
bounds, in its own frame, with the node's scale applied. The model leaves that node out of what it draws. A node
without a mesh, or one that is not hidden, takes the `shape` it gives, or a `frame`.

**Flow.** A `conveys` link moves cargo along its own +X. `flow` names another axis (`[-1, 0, 0]`, `[0, 0, 1]` or
`[0, 0, -1]`), and the import turns the link to it and swaps its box sizes, so the node itself need not be turned.
This is the one field that is not a rig field.

**A moving node with a link of its own.** A node that has a `joint` and also a beam, a zone, a deck or a shape gets
two links: `<link>_frame` carries the joint, and `<link>` carries the rest, so the name a behavior reads
(`ctx.sense('PE_In')`) stays the node's.

**Names.** A behavior addresses links, joints, beams and zones by name, so the names in the file are the names the
behavior uses.

## The import

- `npm run import-model -- machine.glb [--out <part-folder>] [--id <id>] [--update] [--force] [--json]` writes a
  part folder: `manifest.json` with the rig, the bounds measured from the drawn meshes, the ports, the conveyor and the
  materials;
  the model under `assets/`; and a `behavior.js` that does nothing yet, with a comment listing the joints, beams,
  zones, lamps and decks (in the order `ctx.setSurfaceVelocity` takes them). It then runs `check-part` on the folder.
  `--update` rewrites the rig, bounds, ports, conveyor, materials and model of a folder that already holds the part, and keeps
  its `behavior.js` and the rest of its manifest, so a re-exported model comes back without losing the script.
  It also keeps the links, joints, ports and materials the author added: it reads the folder's earlier model (the
  `assets/<sha256>.glb` the manifest names) again, and whatever that model does not make is the author's
  (`keepAuthored`). A link the model makes comes from the new model, and the output notes one the author had
  changed, since that change belongs in the model. A name of the author's that the new model now makes too stops the
  update. When the earlier model is gone, the update stops too; `--force` replaces the whole rig with the new model's.
- Import part in the Parts dock makes a sim-ready GLB a new part and opens it.
- The `import_model` agent tool does the same when it is given a path and no `id` or `link`.

All three call one pure function, `simReadyPart` in
[src/core/parts/simReadyRig.ts](../src/core/parts/simReadyRig.ts), on the parsed glTF JSON.

## Left out

- Behavior: what a machine does is code (`step()`), and the convention carries no logic.
- PLC tags, cycle steps, product definitions and timing tables. The machine's documentation keeps them, and the
  behavior and program are written from it.
- A friction pair. OIP's contacts take one coefficient, so `friction` is one number. An exporter with a static and
  a dynamic value writes the dynamic one: on a solid as its `friction`. A deck's is the default of the conveyor's
  `frictionParam`, which the import declares at its surface kind's grip: set it after the import with
  `npm run edit-rig -- <part-folder> --defaults <param>=<value>`.
- The glTF physics extensions (`KHR_physics_rigid_bodies`, `KHR_implicit_shapes`). They are Khronos drafts and are
  not read; the import says when a file uses them. Everything they would carry can be written in `extras.oip`.
- A node's own scale on a moving frame: frames are rigid, and only a collider box takes its node's scale.
