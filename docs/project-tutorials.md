# Project tutorials

A project can carry tutorials: walkthroughs of a task in that project. A course hands out one `.oip`, and it holds
the starting scene, the parts and models, and the steps that teach with them. The app's own first-run tour is
separate: it is code in the app, and it builds a line in a project of its own.

A tutorial is data. A step names a place in the app from a fixed list and a condition from a fixed list. It holds no
selector, no script and no action, and the app does nothing on the tutorial's behalf: it does not click, select,
open, write or bring a panel forward. The person does each step, and the tutorial watches for it. So a downloaded
tutorial is safe to open.

## The file

Each tutorial is one JSON file in the project folder, listed by `project.json`:

```
project.json                          "tutorials": ["tutorials/make-a-gripper.tutorial.json"]
tutorials/make-a-gripper.tutorial.json
tutorials/images/finger-joint.png
tutorials/images/close-the-gripper.mp4
```

`tutorials` is optional, and needs no format of its own. The file's name is the tutorial's id
(letters, digits, `.`, `_`, `-`). The id names its saved progress, so renaming the file starts a run over.

```json
{
  "format": 1,
  "title": "Make a gripper",
  "summary": "Open the gripper part and give its finger a joint.",
  "steps": [
    {
      "title": "Open the part",
      "text": "Double-click the gripper in the Scene panel.\n\nIt opens in the Part Editor.",
      "spotlight": "scene",
      "advance": { "when": "partOpened", "part": "course.gripper" }
    },
    {
      "title": "Add a joint",
      "text": "Select the finger, then add a joint to it in the Inspector.",
      "image": "finger-joint.png",
      "spotlight": "inspector",
      "advance": { "when": "jointAdded" }
    },
    {
      "title": "Name its tag",
      "text": "Type **Grip** into the tag field.",
      "spotlight": { "place": "inspector-field", "param": "tag" },
      "advance": { "when": "paramValue", "param": "tag", "equals": "Grip" }
    },
    { "title": "Done", "text": "The gripper has a joint a program can drive." }
  ]
}
```

| Field | |
|---|---|
| `format` | `1`. A file with a higher number is kept as written and listed as needing a newer app. |
| `title` | Shown where the tutorial is offered and in Help. |
| `summary` | Optional. One line under the title. |
| `onOpen` | Optional. What the project does with the tutorial when it opens, once per project in a browser. `"offer"` lists the project's tutorials to start one, and is what a tutorial without the field does. `"start"` starts this one, for a project that is the lesson. It starts only where that writes nothing: with a program open that differs from `start.program`, the tutorial is offered instead. `"quiet"` does neither, and the list is not shown when every tutorial is quiet. The Lesson panel and Help list a tutorial whatever it says. |
| `start` | Optional. `{ "program": "..." }`: the whole program text the tutorial begins from. Start and Restart, which the person presses, put the program back to it as one undo step. A run that is resumed keeps the person's program. |
| `steps` | 1 to 200 steps. |

A step:

| Field | |
|---|---|
| `title`, `text` | Plain text. A blank line starts a paragraph. `**word**` marks something the person types. `[the transfer](part:Right-angle transfer)` makes the phrase a button: the part is marked in the viewport while the pointer is on the phrase. Pressing it keeps the mark for a few seconds and frames the part first if it is out of view. `[centre eye](part:Right-angle transfer#eye_PE_Centre)` marks one node of the part. The part is named by its name or id, and a name no part has marks nothing. A paragraph of Structured Text shows as code. A paragraph whose every line starts with `1.`, `2.` and so on, or with `-`, shows as a list. `{key:action.id}` shows the key bound to an action. |
| `image` | Optional. The name of a file in `tutorials/images/`: `.png`, `.jpg`, `.jpeg`, `.webp` or `.gif`, up to 2 MB. |
| `video` | Optional, in place of `image`. A short clip in the same folder: `.mp4` or `.webm`, up to 8 MB. It shows where a picture would, with its own controls, and plays when the person presses play. A clip is copied through every save as a picture is, so the limit suits seconds of video. H.264 in `.mp4` plays in every browser the app runs in. |
| `spotlight` | Optional. A place to ring. Without one the card sits in the middle of the window. |
| `advance` | Optional. What moves the step on. Without one the step has a Continue button. |
| `question` | Optional, in place of `advance`. `{ "choices": ["...", "..."], "answer": 1, "explain": "..." }`: 2 to 6 choices, the right one counted from 0. A wrong pick says so and can be tried again. The right one shows `explain` and a Continue button. |
| `view` | Optional. `{ "parts": ["Right-angle transfer"] }` frames the camera on those placed parts, each by its name or id, when the step comes up. It looks from above, from the first of the four corners (+X+Z, -X+Z, -X-Z, +X-Z) from which the part the step marks is not behind another part, so a step looks the same each time. Inside a building it stays under the roof, so name only the parts the step is about. On the floating card's layout the parts are framed above the card. The person can move the camera afterwards. A name no part has is skipped. |
| `dim` | Optional. `false` leaves the app undimmed, for a step that asks the person to watch the scene. |

A field the format does not have is refused with its name and the step it is in, so a misspelt `advance` does not
quietly become a Continue step. A malformed tutorial refuses the project, as a malformed test does: leaving it out
would delete its file on the next save.

### Places

`play`, `stop`, `help`, `viewport`, `scene`, `inspector`, `parts`, `plc`, `problems`, `import-part`, and five that
take a name. A panel that is behind another one in its dock has its tab ringed, so the person can bring it forward.

| | |
|---|---|
| `{ "place": "parts-tab", "tab": "Equipment" }` | a tab of the Parts catalog |
| `{ "place": "part-card", "part": "oip.box" }` | a part's card in the catalog, by its id |
| `{ "place": "inspector-field", "param": "runTag" }` | a field of the Inspector, by the parameter's key |
| `{ "place": "program-text", "text": "Edge(CLK := Eye)" }` | the first line of the program in the PLC panel that holds this text. Spaces do not matter, and a live value shown inside the line is skipped. The editor draws only the lines in view, so a line scrolled out of sight is not ringed, and nothing is ringed in its place. With the PLC panel behind another one, its tab is ringed. Nothing is ringed while the person is typing in the editor either, so the ring does not move with each line they add. |
| `{ "place": "placed-part", "name": "Right-angle transfer" }` | a part placed in the scene, by its name or id. A pulsing ring sits on it in the viewport, captioned with the part's name, and follows the camera. With the part out of view, an arrow at the viewport's edge points towards it. A name no part has marks nothing. Two more fields are optional: `"node": "eye_PE_Centre"` moves the ring onto one named node of the part, such as a sensor or a lift, and `"label": "Centre eye"` is the caption in place of the part's name. A node the part does not have leaves the ring on the part. |

A place that is not on screen (a panel behind another tab) rings nothing, and the card sits in the middle. The
step's text should say how to get there.

### Conditions

| `when` | Passes when | Takes |
|---|---|---|
| `running` | the simulation is running and not paused | |
| `stopped` | the simulation is stopped | |
| `paused` | the simulation is running and paused | |
| `partPlaced` | a part was placed since the step came up | `part` (a part id) |
| `partSelected` | one part is selected | `part`, `name` (the placed part's name) |
| `partOpened` | a part is open in the Part Editor | `part` |
| `partClosed` | the Part Editor is closed | |
| `nodeSelected` | a node of the open part is selected | `node` (its name) |
| `jointAdded` | the open part gained a joint since the step came up | |
| `modelImported` | the project's parts gained a model since the step came up | |
| `tagValue` | the running program's tag holds a value | `tag`, `equals` (both needed), `times` |
| `paramValue` | a parameter of the selected part is set | `param` (needed), `equals`, `part` (any placed copy of it) |
| `problemsClear` | the Problems panel shows no errors and no warnings | |
| `testsPassed` | the project's tests were run since the step came up and passed | `test` (one test's name; without it, all of them) |
| `tagSequence` | the running program's tags each came to hold a value, in order, since the step came up | `tags` (2 to 10 names, needed), `equals` (TRUE without it) |
| `programCompiles` | the program in the PLC panel compiles | |
| `programUses` | the program compiles and names this outside its comments: a variable, a block type such as `TON` | `name` (needed) |

The three counting conditions compare against the moment the step came up, so a scene that already holds a box does
not pass "place a box".

`tagValue` and `tagSequence` read a tag as the rest of the editor does: in any case, and by its bare name when the
controller runs one program instance, so `OutCount` reads `Main.OutCount`.

Three conditions check an outcome, where the others check an action:

- `tagValue` with `times` passes when the tag came to hold the value that many times since the step came up, so
  one divert is not taken for a working line. The overlay reads the value several times a second, and a value held
  for less than that can be missed.
- `problemsClear` reads the report the Problems panel last worked out, and only if it is for the parts and the
  program as they are now. The panel works one out while it is open, so the step's text should send the person
  there.
- While a step waits, the panel says what for under the step's text: the tag and the value it holds now, that the
  program does not compile, or that the test ran and did not pass, with the check that failed.
- `testsPassed` reads the results of Simulation > Run Project Tests. The step shows that command as a button. The
  person presses it, and the step passes on the result. A test kept in the project is how a lesson states what "working" means.
- `running`, `stopped` and `paused` show Run, Stop and Pause as a button the same way. While the run is paused,
  `running` waits for the person to carry on with Play.

## A programming lesson

A lesson that teaches control logic is the same file, used this way:

- `start.program` is the skeleton the student begins from: the declarations and whatever part of the logic the lesson
  gives away.
- A step that explains a line rings it with `program-text`. A paragraph of a step's text whose every line is Structured
  Text shows as code. A sentence that quotes a statement stays a sentence.
- A step that asks the student to write something states the task: what the program has to do, and the names the later
  steps and the test read. It shows a new block or statement on a different example, not the answer to copy. It has a
  Continue button, and the next step checks it:
  `programCompiles`, `programUses`, or the program's behaviour with `tagValue` and `tagSequence` once the line runs.
- A `question` checks an idea before the student relies on it.
- The last gated step is `testsPassed`, naming a test kept in the project. The test is the lesson's statement of what
  a working program does, and it is the same test `npm run test-project` runs.
- Restart in the Lesson panel returns to the first step and puts `start.program` back. Undo brings the student's
  program back.

A lesson is written as a file, by hand or by an agent. The agent tools `list_tutorials`, `save_tutorial` and
`delete_tutorial` ([agent-tools.md](agent-tools.md)) read and keep one in the open project. `list_tutorials` returns
the format's two lists, and `save_tutorial` answers with warnings for a part, parameter, tag or test a step names
that the project does not have, in its fields or in a phrase of its text.

## Walkthroughs

A person can ask an AI agent connected to the app how part of the project works: what a rung of the program does,
or how a line sorts a box. The agent answers with `show_walkthrough` ([agent-tools.md](agent-tools.md)), which takes
a title and steps in this format, and the app shows them in the Lesson panel. Each step rings what it explains: a
line of the program with `program-text`, a part or one of its nodes with `placed-part`, a field or a panel.

A walkthrough is the same run as a project's tutorial, with these differences:

- It may operate the run, which a tutorial file never does. A step with `run: "play"`, `"pause"` or `"stop"` puts the
  run that way when the person presses the step before's button, and that button says so ("Continue and play"). So
  the step before ends on its button, with no `advance` or `question`, and the first step has no `run`. Going back
  and forward again does not repeat it. A walkthrough never edits the document. The agent that shows it can already
  operate the run with its own tools, so this adds nothing it could not do. It ties the run to the step the person is
  reading, at the person's pace.
- `save_tutorial` keeps the same steps as a lesson by turning each `run` into a wait on the step before: `running`,
  `paused` or `stopped`, with the command as a button. The person presses it.
- A step that waits has a Skip button, since a walkthrough explains and never holds the person. So a step can wait
  for a moment in the run, such as a load leaving the deck, and the person can still move on before it comes.

- The project does not keep it. It is not saved, offered or listed, it is not resumed after a reload, and it carries
  no `start.program`, picture or clip. It writes nothing, so it also runs in a view-only editor.
- The Lesson panel shows it in a project that has no tutorials, and leaves again when it ends. In the narrow layout
  (a phone, or a desktop window under 820 px wide), which has no docks, it shows on the floating card at the foot
  of the viewport, above the panel bar. The app's tour and a project's tutorials do not run in that layout.
- It never dims the app, since it explains what is on screen.
- A new walkthrough replaces the one showing. The agent cannot start one over the app's tour or a project's tutorial
  that is running.
- `get_context` returns `walkthrough`: the step the person is on and what it waits for, or whether they finished it
  or closed it, and on which step.

The holder is [tutorial/walkthrough.ts](../src/editor/tutorial/walkthrough.ts), and the tour overlay runs it under the
id `~walkthrough`, which no tutorial file can have.

## In the app

- A project with tutorials offers them when it opens, once per project in a browser, unless `onOpen` says otherwise. Help lists each by its title,
  and Help > Project Tutorials… (also in the command palette) opens the list.
- A tutorial runs in the project it belongs to. A reload resumes it on its step.
- It is read in the Lesson panel ([LessonPanel.tsx](../src/editor/components/LessonPanel.tsx)), a dock panel like
  any other: it can be resized, moved to another slot or folded. It lists the steps, ticks the ones done and shows
  the current one's text and buttons. The tick of a step just passed is drawn large for a moment. The title and the
  step arrows stay in sight while the steps scroll. A step already reached can be read again from the list, or with the arrows beside the step count. The forward arrow goes as far as the person has got, and on a step with only a Continue button it is that button. The panel covers
  nothing, so the scene, the Inspector and the bottom dock stay in view while a step is read. It docks under the
  Inspector by default, since that column runs the window's full height.
- The panel is there only while the open project has a tutorial. With none running it lists them to start.
- The ring around a step's place is still drawn over the app by the tour's overlay
  ([TutorialOverlay.tsx](../src/editor/components/TutorialOverlay.tsx)), which owns the run. While no Lesson panel
  is on screen (it is behind another tab, or its column is folded) the overlay shows the step on a floating card.
  Starting a tutorial brings the panel to the front.
- The card's text is the author's and is shown as written.
- A tutorial file edited in the project's folder shows on the card at the next folder sync, so a tutorial can be
  written with the app open beside the editor.
- There is no tutorial editor in the app. A tutorial is written as a file in the project folder (desktop, or a
  linked folder in Chrome or Edge), or added to an unzipped `.oip`.
- New Tutorial… (the File menu, the Project menu in a browser, the command palette, and under the list in the
  Lesson panel) is where one starts ([AddToProjectDialog.tsx](../src/editor/components/AddToProjectDialog.tsx)). It
  offers two ways. Where the project has a folder, Create keeps a four-step example under a title, to be changed as
  a file. Copy prompt puts on the
  clipboard a prompt for an AI assistant that has no connection to the app: the format's two lists, an example, and
  the open project's parts, tags, program and test names. The assistant's answer is pasted into the dialog, or a
  `.json` file is dropped on it. The dialog reads the object out of the answer and checks it as `save_tutorial`
  does, with the same warnings. It refuses a step that shows a picture or a clip the project does not hold, since
  pasted text cannot bring a file.
- The bin beside a tutorial in the Lesson panel's list removes it from the project, after asking. Keeping or
  removing a tutorial is not an undo step.
- A room carries no tutorials, as it carries no tests. The owner's project keeps them.

## In the code

- [core/project/projectTutorial.ts](../src/core/project/projectTutorial.ts): the format and its validation, and the
  two lists (`TUTORIAL_PLACES`, `TUTORIAL_CONDITIONS`). `ProjectJSON.tutorials` holds the tutorials, and
  `tutorialImages` the pictures as base64. The folder codec writes them as files
  ([projectFolder.ts](../src/core/project/projectFolder.ts)).
- [editor/tutorial/projectSteps.ts](../src/editor/tutorial/projectSteps.ts): what each place is on screen
  (`PLACE_SELECTORS`) and how each condition is tested (`gateOf`). A new place or condition is an entry in the core
  list and one here. `projectSteps.test.ts` fails when a name has no meaning.
- [editor/tutorial/session.ts](../src/editor/tutorial/session.ts): the remembered run and the once-per-project offer.
- [editor/tutorial/observed.ts](../src/editor/tutorial/observed.ts): what `problemsClear` and `testsPassed` read.
  The Problems panel and the tests dialog note what they show there.
- [editor/tutorial/lessonView.ts](../src/editor/tutorial/lessonView.ts): the run as the overlay publishes it for
  the Lesson panel, and whether a panel is on screen to show it.
- [editor/tutorial/lessonCode.ts](../src/editor/tutorial/lessonCode.ts): `projectSteps.ts` and the Lesson panel are
  fetched only for a project that has a tutorial, as one unit. Nothing the first frame waits for may import either
  of them. A run that starts or resumes before they have come keeps its place and shows no step until they do.
- [editor/project/addToProjectText.ts](../src/editor/project/addToProjectText.ts): the starter tutorial, the
  reading of a pasted tutorial or test, and the two prompts. It is fetched with the dialog
  ([AddToProjectHost.tsx](../src/editor/components/AddToProjectHost.tsx)).
- [editor/App.tsx](../src/editor/App.tsx) `hideDockPanel`: the Lesson panel is kept in the stored layout and left
  out of the one that is drawn until the project has a tutorial.

A picture or a clip is checked to be the type its name says before it is kept, and SVG is not accepted. A clip is shown from the project's own bytes: a tutorial cannot name a file or a player anywhere else. A step's place
argument reaches the page only inside a quoted attribute selector.

Gated by `projectTutorial.test.ts`, `projectSteps.test.ts` and `e2e/verify-project-tutorial.mjs`.
