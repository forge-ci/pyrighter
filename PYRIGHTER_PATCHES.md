# pyrighter patches to upstream files

pyrighter keeps its own code in new files wherever it can, so merging basedpyright stays cheap. New files
(no upstream conflict possible):

-   `packages/pyright-internal/src/analyzer/pyrighterChecker.ts`: the four pyrighter rules
-   `packages/pyright-internal/src/pyrighterVersion.json`: the `pyrighter` wheel version
-   `packages/pyright-internal/src/tests/pyrighter.test.ts` and `src/tests/samples/pyrighter_*.py`
-   `PYRIGHTER_PATCHES.md` (this file)

Every change to a file that basedpyright also owns is listed below. When a sync conflicts, re-apply the change
described here.

| Upstream file                                                                                       | Change                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `README.md`                                                                                         | replaced with the pyrighter README (upstream credit and license notice kept)                                                                                                                |
| `pyproject.toml`                                                                                    | distribution `pyrighter`, console scripts `pyrighter` / `pyrighter-langserver`, version getter `get_pyrighter`, project URLs                                                                |
| `basedpyright/` -> `pyrighter/`                                                                     | Python wrapper package renamed (imports updated) so it can't clash with an installed basedpyright                                                                                           |
| `uv.lock`                                                                                           | the editable project entry renamed `basedpyright` -> `pyrighter` (`uv lock`)                                                                                                                |
| `pdm_build.py`                                                                                      | `pypi_package_dir = Path("pyrighter")`                                                                                                                                                      |
| `build/py_old/version.py`                                                                           | `get_pyrighter()` reads `pyrighterVersion.json`                                                                                                                                             |
| `tests/test_python_command.py`                                                                      | runs `pyrighter --version` and checks the banner                                                                                                                                            |
| `.github/workflows/build_and_release.yml`                                                           | the release job only builds, smoke-tests and publishes the `pyrighter` wheel to PyPI with Trusted Publishing; npm, VS Code Marketplace, Open VSX and GitHub-release publishing were removed |
| `.github/workflows/docs.yaml`                                                                       | `workflow_dispatch` only, so basedpyright's docs site is never deployed from this fork                                                                                                      |
| `packages/pyright-internal/src/constants.ts`                                                        | `toolName = 'pyrighter'`, new `slogan`                                                                                                                                                      |
| `packages/pyright-internal/src/pyright.ts`                                                          | `--version` prints `pyrighter X.Y.Z (basedpyright A.B.C) - more right than pyright`; `--help` starts with the slogan                                                                        |
| `packages/pyright-internal/src/analyzer/service.ts`                                                 | `[tool.pyrighter]` is read first, then `[tool.basedpyright]` / `[tool.pyright]`; default mode `pyrighter`                                                                                   |
| `packages/pyright-internal/src/realLanguageServer.ts`                                               | default `typeCheckingMode` is `pyrighter`                                                                                                                                                   |
| `packages/pyright-internal/src/analyzer/checker.ts`                                                 | one import and one call: `PyrighterChecker.check(...)` at the end of `check()`                                                                                                              |
| `packages/pyright-internal/src/common/diagnosticRules.ts`                                           | the four rule names                                                                                                                                                                         |
| `packages/pyright-internal/src/common/configOptions.ts`                                             | rule fields, `'none'` in every upstream mode, `getPyrighterDiagnosticRuleSet`, the `pyrighter` mode, `BasedConfigOptions` defaults to it                                                    |
| `packages/pyright-internal/src/localization/localize.ts`, `package.nls.en-us.json`                  | the rule messages                                                                                                                                                                           |
| `packages/vscode-pyright/schemas/pyrightconfig.schema.json`, `packages/vscode-pyright/package.json` | the four rules (schema default `none`, matching `standard`) and the `pyrighter` mode                                                                                                        |
| `packages/pyright-internal/src/tests/config.test.ts`                                                | the invalid-`typeCheckingMode` message now lists `pyrighter`                                                                                                                                |
