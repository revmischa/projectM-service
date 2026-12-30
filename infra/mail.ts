import * as AWS from '@alchemy.run/aws';
import * as Output from 'alchemy/Output';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import type { Settings } from './settings.ts';
import { APP, type Stage, tagsFor } from './stage.ts';

/** Mail to contact@ the domain. AWS takes it in, keeps it for a while, and a function passes it on. */

const KEEP_MAIL_DAYS = 30;
const RULE = 'contact';
const PACKAGES = ['s3', 'sesv2'].map((name) => `@aws-sdk/client-${name}`);
/** AWS signs what it sends with three keys, and finds them at these names. */
const KEYS = [0, 1, 2] as const;

export const createMail = (stage: Stage, domain: string, settings: Settings) =>
  Effect.gen(function* () {
    const { SITE_CONTACT_EMAIL: forwardTo } = settings;
    if (!forwardTo) throw new Error(`SITE_CONTACT_EMAIL has to be set for ${stage}`);
    const { SITE_AWS_ACCOUNT_ID: account, SITE_AWS_REGION: region } = settings;
    const contact = `contact@${domain}`;
    const name = `${APP}-${stage}`;
    const bucketName = `${APP}-mail-${stage}-${account}-${region}`;
    const tags = tagsFor(stage, 'mail');
    const identity = (address: string) => `arn:aws:ses:${region}:${account}:identity/${address}`;
    const ruleArn = `arn:aws:ses:${region}:${account}:receipt-rule-set/${name}:receipt-rule/${RULE}`;

    const sender = yield* AWS.SES.EmailIdentity('MailDomain', { emailIdentity: domain, tags });
    for (const i of KEYS) {
      const token = Output.map(sender.dkimTokens, (tokens) => tokens[i]);
      yield* AWS.Route53.Record(`MailKey${i}`, {
        name: Output.map(token, (it) => `${it}._domainkey.${domain}`),
        type: 'CNAME',
        ttl: '30 minutes',
        records: [Output.map(token, (it) => `${it}.dkim.amazonses.com`)],
      });
    }

    const bucket = yield* AWS.S3.Bucket('Mail', {
      bucketName,
      objectOwnership: 'BucketOwnerEnforced',
      publicAccessBlock: {
        blockPublicAcls: true,
        ignorePublicAcls: true,
        blockPublicPolicy: true,
        restrictPublicBuckets: true,
      },
      policy: [
        {
          Sid: 'MailArrives',
          Effect: 'Allow',
          Principal: { Service: 'ses.amazonaws.com' },
          Action: ['s3:PutObject'],
          Resource: [`arn:aws:s3:::${bucketName}/*`],
          Condition: { StringEquals: { 'aws:SourceAccount': account, 'aws:SourceArn': ruleArn } },
        },
      ],
      lifecycleRules: [
        {
          ID: 'old-mail',
          Status: 'Enabled',
          Filter: { Prefix: '' },
          Expiration: { Days: KEEP_MAIL_DAYS },
        },
      ],
      tags,
    });

    const forwarder = yield* AWS.Lambda.Function('MailForwarder', {
      functionName: `${name}-mail`,
      main: './infra/mail/main.ts',
      // Alchemy leaves these out, and what Lambda has of them may be older than what is tested.
      build: { install: PACKAGES },
      // Otherwise it gets an address that anyone can call.
      functionUrl: false,
      architecture: 'arm64',
      // A mail can have 40 MB, and is in memory a few times.
      memorySize: 1024,
      timeout: Duration.seconds(60),
      logging: { retention: '30 days' },
      env: { BUCKET: bucket.bucketName, CONTACT: contact, FORWARD_TO: forwardTo },
    });
    yield* forwarder.bind('MailForwarderRights', {
      policyStatements: [
        {
          Effect: 'Allow',
          Action: ['s3:GetObject'],
          Resource: [`arn:aws:s3:::${bucketName}/*`],
        },
        {
          Effect: 'Allow',
          Action: ['ses:SendEmail', 'ses:SendRawEmail'],
          // While AWS only lets the account write to addresses that it knows, it asks for both.
          Resource: [identity(domain), identity(forwardTo)],
          Condition: {
            StringEquals: { 'ses:FromAddress': contact },
            'ForAllValues:StringEquals': { 'ses:Recipients': [forwardTo] },
          },
        },
      ],
    });
    // It has nobody to tell without the API, which has the address for alerts, so it only shows in CloudWatch.
    yield* AWS.CloudWatch.Alarm('MailFails', {
      AlarmDescription:
        'A mail to the contact address was not passed on. It is still in the bucket.',
      Namespace: 'AWS/Lambda',
      MetricName: 'Errors',
      Dimensions: [{ Name: 'FunctionName', Value: forwarder.functionName }],
      Statistic: 'Sum',
      Period: 5 * 60,
      EvaluationPeriods: 1,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
      tags,
    });
    const permission = yield* AWS.Lambda.Permission('MailCalls', {
      action: 'lambda:InvokeFunction',
      functionName: forwarder.functionName,
      principal: 'ses.amazonaws.com',
      sourceAccount: account,
      sourceArn: ruleArn,
    });

    const rules = yield* AWS.SES.ReceiptRuleSet('MailRules', { ruleSetName: name });
    yield* AWS.SES.ReceiptRule('MailRule', {
      ruleSetName: rules.ruleSetName,
      ruleName: RULE,
      recipients: [contact],
      actions: [
        { S3Action: { BucketName: bucket.bucketName } },
        {
          LambdaAction: {
            // AWS tries it out when the rule is made, so the permission has to be there by then.
            FunctionArn: Output.map(
              Output.all(forwarder.functionArn, permission.statementId),
              ([arn]) => arn,
            ),
            InvocationType: 'Event',
          },
        },
      ],
    });
    yield* AWS.SES.ActiveReceiptRuleSet('MailRulesInUse', { ruleSetName: rules.ruleSetName });
    yield* AWS.Route53.Record('MailServer', {
      name: domain,
      type: 'MX',
      ttl: '5 minutes',
      records: [`10 inbound-smtp.${region}.amazonaws.com`],
    });
  });
