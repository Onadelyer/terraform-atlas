# Research: infrastructure diagrams from Terraform

Date: 23 December 2026. The implementation plan is separate, in [PLAN.md](PLAN.md).

## 1. Key points

1. **The diagram must be derived from the code.** It is computed, not drawn. So the drag-and-drop editor from the old version is not carried over.
2. **The network defines the hierarchy, and nothing else does.** Region → VPC → subnet group → subnet → resource. Security groups, IAM roles and ECS clusters are not containers but labels on resources. Otherwise one resource would have several parents, and a nested diagram could not be drawn honestly.
3. **Every resource type has one of five roles:** container, node, detail, label, connection. The role determines how it is drawn. Most Terraform resources should not be separate rectangles.
4. **A visibility budget decides what is open.** The diagram itself expands the most important things until about 40 elements are on screen. The rest is collapsed but captioned: "EC2 ×12, RDS ×1". Any resource is one click or a search away.
5. **Connections are derived from meaning.** Terraform does not say directly that a server talks to a database, but security group rules and IAM policies show it. This is what makes the diagram architectural rather than a dependency graph.
6. **Changes over time are shown on one shared canvas:** added, removed and modified items over a single layout, so that nothing jumps.

## 2. What the first version had

Repository: `Onadelyer/extension_tests`, branches `main` and `dev`.

### 2.1 What worked badly and why

| Problem | Cause | Where |
|---|---|---|
| Resources lost attributes and connections | `@evops/hcl-terraform-parser` returns only the type, name and line. **The response has no attributes at all** (verified by running it). The code expected them, found nothing and always fell back to regex | `TerraformResourceParser.ts` |
| The regex fallback truncated resources | The expression `{([^}]*)}` ends at the first `}`. An EC2 instance with a `root_block_device { }` block lost `subnet_id` if it came later | same file |
| A VPC did not contain its subnets | In `main` all components are laid flat in the region in three rows: VPC, Subnet, EC2. "Nesting" was drawn as a `contains` line | `TerraformToDiagramConverter.applyLayout` |
| In `dev`, nesting by attributes did not work | `createAreaContainment` reads `properties.vpc_id` and `properties.subnet_id`, but nobody writes them: only `terraformId`, `terraformType` and `sourceFile` are stored | `dev` branch, same file |
| A Security Group was a container | An EC2 instance with an SG ended up in two containers at once, the subnet and the SG | `dev` branch |
| Modules were not connected | `module.net.subnet_id` was not traced to a resource. Two calls of one module would have given identical IDs | `TerraformResourceParser.ts` |
| Made-up values | If no CIDR was found, `10.0.0.0/16` was substituted, and `ami-12345` for an AMI. The diagram showed something untrue | `createComponent` |
| Too much was highlighted | All files in a folder were considered dependencies of the selected file | `TerraformParser.getAllDependentFileUris` |
| 9 types in the configuration, 3 on the diagram | For the rest `createComponent` returned `null` (6 are supported in `dev`) | `ResourceMappingConfig.ts` |

### 2.2 What we keep

| Idea | What we do |
|---|---|
| Dependency highlighting through `FileDecorationProvider` | We keep it, but compute it from real references and distinguish direct from indirect |
| A tree of Terraform files in the sidebar | The standard Explorer replaces it: highlighting works right there |
| Walking local modules | We rewrite it: every module **call** becomes a separate instance |
| Type mapping configuration | We turn it into a resource catalog with roles |
| Separating `contains` and `connects_to` | It becomes the basis of the model: the placement tree and the connection graph are separate |
| `AreaComponent` from `dev` | The idea is right; it becomes the "container" role |
| Webview panel | We keep it, but it only draws a finished scene |

Not carried over: drag-and-drop, the property editing panel, saving the diagram, regex parsing, a hand-written class for every component.

## 3. What is on the market

| Tool | What it can do | What it lacks for our task |
|---|---|---|
| [`terraform graph`](https://spacelift.io/blog/terraform-graph) | A complete dependency graph | No architecture: everything is equally important |
| [InfraMap](https://github.com/cycloidio/inframap) | Keeps only important resources, reads HCL and state | Grouping by VPC for AWS is marked as WIP in the README, no connections from IAM |
| [Rover](https://github.com/im2nguyen/rover) | Interactive view of a plan and configuration | Needs a plan. [A review](https://phoenixnap.com/kb/terraform-visualization) describes it as more confusing than an architecture diagram |
| [TerraVision](https://github.com/patrickchugh/terravision) | The closest analogue: official icons, nesting in VPCs and subnets, interactive HTML, actively developed | Needs Graphviz and Terraform. The README mentions no gradual expansion, change history or link to an editor |

**Conclusion.** Simply "a diagram from Terraform with nested VPCs" already exists. Our niche is what is not seen there:

- the diagram lives in the editor next to the code and works without `terraform init`, without cloud keys and on an unfinished file;
- it decides itself what to show, and expands in place;
- it shows changes between commits;
- it is linked to files in both directions.

## 4. The visualization idea: "a map with an attention budget"

It works like an online map. From afar you see countries and capitals, not every street. As you zoom in, details appear, and important ones come before unimportant ones.

### 4.1 Five resource roles

| Role | How it looks | Examples |
|---|---|---|
| **Container** | A frame that can be expanded and collapsed | VPC, subnet, RDS cluster |
| **Node** | A card | EC2, ASG, Lambda, ALB, RDS, S3, SQS, NAT |
| **Detail** | Not drawn. Visible in the properties panel of the resource that owns it | `aws_s3_bucket_versioning`, `aws_route`, `aws_iam_role_policy` |
| **Label** | A badge on a card. A click highlights everything that shares it | Security group, IAM role, ECS cluster, KMS key |
| **Connection** | Becomes a line between two nodes | `aws_lb_target_group_attachment`, `aws_lambda_event_source_mapping` |

An unknown type does not disappear: it becomes an ordinary node. Types with the prefix of a known owner (`aws_s3_bucket_*`) become details automatically.

### 4.2 Why the network and not something else

An ECS service belongs to a cluster, a subnet, a security group and a module all at once. Only one tree can be drawn. The network tree was chosen for three reasons:

- this is how [official AWS diagrams](https://aws.github.io/aws-networking-best-practices/community/conventions/) are built, and people know how to read them;
- it is physical: a subnet really does determine who can see whom;
- it is strict: a resource is never in two VPCs.

Other divisions remain labels. There is also a second **tab, "Terraform"**, where modules are the containers. The same graph, a different tree.

### 4.3 Placement rules

1. A resource specifies one subnet → it is in that subnet.
2. A resource specifies several subnets (ALB, ASG, RDS) → it is in the smallest container that covers them all, and each of the subnets shows a small icon of it.
3. Subnets that differ only by zone (`private_a`, `private_b`) are combined into a virtual container, a **"subnet group"**. This is where a resource spanning both goes. Without it, the ALB and the database would fall straight into the VPC, and the difference between public and private would disappear.
4. A resource specifies only a VPC → it is in the VPC.
5. There is no network (S3, SQS, Lambda without a VPC) → it is at the region level. Three or more resources of one category form a group: "Storage", "Messages and events".
6. Region containers appear only if there is more than one region.

**Whether a subnet is public or private** is determined by its route table: if there is a route to an Internet Gateway, it is public. If no routes are visible, we look at `map_public_ip_on_launch`. If that is missing too, the type stays unknown, with nothing made up.

### 4.4 How to avoid opening 300 nested levels

This is the main problem, and it has a known foundation. [G. Furnas](https://pages.cpsc.ucalgary.ca/%7Esaul/581/exer.eps/4furnas86.pdf) proposed *degree of interest*: interest in an element equals its prior importance minus its distance from the focus. [DOITrees](https://homes.cs.washington.edu/~jheer/files/2004-DOITree-AVI.pdf) applied this to trees that must fit into a limited space. We take this principle and add mechanisms for infrastructure.

| Mechanism | What it does |
|---|---|
| **Budget** | We start from the root and keep expanding the container with the greatest benefit per added element while there are no more than 40 visible elements |
| **Chain compression** | A container with a single container inside merges with it: `main / private`. There are no empty clicks |
| **Summary on collapsed items** | You can see what is inside: `EC2 ×12`, `RDS ×1`. Clicking the summary opens the path to exactly those resources |
| **Limiting long lists** | A container shows its 12 most important elements and a "28 more" card |
| **Search** | You find an EC2 instance → exactly one path opens and the camera zooms in |
| **`count` / `for_each`** | One node marked `×3`, not three identical cards |
| **Changes raise importance** | In comparison mode, containers with changes expand first |

The stability rule: **automation does not touch what a person opened or closed.**

An example with the same infrastructure:

```text
Right after opening                        After clicking "database"

┌ VPC main 10.0.0.0/16 ─────────────┐      ┌ VPC main 10.0.0.0/16 ──────────────┐
│ ┌ public ×2 ┐    ┌ app ×2 ──────┐ │      │ ┌ public ┐  ┌ app ─────┐ ┌ database ┐│
│ │ ALB  NAT  │ ─> │ ASG api   ×3 │ │      │ │ ALB NAT│─>│ ASG api  │>│ RDS main ││
│ └───────────┘    └──────┬───────┘ │      │ └────────┘  └──────────┘ │ Redis    ││
│              ┌ database ×2 ┐      │      │                          └──────────┘│
│              │ RDS · Redis │      │      └────────────────────────────────────┘
│              └─────────────┘      │
└───────────────────────────────────┘
```

### 4.5 Connections

Direct references in Terraform describe the architecture poorly: a server usually does not reference the database at all. So connections have types and an origin.

| Type | Where it comes from | By default |
|---|---|---|
| **Traffic** | Listener → target group → ASG, ECS or EC2; CloudFront → origin; API Gateway → Lambda | visible |
| **Events** | Event source mapping, SNS subscription, EventBridge target, S3 notifications | visible |
| **Network access** | An SG rule "admit from another SG" expands into lines between the resources with those groups, with a port | visible |
| **Data** | A role's IAM policy names a bucket or table → a line from the resource with that role | visible |
| **References** | Any other mention of one node by another | off |

Network access means "allowed", not "definitely happening", so the line is dashed and its source is given in the details.

If one end of a connection is hidden in a collapsed container, the line is lifted to the nearest visible ancestor. Several such lines merge into one with a number.

### 4.6 Layout

Comparison of the options:

| Option | For | Against |
|---|---|---|
| Graphviz | High quality | An external program, poorly suited to interactive expansion |
| Dagre | Small | Weak support for connections across container boundaries |
| Force-directed algorithms | Simple | Unpredictable: a different picture every time |
| **ELK layered** | [Supports nested graphs with lines across container boundaries](https://eclipse.googlesource.com/gerrit/www.eclipse.org/elk/+/3de14570ff54dfe5224935a5e5d65f2b01b48d06/reference/algorithms/org-eclipse-elk-layered.html), orthogonal lines, respects order | About 1.5 MB, lines isolated nodes up in a column |

We chose **ELK**, and place unconnected elements on our own grid. Our own measurement on this machine: a small nested graph takes 12–53 ms, 300 nodes with 200 connections take 243 ms. When a subnet was expanded, the other nodes stayed in place.

[A study of navigation in nested graphs](https://www.academia.edu/77543041/Visual_Navigation_of_Compound_Graphs) advises that expansion should affect only neighbours. To that end: a stable order of elements, an animated transition, and the clicked container stays under the cursor.

### 4.7 Changes over time

A comparison of approaches in the literature: [in one study](https://vvise.iat.sfu.ca/user/data/papers/versiondiff4diagrams.pdf), difference maps led to fewer errors than animation when counting changed connections, and users preferred them. So the basis is an **overlay**, and animation is only an aid.

- The "before" graph and the "after" graph are merged, and the layout is computed once.
- Green with "+" is added, red with "−" is removed, yellow with "~" is modified. The symbol duplicates the color so that people with color vision deficiency can read the diagram too.
- Unchanged items fade. A collapsed container shows a counter of the changes inside.
- A changed detail is visible on its owner: a new SG rule marks the resources with that group.
- A `moved` block is recognized as a rename, not as a removal plus an addition.

Sources of changes: **git commits** (the main one, nothing extra needed) and **`terraform show -json`** of a plan, where [`resource_changes[].change.actions`](https://developer.hashicorp.com/terraform/internals/json-format) names the action directly.

## 5. Reading Terraform

| Option | Positions in the code | Unfinished file | Status |
|---|---|---|---|
| `@evops/hcl-terraform-parser` | block line only | no | no attributes, package not updated since 2022 |
| `@cdktf/hcl2json` | no | no | CDKTF was [shut down on 10 December 2025](https://github.com/hashicorp/terraform-cdk). There is a live fork, `@cdktn/hcl2json` |
| **`tree-sitter-hcl`** | yes | yes, verified | maintained, about 300 KB of wasm |
| `terraform show -json` | no | no | the most precise, but needs `init`, a plan and credentials |

We chose **tree-sitter** as the basis, and plan JSON as an optional refinement.

The hardest part is not the syntax but the references. A full example:

```text
aws_instance.web.subnet_id = var.subnet_id        (inside module.app)
  → module "app" { subnet_id = module.net.private_ids[0] }
  → output "private_ids" { value = aws_subnet.private[*].id }   (in module.net)
  → module.net.aws_subnet.private
```

So every reference is traced through `var`, `local`, `output` and module boundaries, with protection against cycles. Values (`count`, CIDR) are computed by a small interpreter. What it does not know stays unknown: the diagram shows the text of the expression, not a made-up number.

**External modules.** After `terraform init` their code is in `.terraform/modules`, and we read it. Without `init` a module is shown as an opaque card. There is a separate rule for the popular `terraform-aws-modules/vpc/aws`: it becomes a VPC with subnets.

## 6. Initial set of AWS services

| Category | Containers and nodes | Labels, details, connections |
|---|---|---|
| Network | VPC, Subnet, Internet Gateway, NAT, VPC Endpoint, Transit Gateway | Route table, Security Group, EIP, NACL |
| Entry | ALB/NLB, CloudFront, API Gateway v1/v2, Route 53 zone, WAF | Listener, target group, DNS records, ACM |
| Compute | EC2, ASG, Lambda, ECS service, EKS cluster, EKS node group, Fargate profile | ECS cluster, task definition, launch template, IAM role |
| Databases | RDS instance, RDS cluster, DynamoDB, ElastiCache, OpenSearch, Redshift | Subnet group, parameter group |
| Storage | S3, EFS, EBS, ECR | All `aws_s3_bucket_*` |
| Events | SQS, SNS, EventBridge, Kinesis, Step Functions, MSK | Mapping, subscription, target |
| Security, monitoring | Cognito, Secrets Manager | KMS, CloudWatch logs and alarms |

This set covers typical designs: a three-tier web application, containers on ECS/EKS, serverless.

## 7. Limitations worth knowing in advance

- Without a plan, the count for a `for_each` over external data cannot be known exactly. We show `×?`.
- Network access is derived from SGs. NACLs and routes between VPCs are not taken into account in the first version.
- Resources created outside Terraform are invisible.
- Plan JSON [contains sensitive values in plain text](https://developer.hashicorp.com/terraform/cli/commands/show), so we take only addresses and actions from it.
- Azure and GCP are shown as ordinary nodes until there is a catalog for them.
- Some of the academic sources were read as abstracts and excerpts, not as full texts.

## Sources

- [InfraMap](https://github.com/cycloidio/inframap), [Rover](https://github.com/im2nguyen/rover), [TerraVision](https://github.com/patrickchugh/terravision), [phoenixNAP tool review](https://phoenixnap.com/kb/terraform-visualization)
- [Furnas, Generalized Fisheye Views](https://pages.cpsc.ucalgary.ca/%7Esaul/581/exer.eps/4furnas86.pdf), [Heer & Card, DOITrees Revisited](https://homes.cs.washington.edu/~jheer/files/2004-DOITree-AVI.pdf)
- [Visual Navigation of Compound Graphs](https://www.academia.edu/77543041/Visual_Navigation_of_Compound_Graphs), [overview+detail for nested graphs, 2024](https://arxiv.org/abs/2408.04045)
- [Comparing versions of hierarchical diagrams](https://vvise.iat.sfu.ca/user/data/papers/versiondiff4diagrams.pdf)
- [ELK Layered](https://eclipse.googlesource.com/gerrit/www.eclipse.org/elk/+/3de14570ff54dfe5224935a5e5d65f2b01b48d06/reference/algorithms/org-eclipse-elk-layered.html), [elkjs](https://github.com/kieler/elkjs)
- [Terraform JSON format](https://developer.hashicorp.com/terraform/internals/json-format), [CDKTF archive](https://github.com/hashicorp/terraform-cdk)
- [AWS network diagram conventions](https://aws.github.io/aws-networking-best-practices/community/conventions/)
