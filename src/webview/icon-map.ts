/**
 * Which draw.io shape (AWS4 library) matches a Terraform type.
 * After changes: node scripts/icons.ts <path to stencils.min.js from draw.io>
 */
const NET = "#8C4FFF", COMPUTE = "#ED7100", DB = "#C925D1", STORAGE = "#7AA116", APP = "#E7157B", SEC = "#DD344C", PLAIN = "#5A6C86";

export interface IconRef { shape: string; color: string; /** A colored square with a white shape; otherwise just the colored shape, as draw.io does for individual resources. */ tile: boolean }
const tile = (shape: string, color: string): IconRef => ({ shape, color, tile: true });
const bare = (shape: string, color: string): IconRef => ({ shape, color, tile: false });

export const ICONS: Record<string, IconRef> = {
  aws_vpc: tile("vpc", NET), aws_default_vpc: tile("vpc", NET),
  aws_subnet: bare("group subnet", NET), aws_default_subnet: bare("group subnet", NET),
  aws_internet_gateway: bare("internet gateway", NET), aws_egress_only_internet_gateway: bare("internet gateway", NET),
  aws_nat_gateway: bare("nat gateway", NET), aws_vpc_endpoint: bare("endpoints", NET),
  aws_vpn_gateway: bare("vpn gateway", NET),
  aws_ec2_transit_gateway: tile("transit gateway", NET),
  aws_lb: bare("application load balancer", NET), aws_alb: bare("application load balancer", NET), aws_elb: bare("classic load balancer", NET),
  aws_cloudfront_distribution: tile("cloudfront", NET), aws_route53_zone: tile("route 53", NET),
  aws_api_gateway_rest_api: tile("api gateway", APP), aws_apigatewayv2_api: tile("api gateway", APP),
  aws_wafv2_web_acl: tile("waf", SEC),
  aws_instance: tile("ec2", COMPUTE), aws_spot_instance_request: tile("ec2", COMPUTE), aws_autoscaling_group: tile("auto scaling2", COMPUTE),
  aws_lambda_function: tile("lambda", COMPUTE), aws_ecs_service: tile("ecs", COMPUTE), aws_eks_cluster: tile("eks", COMPUTE),
  aws_eks_node_group: tile("ec2", COMPUTE), aws_eks_fargate_profile: tile("fargate", COMPUTE), aws_batch_job_queue: tile("batch", COMPUTE),
  aws_db_instance: tile("rds", DB), aws_db_proxy: bare("rds proxy", DB), aws_rds_cluster: tile("aurora", DB), aws_rds_cluster_instance: bare("aurora instance", DB),
  aws_dynamodb_table: tile("dynamodb", DB), aws_elasticache_cluster: tile("elasticache", DB), aws_elasticache_replication_group: tile("elasticache", DB),
  aws_opensearch_domain: tile("elasticsearch service", NET), aws_elasticsearch_domain: tile("elasticsearch service", NET), aws_redshift_cluster: tile("redshift", NET),
  aws_s3_bucket: tile("s3", STORAGE), aws_efs_file_system: tile("elastic file system", STORAGE), aws_ebs_volume: tile("elastic block store", STORAGE),
  aws_ecr_repository: tile("ecr", COMPUTE),
  aws_sqs_queue: tile("sqs", APP), aws_sns_topic: tile("sns", APP), aws_cloudwatch_event_bus: tile("eventbridge", APP), aws_cloudwatch_event_rule: tile("eventbridge", APP),
  aws_scheduler_schedule: tile("eventbridge scheduler", APP), aws_sfn_state_machine: tile("step functions", APP), aws_mq_broker: tile("mq", APP),
  aws_kinesis_stream: tile("kinesis data streams", NET), aws_kinesis_firehose_delivery_stream: tile("kinesis data firehose", NET), aws_msk_cluster: tile("managed streaming for kafka", NET),
  aws_customer_gateway: tile("corporate data center", "#232F3E"), aws_route53_resolver_endpoint: tile("route 53 resolver", NET),
  aws_emrserverless_application: tile("emr", NET), aws_emr_studio: tile("emr", NET), aws_cloudwatch_event_api_destination: bare("internet", "#232F3E"),
  aws_config_configuration_recorder: tile("config", APP), aws_cloudtrail: tile("cloudtrail", APP), aws_guardduty_detector: tile("guardduty", SEC),
  aws_securityhub_account: tile("security hub", SEC), aws_accessanalyzer_analyzer: bare("access analyzer", SEC),
  users: bare("users", "#232F3E"), internet: bare("internet", "#232F3E"),
  aws_glue_job: tile("glue", NET), aws_glue_crawler: bare("glue crawlers", NET), aws_glue_workflow: tile("glue", NET), aws_glue_catalog_database: bare("glue data catalog", NET),
  aws_athena_workgroup: tile("athena", NET), aws_emr_cluster: tile("emr", NET),
  aws_codebuild_project: tile("codebuild", DB), aws_codepipeline: tile("codepipeline", DB), aws_codedeploy_app: tile("codedeploy", DB), aws_codecommit_repository: tile("codecommit", DB),
  aws_apprunner_service: tile("app runner", COMPUTE), aws_elastic_beanstalk_environment: tile("elastic beanstalk", COMPUTE), aws_sagemaker_endpoint: tile("sagemaker", "#01A88D"),
  aws_appsync_graphql_api: tile("appsync", APP), aws_amplify_app: tile("amplify", SEC), aws_globalaccelerator_accelerator: tile("global accelerator", NET),
  aws_networkfirewall_firewall: tile("network firewall", SEC), aws_docdb_cluster: tile("documentdb with mongodb compatibility", DB), aws_neptune_cluster: tile("neptune", DB),
  aws_memorydb_cluster: tile("memorydb for redis", DB), aws_timestreamwrite_database: tile("timestream", DB), aws_ses_domain_identity: tile("simple email service", SEC),
  aws_pipes_pipe: bare("eventbridge pipes", APP), aws_fsx_lustre_file_system: tile("fsx", STORAGE), aws_fsx_windows_file_system: tile("fsx", STORAGE),
  aws_secretsmanager_secret: tile("secrets manager", SEC), aws_ssm_parameter: tile("systems manager", APP), aws_cognito_user_pool: tile("cognito", SEC),
};

/** For types without an icon of their own, and for modules whose code is unavailable. */
export const FALLBACK = ["generic application", "template"];

export interface GroupRef { icon?: string; color: string }
/** Group colors and badges come from the styles of the draw.io sidebar. */
export const GROUPS = {
  cloud: { icon: "group aws cloud", color: "#232F3E" },
  region: { icon: "group region", color: "#00A4A6" },
  vpc: { icon: "group vpc2", color: NET },
  public: { icon: "group security group", color: STORAGE },
  private: { icon: "group security group", color: "#00A4A6" },
  subnet: { icon: "group subnet", color: PLAIN },
  aurora: { icon: "aurora", color: DB },
  plain: { color: PLAIN },
} satisfies Record<string, GroupRef>;
