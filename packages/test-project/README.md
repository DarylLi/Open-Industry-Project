# @oip/test-project

Runs the tests of an [Open Industry Project](https://www.openindustryproject.org/) project without the app: the
scene's physics and its PLC program, stepped in simulated time, with each test's checks read from the program's
variables. It is one JavaScript file that needs Node 22 or later and nothing else, so a CI job can run it.

```
node oip-test-project.mjs <project-folder> [--only <test>] [--module <file.wasm> [--manifest <file.json>]] [--json] [--junit <file.xml>]
```

- `<project-folder>` is a project saved from the app, with its tests in `tests/*.test.json`. How a test is written:
  [docs/project-tests.md](https://github.com/Open-Industry-Project/Open-Industry-Project/blob/main/docs/project-tests.md).
- `--module` runs a [controller module](https://github.com/Open-Industry-Project/Open-Industry-Project/blob/main/docs/controller-module.md)
  in place of the project's own program: a program another compiler built for WebAssembly, with its manifest beside it
  (`program.wasm`, `program.json`) or named by `--manifest`. The project folder is not changed.
- `--junit` writes the results as JUnit XML, which most CI systems show as test results.
- `--json` prints every test's checks, what happened to the cargo, and how long each part of the run took.

| exit | meaning |
|---|---|
| 0 | every check passed |
| 1 | a check failed |
| 2 | the arguments are wrong, or there is no such folder |
| 3 | the project, the module or a test could not be run at all |

Part code in the project runs sandboxed, as it does in the app.

## Building it

From a checkout of the repository: `npm run build-test-project` writes `dist/oip-test-project.mjs`, and beside it
`dist/THIRD_PARTY_LICENSES.txt`, the license texts of the third-party code inside it (Jolt Physics, SES).

The package is not published to npm yet.
