/**
 * Catalog of AWS resources. To support a new service, just add a line here.
 *
 * Roles:
 *  container  a frame that holds other resources;
 *  node       a card;
 *  label      a label on the resources that reference it;
 *  part       a detail that belongs to whoever references it (launch template);
 *  detail     a detail that points to its owner itself (aws_s3_bucket_policy.bucket);
 *  hidden     not infrastructure (random_id, null_resource).
 */
export type Role = "container" | "node" | "label" | "part" | "detail" | "hidden";
export type Category =
  | "network" | "edge" | "compute" | "database" | "storage" | "messaging" | "security" | "monitoring" | "module" | "other";
/** `route`: the way out to the internet, from route tables. */
export type EdgeKind = "traffic" | "event" | "access" | "data" | "route" | "ref";

export interface LinkRule { from: string; to: string; kind: EdgeKind }

export interface TypeDef {
  role: Role;
  cat: Category;
  /** Full service name. */
  label: string;
  /** Up to four characters on the icon. */
  short: string;
  /** Prior importance from 0 to 100: who deserves a place in the budget. */
  weight: number;
  subtitle?: string[];
  /** A supporting resource: not drawn on the architecture, only present on the Terraform tab. */
  support?: true;
  owner?: string[];
  /** One per account: it stands outside any region. */
  global?: true;
  /** The resource is itself a connection between two attributes. */
  links?: LinkRule[];
  /** Node attributes that mean a connection. `in` means the line enters this node. */
  flows?: { attr: string; kind: EdgeKind; dir: "in" | "out"; note?: string }[];
}

const node = (cat: Category, label: string, short: string, weight: number, extra: Partial<TypeDef> = {}): TypeDef =>
  ({ role: "node", cat, label, short, weight, ...extra });
const as = (role: Role, cat: Category, label: string, short: string, extra: Partial<TypeDef> = {}): TypeDef =>
  ({ role, cat, label, short, weight: role === "container" ? 60 : 0, ...extra });
const detail = (label: string, owner: string[], extra: Partial<TypeDef> = {}): TypeDef =>
  ({ role: "detail", cat: "other", label, short: "", weight: 0, owner, ...extra });
const link = (label: string, from: string, to: string | string[], kind: EdgeKind): TypeDef =>
  detail(label, [from, ...[to].flat()], { links: [to].flat().map((t) => ({ from, to: t, kind })) });

const TG_IN = { attr: "target_group_arn", kind: "traffic", dir: "in", note: "target group" } as const;

const TYPES: Record<string, TypeDef> = {
  // Network
  aws_vpc: as("container", "network", "VPC", "VPC", { subtitle: ["cidr_block"], weight: 90 }),
  aws_default_vpc: as("container", "network", "Default VPC", "VPC", { weight: 90 }),
  aws_subnet: as("container", "network", "Subnet", "SN", { subtitle: ["cidr_block", "availability_zone"], weight: 40 }),
  aws_default_subnet: as("container", "network", "Default subnet", "SN", { subtitle: ["availability_zone"] }),
  aws_internet_gateway: node("network", "Internet Gateway", "IGW", 60),
  aws_egress_only_internet_gateway: node("network", "Egress-only IGW", "EIGW", 25),
  aws_nat_gateway: node("network", "NAT Gateway", "NAT", 45),
  aws_vpc_endpoint: node("network", "VPC Endpoint", "VPCE", 30, { subtitle: ["service_name"] }),
  aws_vpn_gateway: node("network", "VPN Gateway", "VGW", 45),
  aws_vpn_gateway_attachment: detail("VPN gateway attachment", ["vpn_gateway_id"]),
  aws_vpn_gateway_route_propagation: detail("Route propagation", ["vpn_gateway_id"]),
  aws_customer_gateway: node("network", "Customer Gateway", "CGW", 40, { global: true }),
  aws_vpn_connection: link("VPN connection", "customer_gateway_id", ["vpn_gateway_id", "transit_gateway_id"], "traffic"),
  aws_ec2_transit_gateway: node("network", "Transit Gateway", "TGW", 65),
  aws_ec2_transit_gateway_vpc_attachment: link("TGW attachment", "transit_gateway_id", "vpc_id", "traffic"),
  aws_ec2_transit_gateway_route_table: detail("TGW route table", ["transit_gateway_id"]),
  aws_ec2_transit_gateway_route: detail("TGW route", ["transit_gateway_route_table_id"]),
  aws_ec2_transit_gateway_route_table_association: detail("TGW route table association", ["transit_gateway_route_table_id"]),
  aws_ec2_transit_gateway_route_table_propagation: detail("TGW route propagation", ["transit_gateway_route_table_id"]),
  aws_ram_resource_share: as("hidden", "other", "Resource share", ""),
  aws_ram_resource_association: as("hidden", "other", "Resource share association", ""),
  aws_ram_principal_association: as("hidden", "other", "Resource share principal", ""),
  aws_vpc_ipam: node("network", "VPC IPAM", "IPAM", 30),
  aws_vpc_ipam_scope: detail("IPAM scope", ["ipam_id"]),
  aws_vpc_ipam_pool: detail("IPAM pool", ["ipam_scope_id"]),
  aws_vpc_ipam_pool_cidr: detail("IPAM CIDR", ["ipam_pool_id"]),
  aws_vpc_block_public_access_options: as("hidden", "network", "Public access block", ""),
  aws_route53_resolver_endpoint: node("network", "Route 53 Resolver", "DNS", 45, { subtitle: ["direction"] }),
  aws_route53_resolver_rule: detail("Resolver rule", ["resolver_endpoint_id"]),
  aws_route53_resolver_rule_association: detail("Resolver rule association", ["resolver_rule_id"]),
  aws_vpc_peering_connection: link("VPC peering", "vpc_id", "peer_vpc_id", "traffic"),
  aws_vpc_peering_connection_accepter: as("hidden", "network", "Peering accepter", ""),
  aws_route_table: as("label", "network", "Route table", "RT"),
  aws_default_route_table: as("label", "network", "Default route table", "RT"),
  aws_route: detail("Route", ["route_table_id"]),
  aws_route_table_association: detail("Route table association", ["subnet_id"]),
  aws_main_route_table_association: detail("Main route table", ["vpc_id"]),
  aws_network_acl: detail("Network ACL", ["vpc_id"]),
  aws_network_acl_rule: detail("NACL rule", ["network_acl_id"]),
  aws_default_network_acl: detail("Default NACL", ["default_network_acl_id"]),
  aws_default_security_group: detail("Default security group", ["vpc_id"]),
  aws_flow_log: detail("Flow log", ["vpc_id", "subnet_id"]),
  aws_vpc_ipv4_cidr_block_association: detail("Additional CIDR", ["vpc_id"]),
  aws_vpc_dhcp_options: as("part", "network", "DHCP options", ""),
  aws_vpc_dhcp_options_association: detail("DHCP options association", ["vpc_id"]),
  aws_ec2_tag: detail("Tag", ["resource_id"]),
  aws_vpc_block_public_access_exclusion: detail("Public access exclusion", ["subnet_id", "vpc_id"]),
  aws_eip: as("part", "network", "Elastic IP", "EIP"),
  aws_eip_association: detail("EIP association", ["instance_id", "network_interface_id"]),

  // Entry
  aws_lb: node("edge", "Load Balancer", "LB", 85, { subtitle: ["load_balancer_type"] }),
  aws_alb: node("edge", "Load Balancer", "LB", 85, { subtitle: ["load_balancer_type"] }),
  aws_elb: node("edge", "Classic Load Balancer", "ELB", 80, { flows: [{ attr: "instances", kind: "traffic", dir: "out" }] }),
  aws_lb_listener: detail("Listener", ["load_balancer_arn"]),
  aws_alb_listener: detail("Listener", ["load_balancer_arn"]),
  aws_lb_listener_rule: detail("Listener rule", ["listener_arn"]),
  aws_alb_listener_rule: detail("Listener rule", ["listener_arn"]),
  aws_lb_listener_certificate: detail("Listener certificate", ["listener_arn"]),
  // The owner of a target group is computed by graph.ts: the listener references it, not the other way round.
  aws_lb_target_group: detail("Target group", []),
  aws_alb_target_group: detail("Target group", []),
  aws_lb_target_group_attachment: link("Target attachment", "target_group_arn", "target_id", "traffic"),
  aws_alb_target_group_attachment: link("Target attachment", "target_group_arn", "target_id", "traffic"),
  aws_cloudfront_distribution: node("edge", "CloudFront", "CF", 85, { flows: [{ attr: "origin.domain_name", kind: "traffic", dir: "out", note: "origin" }, { attr: "web_acl_id", kind: "traffic", dir: "in", note: "WAF" },
    ...["default_cache_behavior", "ordered_cache_behavior"].map((x) => ({ attr: `${x}.lambda_function_association.lambda_arn`, kind: "traffic" as const, dir: "out" as const, note: "Lambda@Edge" }))] , global: true }),
  aws_cloudfront_function: as("part", "edge", "CloudFront function", ""),
  aws_cloudfront_origin_access_identity: as("part", "edge", "Origin access identity", ""),
  aws_cloudfront_origin_access_control: as("part", "edge", "Origin access control", ""),
  aws_api_gateway_rest_api: node("edge", "API Gateway", "API", 85, { flows: [{ attr: "endpoint_configuration.vpc_endpoint_ids", kind: "traffic", dir: "in", note: "private endpoint" }] }),
  aws_api_gateway_integration: link("API integration", "rest_api_id", "uri", "traffic"),
  aws_api_gateway_resource: detail("API resource", ["rest_api_id"]),
  aws_api_gateway_method: detail("API method", ["rest_api_id"]),
  aws_api_gateway_authorizer: link("API authorizer", "rest_api_id", "authorizer_uri", "traffic"),
  aws_api_gateway_deployment: detail("API deployment", ["rest_api_id"]),
  aws_api_gateway_stage: detail("API stage", ["rest_api_id"]),
  aws_api_gateway_domain_name: as("part", "edge", "API domain", ""),
  aws_api_gateway_base_path_mapping: detail("API path mapping", ["rest_api_id", "api_id"]),
  aws_apigatewayv2_api: node("edge", "API Gateway", "API", 85, { subtitle: ["protocol_type"] }),
  aws_apigatewayv2_integration: link("API integration", "api_id", "integration_uri", "traffic"),
  aws_apigatewayv2_authorizer: link("API authorizer", "api_id", "authorizer_uri", "traffic"),
  aws_apigatewayv2_domain_name: as("part", "edge", "API domain", ""),
  aws_apigatewayv2_api_mapping: detail("API path mapping", ["api_id"]),
  aws_apigatewayv2_route: detail("API route", ["api_id"]),
  aws_apigatewayv2_stage: detail("API stage", ["api_id"]),
  aws_appsync_graphql_api: node("edge", "AppSync", "SYNC", 80),
  aws_globalaccelerator_accelerator: node("edge", "Global Accelerator", "GA", 80, { global: true }),
  aws_amplify_app: node("edge", "Amplify", "AMP", 75),
  aws_networkfirewall_firewall: node("security", "Network Firewall", "NFW", 60),
  aws_networkfirewall_firewall_policy: as("part", "security", "Firewall policy", ""),
  aws_networkfirewall_rule_group: as("part", "security", "Firewall rule group", ""),
  aws_networkfirewall_logging_configuration: detail("Firewall logging", ["firewall_arn"]),
  aws_route53_zone: node("edge", "Route 53", "R53", 55, { subtitle: ["name"], global: true }),
  aws_route53_record: link("DNS record", "zone_id", ["alias.name", "records"], "traffic"),
  aws_wafv2_web_acl: node("security", "WAF", "WAF", 45),
  aws_wafv2_web_acl_association: link("WAF association", "web_acl_arn", "resource_arn", "traffic"),
  aws_wafv2_web_acl_logging_configuration: link("WAF logs", "resource_arn", "log_destination_configs", "event"),
  aws_wafv2_ip_set: as("part", "security", "WAF IP set", ""),
  aws_wafv2_rule_group: as("part", "security", "WAF rule group", ""),
  aws_shield_protection: detail("Shield protection", ["resource_arn"]),
  aws_route53_health_check: as("hidden", "network", "Health check", ""),
  aws_acm_certificate: as("label", "security", "ACM certificate", "TLS"),
  aws_acm_certificate_validation: detail("Certificate validation", ["certificate_arn"]),

  // Compute
  aws_instance: node("compute", "EC2", "EC2", 75, { subtitle: ["instance_type"] }),
  aws_spot_instance_request: node("compute", "EC2 Spot", "EC2", 65, { subtitle: ["instance_type"] }),
  aws_autoscaling_group: node("compute", "Auto Scaling Group", "ASG", 80, { flows: [{ ...TG_IN, attr: "target_group_arns" }, { attr: "load_balancers", kind: "traffic", dir: "in", note: "load balancer" }] }),
  aws_autoscaling_attachment: { ...detail("ASG attachment", ["autoscaling_group_name"]), links: ["lb_target_group_arn", "alb_target_group_arn", "elb"].map((from) => ({ from, to: "autoscaling_group_name", kind: "traffic" as const })) },
  aws_autoscaling_policy: detail("Scaling policy", ["autoscaling_group_name"]),
  aws_autoscaling_schedule: detail("Scaling schedule", ["autoscaling_group_name"]),
  aws_launch_template: as("part", "compute", "Launch template", "LT"),
  aws_launch_configuration: as("part", "compute", "Launch configuration", "LC"),
  aws_key_pair: as("part", "compute", "Key pair", "KEY"),
  aws_placement_group: as("part", "compute", "Placement group", ""),
  aws_network_interface: detail("Network interface", ["attachment.instance"]),
  aws_lambda_function: node("compute", "Lambda", "λ", 75, { subtitle: ["runtime"], flows: [{ attr: "dead_letter_config.target_arn", kind: "event", dir: "out", note: "DLQ" }] }),
  aws_lambda_layer_version: as("part", "compute", "Lambda layer", ""),
  aws_lambda_permission: detail("Lambda permission", ["function_name"], { links: [{ from: "source_arn", to: "function_name", kind: "event" }] }),
  aws_lambda_event_source_mapping: detail("Event source mapping", ["function_name"], { links: [{ from: "event_source_arn", to: "function_name", kind: "event" }] }),
  aws_lambda_function_event_invoke_config: detail("Async config", ["function_name"], { links: ["on_success", "on_failure"].map((x) => ({ from: "function_name", to: `destination_config.${x}.destination`, kind: "event" as const })) }),
  aws_lambda_function_url: detail("Function URL", ["function_name"]),
  aws_lambda_provisioned_concurrency_config: detail("Provisioned concurrency", ["function_name"]),
  aws_lambda_function_recursion_config: detail("Recursion config", ["function_name"]),
  aws_autoscaling_lifecycle_hook: detail("Lifecycle hook", ["autoscaling_group_name"]),
  aws_apprunner_service: node("compute", "App Runner", "APPR", 80),
  aws_elastic_beanstalk_environment: node("compute", "Elastic Beanstalk", "EB", 80),
  aws_sagemaker_endpoint: node("compute", "SageMaker", "SM", 70),
  aws_glue_job: node("compute", "Glue Job", "GLUE", 65),
  aws_glue_crawler: node("compute", "Glue Crawler", "GLUE", 55, { flows: [{ attr: "s3_target.path", kind: "data", dir: "out" }] }),
  aws_glue_workflow: node("compute", "Glue Workflow", "GLUE", 50),
  // graph.ts builds the order of steps: jobs in triggers are often named by plain text.
  aws_glue_trigger: detail("Glue trigger", ["workflow_name"]),
  aws_glue_catalog_database: node("database", "Glue Data Catalog", "GLUE", 45),
  aws_glue_catalog_table: detail("Catalog table", ["database_name"]),
  aws_athena_workgroup: node("database", "Athena", "ATH", 55),
  aws_athena_named_query: detail("Athena query", ["workgroup"]),
  aws_emr_cluster: node("compute", "EMR", "EMR", 75),
  aws_emrserverless_application: node("compute", "EMR Serverless", "EMR", 75, { subtitle: ["type"] }),
  aws_emr_studio: node("compute", "EMR Studio", "EMR", 45, { flows: [{ attr: "default_s3_location", kind: "data", dir: "out" }] }),
  aws_batch_compute_environment: as("part", "compute", "Batch compute environment", ""),
  aws_batch_job_definition: as("part", "compute", "Batch job definition", ""),
  aws_codebuild_project: node("compute", "CodeBuild", "CB", 45),
  aws_codepipeline: node("compute", "CodePipeline", "CP", 50, { flows: [{ attr: "stage.action.configuration.ProjectName", kind: "event", dir: "out", note: "build stage" }, { attr: "stage.action.configuration.ApplicationName", kind: "event", dir: "out", note: "deploy stage" }, { attr: "artifact_store.location", kind: "data", dir: "out", note: "artifacts" }] }),
  aws_codedeploy_app: node("compute", "CodeDeploy", "CD", 45),
  aws_codedeploy_deployment_group: detail("Deployment group", ["app_name"], { links: ["ecs_service.service_name", "autoscaling_groups", "trigger_configuration.trigger_target_arn"].map((to) => ({ from: "app_name", to, kind: "event" as const })) }),
  aws_codecommit_repository: node("storage", "CodeCommit", "CC", 45),
  aws_codestarconnections_connection: as("part", "other", "Git connection", ""),
  aws_codestarnotifications_notification_rule: detail("Notification rule", ["resource"]),
  aws_resourcegroups_group: as("hidden", "other", "Resource group", ""),
  aws_ecs_cluster: as("label", "compute", "ECS cluster", "ECS"),
  aws_ecs_cluster_capacity_providers: detail("Capacity providers", ["cluster_name"]),
  aws_ecs_capacity_provider: as("part", "compute", "Capacity provider", ""),
  aws_ecs_service: node("compute", "ECS Service", "ECS", 80, { subtitle: ["launch_type"], flows: [{ ...TG_IN, attr: "load_balancer.target_group_arn" }] }),
  aws_ecs_task_definition: as("part", "compute", "Task definition", "TASK"),
  aws_eks_cluster: node("compute", "EKS Cluster", "EKS", 85, { subtitle: ["version"] }),
  aws_eks_node_group: node("compute", "EKS Node Group", "NODE", 75, { subtitle: ["instance_types"], flows: [{ attr: "cluster_name", kind: "traffic", dir: "in", note: "cluster nodes" }] }),
  aws_eks_fargate_profile: node("compute", "EKS Fargate", "FARG", 65, { flows: [{ attr: "cluster_name", kind: "traffic", dir: "in", note: "cluster nodes" }] }),
  aws_eks_addon: detail("EKS add-on", ["cluster_name"]),
  aws_eks_access_policy_association: detail("EKS access policy", ["cluster_name"]),
  aws_eks_pod_identity_association: detail("Pod identity", ["cluster_name"]),
  aws_eks_identity_provider_config: detail("Identity provider", ["cluster_name"]),
  aws_eks_access_entry: detail("EKS access entry", ["cluster_name"]),
  aws_batch_job_queue: node("compute", "Batch queue", "BATC", 50),
  aws_ecs_task_set: detail("Task set", ["service"]),
  aws_appautoscaling_scheduled_action: detail("Scaling schedule", ["resource_id"]),
  aws_appautoscaling_target: detail("Scaling target", ["resource_id"]),
  aws_appautoscaling_policy: detail("Scaling policy", ["resource_id"]),

  // Databases
  aws_db_instance: node("database", "RDS", "RDS", 85, { subtitle: ["engine", "instance_class"], flows: [{ attr: "replicate_source_db", kind: "data", dir: "in", note: "replica" }] }),
  aws_rds_cluster: as("container", "database", "Aurora cluster", "RDS", { subtitle: ["engine"], weight: 85 }),
  aws_rds_cluster_instance: node("database", "Aurora instance", "RDS", 45, { subtitle: ["instance_class"] }),
  aws_db_proxy: node("database", "RDS Proxy", "PRXY", 60),
  aws_db_proxy_endpoint: detail("Proxy endpoint", ["db_proxy_name"]),
  aws_db_proxy_default_target_group: detail("Proxy target group", ["db_proxy_name"]),
  aws_db_proxy_target: link("Proxy target", "db_proxy_name", ["db_cluster_identifier", "db_instance_identifier"], "data"),
  aws_docdb_cluster: node("database", "DocumentDB", "DOC", 75),
  aws_docdb_cluster_instance: detail("DocumentDB instance", ["cluster_identifier"]),
  aws_neptune_cluster: node("database", "Neptune", "NEP", 75),
  aws_neptune_cluster_instance: detail("Neptune instance", ["cluster_identifier"]),
  aws_memorydb_cluster: node("database", "MemoryDB", "MEM", 70),
  aws_timestreamwrite_database: node("database", "Timestream", "TS", 65),
  aws_db_subnet_group: as("part", "database", "DB subnet group", ""),
  aws_db_parameter_group: as("part", "database", "DB parameter group", ""),
  aws_dynamodb_table: node("database", "DynamoDB", "DDB", 80, { subtitle: ["billing_mode"] }),
  aws_dynamodb_table_item: detail("Table item", ["table_name"]),
  aws_elasticache_cluster: node("database", "ElastiCache", "EC", 70, { subtitle: ["engine", "node_type"] }),
  aws_elasticache_replication_group: node("database", "ElastiCache", "EC", 70, { subtitle: ["node_type"] }),
  aws_elasticache_subnet_group: as("part", "database", "Cache subnet group", ""),
  aws_elasticache_parameter_group: as("part", "database", "Cache parameter group", ""),
  aws_opensearch_domain: node("database", "OpenSearch", "OS", 70),
  aws_elasticsearch_domain: node("database", "Elasticsearch", "ES", 70),
  aws_redshift_cluster: node("database", "Redshift", "RS", 75, { subtitle: ["node_type"] }),
  aws_redshift_subnet_group: as("part", "database", "Redshift subnet group", ""),

  // Storage
  aws_s3_bucket: node("storage", "S3", "S3", 70),
  aws_s3_bucket_notification: link("S3 notification", "bucket", ["lambda_function.lambda_function_arn", "queue.queue_arn", "topic.topic_arn"], "event"),
  aws_s3_object: detail("S3 object", ["bucket"]),
  aws_efs_file_system: node("storage", "EFS", "EFS", 60),
  aws_efs_mount_target: detail("Mount target", ["file_system_id"]),
  aws_efs_access_point: detail("Access point", ["file_system_id"]),
  aws_fsx_lustre_file_system: node("storage", "FSx", "FSX", 60),
  aws_fsx_windows_file_system: node("storage", "FSx", "FSX", 60),
  aws_ebs_volume: node("storage", "EBS volume", "EBS", 25),
  aws_volume_attachment: link("Volume attachment", "instance_id", "volume_id", "data"),
  aws_ecr_repository: node("storage", "ECR", "ECR", 45),

  // Messages and events
  aws_sqs_queue: node("messaging", "SQS", "SQS", 70, { flows: [{ attr: "redrive_policy", kind: "event", dir: "out", note: "DLQ" }] }),
  aws_sqs_queue_policy: detail("Queue policy", ["queue_url"]),
  aws_sns_topic: node("messaging", "SNS", "SNS", 65),
  aws_sns_topic_policy: detail("Topic policy", ["arn"]),
  aws_sns_topic_subscription: link("SNS subscription", "topic_arn", "endpoint", "event"),
  aws_cloudwatch_event_bus: node("messaging", "Event bus", "BUS", 55),
  aws_cloudwatch_event_api_destination: node("messaging", "External HTTP endpoint", "HTTP", 45),
  aws_cloudwatch_event_connection: as("part", "messaging", "Event connection", ""),
  aws_schemas_discoverer: as("hidden", "messaging", "Schema discoverer", ""),
  aws_cloudwatch_event_rule: node("messaging", "EventBridge rule", "EVT", 50, { subtitle: ["schedule_expression"], flows: [{ attr: "event_bus_name", kind: "event", dir: "in" }] }),
  aws_cloudwatch_event_target: link("Event target", "rule", "arn", "event"),
  aws_cloudwatch_event_archive: detail("Event archive", ["event_source_arn"]),
  aws_scheduler_schedule_group: as("part", "messaging", "Schedule group", ""),
  aws_pipes_pipe: node("messaging", "EventBridge Pipes", "PIPE", 60, { flows: [{ attr: "source", kind: "event", dir: "in" }, { attr: "target", kind: "event", dir: "out" }, ...["dynamodb_stream", "kinesis_stream"].map((x) => ({ attr: `source_parameters.${x}_parameters.dead_letter_config.arn`, kind: "event" as const, dir: "out" as const, note: "DLQ" }))] }),
  aws_ses_domain_identity: node("messaging", "SES", "SES", 50),
  aws_scheduler_schedule: node("messaging", "Schedule", "CRON", 45, { subtitle: ["schedule_expression"], flows: [{ attr: "target.arn", kind: "event", dir: "out" }] }),
  aws_kinesis_stream: node("messaging", "Kinesis", "KIN", 70),
  aws_kinesis_firehose_delivery_stream: node("messaging", "Firehose", "FH", 60, { flows: [{ attr: "extended_s3_configuration.bucket_arn", kind: "data", dir: "out" }, { attr: "kinesis_source_configuration.kinesis_stream_arn", kind: "event", dir: "in" }] }),
  aws_msk_cluster: node("messaging", "MSK Kafka", "MSK", 75),
  aws_msk_configuration: as("part", "messaging", "MSK configuration", ""),
  aws_mq_broker: node("messaging", "Amazon MQ", "MQ", 70),
  aws_sfn_state_machine: node("messaging", "Step Functions", "SFN", 75, { flows: [{ attr: "definition", kind: "event", dir: "out" }] }),

  aws_sfn_activity: as("part", "messaging", "Step Functions activity", ""),

  // Security
  aws_security_group: as("label", "security", "Security group", "SG"),
  aws_security_group_rule: detail("SG rule", ["security_group_id"]),
  aws_vpc_security_group_ingress_rule: detail("SG ingress rule", ["security_group_id"]),
  aws_vpc_security_group_egress_rule: detail("SG egress rule", ["security_group_id"]),
  aws_iam_role: as("label", "security", "IAM role", "IAM"),
  aws_iam_instance_profile: as("part", "security", "Instance profile", ""),
  aws_iam_role_policy: detail("Inline policy", ["role"]),
  aws_iam_role_policy_attachment: detail("Policy attachment", ["role"]),
  aws_iam_policy_attachment: detail("Policy attachment", ["roles"]),
  aws_iam_policy: as("part", "security", "IAM policy", ""),
  aws_iam_openid_connect_provider: as("part", "security", "OIDC provider", ""),
  aws_iam_user_policy: as("hidden", "security", "IAM user policy", ""),
  aws_iam_user_policy_attachment: as("hidden", "security", "IAM user policy attachment", ""),
  aws_iam_group_policy_attachment: as("hidden", "security", "IAM group policy attachment", ""),
  aws_iam_access_key: as("hidden", "security", "IAM access key", ""),
  aws_iam_user: as("hidden", "security", "IAM user", "IAM"),
  aws_iam_group: as("hidden", "security", "IAM group", "IAM"),
  aws_kms_key: as("label", "security", "KMS key", "KMS"),
  aws_kms_alias: detail("KMS alias", ["target_key_id"]),
  aws_secretsmanager_secret: node("security", "Secrets Manager", "SEC", 35),
  aws_secretsmanager_secret_version: detail("Secret version", ["secret_id"]),
  aws_secretsmanager_secret_rotation: link("Secret rotation", "secret_id", "rotation_lambda_arn", "event"),
  aws_guardduty_detector: node("security", "GuardDuty", "GD", 35),
  aws_guardduty_member: detail("GuardDuty member", ["detector_id"]),
  aws_guardduty_invite_accepter: detail("GuardDuty invite", ["detector_id"]),
  aws_securityhub_account: node("security", "Security Hub", "HUB", 35),
  aws_securityhub_member: as("hidden", "security", "Security Hub member", ""),
  aws_securityhub_invite_accepter: as("hidden", "security", "Security Hub invite", ""),
  aws_securityhub_finding_aggregator: as("hidden", "security", "Security Hub aggregator", ""),
  aws_securityhub_product_subscription: as("hidden", "security", "Security Hub product", ""),
  aws_securityhub_standards_subscription: as("hidden", "security", "Security Hub standard", ""),
  aws_accessanalyzer_analyzer: node("security", "IAM Access Analyzer", "IAA", 25),
  aws_iam_account_password_policy: as("hidden", "security", "Password policy", ""),
  aws_ebs_encryption_by_default: as("hidden", "security", "EBS encryption", ""),
  aws_s3_account_public_access_block: as("hidden", "security", "S3 public access block", ""),
  aws_ssm_parameter: node("security", "SSM Parameter", "SSM", 15, { support: true }),
  aws_cognito_user_pool: node("security", "Cognito", "COG", 60),
  aws_cognito_user_pool_client: detail("Cognito client", ["user_pool_id"]),
  aws_cognito_user_pool_domain: detail("Cognito domain", ["user_pool_id"]),

  // Monitoring
  // Config has one recorder per region. Where it writes is set by the delivery channel, which does not name the recorder: graph.ts finds it.
  aws_config_configuration_recorder: node("monitoring", "AWS Config", "CFG", 40),
  aws_config_configuration_recorder_status: detail("Config recorder status", ["name"]),
  aws_config_delivery_channel: detail("Config delivery", ["depends_on"]),
  aws_config_config_rule: as("hidden", "monitoring", "Config rule", ""),
  aws_config_configuration_aggregator: as("hidden", "monitoring", "Config aggregator", ""),
  aws_cloudtrail: node("monitoring", "CloudTrail", "CT", 45, { flows: [{ attr: "s3_bucket_name", kind: "data", dir: "out", note: "logs" }, { attr: "sns_topic_name", kind: "event", dir: "out" }] }),
  aws_cloudwatch_log_metric_filter: detail("Log metric filter", ["log_group_name"]),
  aws_cloudwatch_log_stream: detail("Log stream", ["log_group_name"]),
  aws_cloudwatch_log_subscription_filter: detail("Log subscription", ["log_group_name"]),
  aws_cloudwatch_log_delivery: as("hidden", "monitoring", "Log delivery", ""),
  aws_cloudwatch_log_delivery_source: as("hidden", "monitoring", "Log delivery source", ""),
  aws_cloudwatch_log_delivery_destination: as("hidden", "monitoring", "Log delivery destination", ""),
  aws_cloudwatch_log_group: as("label", "monitoring", "Log group", "LOG"),
  aws_cloudwatch_metric_alarm: detail("Alarm", ["dimensions"]),
  aws_cloudwatch_dashboard: as("hidden", "monitoring", "Dashboard", ""),
};

const S3_DETAIL = detail("S3 setting", ["bucket"]);

/** Providers whose resources are not infrastructure. */
const HELPERS = /^(random|null|time|tls|local|archive|template|external|terraform|http|cloudinit)_/;
/** Suffixes by which an unknown type is almost always a setting of another resource. */
const DETAIL_SUFFIX = /_(policy|attachment|association|version|rule|permission|alias|configuration|setting|settings|parameter_group|option_group|validation|registration)$/;

export function typeDef(type: string): TypeDef {
  const known = TYPES[type];
  if (known) return known;
  if (HELPERS.test(type)) return as("hidden", "other", type, "");
  if (type.startsWith("aws_s3_bucket_")) return S3_DETAIL;
  const label = type.replace(/^aws_/, "").replaceAll("_", " ");
  if (type.startsWith("aws_api_gateway_")) return detail(label, ["rest_api_id", "*"]);
  if (/_subnet_group$/.test(type)) return as("part", "network", label, "");
  // An empty owner means "the first node it references".
  if (DETAIL_SUFFIX.test(type)) return detail(label, ["*"]);
  const short = type.replace(/^aws_/, "").split("_").map((w) => w[0]).join("").slice(0, 4).toUpperCase();
  return node("other", label, short, 30);
}

export const isKnown = (type: string): boolean => type in TYPES;

/** What a well-known module creates. An empty string means something supporting that is not drawn on the architecture. */
const MODULES: [RegExp, string][] = [
  [/\b(kms|acm|key-pair|ssm-parameter|iam|cloudwatch|label|route-?53)\b|\becs\b.*\bcluster\b/, ""],
  [/vpc-endpoints/, "aws_vpc_endpoint"], [/\blambda\b/, "aws_lambda_function"], [/\bs3\b/, "aws_s3_bucket"], [/\bsqs\b/, "aws_sqs_queue"], [/\bsns\b/, "aws_sns_topic"],
  [/\b[an]lb\b/, "aws_lb"], [/\belb\b/, "aws_elb"], [/\becr\b/, "aws_ecr_repository"], [/\beks\b/, "aws_eks_cluster"], [/\becs\b/, "aws_ecs_service"],
  [/aurora/, "aws_rds_cluster"], [/rds-proxy/, "aws_db_proxy"], [/\brds\b/, "aws_db_instance"], [/dynamodb/, "aws_dynamodb_table"], [/elasticache|redis/, "aws_elasticache_replication_group"],
  [/autoscaling/, "aws_autoscaling_group"], [/ec2-instance|bastion/, "aws_instance"], [/cloudfront/, "aws_cloudfront_distribution"], [/apigateway|api-gateway/, "aws_apigatewayv2_api"],
  [/eventbridge/, "aws_cloudwatch_event_bus"], [/step-functions/, "aws_sfn_state_machine"], [/\bmsk\b/, "aws_msk_cluster"], [/opensearch/, "aws_opensearch_domain"], [/redshift/, "aws_redshift_cluster"],
  [/\befs\b/, "aws_efs_file_system"], [/secrets-manager/, "aws_secretsmanager_secret"], [/transit-gateway/, "aws_ec2_transit_gateway"], [/app-runner/, "aws_apprunner_service"], [/appsync/, "aws_appsync_graphql_api"], [/\bbatch\b/, "aws_batch_job_queue"],
];

/** Resource type by the address of a module whose code is unavailable. `undefined` if the module is unfamiliar. */
export function moduleType(source: string): string | undefined {
  const name = source.toLowerCase().replace(/\?.*$/, "").replace(/^.*terraform-aws-(?!modules\b)/, "").replace(/^terraform-aws-modules\//, "").replaceAll("_", "-");
  return MODULES.find(([re]) => re.test(name))?.[1];
}

/** The public name of a resource in AWS, from the most precise to the most general. */
export const NAME_ATTRS = ["function_name", "bucket", "cluster_identifier", "identifier", "replication_group_id", "cluster_id", "cluster_name", "domain_name", "broker_name", "name", "tags.Name"];
export const FACT_LABEL: Record<string, string> = {
  cidr_block: "CIDR", availability_zone: "Zone", instance_type: "Type", instance_types: "Type", instance_class: "Class", node_type: "Node type", engine: "Engine",
  runtime: "Runtime", launch_type: "Launch type", version: "Version", load_balancer_type: "Type", protocol_type: "Protocol", billing_mode: "Billing", schedule_expression: "Schedule", direction: "Direction", type: "Type", service_name: "Service", name: "Domain",
};

/** Where a resource lives. The order matters: the more precise place comes first. */
export const PLACE_ATTRS: string[][] = [
  ["cluster_identifier"],
  [
    "subnet_id", "subnet_ids", "subnets", "vpc_zone_identifier", "vpc_subnet_ids", "subnet_mapping.subnet_id",
    "network_configuration.subnets", "vpc_config.subnet_ids", "vpc_options.subnet_ids",
    "broker_node_group_info.client_subnets", "ip_address.subnet_id", "compute_environment_order.compute_environment", "compute_environments", "db_subnet_group_name", "subnet_group_name", "cluster_subnet_group_name",
    "neptune_subnet_group_name", "replication_subnet_group_id", "network_configuration.subnet_ids", "vpc_config.subnets", "vpc_settings.subnet_ids", "connect_settings.subnet_ids",
    "vpc_configuration.subnet_ids", "application_configuration.vpc_configuration.subnet_ids", "endpoint_details.subnet_ids", "ec2_attributes.subnet_id", "ec2_attributes.subnet_ids",
    "kafka_cluster.apache_kafka_cluster.vpc.subnets", "launch_specification.subnet_id",
  ],
  ["vpc_id", "vpc_config.vpc_id", "vpc.vpc_id"],
];

export const CATEGORY_LABEL: Record<Category, string> = {
  network: "Network", edge: "Entry", compute: "Compute", database: "Databases", storage: "Storage",
  messaging: "Messages and events", security: "Security", monitoring: "Monitoring", module: "Modules", other: "Other",
};
