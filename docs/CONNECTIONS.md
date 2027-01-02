# How connections are derived

The diagram reads only Terraform code. It does not connect to AWS and does not see real traffic. An arrow means "this is how it is configured in the code", not "requests are flowing here right now".

## In short

| Type | Appearance | What it means | Main source in the code |
|---|---|---|---|
| **Traffic** | Dark solid | One service passes requests to another | Target groups, API Gateway integrations, CloudFront origins, DNS |
| **Events** | Pink dashed | A message, a trigger or a write to a queue | Subscriptions, event source mappings, EventBridge rules, DLQs |
| **Data** | Blue solid | Work with a database, storage or a secret | IAM policies, environment variables, database security groups |
| **Network access** | Grey dotted | The connection is allowed, but its purpose is unknown | Security group rules |
| **Way out** | Violet solid | How a subnet reaches the internet | Route tables, NAT and Internet Gateways |

An arrow starts at whoever initiates the interaction: application → database, queue → Lambda.

## How an arrow appears

1. **Finding references.** For every attribute we determine which resource it points to. References are traced through `var`, `local`, `output`, modules, `each.value`, `for` expressions and `dynamic` blocks.
2. **Choosing the type.** The type is set by the attribute or resource where the reference was found.
3. **Translating into architecture.** Supporting resources disappear, and their connections pass to their owners. For example, the chain "listener → target group → Auto Scaling" becomes one arrow from the load balancer.

`depends_on`, `count` and the `for_each` expression itself do not create connections.

## Traffic

| Connection | Where it comes from |
|---|---|
| Load Balancer → ECS, Auto Scaling | `target_group_arn` in the service, `target_group_arns` in the group, `aws_autoscaling_attachment` |
| Load Balancer → EC2, Lambda | `aws_lb_target_group_attachment` |
| Classic Load Balancer → EC2 | `instances` |
| API Gateway → Lambda and others | `aws_api_gateway_integration`, `aws_apigatewayv2_integration` |
| API Gateway → Lambda | Also `aws_lambda_permission` where `source_arn` points to the API |
| CloudFront → S3, load balancer, API | `origin.domain_name` |
| CloudFront → Lambda@Edge | `lambda_function_association` |
| Load balancer → VPC endpoint → private API | IP addresses of the endpoint in the target group, `vpc_endpoint_ids` or the API policy |
| WAF → CloudFront, load balancer, API | `web_acl_id`, `aws_wafv2_web_acl_association` |
| Route 53 → target | `aws_route53_record`: `alias.name` or `records` |
| EKS → nodes, Fargate | `cluster_name` |
| VPN, Transit Gateway, VPC peering | The corresponding connection resources |

### Users and the Internet Gateway

These arrows are not in the code; they are derived by rules:

- **Public** services are CloudFront, API Gateway (unless private), AppSync, App Runner, Amplify, Global Accelerator, Elastic Beanstalk, and a load balancer that has no `internal` or has `internal = false`.
- **A compute resource** is also public if it is in a public subnet and its security group is open to `0.0.0.0/0` or `::/0`.
- If a public resource already receives traffic from another service, there is no arrow from users to it.
- If the VPC has an Internet Gateway, the path goes through it.
- WAF and Route 53 become an entry point if they pass traffic on. A private Route 53 zone never does.

## Events

| Connection | Where it comes from |
|---|---|
| SQS, Kinesis, DynamoDB, MSK, MQ → Lambda | `aws_lambda_event_source_mapping` |
| SNS → subscriber | `aws_sns_topic_subscription` |
| S3 → Lambda, SQS, SNS | `aws_s3_bucket_notification` |
| EventBridge → target | `aws_cloudwatch_event_target` |
| EventBridge Scheduler → target | `target.arn` |
| EventBridge Pipes | `source` and `target` |
| SQS → dead-letter queue | `redrive_policy` |
| Lambda → dead-letter queue or result | `dead_letter_config`, `aws_lambda_function_event_invoke_config` |
| Service → Lambda | `aws_lambda_permission`, `source_arn` |
| Step Functions → services | References in `definition` |
| Kinesis → Firehose | `kinesis_source_configuration` |
| CodePipeline → CodeBuild, CodeDeploy | The settings of a stage |
| CodeDeploy → ECS, Auto Scaling, SNS | `aws_codedeploy_deployment_group` |
| WAF → Firehose, S3 | `aws_wafv2_web_acl_logging_configuration` |
| Secrets Manager → Lambda | `aws_secretsmanager_secret_rotation` |
| Glue Workflow → Job → Crawler | `aws_glue_trigger`: the order follows the conditions of the triggers |

When a service accesses a queue, topic, bus or stream through IAM or its configuration, that is also shown as an event.

## Data

An arrow appears if any of four signs is present:

1. **IAM policy.** The service's role has a policy that allows working with the resource. The actions matter: reading a queue gives an arrow from the queue, settings-only actions give none, and `Deny` is ignored. For example, the Lambda's role mentions `aws_dynamodb_table.receipts.arn`, so there is an arrow Lambda → DynamoDB. Standalone, inline and attached policies are checked, as well as `aws_iam_policy_document`.
2. **Configuration.** A compute resource mentions a database or storage in its settings: environment variables, a launch template, a task definition.
3. **The security group of a database or storage.** It admits the application's security group. The port is visible on the line.
4. **A direct attribute.** RDS Proxy → database, primary database → replica, EC2 → EBS, Firehose → S3, Glue Crawler → S3.

## Network access

If security group B has an ingress rule whose source is security group A, all resources with group A get an arrow to all resources with group B. The port comes from the rule.

`ingress` blocks, `aws_security_group_rule` and `aws_vpc_security_group_ingress_rule` are read.

- If the target is a database or storage, the arrow becomes "Data".
- If a load balancer has target groups, access arrows from it are hidden, because it sends requests only there.
- Rules with IP ranges give no arrows. A port open to the internet only helps determine where the arrow from users goes.
- If a rule admits the whole VPC, a client is connected only when there are at most two candidates.
- Egress rules (`egress`) and network ACLs are not taken into account.

## When there are several signs

- **One direction, different types:** one arrow remains, with the more important type. The order is traffic, events, data, network access, way out.
- **Opposite directions:** the weaker arrow is removed. If a queue triggers a Lambda, there will be no reverse "Lambda reads the queue". If the types are the same, both remain.
- **A collapsed frame:** the arrows of its contents go to the frame, and the number on the line shows how many were merged.

## Way out

Shows how a subnet reaches the internet: subnet → NAT Gateway → Internet Gateway → Internet. The gateway is taken from `nat_gateway_id` or `gateway_id` in the route table of the subnet, or in the main table of its VPC.

- **Direction:** resources inside can connect to the internet through this line. It does not mean that the internet can connect to them: that would be a traffic arrow from Users.
- **No Users on the diagram** means that nothing in the code accepts requests from the internet.
- **One gateway per zone:** each copy of a subnet has a line to its own NAT Gateway.
- **Subnets with common resources** leave together: the line starts at their common edge.
- **Empty subnets** have no line, because nothing in them goes out.

## Where a resource is placed

- **Public or private subnet:** a route to an Internet Gateway in the route table of the subnet, or in the main table of the VPC. The name is not used. `map_public_ip_on_launch` helps only when the VPC is not in the code.
- **A resource in several kinds of subnets** is drawn in the VPC.
- **CloudFront, public Route 53 and WAF for CloudFront** are outside regions.
- **A customer gateway** is an on-premises device, so it is outside AWS Cloud.

- **A subnet with nothing in it** is a slim row marked "empty", below the other subnets of its network. It means that no resource in this code works there. Something may still start there later, for example servers that a Lambda function launches.
- **What has no lines** stands in even rows below the flow. Networks outside AWS Cloud stand in a column on its left.

## One resource, one icon

Everything that exists separately in AWS is drawn separately. This is the same for all services.

- **`count` and `for_each`:** every copy has its own icon or frame with its own name, address range and place. `aws_subnet.app[1]` and `[count.index]` lead to that exact subnet.
- **Subnets are never merged.** If a load balancer, a database or a service works in several subnets, it is one wide box across them, see below.
- **Equal servers, secrets, repositories, schedules and regions** are also separate.
- **Parts that cannot exist without their owner** are drawn as the owner: EventBridge rules belong to their event bus, and Aurora instances to their cluster. The number of parts is in the name.
- **An unknown number** is known only after `terraform plan`. Such subnets are one frame named in the plural, for example "Private subnets". Other resources are one icon.
- **More than 100 copies** of one resource stay one icon with the number.
- **A connection between copies** goes one to one if its code uses `count.index`, `each.key` or `each.value`. Otherwise every copy is connected to every copy.

### One resource in several subnets

Subnets with common resources stand side by side as columns, and each common resource is one wide box across exactly the subnets it uses. AWS diagrams show an Auto Scaling group across zones in the same way.

- **Resources of a single subnet** stay inside its column.
- **A subnet in the middle that does not use the resource** is not covered: the box has a gap there, joined by a dashed line. The columns change places if that avoids the gap.
- **What the box means depends on the service.** A load balancer or an interface endpoint has a network interface in every subnet. A database, ECS or Auto Scaling may use any of its subnets, and the code does not say which ones it uses right now.
- **There is no wide box** if the number of subnets is unknown, because then they are one frame with the resource inside, or if a server may be in any one of several subnets: it is drawn in the VPC.

Folding only hides: a closed frame, or an "N more" card, opens with a click. Similar subnets and regions are all open or all closed. On the Terraform tab, one block of code is one icon, and "×3" is the number of its copies.

## Long lists

The most important and most connected resources stay visible, and the rest go to the "N more" card. If more than five lines lead to that card, only their number is shown on it. Click the card to see everything.

## Showing only some lines

The Traffic, Events, Network access, Data and Way out buttons show or hide lines, and the diagram fits itself to them. Distances, frame sizes and proportions change, but it stays the same diagram: what was to the left of, or above, its neighbour stays there. The top left corner and the zoom do not change, and everything moves smoothly together.

The order comes from the layout with all connections. `src/core/fit.ts` then removes the space that hidden lines needed. When all lines are shown again, the diagram is exactly as before.

## How to see the code of a connection

Click an arrow. The panel shows the Terraform code that created it: the relevant line is highlighted with one line of context around it, and the block header is above, for example `resource "aws_lb" "public" {`.

- **The steps are numbered** from the first mention of the resource to the line that creates the connection. There are several steps when the reference goes through variables, an `output`, a listener or a policy.
- **Several reasons** are shown separately, the most important first.
- **`file:line`** opens that place in the editor.
- **Arrows from users and the Internet Gateway** have no direct reference, so the rule is described instead of code.
- **A merged line** with a number has an expandable "Code" next to each connection.
- **Passwords and tokens** written as text are replaced with `•••`.

## Example: `examples/shop`

| Arrow | Why it exists |
|---|---|
| Users → Internet Gateway → Load Balancer | The load balancer is public, and the VPC has a gateway |
| Load Balancer → EC2 Auto Scaling | A shared target group |
| EC2 Auto Scaling → RDS | The database's security group admits the application's group on port 5432 |
| EC2 Auto Scaling → S3 | The bucket is mentioned in the IAM role's policy |
| SQS → Lambda | Event source mapping |
| Lambda → DynamoDB | The table is mentioned in the IAM role's policy |

## Where the diagram can be wrong

**Extra arrows**

- **IAM:** reading and writing of a database or storage look the same: `s3:GetObject` and `s3:PutObject` both give an arrow service → S3.
- **Permission does not mean use.** Excess access in a policy or security group gives an extra arrow.
- **Expressions that cannot be computed,** for example with an unknown condition: a value is assumed to lead to any resource mentioned in them.

**Missing arrows**

- An address or ARN is written as text rather than as a reference to a resource.
- A policy allows `*` or uses an AWS managed policy.
- The connection exists only in the application code.
- The resource was created in another Terraform project.
- The module's code is unavailable: only what was passed to it is visible.
- There are more than 400 resource pairs between two security groups. A message about this appears on the Terraform tab.

## The Terraform tab

The logic there is different: an arrow A → B means only that the code of resource A or its settings mentions B. It draws no conclusions about traffic or data. A line without an arrowhead means that both sides mention each other.

## Where this is in the code

| What to change | File |
|---|---|
| Attributes that create a connection | `src/core/catalog.ts`: `link(...)`, `flows`, `links` |
| Rules for security groups, IAM and configuration | `src/core/graph.ts`: `linkSecurityGroups`, `linkIam`, `linkReferences` |
| IAM actions, their direction and `Deny` | `src/core/iam.ts` |
| Copies of a resource and their exact subnets | `src/core/graph.ts`: `repeated`, `exact`; `src/core/aws.ts`: `settle`, `pairs` |
| Resources across several subnets | `src/core/aws.ts`: `settle`; positions: `src/core/grid.ts`; subnet attributes of each service: `PLACE_ATTRS` in `src/core/catalog.ts` |
| Final type and hiding | `src/core/aws.ts`: `meaning`, `convert` |
| Users and entry points | `src/core/aws.ts`: `entrances` |
| Tracing references | `src/core/project.ts`: `trace`; computing values: `src/core/evaluate.ts` |
| Long lists and merged lines | `src/core/view.ts` |
| Code snippets in the panel | `src/core/snippet.ts` |
