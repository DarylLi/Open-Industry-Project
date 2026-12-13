---
name: build-a-line
description: Build or change a simulated production line in Open Industry Project (conveyors, sensors, spawners, a PLC program in IEC 61131-3 Structured Text) and prove it works with project tests. Use when asked to lay out a line from a spec, wire parts to a PLC program, add a lane or station, or write tests for a line, whether through the desktop app's MCP tools (oip) or the repo's headless CLIs.
---

# Building a line that is proven to work

A line is done when a test that would fail without your logic passes. A program that compiles is not that, and
neither is a line that loads. Work in the order below. Each step has a check, so a mistake shows up at the step
that made it.

The facts about this project (its tags and their direction, the extents of its parts, the manifest and test format)
are in its generated guide: `get_guide` over MCP, or the project folder's `AGENTS.md`. Read the guide first. This
skill is the procedure only.

## MCP or CLI: the same steps

| Step | MCP (desktop app open) | CLI (repo checkout, project folder) |
|---|---|---|
| What the person means | `get_context` (their selection, the POU and line they are on, and whether they kept or reverted your last edits) | (none: a folder has no person in it) |
| Learn the parts | `list_catalog`, `get_package` | `npm run catalog`, `npm run catalog -- <id>` (a project's own part: add `--project <folder>`) |
| Place | `add_part` (with `onto`, placed and seated in one step), `snap_part` | `npm run add-part -- <folder> <id> --params ...`, `npm run snap-part -- ... --project <folder> --write` |
| Retune or move | `update_part` | `npm run edit-part -- <folder> <partId> --params ...` (`--at x,y,z` moves it, `--rot <deg>` turns it) |
| Teach a robot by position | `solve_robot_pose`, `get_robot_pose` | `npm run solve-robot-pose -- <folder> <robotId> --at x,y,z --from <n>` (or `--start <row>`: keeps that arm configuration), then `edit-part` on its `waypoints` |
| Take out | `delete_parts` | `npm run remove-part -- <folder> <partId...>` |
| Copy a station | `duplicate_parts` (offset + tag renames) | `npm run duplicate-parts -- <folder> <ids> --offset x,y,z --rename Old=New` |
| Program | `set_program`, or one POU with `set_pou`; `check_program` checks without keeping | write `plc/*.st`, list it in `project.json`, then `npm run check-st -- <folder>` |
| Rename a tag | `rename_tag` (moves the wiring too; `set_program` does not) | `npm run rename-tag -- <folder> <from> <to>` |
| Scan timing | `set_task` | edit `controller` in `project.json` |
| Hand off to a real PLC | `assign_io`, `get_io_list` | `npm run assign-io -- <folder>`, `-- <folder> --export` |
| Read what feeds what | `get_line` | `npm run check-layout -- <folder> --graph` |
| Check | `get_problems` | `npm run check-wiring -- <folder> --strict`, `npm run check-layout -- <folder> --strict` |
| Test | `run_test`, `save_test` | `npm run test-project -- <folder>` (exit 1 = a check failed, 3 = could not run) |
| See what happened | `capture_view`, `run` + `trace_tags` / `get_cargo` (live, wall-clock); at a known sim time, `run_test` with `cargo` and `trace` | `npm run check-flow -- <folder> --test <name>` (the drops, tips and stalls a test's run had), `test-project --cargo 5,10`, `test-project --trace Step` (every change of a tag, with its time; `--between 220,230` prints that stretch of a long run), `npm run shot-project -- <folder> --test <name> --at 5,10` (pictures at those sim times) or `--when Step=9` (at the first step a tag condition holds), `--clip 0-10` (an MP4 of that stretch) |
| Files written in the folder | `sync_folder` (loads them now, says what loaded and whether that stopped the run) | (none: the CLIs read the folder) |

A line needs a part the catalog lacks: that is the `make-a-part` skill. Look at what you built (`capture_view`, or
`npm run shot-project -- <folder>`)
before you call it done: a test cannot see a sensor mounted on the wrong side or a model floating above its stand.

Never hand-edit a scene file. Placement goes through `add-part` / `snap-part`, which run the parameter checks, and
a hand-written pose or param skips them.

## 1. Lay out

- Parts that mate are seated with the snap: a conveyor onto a conveyor, a device onto its host (`add_part`'s `onto`,
  `snap_part` / `snap-part --write`). The snap also fits params and sets the parent, which a typed pose does not. A
  part is a volume, and its origin is not always its centre: a belt's origin is its tail, a roller conveyor's is
  its centre.
- A part that mates with nothing (a robot beside the line, a spawner over a belt, a sink) is placed by
  coordinates, measured off the parts it serves (`catalog -- <id>` gives a part's extents and origin, with `--project <folder>` for a part of the project's own).
- A robot needs room for its whole motion, not only its base: its idle pose, every waypoint and the moves between
  them, with the load it carries hanging under the tool. The run moves an arm, and what it holds, through a
  conveyor's frame or guard without stopping, so a test does not show it.
  `check-layout` warns, and `solve_robot_pose` / `solve-robot-pose` answer `passesThrough` for each pose you teach.
  An imported arm often idles lying flat at the height of the conveyors: teach its `pose` row clear of them.
- A plain Move swings the joints, and the tool strays from the straight line between two waypoints. Where the tool
  must keep to a line (lowering into a case or a slot, lifting out of one), make that Move a straight line: corner 2
  (3 to blend), the Inspector's Path "Straight". Teach the point above and the point inside, not via points between.
- After seating a run, read the line's graph (`get_line`, `check-layout --graph`): each join you meant should be
  there, in the direction cargo travels, with each spawner on its conveyor (`feeds`) and each sink on its lane
  (`sinks`). The parts nothing feeds, and those that feed nothing, should be only the ones a person serves, or a robot whose jobs are not taught yet: a taught job shows as `picks`
  and `places`, so a job whose pick or place is missing from the graph is not over the conveyor you meant.
- `check-layout --strict` holds either way: it fails on a device with no host and on a conveyor end that stands
  just short of mating another. Run it after every placement.
- A machine made from a model snaps like a conveyor once its part declares a bed. If `snap-part` answers "no snap"
  for one, fix the part (the `make-a-part` skill, "A machine that conveys" in the part guide), not the placement.
- Set sizes through the params the catalog lists. A belt has no `length`; it is shaped by `segments`. `add-part`
  and `edit-part` refuse a param the part does not have.
- The Spawner drops every item, whatever its product, with its underside 0.4 m below the spawner's origin, at the
  tip of its drop cone (for a unit load, the pallet's underside). Set the spawner 0.4 m above the deck, or a little
  more, and the item lands standing on it: one that appears inside the belt falls through it or rides in it, and
  `check-flow` reports it as `inside`. A project made before this rule keeps its own older copy of the Spawner,
  which drops an item's centre 0.2 m below the origin (a unit load's underside); the description of a copy's
  `product` param states its own rule.
- A sink removes an item when the item's centre enters its volume. Put the volume over the last stretch of the lane
  it empties, at deck height, so the centre enters while the item still rides the conveyor. A sink on the floor
  past the end takes a pallet only after it has tipped off, and what it carried slides. A sink counts every body
  it removes, so a unit load of a pallet and 16 cases adds 17; set its `countOnly` to the product (`oip.unit-load`)
  to count loads.
- A spawner over a belt the program starts and stops must be held with it (`conveyorId` + `keepSpacing`), or
  boxes stack on the stopped belt. `check-layout --strict` catches it.

## 2. Wire and program

- Wire a tag by setting it on the part's tag param, and declare it with its direction: `VAR_INPUT` for what the
  program reads (sensors, buttons), `VAR_OUTPUT` for what it commands. Then `check-wiring` catches a tag wired the
  wrong way round, the most common mistake.
- A test's `inputs` reach only a `VAR_INPUT` or a variable wired to a part. A plain `VAR Start : BOOL` cannot be
  pressed by a test, and `run_test` warns about it.
- A program that is one `PROGRAM Main ... END_PROGRAM` also answers to bare names. With two or more `PROGRAM`
  instances, a part wires to `Instance.Name`. The guide explains this.
- The first scan runs after the parts' first step, so a normally closed input (an E-stop, a Stop button) already
  reads TRUE on scan 1. Write the latch so it starts stopped.
- A part reads the outputs the last scan of a step left, so a one-scan pulse can be missed. Hold a request to a
  part (a spawner's run tag, a robot's start) until it answers: its count moves, or its busy or done tag changes.

## 3. Test so that a wrong program fails

- Assert what happened physically, not only the tags. Use `passed` probes with a `color` filter for "boxes went
  down this lane", and `count` with `always` + `max: 0` for "nothing ever reached the floor". On a divert or a turn,
  a `square` probe with `always` + `max` on the middle of each spur checks the cases ride it square, not skewed.
- Prefer windows (`from` / `until`), tag-against-tag checks (`"max": {"tag": "Sorted1"}`) and `notEquals` over an
  exact count at an exact time. An exact count breaks when an unrelated change moves an arrival by a tenth of
  a second.
- **Prove the test is not vacuous.** Withhold the stimulus your logic depends on (the Start press, a colour), or
  break one rung, and confirm the test fails. Pick a stimulus that really gates the behaviour: if the program
  starts on its own, withholding Start proves nothing.
- Keep the passing spec in the project (`save_test`, or `tests/<name>.test.json` listed in the manifest's `tests`).

## 4. A change request

Keep a `passed` + `color` check per lane: a lane added to a sort must not change where the other colours go, and
only a check per lane shows it.

## When a check fails

- `tag ... never appeared` usually means the program was never loaded (a file not listed in `project.json`) or
  the name is wired under an instance prefix. It is rarely a typo.
- A box that never reaches an eye: run `check-flow`. It reports bodies spawned inside a solid, drops, tips, stalls and eye flicker as facts.
  A row former's stall is normal accumulation, not a fault.
- Flow facts are facts, not problems. Don't add workarounds to make them go away.
