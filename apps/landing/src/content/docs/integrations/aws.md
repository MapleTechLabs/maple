---
title: "AWS integration: CloudWatch & audit log"
description: "Connect AWS to Maple with a read-only OIDC IAM role via CloudShell, console, or Terraform to stream CloudWatch metrics, builds, ECS deployments, and CloudTrail audit logs."
group: "Integrations"
order: 11
navLabel: "AWS"
icon: "aws"
---

The AWS integration connects one AWS account to Maple through an IAM role in that account. The setup registers Maple as an **OIDC identity provider** in the account (`https://api.maple.dev/oidc/aws`, or `https://api.eu.maple.dev/oidc/aws` on the EU instance), the same mechanism GitHub Actions uses to reach AWS.

To assume the role, Maple signs a token valid for five minutes and exchanges it with AWS STS for a 15-minute session. The role trusts only tokens whose subject is your connection (`aws-connection:<id>`), so no other Maple organization or connection can assume it. Maple stores no access key, secret or session for your account, and holds no long-lived AWS credential of its own.

Maple checks each connection every hour, and whenever you click **Sync now** on the connection. The check assumes the role and reads the role's own tags and attached policies.

A connection can also stream CloudWatch metrics to Maple (see [CloudWatch metrics](#cloudwatch-metrics)).

Builds and deploys, a resource inventory, a security scan, the audit log, and cost each come as a **module**: a policy of its own on the same role, added by deploying the stack again. Turn a module on under **What Maple collects** on the AWS source's Connection tab:

| Stream / module        | What it collects                                                                          | Where it appears in Maple                                           |
| ---------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| **CloudWatch metrics** | ECS, EC2, load balancer, RDS, Lambda, and SQS metrics via Metric Streams + Firehose       | **Infrastructure → AWS**                                            |
| **Builds and deploys** | CodeBuild and CodePipeline runs, ECS deployments, and ECS tasks that failed               | **Traces** and **Logs** ([Builds and deploys](#builds-and-deploys)) |
| **Audit log**          | CloudTrail management write events (IAM, access keys, console sign-ins, resource changes) | **Security → Audit log**                                            |
| **Resource inventory** | Account resources and configuration snapshots                                             | **Infrastructure → AWS**                                            |
| **Security scan**      | Account security posture findings (its policy also covers Audit log)                      | **Security**                                                        |
| **Cloud cost**         | Daily billed AWS spend and usage                                                          | **Cloud cost → Spend** ([Cloud and AI cost](/docs/cost/overview))   |

## Prerequisites

You need to be an admin or engineer in the Maple organization. In AWS, you need permission to create IAM roles and policies and CloudFormation stacks in the account you connect. The AWS managed `AdministratorAccess` policy covers that permission, and so do `IAMFullAccess` together with `AWSCloudFormationFullAccess`.

Find the 12-digit account ID in the account menu at the top right of the AWS console. Maple accepts it with or without the dashes the console shows.

## Connect

1. In Maple, open **Sources**, click **Connect source** and choose **AWS**.
2. Under **Deploy a read-only role**, enter the **AWS account ID** and click **Build the role stack**. Maple creates the connection and shows its setup.
3. Keep **CloudShell** as the setup method and click **Show the role script**. Open [AWS CloudShell](https://console.aws.amazon.com/cloudshell/home) signed in to that account, copy the script, paste it and press Enter.
4. The script checks that CloudShell is signed in to the right account, registers Maple's identity provider if the account doesn't have it yet, then deploys a stack named `maple-integration-<id>`. It takes about a minute.
5. Maple checks the connection every 10 seconds while the setup is open, and shows **Read-only role deployed** once it can assume the role. **Check now** checks it straight away.

Running the script again is always safe: it updates the stack in place, and replaces a stack whose first deploy failed. The stack always lives in `us-east-1`, whatever region CloudShell opens in. IAM roles are global, so this changes nothing about what Maple can read.

### In the console

1. Choose **Console** in the setup and save the template.
2. In CloudFormation, in the `us-east-1` region, choose **Create stack → With new resources** and upload the template.
3. Give the stack the name Maple shows.
4. If the account already has the identity provider this connection uses (another connection to the same Maple region registered it), set the `CreateOidcProvider` parameter to `false`. The US and EU regions use different providers.
5. Acknowledge that the stack creates IAM resources.

The cleanup script looks for the stack in `us-east-1`.

### With Terraform

Choose **Terraform** in the setup and copy the file into your repository. The file needs only the `aws` provider, configured for the account you connect. It looks up Maple's identity provider rather than owning it, because every Maple connection in the account shares the provider. If the account doesn't have the provider yet, register it once with the `aws iam create-open-id-connect-provider` command at the top of the file. Apply the file, then click **Check now**.

## What the stack creates

| Resource                                        | Purpose                                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| IAM OIDC provider for Maple's issuer            | Lets AWS verify Maple's tokens. One per account, shared by every Maple connection; the stack keeps it when deleted. |
| IAM role `MapleIntegration-<id>`                | Assumed by Maple. Its trust policy accepts only tokens for your connection's subject.                               |
| Inline policy `maple-self-read`                 | Lets the role read its own tags and attached policies, and nothing else. This is how Maple checks it.               |
| Managed policy `MapleIntegration-<id>-<module>` | One per module you turn on. None until you turn a module on.                                                        |

Every permission Maple asks for is a read permission. None of them lets Maple create, change or delete anything in the account, and the base role reads only itself. The managed policies some modules attach are AWS's own read-only ones (`ViewOnlyAccess` for the inventory, `SecurityAudit` for the security scan). They cover how your resources are configured, not the data in them: Maple cannot read the objects in your S3 buckets or your database rows. It cannot read your log events either, with one exception: **Builds and deploys** adds read access to CodeBuild's own log groups, `/aws/codebuild/*`.

The role is tagged with the setup version. When a later version of the setup changes the role, the connection shows **Update the stack**. Click **Deploy the stack again** and run the script to apply the change.

## CloudWatch metrics

A connection can stream CloudWatch metrics to Maple. Under **Choose data**, pick the **Regions to stream** and the **Services to stream** (CloudWatch namespaces). Then click **Get the stream script** and run it in CloudShell. To change the selection later, open the connection's **Edit data**.

In each region the script deploys a stack named `maple-metrics-<id>` with:

| Resource                 | Purpose                                                                                                  |
| ------------------------ | -------------------------------------------------------------------------------------------------------- |
| CloudWatch metric stream | Sends the chosen namespaces every minute, in the OpenTelemetry 1.0 format.                               |
| Firehose delivery stream | Posts the metrics to Maple. It sends a secret only this connection holds, so Maple knows whose they are. |
| Two IAM roles            | Let the metric stream write to the Firehose, and the Firehose to its bucket.                             |
| S3 bucket                | Keeps batches Maple could not accept, and deletes them after 7 days.                                     |

Maple reads nothing back from your account for this: AWS pushes the metrics. The first ones arrive a few minutes after the stack finishes.

Once metrics arrive, **AWS** shows under **Infrastructure** in the sidebar. It has a tab for each kind of resource that reported (**ECS**, **EC2**, **Load balancers**, **RDS**, **Lambda** and **SQS**), with problems such as **Hot**, **Idle, still billed** or **Serving 5xx** called out above a table of resources. Each resource opens a page with its charts, a link to the AWS console, and the traced service it runs as, when Maple can match one.

AWS bills the metric stream at $0.003 per 1,000 metric updates, and each metric updates once a minute, so 100 metrics cost about $13 a month. Firehose adds a few cents per gigabyte. Stream only the namespaces you need.

To stop streaming, turn the metric stream off in Maple and run the setup script again: it removes the stack from every region. The cleanup script removes it too.

## Builds and deploys

Turn on **Builds and deploys** under **What Maple collects**, then run the setup script again. The script adds an EventBridge rule in every region, and AWS sends Maple these events as they happen:

| Event                                                            | In Maple                                                                                                                               |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| A CodeBuild build finished                                       | A trace under the `aws-codebuild` service, with a span per phase and the reason a phase failed                                         |
| A CodePipeline run finished                                      | A trace under the `aws-codepipeline` service, with a span per action. An action that ran a CodeBuild build links to that build's trace |
| An ECS deployment completed or failed                            | A log under the ECS service, with the reason AWS gives                                                                                 |
| An ECS task failed to start, crashed or failed its health checks | An error log under the ECS service, with the stopped reason, the container and its exit code                                           |

When a build fails, Maple also reads the end of its log from CloudWatch (up to 5 MB) and puts each line on the phase that wrote it. Successful builds send no log. The role may read `/aws/codebuild/*` only, so a project that logs to a group with another name shows the failure reason without the log. Maple reads the log once, right after the build: if that read fails, the trace keeps the reason and has no log.

ECS reports a failed deployment only for services with the [deployment circuit breaker](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html) or [deployment alarms](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-alarm-failure.html) turned on. Without them you still get a log for each task that fails.

The event AWS sends for a build includes the build's settings, and with them the values of plaintext environment variables. Maple reads the fields it needs and does not store the rest. Keep secrets in Parameter Store or Secrets Manager: the event then carries only their names.

What your containers print is not part of this. Send it from the task itself [with OpenTelemetry](/docs/instrumentation).

Only the CloudShell script sets up these events. If you created the stack from the console template, run the script once: it updates the same stack. A role created with Terraform cannot send them yet, and the script cannot add them, because it would create a second role with the same name.

The traces and logs count toward your usage like any other. AWS can deliver an event twice. A build or pipeline run still gives one trace, but the log of a failed build, or an ECS log, then appears twice. Both copies of an ECS log carry the same `maple.aws.event_id`.

To be told about a failure, create an [alert rule](/docs/alerting/alert-rules) on error logs of the ECS service, or on failed traces of `aws-codebuild`.

## Audit what Maple does

Every time Maple assumes the role, CloudTrail records an `AssumeRoleWithWebIdentity` event in your account, with the role `MapleIntegration-<id>` and the session name `maple-<id>`. The calls Maple then makes carry the same session name, so a CloudTrail Lake or Athena query on it lists everything Maple read. Maple assumes the role for the hourly check, for each cost sync when that module is on, to read the log of a failed build when **Builds and deploys** is on, and when you check or sync the connection. A role assumption outside that rhythm, or another session name on the role, is worth investigating.

To cut Maple off at once, delete the role, or remove its trust in Maple's identity provider: Maple holds no other way into the account.

## Troubleshooting

- **Maple cannot assume the role yet.** The stack isn't deployed, or it was deployed to another account. Run the script in the account the setup names.
- **Maple can no longer assume the role.** The stack was deleted or its trust policy was edited. Run the script again.
- **The role cannot read its own policies.** The `maple-self-read` policy was removed or changed. Run the script again to repair it.
- **AWS could not verify Maple's identity token.** A problem on Maple's side. Nothing in your account needs to change.
- **No metrics arriving.** Nothing has arrived since the stream was set up. Run the stream script again: it deploys the stream in each region.
- **No builds or deployments arriving.** Run the setup script again after turning the module on: it adds the event rule, and names any region where it could not. Only runs that finish after that are sent.
- **A failed build has no log.** The project logs to a group outside `/aws/codebuild/`, or has CloudWatch logs turned off.
- **A failed ECS deployment is missing.** Turn on the deployment circuit breaker or deployment alarms for the service.
- **Metrics stopped.** CloudWatch stopped sending. Check that each region's `maple-metrics-<id>` stack still exists, or run the script again.

## Disconnect

Select **Disconnect** on the connection. Maple stops assuming the role and removes the source; data already collected stays. Maple has no write access to your account, so the role exists until you delete its stack.

Maple shows a cleanup script for CloudShell. The script deletes the stack, and removes Maple's identity provider once no Maple role is left in the account. Or delete the stack in the CloudFormation console. If the connection streamed CloudWatch metrics, also delete the `maple-metrics-<id>` stack in each region. Delete the identity provider under IAM → Identity providers only when no other Maple role in the account uses it.

## Next steps

- [Metrics](/docs/explore/metrics): chart the streamed CloudWatch metrics.
- [Alert rules](/docs/alerting/alert-rules): alert on a CloudWatch metric.
- [Hosts](/docs/infrastructure/hosts): host metrics from a Collector on your own machines.
