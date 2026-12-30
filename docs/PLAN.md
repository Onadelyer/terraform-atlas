# Implementation plan

The reasoning behind these choices is in [RESEARCH.md](RESEARCH.md).

## Architecture

```text
.tf files ─┐
git commit ┼─> parse ─> project ─> graph ─> view ─> layout ─> scene ─> webview
plan JSON ─┘   (HCL)    (modules,  (roles,  (what    (ELK)             (only draws)
                        references) links)  is visible)
```

`src/core` knows nothing about VS Code. It is plain TypeScript that takes files and returns a scene with coordinates. This makes it testable without an editor, and JetBrains or a CLI would only need a new shell.

| Module | Responsibility |
|---|---|
| `core/hcl.ts` | Text → blocks, expressions, references, positions |
| `core/evaluate.ts` | Evaluation of simple expressions |
| `core/project.ts` | Module tree, tracing references through `var`, `local`, `output` |
| `core/catalog.ts` | Roles of AWS resources. **A new service is added here, in one line** |
| `core/graph.ts` | Placement, labels, details, typed connections |
| `core/diff.ts` | Merging two graphs, overlaying a plan |
| `core/view.ts` | Budget, expansion, collapsing of connections |
| `core/layout.ts` | Coordinates |
| `core/files.ts` | Dependencies between files for highlighting |
| `vscode/*` | Panel, commands, git, highlighting in the Explorer |
| `webview/*` | SVG, camera, search, details panel |

## Stages

| # | Stage | Done when |
|---|---|---|
| 0 | Audit of the old version, research | RESEARCH.md exists |
| 1 | Reading Terraform | A reference passes through two modules; a broken file does not break the rest |
| 2 | Semantic graph | In the "three-tier application" example, every resource is where an architect would draw it |
| 3 | Visibility and layout | The budget is respected, nodes do not overlap, the result is the same on repeat |
| 4 | Extension and webview | The diagram opens from a `.tf` file, updates while editing, and a click leads to the code |
| 5 | Dependency highlighting | The selected file highlights direct and indirect dependencies in the Explorer and on the diagram |
| 6 | Changes over time | Comparison of any two commits and the working copy, plan JSON overlay |
| 7 | Testing on real projects | Several open-source repositories, catalog flaws fixed |
| 8 | Next | AWS icons in the draw.io style, export, Azure/GCP, JetBrains, viewing changes in a pull request |

## Component behavior

| Action | Result |
|---|---|
| Click a resource | Selection, highlighted neighbours, details panel |
| Double-click a resource | Go to the code |
| Click plus or minus, or double-click a container | Expand or collapse in place |
| Click the `EC2 ×12` summary | Open the path to those resources |
| Click the `SG app` label | Highlight everything that has it |
| Click "28 more" | Show the container's full list |
| Hover over a line | Type, port and source of the connection |
| Search | Open the path and zoom the camera in |

## Two tabs: AWS and Terraform

The main diagram shows the AWS architecture, not the structure of the code. The Terraform graph remains the source of truth, and `src/core/aws.ts` derives the architecture from it.

| In the code | On the AWS tab |
|---|---|
| Address, `this`, `main` | The service name and the resource's real name, if it can be computed |
| A module without available code | The service it creates; an unfamiliar module stays an "External module" card |
| Subnets `public_a`, `public_b` | One frame, "Public subnet ×2" |
| An Aurora cluster and its instances | One icon |
| EventBridge rules, secrets | One service; the rule name is visible on the line |
| 4 or more identical resources with identical connections | One icon with a number; search shows the needed one separately |
| SSM parameters, target groups, Helm, unknown settings | Not shown; available on the Terraform tab |
| Public entry points | An arrow from "Users" outside the cloud |

The Terraform tab shows modules, files and literal references between resources. Highlighting of the open file works only there.

## Status as of 23 December 2026

| Stage | Status | How it was verified |
|---|---|---|
| 0–3 | Done | Tests |
| 4 | Done | Opened in real VS Code: the diagram is built, an unsaved edit shows up immediately |
| 5 | Done | A test for direct and indirect dependencies, the Explorer in VS Code |
| 6 | Done | Tests; commit comparison viewed in a browser |
| 7 | First round | 177 root modules from 6 open-source repositories: no crashes, longest build 180 ms, budget not exceeded |
| 8 | Icons done | The draw.io look: AWS icons, group frames, straight lines. Viewed in a browser |

Not checked by hand in VS Code: choosing a plan file through the dialog, going to the code with a double-click, running on Windows.

## What to do next, by priority

1. **A vertical layout for a narrow panel.** The diagram currently always runs left to right, so it is small when shown next to the code.
2. **Several `.tfvars` files.** Only `terraform.tfvars` and `*.auto.tfvars` are read now. A choice of environment is needed: dev, prod.
3. **Extra arrows from complex `for` expressions.** When a value passes through a `for` expression, the analyzer assumes it may lead to everything inside it. In the `09-github-runners` example this causes several extra arrows to the queue.
4. **Remembering the expansion.** Manual decisions are lost when the panel is closed.
5. **A more precise `count`.** Conditions with `optional()` in modules still give `×?`.
6. **A second round of stage 7** on your own projects, then stage 8.
