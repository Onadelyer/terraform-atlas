# Terraform Atlas

A VS Code extension that builds a hierarchical AWS diagram directly from Terraform code. It does not need `terraform init`, cloud credentials or Graphviz.

- **Research and the visualization idea:** [docs/RESEARCH.md](docs/RESEARCH.md)
- **Plan, architecture, project status:** [docs/PLAN.md](docs/PLAN.md)
- **How connections are derived:** [docs/CONNECTIONS.md](docs/CONNECTIONS.md)

## Getting started

```bash
npm install
npm run preview -- examples/shop   # the diagram in a browser
```

```bash
npm run images                       # pictures of every example, into examples/images
npm run images -- <folder> [output]  # pictures of your own Terraform folder
```

The result for the examples is in the [diagram gallery](examples/GALLERY.md). Pictures need Chrome or Edge installed.

In VS Code, press F5, open `main.tf` and run the command "Terraform Atlas: Open Diagram".

```bash
npm run check   # types, tests, build
```

## How to add an AWS service

One line in `src/core/catalog.ts`:

```ts
aws_glue_job: node("compute", "Glue job", "GLUE", 60, { subtitle: ["glue_version"] }),
```

Placement by `subnet_id`, `vpc_id` and similar attributes works on its own.

## Icons

The icons and colors come from the AWS4 library of the draw.io project. The terms of use are described in [NOTICE.md](NOTICE.md).

To add an icon for a resource type, add a line to `src/webview/icon-map.ts`, download `src/main/webapp/js/stencils.min.js` from the `jgraph/drawio` repository and run `node scripts/icons.ts <path to the file>`.

## Code in the panel

- **Click an arrow** to see the Terraform lines that created it: step by step, from the first mention of the resource to the line that creates the connection.
- **Click a resource** to see its code and the values of the variables in it. One resource often consists of several blocks: a load balancer also has a listener and a target group. They are collapsed in the "Made of" list.
- **Click `file:line`** to open that place in the editor.

Passwords and tokens written as text are replaced with `•••`.

## Two tabs

- **AWS** shows the architecture: services, the network, and flows of requests, events and data. `src/core/aws.ts` derives it from the Terraform graph.
- **Terraform** shows modules, files and references between resources.
